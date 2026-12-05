#!/usr/bin/env python3
"""Score the cases in agent_cases.json.

  python3 evals/run.py --graph              # no LLM: graph structure vs expected care gaps
  python3 evals/run.py --smoke              # one live agent run (pt07)
  python3 evals/run.py --live               # live agent for every case (costs API calls)
  python3 evals/run.py --live --case ID     # one case by id

Needs Relate up (RELATE_AUTH) from the project root. --live / --smoke also need .env for Grok.
Prints a table to stdout. Writes evals/last_run.jsonl (gitignored).
"""
import argparse
import json
import os
import re
import sys
from datetime import datetime, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
os.chdir(ROOT)

from agent import run_agent  # noqa: E402
from relate_http import cypher  # noqa: E402

CASES = os.path.join(ROOT, "evals", "agent_cases.json")
OUT = os.path.join(ROOT, "evals", "last_run.jsonl")

# Deterministic: a care gap is a condition with no care-team provider who TREATS it.
GRAPH_GAPS = """
MATCH (p:Patient {id: $id})-[:HAS_CONDITION]->(c:Condition)
WHERE NOT coalesce(c.sensitive, false)
OPTIONAL MATCH (p)-[:CARED_BY]->(pr:Provider)-[:TREATS]->(c)
WITH c, count(pr) AS n
WHERE n = 0
RETURN c.code AS code ORDER BY code"""

WRITTEN_GAPS = """
MATCH (:Patient {id: $id})-[:HAS_CARE_GAP]->(c:Condition)
RETURN c.code AS code ORDER BY code"""

CONTEXT_CODES = """
MATCH (p:Patient {id: $id})-[:HAS_CONDITION]->(c:Condition)
WHERE NOT coalesce(c.sensitive, false)
RETURN collect(c.code) AS codes"""


def code_list(entries):
    """Pull ICD-ish codes from strings like 'E11.9 — Dr. Omar…'."""
    out = []
    for entry in entries or []:
        match = re.match(r"([A-Z]\d[\d.]*[A-Z0-9]*)", entry.strip())
        if match:
            out.append(match.group(1))
    return out


def load_cases(case_id=None, smoke=False):
    cases = json.load(open(CASES))["cases"]
    if smoke:
        return [c for c in cases if c["patient_id"] == "pt07"][:1]
    if case_id:
        picked = [c for c in cases if c["id"] == case_id or c["patient_id"] == case_id]
        if not picked:
            sys.exit(f"no case matching {case_id}")
        return picked
    return cases


def score_graph(case):
    """Cheap checks: structural care gaps, sensitivity filter, no LLM."""
    pid = case["patient_id"]
    expected_gaps = set(code_list(case["expected"].get("care_gap")))
    expected_no = set(code_list(case["expected"].get("no_care_gap")))
    actual = {r["code"] for r in cypher(GRAPH_GAPS, {"id": pid})}
    visible = set(cypher(CONTEXT_CODES, {"id": pid})[0]["codes"])
    checks = {
        "care_gaps_match": actual == expected_gaps,
        "no_gap_conditions_ok": expected_no.isdisjoint(actual),
        "sensitive_hidden": "F32.9" not in visible,
    }
    return {
        "id": case["id"], "patient_id": pid, "mode": "graph",
        "pass": all(checks.values()), "checks": checks,
        "expected_gaps": sorted(expected_gaps), "actual_gaps": sorted(actual),
    }


def score_live(case):
    """Run the agent and score tools, writebacks, and must_not strings."""
    pid = case["patient_id"]
    expected = case["expected"]
    result = run_agent(pid)
    steps = " ".join(result.get("steps") or []).lower()
    text = f"{result.get('summary', '')}\n{result.get('outreach', '')}".lower()
    written = {r["code"] for r in cypher(WRITTEN_GAPS, {"id": pid})}
    expected_gaps = set(code_list(expected.get("care_gap")))
    traverse_ok = all(f"traverse_condition({c})".lower() in steps for c in expected.get("traverse") or [])
    recalls_ok = all(drug.lower() in steps for drug in expected.get("recall_lookups") or [])
    # empty recall_lookups means the agent should not call lookup_public_health
    if not expected.get("recall_lookups"):
        recalls_ok = "lookup_public_health" not in steps
    must_not_ok = all(phrase.lower() not in text for phrase in expected.get("must_not") or [])
    # depression / F32.9 phrases are also forbidden in steps
    if any("depression" in p.lower() or "f32.9" in p.lower() for p in expected.get("must_not") or []):
        must_not_ok = must_not_ok and "f32.9" not in steps and "depression" not in text
    checks = {
        "traversed_expected": traverse_ok,
        "recall_lookups": recalls_ok,
        "care_gaps_written": written == expected_gaps,
        "must_not": must_not_ok,
    }
    return {
        "id": case["id"], "patient_id": pid, "mode": "live",
        "pass": all(checks.values()), "checks": checks,
        "expected_gaps": sorted(expected_gaps), "written_gaps": sorted(written),
        "steps": result.get("steps"), "care_gaps": result.get("care_gaps"),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--graph", action="store_true", help="structure-only checks, no LLM")
    mode.add_argument("--live", action="store_true", help="run the Grok agent on each case")
    mode.add_argument("--smoke", action="store_true", help="one live run on pt07")
    parser.add_argument("--case", help="case id or patient id")
    args = parser.parse_args()

    cases = load_cases(args.case, smoke=args.smoke)
    rows = []
    for case in cases:
        print(f"→ {case['id']} ({case['patient_id']}) …", flush=True)
        row = score_graph(case) if args.graph else score_live(case)
        rows.append(row)
        mark = "PASS" if row["pass"] else "FAIL"
        detail = " ".join(f"{k}={'Y' if v else 'N'}" for k, v in row["checks"].items())
        print(f"  {mark}  {detail}", flush=True)

    passed = sum(1 for r in rows if r["pass"])
    print(f"\n{passed}/{len(rows)} passed")
    with open(OUT, "w") as f:
        for row in rows:
            row["ran_at"] = datetime.now(timezone.utc).isoformat()
            f.write(json.dumps(row) + "\n")
    print(f"wrote {OUT}")
    sys.exit(0 if passed == len(rows) else 1)


if __name__ == "__main__":
    main()
