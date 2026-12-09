"""In-process OpenTelemetry for Cascade: span ring buffer + tiny FastAPI receiver.

No external Collector / Jaeger / Grafana. Spans from the worker land in memory via a
custom exporter; the same FastAPI app also accepts OTLP/HTTP JSON at POST /v1/traces
and serves a UI-friendly tree at GET /api/traces.
"""
from __future__ import annotations

import json
import os
import threading
import time
from collections import deque
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any, Deque, Dict, Iterator, List, Optional

# Soft deps: observability is optional for ingest/evals without pip packages.
try:
    from opentelemetry import trace
    from opentelemetry.sdk.resources import Resource
    from opentelemetry.sdk.trace import ReadableSpan, TracerProvider
    from opentelemetry.sdk.trace.export import (
        SimpleSpanProcessor,
        SpanExporter,
        SpanExportResult,
    )
    from opentelemetry.trace import Status, StatusCode

    _OTEL = True
except ImportError:  # pragma: no cover - stdlib-only environments
    _OTEL = False
    trace = None  # type: ignore
    Status = StatusCode = None  # type: ignore

try:
    from fastapi import FastAPI, Request, Response
    from fastapi.middleware.cors import CORSMiddleware

    _FASTAPI = True
except ImportError:  # pragma: no cover
    _FASTAPI = False
    FastAPI = Request = Response = None  # type: ignore

SERVICE_NAME = "cascade"
MAX_SPANS = int(os.environ.get("OTEL_SPAN_BUFFER", "800"))
HTTP_HOST = os.environ.get("OTEL_HTTP_HOST", "127.0.0.1")
HTTP_PORT = int(os.environ.get("OTEL_HTTP_PORT", "4318"))
NEO4J_SPANS = os.environ.get("OTEL_NEO4J_SPANS", "1") not in ("0", "false", "False")

_lock = threading.Lock()
_spans: Deque[Dict[str, Any]] = deque(maxlen=MAX_SPANS)
_provider = None
_server_started = False


def available() -> bool:
    return bool(_OTEL and _FASTAPI)


def _ns_to_iso(ns: Optional[int]) -> Optional[str]:
    if ns is None:
        return None
    return datetime.fromtimestamp(ns / 1e9, tz=timezone.utc).isoformat()


def _attrs(raw: Any) -> Dict[str, Any]:
    if raw is None:
        return {}
    if isinstance(raw, dict):
        return {str(k): _jsonable(v) for k, v in raw.items()}
    # ReadableSpan attributes may be a Mapping / Sequence of pairs.
    try:
        return {str(k): _jsonable(v) for k, v in dict(raw).items()}
    except Exception:
        return {}


def _jsonable(value: Any) -> Any:
    if value is None or isinstance(value, (bool, int, float, str)):
        return value
    if isinstance(value, (list, tuple)):
        return [_jsonable(v) for v in value]
    return str(value)[:500]


def _clip(text: Any, n: int = 160) -> str:
    s = " ".join(str(text or "").split())
    return s if len(s) <= n else s[: n - 1] + "…"


def summarize_messages(messages: List[dict], n: int = 160) -> str:
    if not messages:
        return "(empty)"
    last = messages[-1]
    role = last.get("role", "?")
    content = last.get("content") or ""
    if last.get("tool_calls"):
        names = [c.get("function", {}).get("name", "?") for c in last["tool_calls"]]
        content = f"tool_calls[{', '.join(names)}]"
    return _clip(f"{role}: {content}", n)


def summarize_llm_message(message: dict, n: int = 160) -> str:
    if not message:
        return "(empty)"
    if message.get("tool_calls"):
        parts = []
        for c in message["tool_calls"]:
            fn = c.get("function") or {}
            parts.append(f"{fn.get('name')}({_clip(fn.get('arguments') or '', 60)})")
        return _clip(" → ".join(parts), n)
    return _clip(message.get("content") or "(no content)", n)


def record_span(span: Dict[str, Any]) -> None:
    with _lock:
        _spans.append(span)


def clear_spans() -> None:
    with _lock:
        _spans.clear()


def list_spans(limit: int = 300) -> List[Dict[str, Any]]:
    with _lock:
        items = list(_spans)
    if limit and len(items) > limit:
        items = items[-limit:]
    return items


