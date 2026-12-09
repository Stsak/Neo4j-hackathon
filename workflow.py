"""Alert trigger and the workflow that responds to it.

  python3 workflow.py fire pt03 ["reason"]   fire an alert on a managed patient
  python3 workflow.py run [--once]           handle open alerts + fill watches

An alert is an Alert node linked to its Patient: the simulated discharge notification. The worker
hands each open alert to the LLM agent (agent.py) and records what it produced on the alert.
Status goes OPEN → RUNNING → WATCHING (12h story / 30m demo fill watch) or FAILED.
While WATCHING, the worker re-calls fetch_external(pharmacy_fills) about every 20s so demo
updates (e.g. mark metformin filled) are written into the summary when the graph changes.
"""
import os
import sys
import uuid
from datetime import datetime, timedelta, timezone
from time import sleep

from agent import fill_fingerprint, fetch_external, run_agent, watch_fill_check
from relate_http import cypher
from telemetry import get_tracer, mark_error, mark_ok, start_http_server

try:
    sys.stdout.reconfigure(line_buffering=True)
except Exception:
    pass

MANAGER = "cm1"
# Product story is a 12h post-discharge fill watch; demo default is 30 minutes.
WATCH_HOURS = float(os.environ.get("WATCH_HOURS", "0.5"))
# Demo poll: re-check fills often so "mark filled" shows up without waiting hours.
WATCH_POLL_SECONDS = int(os.environ.get("WATCH_POLL_SECONDS", "20"))

FIRE = """
MATCH (:CareManager {id: $manager})-[:MANAGES]->(p:Patient {id: $patient})
CREATE (a:Alert {id: $id, reason: $reason, status: 'OPEN', created_at: $now})-[:FOR]->(p)
RETURN a.id AS id"""

# Claim OPEN and orphaned RUNNING (worker died mid-agent). One worker assumed.
OPEN_ALERTS = """
MATCH (a:Alert)-[:FOR]->(p:Patient)
WHERE a.status IN ['OPEN', 'RUNNING']
RETURN a.id AS id, p.id AS patient, a.status AS status ORDER BY a.created_at"""

RUNNING = """
MATCH (a:Alert {id: $id})
SET a.status = 'RUNNING', a.phase = 'map', a.steps = [], a.error = null, a.force_check = false"""

# After first triage, enter fill watch: keep re-checking pharmacy fills on the graph.
WATCHING = """
MATCH (a:Alert {id: $id})
SET a.status = 'WATCHING', a.phase = 'watch', a.summary = $summary, a.outreach = $outreach,
    a.steps = $steps, a.care_gaps = $care_gaps, a.handled_at = $now,
    a.watch_until = $watch_until, a.fill_fingerprint = $fill_fingerprint,
    a.last_fill_check = $now, a.force_check = false"""

DUE_WATCHES = """
MATCH (a:Alert {status: 'WATCHING'})-[:FOR]->(p:Patient)
WHERE a.watch_until > $now AND (
  coalesce(a.force_check, false) = true
  OR a.last_fill_check IS NULL
  OR a.last_fill_check <= $due
)
RETURN a.id AS id, p.id AS patient, a.fill_fingerprint AS fill_fingerprint,
       a.summary AS summary, a.steps AS steps, a.outreach AS outreach,
       a.watch_note AS watch_note
ORDER BY a.created_at"""

EXPIRE_WATCHES = """
MATCH (a:Alert {status: 'WATCHING'})
WHERE a.watch_until <= $now
SET a.status = 'TRIAGED', a.phase = 'outreach', a.watch_note = 'Fill watch window closed'
RETURN a.id AS id"""

APPLY_WATCH = """
MATCH (a:Alert {id: $id})
SET a.summary = $summary, a.steps = $steps, a.fill_fingerprint = $fill_fingerprint,
    a.last_fill_check = $now, a.force_check = false, a.phase = 'watch',
    a.watch_note = $watch_note"""

FAILED = "MATCH (a:Alert {id: $id}) SET a.status = 'FAILED', a.error = $error, a.handled_at = $now"


def now():
    return datetime.now(timezone.utc).isoformat()


def fire(patient, reason):
    rows = cypher(FIRE, {"manager": MANAGER, "patient": patient, "id": str(uuid.uuid4()),
                         "reason": reason, "now": now()})
    if not rows:
        sys.exit(f"{patient} is not on {MANAGER}'s panel; no alert fired")
    print(f"Alert {rows[0]['id']} fired on {patient}")


