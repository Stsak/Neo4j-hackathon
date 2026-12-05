"""The LLM agent: reads the patient's graph map, decides what to look into, and writes the summary.

The model gets one patient (bound in code, never chosen by the model) and four tools. It decides
which conditions to traverse, whether external data is worth fetching, and when to finish.

This project uses the xAI Grok API. Values live in .env next to this file (gitignored):
  LLM_MODEL      grok-4
  LLM_BASE_URL   https://api.x.ai/v1
  LLM_API_KEY    your xAI key; edit .env locally, do not commit it
A variable already set in the environment wins over .env.
"""
import json
import os
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, timedelta

from relate_http import cypher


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
for one patient. You start with the patient's graph map: care team, discharge events and conditions.

Decide which conditions need attention and follow each with traverse_condition. The graph defines each \
condition's own path: the measure it is monitored by, the patient's history on that measure, and the \
providers who treat it. A condition with no treating provider on the care team is a care gap. Use \
fetch_external (claims, pharmacy fills) and lookup_public_health (a drug name) only when they help.

Then call finish. summary: tailored to this patient's condition types. For each condition lead with its \
measure and trend and the specialist context, then flag care gaps and what external data showed. \
outreach: a short message the care manager can send. Use only what the tools returned. Plain text."""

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
RETURN c.name AS condition, c.followup_days AS followup_days, m.name AS measure, m.unit AS unit, history,
       on_care_team AS treating_providers_on_care_team, size(on_care_team) = 0 AS care_gap,
       collect(other.name) AS treating_providers_not_on_care_team"""


def traverse_condition(patient_id, condition_code):
    return cypher(TRAVERSE, {"patient": patient_id, "code": condition_code}) or {"error": "no such condition for this patient"}


def fetch_external(patient_id, source):
    """Stand-in for payer and pharmacy APIs: a synthetic feed in data/external.json."""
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


TOOLS = {"traverse_condition": traverse_condition, "fetch_external": fetch_external,
         "lookup_public_health": lookup_public_health}


def tool(name, description, **properties):
    return {"type": "function", "function": {
        "name": name, "description": description,
        "parameters": {"type": "object", "required": list(properties), "properties": properties}}}


TOOL_SPECS = [
    tool("traverse_condition", "Follow one of the patient's conditions through the graph.",
         condition_code={"type": "string", "description": "A code from the patient's conditions list"}),
    tool("fetch_external", "Fetch outside data for this patient.",
         source={"type": "string", "enum": ["claims", "pharmacy_fills"]}),
    tool("lookup_public_health", "Look up public FDA recall records for a drug.",
         drug={"type": "string"}),
    tool("finish", "Finish with the tailored summary and an outreach draft.",
         summary={"type": "string"}, outreach={"type": "string"}),
]


def chat(messages):
    if not os.environ.get("LLM_MODEL"):
        raise RuntimeError("Set LLM_MODEL (and LLM_API_KEY, LLM_BASE_URL) to choose the model")
    headers = {"Content-Type": "application/json"}
    if os.environ.get("LLM_API_KEY"):
        headers["Authorization"] = "Bearer " + os.environ["LLM_API_KEY"]
    base = os.environ.get("LLM_BASE_URL", "https://api.openai.com/v1")
    body = json.dumps({"model": os.environ["LLM_MODEL"], "messages": messages, "tools": TOOL_SPECS}).encode()
    try:
        with urllib.request.urlopen(urllib.request.Request(f"{base}/chat/completions", body, headers), timeout=120) as res:
            return json.load(res)["choices"][0]["message"]
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"LLM API error {e.code}: {e.read().decode()[:300]}")


def run_agent(patient_id):
    """Returns {summary, outreach, steps}; steps lists the tools the model chose to call."""
    context = cypher(CONTEXT, {"id": patient_id})[0]
    messages = [{"role": "system", "content": SYSTEM},
                {"role": "user", "content": "Discharge notification received. Patient map:\n" + json.dumps(context)}]
    steps = []
    for _ in range(MAX_STEPS):
        message = chat(messages)
        messages.append(message)
        for call in message.get("tool_calls") or []:
            name, args = call["function"]["name"], json.loads(call["function"]["arguments"] or "{}")
            if name == "finish":
                return {"summary": args["summary"], "outreach": args["outreach"], "steps": steps}
            steps.append(f"{name}({', '.join(map(str, args.values()))})")
            try:
                result = TOOLS[name](patient_id, **args)  # patient_id is bound here, never taken from the model
            except Exception as e:  # a failed tool is information for the model, not a crash
                result = {"error": str(e)}
            messages.append({"role": "tool", "tool_call_id": call["id"], "content": json.dumps(result)})
        if not message.get("tool_calls"):
            messages.append({"role": "user", "content": "Call finish with your summary and outreach."})
    raise RuntimeError(f"The agent did not finish within {MAX_STEPS} steps")