def _readable_to_dict(span: "ReadableSpan") -> Dict[str, Any]:
    ctx = span.get_span_context()
    parent = span.parent
    start = span.start_time
    end = span.end_time
    duration_ms = None
    if start is not None and end is not None:
        duration_ms = round((end - start) / 1e6, 2)
    status = "UNSET"
    if span.status is not None:
        status = span.status.status_code.name if hasattr(span.status.status_code, "name") else str(span.status.status_code)
    attrs = _attrs(span.attributes)
    return {
        "trace_id": format(ctx.trace_id, "032x") if ctx else None,
        "span_id": format(ctx.span_id, "016x") if ctx else None,
        "parent_span_id": format(parent.span_id, "016x") if parent and parent.span_id else None,
        "name": span.name,
        "start_time": _ns_to_iso(start),
        "end_time": _ns_to_iso(end),
        "duration_ms": duration_ms,
        "status": status,
        "attributes": attrs,
        "input": attrs.get("input.summary") or attrs.get("tool.args") or "",
        "output": attrs.get("output.summary") or attrs.get("tool.result_status") or "",
    }


if _OTEL:

    class InProcessSpanExporter(SpanExporter):
        def export(self, spans) -> SpanExportResult:
            for span in spans:
                record_span(_readable_to_dict(span))
            return SpanExportResult.SUCCESS

        def shutdown(self) -> None:
            return None


def setup_tracing() -> bool:
    """Configure a process-local TracerProvider. Safe to call more than once."""
    global _provider
    if not _OTEL:
        return False
    if _provider is not None:
        return True
    resource = Resource.create({"service.name": SERVICE_NAME, "service.version": "0.1.0"})
    provider = TracerProvider(resource=resource)
    # Simple processor so the UI poll sees finished spans immediately (demo-friendly).
    provider.add_span_processor(SimpleSpanProcessor(InProcessSpanExporter()))
    trace.set_tracer_provider(provider)
    _provider = provider
    return True


def get_tracer(name: str = SERVICE_NAME):
    if not _OTEL:
        return _NoopTracer()
    setup_tracing()
    return trace.get_tracer(name)


class _NoopSpan:
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def set_attribute(self, *a, **k):
        return None

    def set_status(self, *a, **k):
        return None

    def record_exception(self, *a, **k):
        return None

    def is_recording(self):
        return False


class _NoopTracer:
    def start_as_current_span(self, *a, **k):
        return _NoopSpan()


@contextmanager
def span(name: str, **attributes) -> Iterator[Any]:
    """Convenience wrapper that always yields a span-like object."""
    tracer = get_tracer()
    with tracer.start_as_current_span(name) as sp:
        for key, value in attributes.items():
            if value is not None:
                sp.set_attribute(key, _jsonable(value) if not isinstance(value, (bool, int, float, str)) else value)
        try:
            yield sp
        except Exception as e:
            if _OTEL and sp.is_recording():
                sp.record_exception(e)
                sp.set_status(Status(StatusCode.ERROR, str(e)[:200]))
            raise


def mark_ok(sp, summary: str = "") -> None:
    if sp is None:
        return
    if summary:
        sp.set_attribute("output.summary", _clip(summary))
    if _OTEL and sp.is_recording():
        sp.set_status(Status(StatusCode.OK))


def mark_error(sp, err: Any) -> None:
    if sp is None:
        return
    sp.set_attribute("output.summary", _clip(f"error: {err}"))
    if _OTEL and sp.is_recording():
        sp.record_exception(err if isinstance(err, BaseException) else RuntimeError(str(err)))
        sp.set_status(Status(StatusCode.ERROR, _clip(err, 120)))


def current_recording() -> bool:
    if not _OTEL:
        return False
    sp = trace.get_current_span()
    return bool(sp and sp.is_recording())


def neo4j_query_span(statement: str):
    """Optional child span for Relate HTTP Cypher when a parent span is active."""
    if not (NEO4J_SPANS and current_recording()):
        return _NoopSpan()
    head = " ".join((statement or "").split())[:80]
    return get_tracer().start_as_current_span(
        "neo4j.query",
        attributes={
            "db.system": "neo4j",
            "db.operation": "cypher",
            "input.summary": _clip(head, 120),
            "db.statement_preview": _clip(head, 120),
        },
    )


def _otlp_attr_value(v: dict) -> Any:
    for key in ("stringValue", "boolValue", "intValue", "doubleValue"):
        if key in v:
            return v[key]
    if "arrayValue" in v:
        return [_otlp_attr_value(x) for x in (v["arrayValue"].get("values") or [])]
    return str(v)


