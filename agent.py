"""The LLM agent: reads the patient's graph map, decides what to look into, and writes findings back.

The model gets one patient (bound in code, never chosen by the model) and four tools. It decides
which conditions to traverse, whether external data is worth fetching, and when to finish.

When traverse_condition finds a care gap (no treating provider on the care team), the agent writes
that gap into the graph: (Patient)-[:HAS_CARE_GAP]->(Condition) and, if an alert is in play,
(Alert)-[:FLAGGED_GAP]->(Condition). The graph then shows what the agent found, not only prose.

This project uses the xAI Grok API. Values live in .env next to this file (gitignored):
  LLM_MODEL      e.g. grok-4.7
  LLM_BASE_URL   https://api.x.ai/v1
  LLM_API_KEY    your xAI key; edit .env locally, do not commit it
A variable already set in the environment wins over .env.
"""
import json
import os
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta, timezone

from relate_http import cypher
from telemetry import (
    get_tracer,
    mark_error,
    mark_ok,
    summarize_llm_message,
    summarize_messages,
)


def _load_dotenv():
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".env")
    if not os.path.isfile(path):
        return
    with open(path) as env_file:
        for line in env_file:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            key, value = key.strip(), value.strip().strip('"').strip("'")
            if key and key not in os.environ:
                os.environ[key] = value


_load_dotenv()

MAX_STEPS = 8

SYSTEM = """You are a care-coordination agent helping a care manager. A discharge notification just arrived \
for one patient. Your job is to save them chart-chase time: read the Relate graph, pull only the signals \
that matter, write care gaps back, and leave them ready to coordinate care.

You start with the patient's graph map: care team, discharge events and conditions.

Decide which conditions need attention and follow each with traverse_condition. The graph defines each \
condition's own path: the measure it is monitored by, the patient's history on that measure, and the \
providers who treat it. A condition with no treating provider on the care team is a care gap (a missing \
TREATS edge); when you traverse one, it is written back onto the graph for the care manager to see. Use \
fetch_external (claims, pharmacy fills) and lookup_public_health (a drug name) only when they help.

Then call finish. summary: start with what the care manager should do next (who to schedule, what to \
confirm), then the graph evidence (measure trends, missing TREATS edges / care gaps), then only the \
external signals that change the plan. outreach: a short message the care manager can send. Use only \
what the tools returned. Plain text."""

# The map for one patient. The sensitivity filter lives in the graph: tagged conditions never leave it.
CONTEXT = """
MATCH (p:Patient {id: $id})
OPTIONAL MATCH (p)-[c:CARED_BY]->(pr:Provider)
WITH p, collect({id: pr.id, name: pr.name, specialty: pr.specialty, role: c.role}) AS team
OPTIONAL MATCH (p)-[:HAD_DISCHARGE]->(d:DischargeEvent)
WITH p, team, collect(d {.id, .hospital, .discharged_at, .followup_date}) AS discharges
OPTIONAL MATCH (p)-[:HAS_CONDITION]->(c:Condition) WHERE NOT coalesce(c.sensitive, false)
RETURN p.id AS id, p.name AS name, team, discharges, collect(c {.code, .name, .followup_days}) AS conditions"""

# One condition's branch: its measure and the patient's history, and who treats it.
# care_gap / missing_treats_edge is the Relate thesis: HAS_CONDITION without a care-team TREATS path.
TRAVERSE = """
MATCH (p:Patient {id: $patient})-[:HAS_CONDITION]->(c:Condition {code: $code})
WHERE NOT coalesce(c.sensitive, false)
OPTIONAL MATCH (c)-[:MONITORED_BY]->(m:Measure)
OPTIONAL MATCH (p)-[r:MEASURED]->(m)
WITH c, m, r ORDER BY r.date
WITH c, m, collect(r {.value, .date}) AS history
OPTIONAL MATCH (:Patient {id: $patient})-[:CARED_BY]->(on:Provider)-[:TREATS]->(c)
WITH c, m, history, collect(on.name) AS on_care_team
OPTIONAL MATCH (other:Provider)-[:TREATS]->(c) WHERE NOT other.name IN on_care_team
WITH c, m, history, on_care_team, collect(other.name) AS off_team, size(on_care_team) = 0 AS gap
RETURN c.code AS code, c.name AS condition, c.followup_days AS followup_days,
       m.name AS measure, m.unit AS unit, history,
       on_care_team AS treating_providers_on_care_team,
       gap AS care_gap, gap AS missing_treats_edge,
       CASE WHEN gap THEN 'No care-team provider has a TREATS edge to this condition'
            ELSE null END AS graph_gap_reason,
       off_team AS treating_providers_not_on_care_team"""

