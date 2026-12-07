"""Load the synthetic care-panel CSVs into Relate through its HTTP Query API.

Needs a writable `relate serve` (see relate_http.py). MERGE makes re-running safe, and
re-running refreshes the relative dates, so run it again before a demo.
"""
import csv
from datetime import date, timedelta

from relate_http import cypher


def iso(days_from_today):
    return (date.today() + timedelta(days=days_from_today)).isoformat()


def load(file, *statements, prep=None):
    """Read data/<file>, then run each statement over the same rows as $rows."""
    with open(f"data/{file}") as f:
        rows = list(csv.DictReader(f))
    for row in rows:
        row.update({k: None for k, v in row.items() if v == ""})  # empty cell -> no property
        if prep:
            prep(row)
    for statement in statements:
        cypher(statement, {"rows": rows})


def discharge_dates(row):
    """discharges.csv stores relative days so the demo can be refreshed by re-running."""
    ago = int(row["days_ago"])
    row["discharged_at"] = iso(-ago)
    row["followup_date"] = iso(-ago + int(row["followup_days"])) if row["followup_days"] else None


def condition_fields(row):
    row["followup_days"] = int(row["followup_days"])
    row["sensitive"] = True if row["sensitive"] == "true" else None  # only sensitive nodes carry the tag


def result_fields(row):
    row["value"] = float(row["value"])
    row["date"] = iso(-int(row["days_ago"]))


cypher("CREATE CONSTRAINT patient_id IF NOT EXISTS FOR (p:Patient) REQUIRE p.id IS UNIQUE")
cypher("CREATE CONSTRAINT provider_id IF NOT EXISTS FOR (p:Provider) REQUIRE p.id IS UNIQUE")
cypher("CREATE CONSTRAINT condition_code IF NOT EXISTS FOR (c:Condition) REQUIRE c.code IS UNIQUE")

load("patients.csv", """
    UNWIND $rows AS r
    MERGE (p:Patient {id: r.id}) SET p.name = r.name, p.dob = r.dob
    MERGE (m:CareManager {id: r.manager_id})
    MERGE (m)-[:MANAGES]->(p)""")

load("providers.csv", """
    UNWIND $rows AS r
    MERGE (p:Provider {id: r.id}) SET p.name = r.name, p.specialty = r.specialty""")

load("care_links.csv", """
    UNWIND $rows AS r
    MATCH (p:Patient {id: r.patient_id}), (pr:Provider {id: r.provider_id})
    MERGE (p)-[:CARED_BY {role: r.role}]->(pr)""")

load("discharges.csv", """
    UNWIND $rows AS r
    MATCH (p:Patient {id: r.patient_id})
    MERGE (d:DischargeEvent {id: r.id})
      SET d.hospital = r.hospital, d.discharged_at = r.discharged_at, d.followup_date = r.followup_date
    MERGE (p)-[:HAD_DISCHARGE]->(d)""", prep=discharge_dates)

# The condition map: what each condition is monitored by and which provider treats it.
# A care gap is a condition whose TREATS edge does not reach the patient's care team.
load("conditions.csv", """
    UNWIND $rows AS r
    MERGE (c:Condition {code: r.code})
      SET c.name = r.name, c.followup_days = r.followup_days, c.sensitive = r.sensitive""", """
    UNWIND $rows AS r
    WITH r WHERE r.measure IS NOT NULL
    MATCH (c:Condition {code: r.code})
    MERGE (m:Measure {name: r.measure}) SET m.unit = r.unit
    MERGE (c)-[:MONITORED_BY]->(m)""", """
    UNWIND $rows AS r
    WITH r WHERE r.treated_by IS NOT NULL
    MATCH (c:Condition {code: r.code}), (pr:Provider {id: r.treated_by})
    MERGE (pr)-[:TREATS]->(c)""", prep=condition_fields)

load("patient_conditions.csv", """
    UNWIND $rows AS r
    MATCH (p:Patient {id: r.patient_id}), (c:Condition {code: r.condition_code})
    MERGE (p)-[:HAS_CONDITION]->(c)""")

load("results.csv", """
    UNWIND $rows AS r
    MATCH (p:Patient {id: r.patient_id}), (m:Measure {name: r.measure})
    MERGE (p)-[x:MEASURED {id: r.id}]->(m) SET x.value = r.value, x.date = r.date""", prep=result_fields)

print("Loaded the panel, care teams, discharges, the condition map and measurement history.")