def handle_open_alerts():
    tracer = get_tracer()
    for alert in cypher(OPEN_ALERTS):
        if alert.get("status") == "RUNNING":
            print(f"{alert['patient']}: reclaiming stuck RUNNING…", flush=True)
        else:
            print(f"{alert['patient']}: RUNNING…", flush=True)
        cypher(RUNNING, {"id": alert["id"]})
        with tracer.start_as_current_span("workflow.alert") as wsp:
            wsp.set_attribute("patient.id", alert["patient"])
            wsp.set_attribute("alert.id", alert["id"])
            wsp.set_attribute("input.summary", f"handle OPEN→RUNNING for {alert['patient']}")
            try:
                result = run_agent(alert["patient"], alert_id=alert["id"])
            except Exception as e:
                cypher(FAILED, {"id": alert["id"], "error": str(e)[:500], "now": now()})
                mark_error(wsp, e)
                print(f"{alert['patient']}: FAILED: {e}", flush=True)
                continue
            # Seed fill fingerprint from the graph after the first pharmacy pull (or seed now).
            fills = fetch_external(alert["patient"], "pharmacy_fills")
            fp = fill_fingerprint(fills)
            until = (datetime.now(timezone.utc) + timedelta(hours=WATCH_HOURS)).isoformat()
            cypher(WATCHING, {
                "id": alert["id"], "now": now(), "watch_until": until, "fill_fingerprint": fp,
                "summary": result["summary"], "outreach": result["outreach"],
                "steps": result["steps"], "care_gaps": result.get("care_gaps") or [],
            })
            gaps = result.get("care_gaps") or []
            wsp.set_attribute("output.summary", f"WATCHING · gaps={gaps}")
            mark_ok(wsp)
            print(f"{alert['patient']}: WATCHING {WATCH_HOURS}h fills={fp} steps={result['steps']} care_gaps={gaps}",
                  flush=True)
            print(result["summary"], flush=True)
            print(flush=True)


def handle_fill_watches():
    stamp = datetime.now(timezone.utc)
    due = (stamp - timedelta(seconds=WATCH_POLL_SECONDS)).isoformat()
    for row in cypher(EXPIRE_WATCHES, {"now": stamp.isoformat()}):
        print(f"alert {row['id']}: watch window closed → TRIAGED", flush=True)
    tracer = get_tracer()
    for watch in cypher(DUE_WATCHES, {"now": stamp.isoformat(), "due": due}):
        print(f"{watch['patient']}: fill watch check…", flush=True)
        with tracer.start_as_current_span("workflow.fill_watch") as wsp:
            wsp.set_attribute("patient.id", watch["patient"])
            wsp.set_attribute("alert.id", watch["id"])
            wsp.set_attribute("input.summary", "scheduled fill re-check")
            try:
                result = watch_fill_check(
                    watch["patient"], watch["id"], watch.get("fill_fingerprint"),
                    watch.get("summary"), watch.get("steps"),
                )
            except Exception as e:
                mark_error(wsp, e)
                print(f"{watch['patient']}: watch check FAILED: {e}", flush=True)
                continue
            if result["changed"]:
                note = "Fill status changed — summary updated"
                log_note = note
            else:
                # Keep a prior change banner visible for the demo; don't clobber it on quiet polls.
                prev = watch.get("watch_note") or ""
                note = prev if "changed" in prev.lower() else "No fill change"
                log_note = "No fill change"
            cypher(APPLY_WATCH, {
                "id": watch["id"], "now": now(), "summary": result["summary"], "steps": result["steps"],
                "fill_fingerprint": result["fill_fingerprint"], "watch_note": note,
            })
            wsp.set_attribute("output.summary", log_note)
            mark_ok(wsp)
            print(f"{watch['patient']}: {log_note} · {result['note']}", flush=True)


if __name__ == "__main__":
    args = sys.argv[1:]
    if args[:1] == ["fire"] and len(args) in (2, 3):
        fire(args[1], args[2] if len(args) == 3 else "Simulated discharge notification")
    elif args[:1] == ["run"]:
        start_http_server()
        while True:
            try:
                handle_open_alerts()
                handle_fill_watches()
            except Exception as e:
                # Keep the loop alive across Relate blips / unexpected tool errors.
                print(f"worker loop error: {e}", flush=True)
            if "--once" in args:
                break
            sleep(2)
    else:
        sys.exit(__doc__)