# Clear prior agent-written gaps for this patient, then write the ones found this run.
CLEAR_GAPS = """
MATCH (p:Patient {id: $patient})-[g:HAS_CARE_GAP]->(:Condition)
DELETE g"""

WRITE_GAP = """
MATCH (p:Patient {id: $patient})-[:HAS_CONDITION]->(c:Condition {code: $code})
WHERE NOT coalesce(c.sensitive, false)
MERGE (p)-[g:HAS_CARE_GAP]->(c)
SET g.detected_at = $now, g.alert_id = $alert
RETURN c.code AS code, c.name AS name"""

FLAG_ALERT = """
MATCH (a:Alert {id: $alert}), (c:Condition {code: $code})
WHERE NOT coalesce(c.sensitive, false)
MERGE (a)-[:FLAGGED_GAP]->(c)
RETURN c.code AS code"""

# Live demo progress: the UI polls these while status is RUNNING / WATCHING.
PROGRESS = """
MATCH (a:Alert {id: $id})
SET a.steps = $steps, a.phase = $phase"""

READ_FILLS = """
MATCH (:Patient {id: $id})-[:HAS_FILL]->(f:Fill)
RETURN f.id AS id, f.drug AS drug, f.status AS status, f.filled_at AS filled_at,
       f.days_ago AS days_ago, f.days_supply AS days_supply
ORDER BY f.drug"""

UPSERT_FILL = """
MATCH (p:Patient {id: $patient})
MERGE (f:Fill {id: $id})
SET f.drug = $drug, f.status = $status, f.filled_at = $filled_at,
    f.days_ago = $days_ago, f.days_supply = $days_supply, f.updated_at = $now
MERGE (p)-[:HAS_FILL]->(f)
RETURN f.drug AS drug, f.status AS status, f.filled_at AS filled_at"""


def traverse_condition(patient_id, condition_code):
    rows = cypher(TRAVERSE, {"patient": patient_id, "code": condition_code})
    return rows[0] if rows else {"error": "no such condition for this patient"}


def _fill_status(days_ago, days_supply):
    if days_ago is None:
        return "unknown"
    supply = int(days_supply or 30)
    return "overdue" if int(days_ago) > supply else "filled"


def upsert_fill(patient_id, drug, status, days_ago=0, days_supply=30, filled_at=None):
    """Write a pharmacy fill onto the Relate graph for the persistent watch to read."""
    now = datetime.now(timezone.utc).isoformat()
    fill_id = f"{patient_id}:{drug.strip().lower()}"
    return cypher(UPSERT_FILL, {
        "patient": patient_id, "id": fill_id, "drug": drug, "status": status,
        "days_ago": days_ago, "days_supply": days_supply,
        "filled_at": filled_at or (date.today().isoformat() if status == "filled" else None),
        "now": now,
    })


def seed_fills_from_json(patient_id):
    """First touch: copy synthetic pharmacy_fills into Fill nodes on the patient."""
    with open("data/external.json") as f:
        records = json.load(f).get(patient_id, {}).get("pharmacy_fills", [])
    for r in records:
        days_ago = int(r["days_ago"])
        days_supply = int(r.get("days_supply") or 30)
        status = _fill_status(days_ago, days_supply)
        filled_at = (date.today() - timedelta(days=days_ago)).isoformat() if status == "filled" else None
        upsert_fill(patient_id, r["drug"], status, days_ago=days_ago,
                    days_supply=days_supply, filled_at=filled_at)


def read_fills(patient_id):
    rows = cypher(READ_FILLS, {"id": patient_id})
    if not rows:
        seed_fills_from_json(patient_id)
        rows = cypher(READ_FILLS, {"id": patient_id})
    out = []
    for r in rows:
        item = {
            "drug": r["drug"], "status": r["status"], "days_supply": r.get("days_supply"),
            "days_ago": r.get("days_ago"),
            "date": r.get("filled_at") or (
                (date.today() - timedelta(days=int(r["days_ago"]))).isoformat()
                if r.get("days_ago") is not None else None),
        }
        out.append(item)
    return out


