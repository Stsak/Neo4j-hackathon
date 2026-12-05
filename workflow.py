"""Alert trigger and the workflow that responds to it.

  python3 workflow.py fire pt03 ["reason"]   fire an alert on a managed patient
  python3 workflow.py run [--once]           handle open alerts (loops until Ctrl-C)

An alert is an Alert node linked to its Patient: the simulated discharge notification. The worker
hands each open alert to the LLM agent (agent.py) and records what it produced on the alert.
Status goes OPEN, RUNNING, then TRIAGED (or FAILED with the error). The UI's "Try me" and
"Simulate notification" buttons create the same node, so a person, a script or the UI can start it.
"""
import sys
import uuid
from datetime import datetime, timezone
from time import sleep

from agent import run_agent
from relate_http import cypher

# So the demo terminal shows each alert as it finishes (Python 3.7+).
try:
    sys.stdout.reconfigure(line_buffering=True)
except Exception:
    pass

MANAGER = "cm1"

# Only patients on the manager's panel can be alerted; no match means no alert.
FIRE = """
MATCH (:CareManager {id: $manager})-[:MANAGES]->(p:Patient {id: $patient})
CREATE (a:Alert {id: $id, reason: $reason, status: 'OPEN', created_at: $now})-[:FOR]->(p)
RETURN a.id AS id"""

OPEN_ALERTS = """
MATCH (a:Alert {status: 'OPEN'})-[:FOR]->(p:Patient)
RETURN a.id AS id, p.id AS patient ORDER BY a.created_at"""

RUNNING = "MATCH (a:Alert {id: $id}) SET a.status = 'RUNNING'"

TRIAGED = """
MATCH (a:Alert {id: $id})
SET a.status = 'TRIAGED', a.summary = $summary, a.outreach = $outreach, a.steps = $steps,
    a.care_gaps = $care_gaps, a.handled_at = $now"""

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
    for alert in cypher(OPEN_ALERTS):
        print(f"{alert['patient']}: RUNNING…", flush=True)
        cypher(RUNNING, {"id": alert["id"]})
        try:
            result = run_agent(alert["patient"], alert_id=alert["id"])
        except Exception as e:  # the worker must survive a failed run and show why on the alert
            cypher(FAILED, {"id": alert["id"], "error": str(e)[:500], "now": now()})
            print(f"{alert['patient']}: FAILED: {e}", flush=True)
            continue
        cypher(TRIAGED, {"id": alert["id"], "now": now(), **result})
        gaps = result.get("care_gaps") or []
        print(f"{alert['patient']}: TRIAGED steps={result['steps']} care_gaps={gaps}", flush=True)
        print(result["summary"], flush=True)
        print(flush=True)


if __name__ == "__main__":
    args = sys.argv[1:]
    if args[:1] == ["fire"] and len(args) in (2, 3):
        fire(args[1], args[2] if len(args) == 3 else "Simulated discharge notification")
    elif args[:1] == ["run"]:
        while True:
            handle_open_alerts()
            if "--once" in args:
                break
            sleep(2)
    else:
        sys.exit(__doc__)
