// Cascade / Relate — handy Neo4j Browser queries
// Paste one statement at a time into https://browser.neo4j.io (Graph tab).
// Store: care.rl via Bolt 127.0.0.1:7687  auth relate / demo

// 1) Schema overview counts
MATCH (n)
RETURN labels(n)[0] AS label, count(*) AS n
ORDER BY n DESC;

// 2) All patients as nodes (looks like floating dots — no edges by design)
MATCH (n:Patient)
RETURN n
LIMIT 25;

// 3) Grace Tanaka (pt07) neighborhood — spiderweb with relationships
MATCH p = (:Patient {id: 'pt07'})-[*1..2]-()
RETURN p
LIMIT 50;

// 4) Grace care team + conditions + care gaps only (cleaner map)
MATCH p = (pt:Patient {id: 'pt07'})-[:CARED_BY|HAS_CONDITION|HAS_CARE_GAP|HAS_FILL|HAD_DISCHARGE]->()
RETURN p;

// 5) Missing TREATS care gaps (writeback + structural)
MATCH (pt:Patient)-[:HAS_CARE_GAP]->(c:Condition)
OPTIONAL MATCH (a:Alert)-[:FLAGGED_GAP]->(c)
RETURN pt.name AS patient, c.name AS condition, c.code AS code, collect(DISTINCT a.id) AS alert_ids
ORDER BY patient;

// 6) Conditions with no care-team TREATS edge (the Cascade thesis)
MATCH (pt:Patient)-[:HAS_CONDITION]->(c:Condition)
WHERE NOT coalesce(c.sensitive, false)
  AND NOT EXISTS {
    MATCH (pt)-[:CARED_BY]->(:Provider)-[:TREATS]->(c)
  }
RETURN pt.name AS patient, c.name AS gap, c.code AS code
ORDER BY patient;

// 7) Pharmacy fills on the graph
MATCH (pt:Patient)-[:HAS_FILL]->(f:Fill)
RETURN pt.name AS patient, f.drug AS drug, f.status AS status, f.filled_at AS filled_at, f.days_ago AS days_ago
ORDER BY patient, drug;

// 8) Recent alerts / agent sessions
MATCH (a:Alert)-[:FOR]->(pt:Patient)
OPTIONAL MATCH (a)-[:FLAGGED_GAP]->(c:Condition)
RETURN a.id AS alert, a.status AS status, a.phase AS phase, pt.name AS patient,
       a.steps AS steps, collect(c.name) AS flagged_gaps, a.summary AS summary
ORDER BY coalesce(a.created_at, '') DESC
LIMIT 20;

// 9) Shared-provider path (Grace ↔ another patient via same provider)
MATCH p = (a:Patient {id: 'pt07'})-[:CARED_BY]->(:Provider)<-[:CARED_BY]-(b:Patient)
WHERE a <> b
RETURN p
LIMIT 25;

// 10) Provider TREATS map
MATCH p = (:Provider)-[:TREATS]->(:Condition)
RETURN p
LIMIT 50;