def fill_fingerprint(fills):
    key = sorted((f.get("drug"), f.get("status"), f.get("date")) for f in fills)
    return json.dumps(key, separators=(",", ":"))


def fetch_external(patient_id, source):
    """Claims stay file-backed; pharmacy fills live on the Relate graph (seeded from JSON)."""
    if source == "pharmacy_fills":
        return read_fills(patient_id)
    with open("data/external.json") as f:
        records = json.load(f).get(patient_id, {}).get(source, [])
    return [{**r, "date": (date.today() - timedelta(days=r["days_ago"])).isoformat()} for r in records]


def lookup_public_health(patient_id, drug):
    """Live openFDA drug recall lookup. Only the drug name leaves the machine, never patient data."""
    name = drug.replace('"', "")
    query = urllib.parse.urlencode({"search": f'product_description:"{name}"', "limit": 3})
    try:
        with urllib.request.urlopen(f"https://api.fda.gov/drug/enforcement.json?{query}", timeout=15) as res:
            results = json.load(res)["results"]
    except urllib.error.HTTPError as e:
        if e.code == 404:  # openFDA answers 404 when nothing matches
            return {"recalls": [], "note": f"no FDA recalls found for {drug}"}
        raise
    return [{"recalled": r["recall_initiation_date"], "reason": r["reason_for_recall"][:200],
             "product": r["product_description"][:100]} for r in results]


def write_one_gap(patient_id, code, alert_id=None):
    """Write one HAS_CARE_GAP (and FLAGGED_GAP) as soon as traverse finds a missing TREATS edge."""
    now = datetime.now(timezone.utc).isoformat()
    rows = cypher(WRITE_GAP, {"patient": patient_id, "code": code, "now": now, "alert": alert_id})
    if alert_id:
        cypher(FLAG_ALERT, {"alert": alert_id, "code": code})
    return rows[0] if rows else None


def write_care_gaps(patient_id, codes, alert_id=None):
    """Re-persist gaps at finish so the final set matches what this run found."""
    cypher(CLEAR_GAPS, {"patient": patient_id})
    written = []
    for code in codes:
        row = write_one_gap(patient_id, code, alert_id)
        if row:
            written.append(row)
    return written


def progress(alert_id, steps, phase):
    """Stream tool steps and workflow phase onto the Alert for the live UI."""
    if not alert_id:
        return
    cypher(PROGRESS, {"id": alert_id, "steps": steps, "phase": phase})


TOOLS = {"traverse_condition": traverse_condition, "fetch_external": fetch_external,
         "lookup_public_health": lookup_public_health}


def tool(name, description, **properties):
    return {"type": "function", "function": {
        "name": name, "description": description,
        "parameters": {"type": "object", "required": list(properties), "properties": properties}}}


TOOL_SPECS = [
    tool("traverse_condition",
         "Traverse one condition on the Relate graph: MONITORED_BY measure + MEASURED history, "
         "and whether any care-team provider TREATS it. A missing TREATS edge is a care gap "
         "and is written back as HAS_CARE_GAP.",
         condition_code={"type": "string", "description": "A code from the patient's conditions list"}),
    tool("fetch_external",
         "Fetch outside claims, or pharmacy fills from the Relate Fill graph (re-check during the fill watch).",
         source={"type": "string", "enum": ["claims", "pharmacy_fills"]}),
    tool("lookup_public_health",
         "Look up public FDA recall records for a drug named in fills or the plan.",
         drug={"type": "string"}),
    tool("finish",
         "Finish with a coordination-first summary (next actions, then graph evidence) and an outreach draft.",
         summary={"type": "string"}, outreach={"type": "string"}),
]