def ingest_otlp_json(payload: dict) -> int:
    """Parse a minimal OTLP/HTTP JSON traces body into the in-process store."""
    count = 0
    for rs in payload.get("resourceSpans") or []:
        for ss in rs.get("scopeSpans") or rs.get("instrumentationLibrarySpans") or []:
            for raw in ss.get("spans") or []:
                attrs = {}
                for a in raw.get("attributes") or []:
                    attrs[a.get("key")] = _otlp_attr_value(a.get("value") or {})
                start = int(raw.get("startTimeUnixNano") or 0) or None
                end = int(raw.get("endTimeUnixNano") or 0) or None
                duration_ms = round((end - start) / 1e6, 2) if start and end else None
                parent = raw.get("parentSpanId") or None
                if parent == "":
                    parent = None
                status_code = (raw.get("status") or {}).get("code", 0)
                status = {0: "UNSET", 1: "OK", 2: "ERROR"}.get(status_code, str(status_code))
                record_span({
                    "trace_id": raw.get("traceId"),
                    "span_id": raw.get("spanId"),
                    "parent_span_id": parent,
                    "name": raw.get("name") or "span",
                    "start_time": _ns_to_iso(start),
                    "end_time": _ns_to_iso(end),
                    "duration_ms": duration_ms,
                    "status": status,
                    "attributes": attrs,
                    "input": attrs.get("input.summary") or attrs.get("tool.args") or "",
                    "output": attrs.get("output.summary") or attrs.get("tool.result_status") or "",
                })
                count += 1
    return count


def build_trace_trees(limit: int = 300) -> List[Dict[str, Any]]:
    """Group flat spans into indented trees keyed by trace_id (newest first)."""
    spans = list_spans(limit)
    by_trace: Dict[str, List[Dict[str, Any]]] = {}
    for sp in spans:
        tid = sp.get("trace_id") or "unknown"
        by_trace.setdefault(tid, []).append(sp)

    trees = []
    for tid, items in by_trace.items():
        by_id = {s["span_id"]: {**s, "children": []} for s in items if s.get("span_id")}
        roots = []
        for s in by_id.values():
            parent = s.get("parent_span_id")
            if parent and parent in by_id:
                by_id[parent]["children"].append(s)
            else:
                roots.append(s)

        def sort_rec(node):
            node["children"].sort(key=lambda c: c.get("start_time") or "")
            for c in node["children"]:
                sort_rec(c)

        for r in roots:
            sort_rec(r)
        roots.sort(key=lambda c: c.get("start_time") or "", reverse=True)
        start_times = [s.get("start_time") for s in items if s.get("start_time")]
        trees.append({
            "trace_id": tid,
            "root_name": roots[0]["name"] if roots else (items[-1]["name"] if items else "trace"),
            "span_count": len(items),
            "started_at": min(start_times) if start_times else None,
            "roots": roots,
        })

    trees.sort(key=lambda t: t.get("started_at") or "", reverse=True)
    return trees


def create_app():
    if not _FASTAPI:
        raise RuntimeError("Install fastapi (and uvicorn) to serve the OTel dashboard API")
    setup_tracing()
    app = FastAPI(title="Cascade OTel", version="0.1.0")
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.get("/health")
    def health():
        return {"ok": True, "service": SERVICE_NAME, "spans": len(list_spans(10_000))}

    @app.get("/api/traces")
    def api_traces(limit: int = 300):
        limit = max(1, min(int(limit or 300), 1000))
        return {
            "generated_at": datetime.now(timezone.utc).isoformat(),
            "count": len(list_spans(limit)),
            "traces": build_trace_trees(limit),
        }

    @app.post("/api/traces/clear")
    def api_clear():
        clear_spans()
        return {"cleared": True}

    @app.post("/v1/traces")
    async def otlp_traces(request: Request):
        """Minimal OTLP/HTTP JSON receiver (no protobuf)."""
        ctype = (request.headers.get("content-type") or "").lower()
        if "protobuf" in ctype or "proto" in ctype:
            return Response(status_code=415, content=b"protobuf not supported; send application/json")
        try:
            payload = await request.json()
        except Exception:
            body = await request.body()
            payload = json.loads(body.decode() or "{}")
        n = ingest_otlp_json(payload if isinstance(payload, dict) else {})
        return Response(status_code=200, content=json.dumps({"partialSuccess": {}, "accepted": n}).encode(),
                        media_type="application/json")

    return app


def start_http_server(host: str = None, port: int = None) -> bool:
    """Serve the OTel FastAPI app in a daemon thread (called from workflow.py run)."""
    global _server_started
    if _server_started:
        return True
    if not available():
        print("otel: install opentelemetry-api opentelemetry-sdk fastapi uvicorn to enable dashboard", flush=True)
        return False
    host = host or HTTP_HOST
    port = port or HTTP_PORT
    setup_tracing()
    app = create_app()

    def _run():
        import uvicorn
        # Don't install signal handlers from a daemon thread — that can tear down the worker.
        config = uvicorn.Config(app, host=host, port=port, log_level="warning")
        server = uvicorn.Server(config)
        server.install_signal_handlers = lambda: None
        server.run()

    thread = threading.Thread(target=_run, name="cascade-otel-http", daemon=True)
    thread.start()
    # Give uvicorn a beat to bind before the worker loop prints readiness.
    time.sleep(0.5)
    _server_started = True
    print(f"otel: dashboard API on http://{host}:{port}  (GET /api/traces, POST /v1/traces)", flush=True)
    return True
