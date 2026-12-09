"""One helper for talking to Relate's HTTP Query API, shared by ingest.py and workflow.py.

Needs RELATE_AUTH=user:password and `relate serve --http 7474 --database ./care.rl` running.
"""
import json
import os
import urllib.error
import urllib.request
from base64 import b64encode

URL = "http://127.0.0.1:7474/db/neo4j/query/v2"
AUTH = "Basic " + b64encode(os.environ["RELATE_AUTH"].encode()).decode()


def cypher(statement, parameters=None):
    """Run one statement and return its rows as a list of dicts.

    When an agent/workflow span is active, emits an optional child `neo4j.query` span.
    """
    try:
        from telemetry import mark_error, mark_ok, neo4j_query_span
    except ImportError:  # pragma: no cover
        neo4j_query_span = None

    def _run():
        body = json.dumps({"statement": statement, "parameters": parameters or {}}).encode()
        headers = {"Content-Type": "application/json", "Authorization": AUTH}
        try:
            with urllib.request.urlopen(urllib.request.Request(URL, body, headers)) as res:
                data = json.load(res)["data"]
        except urllib.error.HTTPError as e:
            raise SystemExit(f"Relate rejected the statement: {e.read().decode()}")
        return [dict(zip(data["fields"], row)) for row in data["values"]]

    if neo4j_query_span is None:
        return _run()

    with neo4j_query_span(statement) as sp:
        try:
            rows = _run()
            mark_ok(sp, f"{len(rows)} row(s)")
            return rows
        except Exception as e:
            mark_error(sp, e)
            raise