def chat(messages):
    if not os.environ.get("LLM_MODEL"):
        raise RuntimeError("Set LLM_MODEL (and LLM_API_KEY, LLM_BASE_URL) to choose the model")
    model = os.environ["LLM_MODEL"]
    headers = {"Content-Type": "application/json"}
    if os.environ.get("LLM_API_KEY"):
        headers["Authorization"] = "Bearer " + os.environ["LLM_API_KEY"]
    base = os.environ.get("LLM_BASE_URL", "https://api.openai.com/v1")
    body = json.dumps({"model": model, "messages": messages, "tools": TOOL_SPECS}).encode()
    tracer = get_tracer()
    with tracer.start_as_current_span("llm.chat") as sp:
        sp.set_attribute("llm.model", model)
        sp.set_attribute("input.summary", summarize_messages(messages))
        try:
            with urllib.request.urlopen(
                urllib.request.Request(f"{base}/chat/completions", body, headers), timeout=120
            ) as res:
                message = json.load(res)["choices"][0]["message"]
            sp.set_attribute("output.summary", summarize_llm_message(message))
            mark_ok(sp)
            return message
        except urllib.error.HTTPError as e:
            err = RuntimeError(f"LLM API error {e.code}: {e.read().decode()[:300]}")
            mark_error(sp, err)
            raise err
        except Exception as e:
            mark_error(sp, e)
            raise


def _tool_result_status(result):
    if isinstance(result, dict) and result.get("error"):
        return f"error: {result['error']}"
    if isinstance(result, list):
        return f"ok · {len(result)} item(s)"
    if isinstance(result, dict):
        if "care_gap" in result:
            return f"ok · care_gap={result.get('care_gap')}"
        return f"ok · keys={','.join(list(result)[:6])}"
    return "ok"


def run_agent(patient_id, alert_id=None):
    """Returns {summary, outreach, steps, care_gaps}. Streams phase/steps onto the Alert while running.

    Each think-act iteration opens its own agent.turn span (parent is workflow.alert from the
    worker). That turn's llm.chat + tool.* spans nest as children.
    """
    tracer = get_tracer()
    # Setup stays under the parent workflow.alert span — not inside a turn.
    cypher(CLEAR_GAPS, {"patient": patient_id})
    progress(alert_id, [], "map")
    context = cypher(CONTEXT, {"id": patient_id})[0]
    messages = [{"role": "system", "content": SYSTEM},
                {"role": "user", "content": "Discharge notification received. Patient map:\n" + json.dumps(context)}]
    steps = []
    gap_codes = []
    for turn_index in range(1, MAX_STEPS + 1):
        with tracer.start_as_current_span("agent.turn") as turn_span:
            turn_span.set_attribute("patient.id", patient_id)
            if alert_id:
                turn_span.set_attribute("alert.id", alert_id)
            turn_span.set_attribute("agent.turn_index", turn_index)
            turn_span.set_attribute("input.summary", f"turn {turn_index} · discharge alert for {patient_id}")
            try:
                message = chat(messages)
                messages.append(message)
                tool_names = []
                for call in message.get("tool_calls") or []:
                    name, args = call["function"]["name"], json.loads(call["function"]["arguments"] or "{}")
                    arg_summary = ", ".join(f"{k}={v}" for k, v in args.items())
                    tool_names.append(name)
                    if name == "finish":
                        with tracer.start_as_current_span("tool.finish") as tsp:
                            tsp.set_attribute("tool.name", "finish")
                            tsp.set_attribute("tool.args", arg_summary[:300])
                            tsp.set_attribute("input.summary", arg_summary[:160])
                            progress(alert_id, steps, "write")
                            care_gaps = write_care_gaps(patient_id, gap_codes, alert_id)
                            progress(alert_id, steps, "outreach")
                            out = {"summary": args["summary"], "outreach": args["outreach"],
                                   "steps": steps, "care_gaps": [g["code"] for g in care_gaps]}
                            tsp.set_attribute("tool.result_status", "ok")
                            tsp.set_attribute("output.summary", (args.get("summary") or "")[:160])
                            mark_ok(tsp)
                        turn_span.set_attribute(
                            "output.summary",
                            f"finished · gaps={out['care_gaps']}",
                        )
                        mark_ok(turn_span)
                        return out
                    steps.append(f"{name}({', '.join(map(str, args.values()))})")
                    if name == "traverse_condition":
                        phase = "traverse"
                    elif name in ("fetch_external", "lookup_public_health"):
                        phase = "signals"
                    else:
                        phase = "traverse"
                    progress(alert_id, steps, phase)
                    with tracer.start_as_current_span(f"tool.{name}") as tsp:
                        tsp.set_attribute("tool.name", name)
                        tsp.set_attribute("tool.args", arg_summary[:300])
                        tsp.set_attribute("input.summary", arg_summary[:160])
                        try:
                            # patient_id is bound here, never taken from the model
                            result = TOOLS[name](patient_id, **args)
                            status = _tool_result_status(result)
                            tsp.set_attribute("tool.result_status", status)
                            tsp.set_attribute("output.summary", status)
                            mark_ok(tsp)
                        except Exception as e:  # a failed tool is information for the model, not a crash
                            result = {"error": str(e)}
                            tsp.set_attribute("tool.result_status", f"error: {e}")
                            mark_error(tsp, e)
                    if name == "traverse_condition" and isinstance(result, dict) and result.get("care_gap") and result.get("code"):
                        if result["code"] not in gap_codes:
                            gap_codes.append(result["code"])
                            write_one_gap(patient_id, result["code"], alert_id)
                            progress(alert_id, steps, "write")
                    messages.append({"role": "tool", "tool_call_id": call["id"], "content": json.dumps(result)})
                if not message.get("tool_calls"):
                    messages.append({"role": "user", "content": "Call finish with your summary and outreach."})
                    turn_span.set_attribute("output.summary", "no tool calls · nudged finish")
                else:
                    turn_span.set_attribute(
                        "output.summary",
                        f"tools[{', '.join(tool_names)}]",
                    )
                mark_ok(turn_span)
            except Exception as e:
                mark_error(turn_span, e)
                raise
    raise RuntimeError(f"The agent did not finish within {MAX_STEPS} steps")


def summarize_fills(fills):
    if not fills:
        return "No pharmacy fill rows on the graph."
    parts = []
    for f in fills:
        if f.get("status") == "filled":
            parts.append(f"{f['drug']}: filled ({f.get('date') or 'recent'})")
        elif f.get("status") == "overdue":
            parts.append(f"{f['drug']}: overdue (last known {f.get('days_ago')} days ago)")
        else:
            parts.append(f"{f['drug']}: {f.get('status')}")
    return "; ".join(parts)


def watch_fill_check(patient_id, alert_id, prior_fingerprint, prior_summary, prior_steps):
    """Re-call pharmacy_fills inside the fill watch; write changes into the Alert summary."""
    tracer = get_tracer()
    with tracer.start_as_current_span("watch.fill_check") as root:
        root.set_attribute("patient.id", patient_id)
        if alert_id:
            root.set_attribute("alert.id", alert_id)
        root.set_attribute("input.summary", "re-check pharmacy_fills")
        watch_label = "fetch_external(pharmacy_fills)@watch"
        # Keep a single watch marker in the trace — every poll used to append and flood the UI.
        steps = [s for s in (prior_steps or []) if not str(s).startswith(watch_label)]
        steps.append(watch_label)
        progress(alert_id, steps, "watch")
        with tracer.start_as_current_span("tool.fetch_external") as tsp:
            tsp.set_attribute("tool.name", "fetch_external")
            tsp.set_attribute("tool.args", "source=pharmacy_fills")
            tsp.set_attribute("input.summary", "source=pharmacy_fills @watch")
            try:
                fills = fetch_external(patient_id, "pharmacy_fills")
                status = _tool_result_status(fills)
                tsp.set_attribute("tool.result_status", status)
                tsp.set_attribute("output.summary", status)
                mark_ok(tsp)
            except Exception as e:
                mark_error(tsp, e)
                mark_error(root, e)
                raise
        fp = fill_fingerprint(fills)
        changed = fp != (prior_fingerprint or "")
        note = summarize_fills(fills)
        summary = prior_summary or ""
        if changed:
            stamp = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
            block = f"\n\nFill watch update ({stamp}):\n{note}"
            if "Fill watch update" in summary:
                # Replace the latest watch block for a clean demo surface.
                head = summary.split("\n\nFill watch update", 1)[0]
                summary = head + block
            else:
                summary = summary + block
        root.set_attribute("output.summary", ("changed · " if changed else "quiet · ") + note)
        mark_ok(root)
        return {
            "changed": changed,
            "fills": fills,
            "fill_fingerprint": fp,
            "summary": summary,
            "steps": steps,
            "note": note,
        }
