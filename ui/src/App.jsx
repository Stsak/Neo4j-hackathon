import { useEffect, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import './style.css'

const MANAGER = 'cm1'
const RISKS = ['HIGH', 'MEDIUM', 'LOW']
const RUNNABLE_RISKS = ['HIGH', 'MEDIUM']
const QUEUE_FILTERS = [
  { id: 'action', label: 'Needs action' },
  { id: 'all', label: 'All patients' },
  { id: 'stable', label: 'Stable' },
]

function isRunnableRisk(risk) {
  return RUNNABLE_RISKS.includes(risk)
}

/** Prefer the selected HIGH/MEDIUM case; otherwise first HIGH, then first MEDIUM. Never LOW. */
function pickRunnablePatient(rows, preferred = null) {
  if (preferred && isRunnableRisk(preferred.risk) && rows.some((r) => r.id === preferred.id)) {
    return preferred
  }
  return rows.find((r) => r.risk === 'HIGH') || rows.find((r) => r.risk === 'MEDIUM') || null
}

// A. The panel: risk comes from a discharge in the last 30 days and whether a follow-up is scheduled.
const PANEL = `
  MATCH (:CareManager {id: $manager})-[:MANAGES]->(p:Patient)
  OPTIONAL MATCH (p)-[:HAD_DISCHARGE]->(d:DischargeEvent)
  WHERE d.discharged_at >= $since
  RETURN p.id AS id, p.name AS name, d.discharged_at AS discharged_at, d.hospital AS hospital,
         CASE WHEN d IS NULL THEN 'LOW'
              WHEN d.followup_date IS NULL THEN 'HIGH'
              ELSE 'MEDIUM' END AS risk`

// B. One patient's care team, discharge events and conditions together. The sensitivity filter is the
// one line in the graph query; keep this in sync with CONTEXT in agent.py.
const CONTEXT = `
  MATCH (p:Patient {id: $id})
  OPTIONAL MATCH (p)-[c:CARED_BY]->(pr:Provider)
  WITH p, collect({id: pr.id, name: pr.name, specialty: pr.specialty, role: c.role}) AS team
  OPTIONAL MATCH (p)-[:HAD_DISCHARGE]->(d:DischargeEvent)
  WITH p, team, collect(d {.id, .hospital, .discharged_at, .followup_date}) AS discharges
  OPTIONAL MATCH (p)-[:HAS_CONDITION]->(c:Condition) WHERE NOT coalesce(c.sensitive, false)
  WITH p, team, discharges, collect(c {.code, .name}) AS conditions
  OPTIONAL MATCH (p)-[:HAS_CONDITION]->(gap:Condition) WHERE NOT coalesce(gap.sensitive, false)
  OPTIONAL MATCH (p)-[:CARED_BY]->(pr:Provider)-[:TREATS]->(gap)
  WITH p, team, discharges, conditions, gap, count(pr) AS treating
  WITH p, team, discharges, conditions,
       [x IN collect(CASE WHEN gap IS NOT NULL AND treating = 0 THEN gap {.code, .name} END) WHERE x IS NOT NULL] AS map_gaps
  OPTIONAL MATCH (p)-[:HAS_CARE_GAP]->(g:Condition)
  WITH p, team, discharges, conditions, map_gaps, collect(g {.code, .name}) AS care_gaps
  OPTIONAL MATCH (p)-[:HAS_FILL]->(f:Fill)
  RETURN team, discharges, conditions, map_gaps, care_gaps,
         collect(f {.drug, .status, .filled_at, .days_ago, .days_supply}) AS fills`

// The simulated notification: an OPEN alert that workflow.py hands to the LLM agent. Keep in sync with FIRE there.
const FIRE = `
  MATCH (:CareManager {id: $manager})-[:MANAGES]->(p:Patient {id: $patient})
  CREATE (a:Alert {id: $id, reason: $reason, status: 'OPEN', created_at: $now})-[:FOR]->(p)
  RETURN a.id AS id`

const LATEST_ALERT = `
  MATCH (a:Alert)-[:FOR]->(:Patient {id: $id})
  RETURN a.status AS status, a.phase AS phase, a.summary AS summary, a.outreach AS outreach,
         a.steps AS steps, a.error AS error, a.watch_until AS watch_until, a.watch_note AS watch_note
  ORDER BY a.created_at DESC LIMIT 1`

const MARK_FILL = `
  MATCH (p:Patient {id: $patient})
  MERGE (f:Fill {id: $id})
  SET f.drug = $drug, f.status = 'filled', f.filled_at = $filled_at, f.days_ago = 0,
      f.days_supply = 30, f.updated_at = $now
  MERGE (p)-[:HAS_FILL]->(f)
  RETURN f.drug AS drug, f.status AS status, f.filled_at AS filled_at`

const FORCE_FILL_CHECK = `
  MATCH (a:Alert {status: 'WATCHING'})-[:FOR]->(:Patient {id: $id})
  SET a.force_check = true
  RETURN a.id AS id`

// Agent sessions = Alert nodes (one discharge notification run + optional fill watch).
const SESSIONS = `
  MATCH (a:Alert)-[:FOR]->(p:Patient)
  OPTIONAL MATCH (a)-[:FLAGGED_GAP]->(g:Condition)
  RETURN a.id AS id, a.status AS status, a.phase AS phase, a.created_at AS created_at,
         a.handled_at AS handled_at, a.watch_until AS watch_until, a.watch_note AS watch_note,
         a.steps AS steps, a.summary AS summary, a.outreach AS outreach, a.error AS error,
         a.care_gaps AS care_gaps, p.id AS patient_id, p.name AS patient_name,
         collect(DISTINCT g.name) AS flagged_gaps
  ORDER BY coalesce(a.created_at, '') DESC
  LIMIT 40`

// C. How two patients connect through shared providers.
const PATH = `
  MATCH path = shortestPath((:Patient {id: $a})-[:CARED_BY*..6]-(:Patient {id: $b}))
  RETURN [n IN nodes(path) | n.name] AS names`

// D. Work-queue patient drill-down: header facts + counts + problems from the graph.
// No Visit nodes in the seed — discharges + MEASURED dates stand in for visit history.
const PATIENT_DETAIL = `
  MATCH (p:Patient {id: $id})
  OPTIONAL MATCH (p)-[c:CARED_BY]->(pr:Provider)
  WITH p, collect({id: pr.id, name: pr.name, specialty: pr.specialty, role: c.role}) AS team
  OPTIONAL MATCH (p)-[:HAD_DISCHARGE]->(d:DischargeEvent)
  WITH p, team, collect(d {.id, .hospital, .discharged_at, .followup_date}) AS discharges
  OPTIONAL MATCH (p)-[:HAS_FILL]->(f:Fill)
  WITH p, team, discharges, collect(f {.drug, .status, .filled_at, .days_ago, .days_supply}) AS fills
  OPTIONAL MATCH (a:Alert)-[:FOR]->(p)
  WITH p, team, discharges, fills, collect(a {.id, .status, .created_at, .care_gaps}) AS alerts
  OPTIONAL MATCH (p)-[:HAS_CARE_GAP]->(g:Condition)
  WITH p, team, discharges, fills, alerts, collect(g {.code, .name}) AS care_gaps
  OPTIONAL MATCH (p)-[:HAS_CONDITION]->(cond:Condition)
  WHERE NOT coalesce(cond.sensitive, false)
  OPTIONAL MATCH (p)-[:CARED_BY]->(on:Provider)-[:TREATS]->(cond)
  WITH p, team, discharges, fills, alerts, care_gaps, cond, collect(on.name) AS treating
  WITH p, team, discharges, fills, alerts, care_gaps,
       collect(CASE WHEN cond IS NULL THEN null ELSE {
         code: cond.code, name: cond.name, followup_days: cond.followup_days,
         care_gap: size(treating) = 0,
         treating: treating
       } END) AS raw_problems
  WITH p, team, discharges, fills, alerts, care_gaps,
       [x IN raw_problems WHERE x IS NOT NULL] AS problems
  OPTIONAL MATCH (p)-[m:MEASURED]->(meas:Measure)
  WITH p, team, discharges, fills, alerts, care_gaps, problems, m, meas
  ORDER BY m.date DESC
  WITH p, team, discharges, fills, alerts, care_gaps, problems,
       collect(CASE WHEN m IS NULL THEN null ELSE {
         measure: meas.name, value: m.value, date: m.date, unit: meas.unit
       } END) AS raw_measures
  RETURN p.id AS id, p.name AS name, p.dob AS dob,
         team, discharges, fills, alerts, care_gaps, problems,
         [x IN raw_measures WHERE x IS NOT NULL][0..6] AS recent_measures,
         size(discharges) AS discharge_count,
         size(fills) AS fill_count,
         size(alerts) AS alert_count,
         size(care_gaps) AS care_gap_count,
         size(problems) AS problem_count`

async function cypher(statement, parameters = {}) {
  const res = await fetch('/relate/db/neo4j/query/v2', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ statement, parameters }),
  })
  const body = await res.json()
  if (!res.ok) throw new Error(body.errors?.[0]?.message ?? res.statusText)
  const { fields, values } = body.data
  return values.map((row) => Object.fromEntries(fields.map((f, i) => [f, row[i]])))
}

const simulateNotification = (patientId) =>
  cypher(FIRE, {
    manager: MANAGER, patient: patientId, id: crypto.randomUUID(),
    reason: 'Simulated discharge notification', now: new Date().toISOString(),
  })

/** Collapse repeated fill-watch polls so the trace stays readable. */
function displaySteps(steps = []) {
  const out = []
  let watchCount = 0
  for (const step of steps) {
    if (String(step).includes('@watch')) {
      watchCount += 1
      continue
    }
    out.push(step)
  }
  if (watchCount > 0) {
    out.push(watchCount === 1
      ? 'fetch_external(pharmacy_fills)@watch'
      : `fetch_external(pharmacy_fills)@watch ×${watchCount}`)
  }
  return out
}

function flattenTraceNodes(nodes, depth = 0, out = []) {
  for (const node of nodes || []) {
    out.push({ ...node, depth })
    if (node.children?.length) flattenTraceNodes(node.children, depth + 1, out)
  }
  return out
}

function formatDuration(ms) {
  if (ms == null || Number.isNaN(ms)) return '—'
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(2)}s`
}

function tracePriority(trace) {
  const name = String(trace.root_name || '')
  if (name.includes('agent.turn') || name.includes('workflow.alert')) return 0
  if (name.includes('watch.fill') || name.includes('workflow.fill_watch')) return 2
  return 1
}

/** Prefer agent turns; collapse quiet fill-watch noise so the timeline stays scannable. */
function rankTraces(traces) {
  const agent = []
  const other = []
  let quietWatches = 0
  let latestWatch = null
  for (const trace of traces) {
    const name = String(trace.root_name || '')
    const flat = flattenTraceNodes(trace.roots)
    const isWatch = name.includes('fill_watch') || name.includes('fills_check')
    const quiet = isWatch && flat.some((s) => /no fill change|quiet/i.test(String(s.output || '')))
    if (quiet) {
      quietWatches += 1
      if (!latestWatch || (trace.started_at || '') > (latestWatch.started_at || '')) latestWatch = trace
      continue
    }
    if (tracePriority(trace) === 0) agent.push(trace)
    else other.push(trace)
  }
  const ranked = [...agent, ...other].sort((a, b) => {
    const p = tracePriority(a) - tracePriority(b)
    if (p !== 0) return p
    return String(b.started_at || '').localeCompare(String(a.started_at || ''))
  })
  return { ranked, quietWatches, latestWatch }
}

function displaySpanNodes(flat, compact) {
  if (!compact) return flat
  // Compact: hide routine neo4j.query leaves unless they errored.
  return flat.filter((span) => {
    if (span.name !== 'neo4j.query') return true
    return String(span.status || '').toUpperCase() === 'ERROR'
  })
}

/** Live OTel timeline from the in-process worker API (polled like Relate). */
function TraceTimeline({ patientId = null, compact = false, defaultOpen = !compact }) {
  const [traces, setTraces] = useState([])
  const [error, setError] = useState(null)
  const [updatedAt, setUpdatedAt] = useState(null)
  const [open, setOpen] = useState(defaultOpen)

  const load = () => {
    fetch('/otel/api/traces?limit=250')
      .then(async (res) => {
        if (!res.ok) throw new Error(`otel ${res.status}`)
        return res.json()
      })
      .then((data) => {
        let next = data.traces || []
        if (patientId) {
          next = next.filter((t) =>
            flattenTraceNodes(t.roots).some((n) => n.attributes?.['patient.id'] === patientId),
          )
        }
        setTraces(next)
        setUpdatedAt(data.generated_at || new Date().toISOString())
        setError(null)
      })
      .catch((e) => setError(e.message))
  }

  useEffect(() => {
    load()
    const timer = setInterval(load, 2000)
    return () => clearInterval(timer)
  }, [patientId])

  const { ranked, quietWatches, latestWatch } = useMemo(() => rankTraces(traces), [traces])
  const rows = useMemo(() => {
    const limit = compact ? 2 : 5
    return ranked.slice(0, limit).map((trace) => ({
      trace,
      flat: displaySpanNodes(flattenTraceNodes(trace.roots), compact),
    }))
  }, [ranked, compact])

  return (
    <section className={`otel-panel${compact ? ' compact' : ''}${open ? ' open' : ' closed'}`}>
      <div className="otel-head">
        <button type="button" className="otel-toggle" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          <span>
            <p className="eyebrow">Observability</p>
            <h2>{compact ? 'Live spans' : 'Trace timeline'}</h2>
          </span>
          <span className="otel-toggle-meta">
            {!error && (
              <span className="muted">
                {ranked.length} trace{ranked.length === 1 ? '' : 's'}
                {quietWatches > 0 ? ` · ${quietWatches} quiet watch${quietWatches === 1 ? '' : 'es'}` : ''}
              </span>
            )}
            <span className="otel-chevron" aria-hidden="true">{open ? '▾' : '▸'}</span>
          </span>
        </button>
        <div className="otel-head-meta">
          {updatedAt && open && (
            <span className="muted">{new Date(updatedAt).toLocaleTimeString()}</span>
          )}
          {open && <button type="button" className="ghost" onClick={load}>Refresh</button>}
        </div>
      </div>
      {open && (
        <div className="otel-body">
          {error && (
            <p className="hint">
              Trace API offline ({error}). Keep <code>workflow.py run</code> open in Terminal.
            </p>
          )}
          {!error && rows.length === 0 && quietWatches === 0 && (
            <p className="conditions">No spans yet — run the agent to populate the timeline.</p>
          )}
          {!error && rows.length === 0 && quietWatches > 0 && (
            <p className="conditions">
              Fill watch quiet ({quietWatches} poll{quietWatches === 1 ? '' : 's'})
              {latestWatch?.started_at
                ? ` · last ${new Date(latestWatch.started_at).toLocaleTimeString()}`
                : ''}
              . Agent turns will appear here when you run triage.
            </p>
          )}
          <div className="otel-traces">
            {rows.map(({ trace, flat }) => {
              const turnCount = flat.filter((s) => s.name === 'agent.turn').length
              return (
              <div key={trace.trace_id} className={`otel-trace prio-${tracePriority(trace)}`}>
                <div className="otel-trace-meta">
                  <strong>{trace.root_name}</strong>
                  <span className="muted">
                    {trace.span_count} span{trace.span_count === 1 ? '' : 's'}
                    {turnCount > 0 ? ` · ${turnCount} turn${turnCount === 1 ? '' : 's'}` : ''}
                    {trace.started_at ? ` · ${new Date(trace.started_at).toLocaleTimeString()}` : ''}
                  </span>
                </div>
                <ul className="otel-span-list">
                  {flat.map((span) => {
                    const turnIdx = span.attributes?.['agent.turn_index']
                    const isTurn = span.name === 'agent.turn'
                    return (
                    <li
                      key={`${trace.trace_id}-${span.span_id}`}
                      style={{ paddingLeft: 8 + span.depth * 14 }}
                      className={`otel-span status-${String(span.status || 'UNSET').toLowerCase()}${isTurn ? ' is-turn' : ''}`}
                    >
                      <div className="otel-span-row">
                        <code className="otel-span-name">
                          {span.name}
                          {isTurn && turnIdx != null ? ` #${turnIdx}` : ''}
                        </code>
                        <span className="otel-span-dur">{formatDuration(span.duration_ms)}</span>
                      </div>
                      {(span.input || span.output) && (
                        <p className="otel-span-io">
                          {span.input ? <span>{span.input}</span> : null}
                          {span.input && span.output ? <span className="otel-sep"> → </span> : null}
                          {span.output ? <span>{span.output}</span> : null}
                        </p>
                      )}
                    </li>
                    )
                  })}
                </ul>
              </div>
              )
            })}
            {quietWatches > 0 && (
              <p className="otel-quiet-note">
                Collapsed {quietWatches} quiet fill-watch poll{quietWatches === 1 ? '' : 's'}
                {latestWatch?.started_at
                  ? ` · last ${new Date(latestWatch.started_at).toLocaleTimeString()}`
                  : ''}
              </p>
            )}
          </div>
        </div>
      )}
    </section>
  )
}

function reasonFor(row) {
  if (row.risk === 'HIGH') return 'No follow-up scheduled'
  if (row.risk === 'MEDIUM') return 'Follow-up booked'
  return 'No recent discharge'
}

function nextActionFor(row) {
  if (row.risk === 'HIGH') return 'Schedule follow-up · check coverage'
  if (row.risk === 'MEDIUM') return 'Confirm visit · review meds'
  return 'Routine outreach'
}

function ViewSwitch({ view, onChange }) {
  return (
    <div className="view-switch" role="tablist" aria-label="Panel mode">
      <button
        type="button"
        role="tab"
        aria-selected={view === 'ops'}
        className={view === 'ops' ? 'active' : ''}
        onClick={() => onChange('ops')}
      >
        Work queue
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={view === 'demo'}
        className={view === 'demo' ? 'active' : ''}
        onClick={() => onChange('demo')}
      >
        Graph
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={view === 'dashboard'}
        className={view === 'dashboard' ? 'active' : ''}
        onClick={() => onChange('dashboard')}
      >
        Dashboard
      </button>
    </div>
  )
}

function sessionStatusLabel(status) {
  if (status === 'WATCHING') return 'Watching'
  if (status === 'TRIAGED') return 'Triaged'
  if (status === 'RUNNING') return 'Running'
  if (status === 'OPEN') return 'Open'
  if (status === 'FAILED') return 'Failed'
  return status || 'Unknown'
}

function toolName(step) {
  const base = String(step || '').split('@')[0]
  const i = base.indexOf('(')
  return i === -1 ? base : base.slice(0, i)
}

function DashboardView({ onOpenSession, onError }) {
  const [sessions, setSessions] = useState([])
  const [loading, setLoading] = useState(true)
  const [selectedId, setSelectedId] = useState(null)
  const [error, setLocalError] = useState(null)

  const load = () => {
    setLoading(true)
    cypher(SESSIONS)
      .then((rows) => {
        setSessions(rows)
        setSelectedId((prev) => prev && rows.some((r) => r.id === prev) ? prev : (rows[0]?.id ?? null))
        setLocalError(null)
      })
      .catch((e) => {
        const msg = e.message
        setLocalError(msg)
        onError?.(msg)
      })
      .finally(() => setLoading(false))
  }

  useEffect(() => { load() }, [])

  useEffect(() => {
    const timer = setInterval(load, 4000)
    return () => clearInterval(timer)
  }, [])

  const selected = sessions.find((s) => s.id === selectedId) || null
  const steps = displaySteps(selected?.steps || [])
  const toolCounts = steps.reduce((acc, step) => {
    const name = toolName(step) || 'unknown'
    acc[name] = (acc[name] || 0) + 1
    return acc
  }, {})

  const counts = {
    total: sessions.length,
    watching: sessions.filter((s) => s.status === 'WATCHING').length,
    triaged: sessions.filter((s) => s.status === 'TRIAGED').length,
    failed: sessions.filter((s) => s.status === 'FAILED').length,
    tools: sessions.reduce((n, s) => n + ((s.steps || []).length), 0),
  }

  return (
    <main className="page dash-page">
      <header className="topbar">
        <div>
          <p className="eyebrow">Cascade</p>
          <h1>Dashboard</h1>
        </div>
        <div className="topbar-actions">
          <button type="button" className="ghost" onClick={load} disabled={loading}>Refresh</button>
        </div>
      </header>

      {(error) && <p className="error">Relate error: {error}</p>}

      <div className="ops-summary dash-summary">
        <div className="ops-summary-card">
          <span className="ops-summary-value">{counts.total}</span>
          <span className="ops-summary-label">Sessions</span>
        </div>
        <div className="ops-summary-card accent-watch">
          <span className="ops-summary-value">{counts.watching}</span>
          <span className="ops-summary-label">Watching</span>
        </div>
        <div className="ops-summary-card">
          <span className="ops-summary-value">{counts.triaged}</span>
          <span className="ops-summary-label">Triaged</span>
        </div>
        <div className="ops-summary-card">
          <span className="ops-summary-value">{counts.tools}</span>
          <span className="ops-summary-label">Tool calls</span>
        </div>
      </div>

      <div className="layout ops-layout">
        <section className="card panel-scroll">
          <h2>Sessions <span className="count">· {sessions.length}</span></h2>
          {loading && !sessions.length && <p className="conditions">Loading sessions…</p>}
          {!loading && !sessions.length && (
            <p className="conditions">No agent sessions yet. Run agent on a HIGH or MEDIUM case.</p>
          )}
          <ul className="session-list">
            {sessions.map((s) => (
              <li key={s.id}>
                <button
                  type="button"
                  className={s.id === selectedId ? 'session-row selected' : 'session-row'}
                  onClick={() => setSelectedId(s.id)}
                >
                  <span className="session-row-top">
                    <strong>{s.patient_name || s.patient_id}</strong>
                    <span className={`status-chip ${String(s.status || '').toLowerCase()}`}>
                      {sessionStatusLabel(s.status)}
                    </span>
                  </span>
                  <span className="muted">
                    {(s.steps || []).length} tool{(s.steps || []).length === 1 ? '' : 's'}
                    {s.created_at ? ` · ${new Date(s.created_at).toLocaleString()}` : ''}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>

        {selected ? (
          <section className="card session-detail">
            <div className="detail-head">
              <div>
                <p className="eyebrow">Session</p>
                <h2>{selected.patient_name || selected.patient_id}</h2>
              </div>
              <span className={`status-chip ${String(selected.status || '').toLowerCase()}`}>
                {sessionStatusLabel(selected.status)}
              </span>
            </div>
            <p className="conditions">
              <code>{selected.id}</code>
              {selected.phase ? <> · phase <code>{selected.phase}</code></> : null}
              {selected.watch_until ? <> · watch until {new Date(selected.watch_until).toLocaleString()}</> : null}
            </p>
            {selected.watch_note && <p className="hint">{selected.watch_note}</p>}
            {selected.error && <p className="status fail">Error: {selected.error}</p>}

            <div className="trace-stats">
              {Object.keys(toolCounts).length === 0 && <span className="muted">No tool calls recorded yet.</span>}
              {Object.entries(toolCounts).map(([name, n]) => (
                <span key={name} className="trace-pill"><code>{name}</code> ×{n}</span>
              ))}
            </div>

            <h3>Tool-call trace</h3>
            {steps.length === 0 && <p className="conditions">Waiting for the agent to record steps…</p>}
            <ol className="steps trace-steps">
              {steps.map((step, i) => (
                <li key={`${selected.id}-${i}`}>
                  <span className="trace-idx">{i + 1}</span>
                  <code>{step}</code>
                </li>
              ))}
            </ol>

            <TraceTimeline patientId={selected.patient_id} compact defaultOpen />

            {(selected.flagged_gaps || []).filter(Boolean).length > 0 && (
              <p className="gaps">
                <strong>FLAGGED_GAP:</strong> {(selected.flagged_gaps || []).filter(Boolean).join(', ')}
              </p>
            )}
            {(selected.care_gaps || []).length > 0 && (
              <p className="conditions">care_gaps on alert: {(selected.care_gaps || []).join(', ')}</p>
            )}

            {selected.summary && (
              <>
                <h3>Summary</h3>
                <div className="prose">{selected.summary}</div>
              </>
            )}
            {selected.outreach && (
              <>
                <h3>Outreach draft</h3>
                <div className="prose outreach">{selected.outreach}</div>
              </>
            )}

            {onOpenSession && selected.patient_id && (
              <div className="ops-actions">
                <button
                  type="button"
                  className="primary"
                  onClick={() => onOpenSession(selected.patient_id)}
                >
                  Open in graph demo →
                </button>
              </div>
            )}
          </section>
        ) : (
          <div className="card empty">
            <strong>Select a session</strong>
            Pick an alert run to inspect its tool-call trace.
          </div>
        )}
      </div>
    </main>
  )
}

function DemoPanel({ rows, loading, selected, onSelect }) {
  return (
    <section className="card">
      <h2>Patients <span className="count">· {rows.length}</span></h2>
      <div className="stats">
        {RISKS.map((risk) => (
          <div key={risk} className={`stat ${risk.toLowerCase()}`}>
            <span className="stat-value">{rows.filter((r) => r.risk === risk).length}</span>
            <span className="stat-label">{risk}</span>
          </div>
        ))}
      </div>
      <div className="panel-scroll">
        <table>
          <thead>
            <tr>
              <th>Patient</th>
              <th>Risk</th>
              <th>Last discharge</th>
            </tr>
          </thead>
          <tbody>
            {loading && Array.from({ length: 6 }, (_, i) => (
              <tr key={i} className="skeleton">
                <td><span style={{ width: '70%' }} /></td>
                <td><span style={{ width: 48 }} /></td>
                <td><span style={{ width: '85%' }} /></td>
              </tr>
            ))}
            {rows.map((r) => (
              <tr
                key={r.id}
                tabIndex={0}
                role="button"
                aria-pressed={r.id === selected?.id}
                onClick={() => onSelect(r)}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(r) } }}
                className={[
                  r.id === selected?.id ? 'selected' : '',
                  r.risk === 'HIGH' ? 'risk-high' : '',
                ].filter(Boolean).join(' ')}
              >
                <td>{r.name}</td>
                <td><span className={`badge ${r.risk.toLowerCase()}`}>{r.risk}</span></td>
                <td className="muted">{r.discharged_at ? `${r.discharged_at} · ${r.hospital}` : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}

function Label({ x, y, text, kind }) {
  const size = kind === 'role' ? 9 : kind === 'patient' ? 12.5 : 11.5
  const width = text.length * size * (kind === 'role' ? 0.72 : 0.56) + 16
  return (
    <g>
      <rect className="pill" x={x - width / 2} y={y - 11} width={width} height={22} rx={11} />
      <text className={`label ${kind}`} x={x} y={y} textAnchor="middle" dominantBaseline="central">{text}</text>
    </g>
  )
}

function CareTeamGraph({ patient, team, gaps = [] }) {
  const cx = 200, cy = 170, radius = 120
  const slots = [
    ...team.map((provider) => ({ kind: 'provider', ...provider })),
    ...gaps.map((gap) => ({ kind: 'gap', id: gap.code, name: gap.name })),
  ]
  return (
    <div className="graph">
      <svg viewBox="0 0 400 340" width="100%">
        {slots.map((slot, i) => {
          const angle = (2 * Math.PI * i) / Math.max(slots.length, 1) - Math.PI / 2
          const x = cx + radius * Math.cos(angle)
          const y = cy + radius * Math.sin(angle)
          if (slot.kind === 'gap') {
            return (
              <g key={`gap-${slot.id}`} className="member gap-member">
                <line className="edge missing" x1={cx} y1={cy} x2={x} y2={y} />
                <Label x={(cx + x) / 2} y={(cy + y) / 2} text="MISSING" kind="role" />
                <circle className="node gap" cx={x} cy={y} r="8" />
                <Label x={x} y={y + 28} text={slot.name} kind="provider" />
              </g>
            )
          }
          return (
            <g key={slot.id} className="member">
              <line className="edge" x1={cx} y1={cy} x2={x} y2={y} />
              <Label x={(cx + x) / 2} y={(cy + y) / 2} text={slot.role.toUpperCase()} kind="role" />
              <circle className="node provider" cx={x} cy={y} r="8" />
              <Label x={x} y={y + 28} text={slot.name} kind="provider" />
            </g>
          )
        })}
        <circle className={`node patient ${patient.risk.toLowerCase()}`} cx={cx} cy={cy} r="13" />
        <Label x={cx} y={cy + 34} text={patient.name} kind="patient" />
      </svg>
      {gaps.length > 0 && (
        <p className="graph-caption">Dashed = no care-team <code>TREATS</code> edge</p>
      )}
    </div>
  )
}

const AGENT_PHASES = [
  { id: 'map', label: 'Map' },
  { id: 'traverse', label: 'Traverse' },
  { id: 'signals', label: 'Signals' },
  { id: 'write', label: 'Write' },
  { id: 'outreach', label: 'Outreach' },
]

function phaseIndex(alert) {
  if (!alert) return -1
  if (alert.status === 'FAILED') return -1
  if (alert.status === 'TRIAGED' || alert.status === 'WATCHING') return 4
  if (alert.status === 'OPEN') return 0
  const order = { map: 0, traverse: 1, signals: 2, write: 3, outreach: 4, watch: 4 }
  if (alert.phase && order[alert.phase] !== undefined) return order[alert.phase]
  const steps = alert.steps || []
  if (steps.some((s) => s.startsWith('fetch_external') || s.startsWith('lookup_public_health'))) return 2
  if (steps.some((s) => s.startsWith('traverse_condition'))) return 1
  if (alert.status === 'RUNNING') return 0
  return -1
}

function AlertBox({ patient, onError, onTriaged, writtenGaps = [], fills = [] }) {
  const [alert, setAlert] = useState(null)
  const [fillBusy, setFillBusy] = useState(false)
  const load = () => cypher(LATEST_ALERT, { id: patient.id }).then((r) => setAlert(r[0] ?? null)).catch(onError)
  const working = alert?.status === 'OPEN' || alert?.status === 'RUNNING'
  const watching = alert?.status === 'WATCHING'
  const settled = alert?.status === 'TRIAGED' || watching
  const activePhase = phaseIndex(alert)

  useEffect(() => { load() }, [])

  useEffect(() => {
    if (!working && !watching) return
    const timer = setInterval(load, 1500)
    return () => clearInterval(timer)
  }, [working, watching])

  useEffect(() => {
    if (alert?.status === 'RUNNING' || alert?.status === 'TRIAGED' || alert?.status === 'WATCHING') onTriaged?.()
    if (alert?.status === 'TRIAGED' || alert?.status === 'WATCHING') {
      document.querySelector('.agent')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    }
  }, [alert?.status, (alert?.steps || []).length, alert?.phase, alert?.summary])

  const liveSteps = displaySteps(alert?.steps || [])
  const metformin = fills.find((f) => /metformin/i.test(f.drug || ''))
  const metforminFilled = metformin?.status === 'filled'

  const markMetforminFilled = async () => {
    setFillBusy(true)
    try {
      const stamp = new Date().toISOString()
      await cypher(MARK_FILL, {
        patient: patient.id,
        id: `${patient.id}:metformin`,
        drug: 'metformin',
        filled_at: stamp.slice(0, 10),
        now: stamp,
      })
      await cypher(FORCE_FILL_CHECK, { id: patient.id })
      await load()
      onTriaged?.()
    } catch (e) {
      onError(e.message)
    } finally {
      setFillBusy(false)
    }
  }

  const forceCheck = async () => {
    setFillBusy(true)
    try {
      await cypher(FORCE_FILL_CHECK, { id: patient.id })
      await load()
    } catch (e) {
      onError(e.message)
    } finally {
      setFillBusy(false)
    }
  }

  return (
    <div className="agent">
      <div className="agent-actions">
        <button
          className="primary"
          onClick={() => simulateNotification(patient.id).then(load).catch(onError)}
          disabled={working || !isRunnableRisk(patient.risk)}
          title={!isRunnableRisk(patient.risk) ? 'Agent runs on HIGH or MEDIUM cases only' : undefined}
        >
          {working ? 'Agent working…' : 'Run agent'}
        </button>
        {!isRunnableRisk(patient.risk) && (
          <p className="hint">LOW cases are view-only — pick a HIGH or MEDIUM patient to run.</p>
        )}
      </div>
      <ol className="agent-phases" aria-label="Agent workflow">
        {AGENT_PHASES.map((phase, i) => (
          <li
            key={phase.id}
            className={[
              i < activePhase ? 'done' : '',
              i === activePhase ? 'active' : '',
            ].filter(Boolean).join(' ')}
          >
            <span>{phase.label}</span>
          </li>
        ))}
      </ol>
      {alert?.status === 'OPEN' && (
        <p className="status wait">Waiting for worker…</p>
      )}
      {alert?.status === 'RUNNING' && (
        <p className="status wait">
          Agent working{alert.phase ? <> · {alert.phase}</> : '…'}
        </p>
      )}
      {watching && (
        <div className="watch-banner">
          <strong>Fill watch</strong>
          <p>
            12-hour window (30 min for demo)
            {alert.watch_until ? <> · until {new Date(alert.watch_until).toLocaleString()}</> : null}
            {alert.watch_note ? <> · {alert.watch_note}</> : null}
          </p>
          <div className="watch-actions">
            <button type="button" className="primary" disabled={fillBusy || metforminFilled} onClick={markMetforminFilled}>
              {metforminFilled ? 'Metformin filled' : 'Mark metformin filled'}
            </button>
            <button type="button" disabled={fillBusy} onClick={forceCheck}>
              Check fills now
            </button>
          </div>
        </div>
      )}
      {(working || watching) && liveSteps.length > 0 && (
        <>
          <h3>Tool calls</h3>
          <ol className="steps">{liveSteps.map((step, i) => <li key={i}><code>{step}</code></li>)}</ol>
        </>
      )}
      {alert?.status === 'FAILED' && <p className="status fail">Agent failed: {alert.error}</p>}
      {settled && (
        <>
          {writtenGaps.length > 0 && (
            <p className="gaps"><strong>Gaps written:</strong> {writtenGaps.join(', ')}</p>
          )}
          {!watching && liveSteps.length > 0 && (
            <>
              <h3>Tool calls</h3>
              <ol className="steps">{liveSteps.map((step, i) => <li key={i}><code>{step}</code></li>)}</ol>
            </>
          )}
          <h3>Summary</h3>
          <div className="prose">{alert.summary}</div>
          <h3>Outreach</h3>
          <div className="prose outreach">{alert.outreach}</div>
        </>
      )}
    </div>
  )
}

function DemoDetail({ patient, rows, onError }) {
  const [context, setContext] = useState(null)
  const [target, setTarget] = useState('')
  const [path, setPath] = useState(null)

  const loadContext = () =>
    cypher(CONTEXT, { id: patient.id })
      .then((r) => setContext(r[0]))
      .catch(onError)

  useEffect(() => {
    loadContext()
    const timer = setInterval(loadContext, 4000)
    return () => clearInterval(timer)
  }, [patient.id])

  useEffect(() => {
    if (!target) return setPath(null)
    cypher(PATH, { a: patient.id, b: target })
      .then((result) => setPath(result[0]?.names ?? []))
      .catch(onError)
  }, [target])

  const mapGaps = context?.map_gaps || []
  const writtenNames = (context?.care_gaps || []).map((g) => g.name)
  const team = context?.team || []
  const discharges = context?.discharges || []
  const conditions = context?.conditions || []
  const fills = (context?.fills || []).filter((f) => f && f.drug)

  return (
    <section className="card">
      <div className="detail-head">
        <h2>{patient.name}</h2>
        <span className={`badge ${patient.risk.toLowerCase()}`}>{patient.risk}</span>
      </div>
      <p className="conditions">
        {context
          ? `Conditions: ${conditions.map((c) => c.name).join(', ') || 'none recorded'}`
          : 'Loading chart…'}
      </p>
      {mapGaps.length > 0 && (
        <p className="gaps">
          <strong>Care gap:</strong> {mapGaps.map((g) => g.name).join(', ')}
          {writtenNames.length > 0 && <> · written back</>}
        </p>
      )}
      {mapGaps.length === 0 && writtenNames.length > 0 && (
        <p className="gaps"><strong>Agent writeback:</strong> {writtenNames.join(', ')}</p>
      )}
      <h3>Care team</h3>
      {context ? (
        <CareTeamGraph patient={patient} team={team} gaps={mapGaps} />
      ) : (
        <div className="graph graph-loading" aria-hidden="true" />
      )}
      <h3>Pharmacy fills</h3>
      {!context && <p className="conditions">Loading…</p>}
      {context && fills.length === 0 && (
        <p className="conditions">No fills yet — seeded on first pharmacy pull.</p>
      )}
      <ul className="fill-log">
        {fills.map((f) => (
          <li key={f.drug}>
            <strong>{f.drug}</strong>
            {' · '}
            <span className={`fill-status ${f.status}`}>{f.status}</span>
            {f.filled_at ? ` · filled ${f.filled_at}` : f.days_ago != null ? ` · last known ${f.days_ago}d ago` : ''}
          </li>
        ))}
      </ul>
      <AlertBox
        patient={patient}
        onError={onError}
        onTriaged={loadContext}
        writtenGaps={writtenNames}
        fills={fills}
      />
      <h3>Discharge events</h3>
      {!context && <p className="conditions">Loading…</p>}
      {context && discharges.length === 0 && <p className="conditions">None recorded.</p>}
      <ul className="log">
        {[...discharges]
          .sort((a, b) => b.discharged_at.localeCompare(a.discharged_at))
          .map((d) => (
            <li key={d.id}>
              {d.discharged_at} · {d.hospital} ·{' '}
              {d.followup_date ? `follow-up ${d.followup_date}` : <span className="flag">no follow-up scheduled</span>}
            </li>
          ))}
      </ul>
      <details className="path-details">
        <summary>Path via shared providers</summary>
        <div className="path-row">
          <label htmlFor="path-target">Compare to another patient</label>
          <select id="path-target" value={target} onChange={(e) => setTarget(e.target.value)}>
            <option value="">choose a patient…</option>
            {rows.filter((r) => r.id !== patient.id).map((r) => (
              <option key={r.id} value={r.id}>{r.name} ({r.risk})</option>
            ))}
          </select>
        </div>
        {path && (
          <p className="path-result">
            {path.length ? path.join(' → ') : 'No connection through shared providers.'}
          </p>
        )}
      </details>
      <TraceTimeline patientId={patient.id} compact defaultOpen={false} />
    </section>
  )
}

function DemoView({ rows, loading, selected, setSelected, error, setError, onBack, onRunAgent }) {
  const canRun = selected ? isRunnableRisk(selected.risk) : rows.some((r) => isRunnableRisk(r.risk))
  const runLabel = selected && isRunnableRisk(selected.risk)
    ? `Run agent · ${selected.name.split(' ')[0]}`
    : 'Run agent'
  return (
    <main className="page demo-page">
      <header className="topbar">
        <div>
          <p className="eyebrow">Cascade</p>
          <h1>Graph</h1>
        </div>
        <div className="topbar-actions">
          <button type="button" onClick={onBack}>← Queue</button>
          <button
            className="primary"
            onClick={() => onRunAgent(selected)}
            disabled={!canRun}
            title={selected && !isRunnableRisk(selected.risk) ? 'Agent runs on HIGH or MEDIUM cases only' : undefined}
          >
            {runLabel}
          </button>
        </div>
      </header>
      {error && <p className="error">Relate error: {error}</p>}
      <div className="layout">
        <DemoPanel rows={rows} loading={loading} selected={selected} onSelect={setSelected} />
        {selected
          ? <DemoDetail key={`${selected.id}-${selected.nonce}`} patient={selected} rows={rows} onError={(e) => setError(e.message)} />
          : (
            <div className="card empty">
              <strong>Select a patient</strong>
              Pick a HIGH or MEDIUM case, then run the agent.
            </div>
          )}
      </div>
    </main>
  )
}

function formatMaybeDate(value) {
  if (!value) return '—'
  const s = String(value)
  // Date-only strings are calendar days — parse as local, not UTC midnight.
  const dayOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.slice(0, 10))
  if (dayOnly && (s.length === 10 || s[10] === 'T')) {
    const d = new Date(Number(dayOnly[1]), Number(dayOnly[2]) - 1, Number(dayOnly[3]))
    return d.toLocaleDateString()
  }
  const d = new Date(s)
  if (Number.isNaN(d.getTime())) return s
  return d.toLocaleDateString()
}

function latestDate(...candidates) {
  const dates = candidates.filter(Boolean).map(String).sort()
  return dates.length ? dates[dates.length - 1] : null
}

function OpsCase({ patient, status, onStatus, onOpenDemo, onError }) {
  const [detail, setDetail] = useState(null)

  useEffect(() => {
    let cancelled = false
    setDetail(null)
    const load = () => cypher(PATIENT_DETAIL, { id: patient.id })
      .then((r) => { if (!cancelled) setDetail(r[0] || null) })
      .catch((e) => { if (!cancelled) onError(e.message) })
    load()
    const timer = setInterval(load, 4000)
    return () => { cancelled = true; clearInterval(timer) }
  }, [patient.id])

  const team = detail?.team || []
  const discharges = [...(detail?.discharges || [])].sort((a, b) =>
    String(b.discharged_at || '').localeCompare(String(a.discharged_at || '')),
  )
  const fills = (detail?.fills || []).filter((f) => f && f.drug)
  const problems = detail?.problems || []
  const careGaps = detail?.care_gaps || []
  const measures = detail?.recent_measures || []
  const mapGaps = problems.filter((p) => p.care_gap)
  const latestDischarge = discharges[0]
  const lastMeasureDate = measures[0]?.date || null
  const lastVisitDate = latestDate(latestDischarge?.discharged_at, lastMeasureDate)
  const writtenGapNames = new Set(careGaps.map((g) => g.name))

  return (
    <section className="card ops-case patient-drilldown">
      <div className="detail-head">
        <div>
          <p className="eyebrow">Patient</p>
          <h2>{patient.name}</h2>
          <p className="patient-subhead">
            <code>{patient.id}</code>
            {detail?.dob ? <> · DOB {detail.dob}</> : null}
            {patient.hospital ? <> · {patient.hospital}</> : null}
          </p>
        </div>
        <span className={`badge ${patient.risk.toLowerCase()}`}>{patient.risk}</span>
      </div>
      <div className="ops-contact-actions" aria-label="Next-step actions">
        <button type="button">Call</button>
        <button type="button">Email</button>
        <button type="button">Schedule Appointment</button>
      </div>

      <div className="drill-dates">
        <div>
          <span className="ops-meta-label">Last visit</span>
          <p className="ops-meta-value">{formatMaybeDate(lastVisitDate)}</p>
          <p className="hint">
            {lastMeasureDate && latestDischarge?.discharged_at
              ? 'Latest of discharge or measure'
              : lastMeasureDate
                ? 'From MEASURED'
                : latestDischarge
                  ? 'From discharge'
                  : 'No visit dates on graph'}
          </p>
        </div>
        <div>
          <span className="ops-meta-label">Discharge</span>
          <p className="ops-meta-value">{formatMaybeDate(latestDischarge?.discharged_at)}</p>
          <p className="hint">
            {latestDischarge
              ? `${latestDischarge.hospital}${latestDischarge.followup_date ? ` · follow-up ${latestDischarge.followup_date}` : ' · no follow-up'}`
              : 'No discharge event'}
          </p>
        </div>
      </div>

      <div className="ops-meta ops-meta-row">
        <div>
          <span className="ops-meta-label">Status</span>
          <select
            aria-label="Case status"
            value={status}
            onChange={(e) => onStatus(patient.id, e.target.value)}
          >
            <option value="open">Open</option>
            <option value="progress">In progress</option>
            <option value="done">Done</option>
          </select>
        </div>
        <div>
          <span className="ops-meta-label">Next</span>
          <p className="ops-meta-value">{nextActionFor(patient)}</p>
        </div>
      </div>

      <div className="ops-callout">
        <strong>Why in queue</strong>
        <p>{reasonFor(patient)}</p>
      </div>

      <div className="drill-stats" aria-label="Patient summary stats">
        <div className="drill-stat">
          <span className="drill-stat-value">{detail ? detail.discharge_count : '—'}</span>
          <span className="drill-stat-label">Discharges</span>
        </div>
        <div className="drill-stat">
          <span className="drill-stat-value">{detail ? detail.fill_count : '—'}</span>
          <span className="drill-stat-label">Fills</span>
        </div>
        <div className="drill-stat">
          <span className="drill-stat-value">{detail ? detail.alert_count : '—'}</span>
          <span className="drill-stat-label">Alerts</span>
        </div>
        <div className="drill-stat">
          <span className="drill-stat-value">{detail ? detail.care_gap_count : '—'}</span>
          <span className="drill-stat-label">Care gaps</span>
        </div>
      </div>

      {mapGaps.length > 0 && (
        <p className="gaps">
          <strong>Care gap:</strong> {mapGaps.map((g) => g.name).join(', ')}
          {careGaps.length > 0 && <> · written back</>}
        </p>
      )}

      <h3>Problems</h3>
      {!detail && <p className="conditions">Loading problems…</p>}
      {detail && problems.length === 0 && (
        <p className="conditions">No non-sensitive conditions on the graph.</p>
      )}
      <ul className="problem-list">
        {problems.map((p) => (
          <li key={p.code} className={p.care_gap ? 'is-gap' : ''}>
            <div className="problem-top">
              <strong>{p.name}</strong>
              <code>{p.code}</code>
            </div>
            <p className="muted">
              {p.care_gap
                ? 'Missing TREATS edge on care team'
                : `Treated by ${ (p.treating || []).join(', ') || 'care team' }`}
              {writtenGapNames.has(p.name) ? ' · HAS_CARE_GAP written' : ''}
              {p.followup_days != null ? ` · follow-up window ${p.followup_days}d` : ''}
            </p>
          </li>
        ))}
      </ul>

      {fills.length > 0 && (
        <>
          <h3>Pharmacy fills</h3>
          <ul className="fill-log">
            {fills.map((f) => (
              <li key={f.drug}>
                <strong>{f.drug}</strong>
                {' · '}
                <span className={`fill-status ${f.status}`}>{f.status}</span>
                {f.filled_at ? ` · filled ${f.filled_at}` : f.days_ago != null ? ` · last known ${f.days_ago}d ago` : ''}
              </li>
            ))}
          </ul>
        </>
      )}

      {measures.length > 0 && (
        <>
          <h3>Recent measures</h3>
          <ul className="measure-list">
            {measures.map((m, i) => (
              <li key={`${m.measure}-${m.date}-${i}`}>
                <strong>{m.measure}</strong>
                <span className="muted">
                  {' '}{m.value}{m.unit ? ` ${m.unit}` : ''} · {m.date}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}

      <h3>Care team</h3>
      {!detail && <p className="conditions">Loading…</p>}
      {detail && team.length === 0 && mapGaps.length === 0 && <p className="conditions">No providers on file.</p>}
      <ul className="ops-team">
        {team.map((m) => (
          <li key={m.id}>
            <span className="ops-team-name">{m.name}</span>
            <span className="muted">{m.role}{m.specialty ? ` · ${m.specialty}` : ''}</span>
          </li>
        ))}
      </ul>

      <div className="ops-actions">
        {isRunnableRisk(patient.risk) && (
          <button
            type="button"
            className="primary"
            onClick={() => onOpenDemo(patient, { run: true })}
          >
            Run agent →
          </button>
        )}
        <button
          type="button"
          className={isRunnableRisk(patient.risk) ? 'ghost' : 'primary'}
          onClick={() => onOpenDemo(patient, { run: false })}
        >
          Open graph →
        </button>
      </div>
    </section>
  )
}

function statusLabel(status) {
  if (status === 'progress') return 'In progress'
  if (status === 'done') return 'Done'
  return 'Open'
}

function OpsView({
  rows, loading, selected, setSelected, error, statuses, setStatus,
  onOpenDemo, onRunAgent, onError,
}) {
  const [filter, setFilter] = useState('action')

  const rowsForFilter = (nextFilter) => {
    if (nextFilter === 'action') return rows.filter((r) => r.risk === 'HIGH' || r.risk === 'MEDIUM')
    if (nextFilter === 'stable') return rows.filter((r) => r.risk === 'LOW')
    return rows
  }

  const filtered = useMemo(() => rowsForFilter(filter), [rows, filter])

  const actionCount = rows.filter((r) => r.risk === 'HIGH').length
  const selectedRunnable = selected && isRunnableRisk(selected.risk)
  const runLabel = selectedRunnable
    ? `Run agent · ${selected.name.split(' ')[0]}`
    : 'Run agent'

  const selectInFilter = (list) => {
    if (!list.length) {
      setSelected(null)
      return
    }
    if (selected && list.some((r) => r.id === selected.id)) return
    setSelected(list[0])
  }

  // Initial / panel reload: land on someone in the active filter.
  useEffect(() => {
    selectInFilter(filtered)
  }, [rows])

  const setQueueFilter = (next) => {
    setFilter(next)
    selectInFilter(rowsForFilter(next))
  }

  return (
    <main className="page ops-page">
      <header className="topbar ops-topbar">
        <div>
          <p className="eyebrow">Cascade</p>
          <h1>Work queue</h1>
        </div>
        <div className="topbar-actions">
          <button
            type="button"
            className="primary"
            onClick={() => onRunAgent(selected)}
            disabled={!rows.some((r) => isRunnableRisk(r.risk))}
            title={!selectedRunnable && selected ? 'Select a HIGH or MEDIUM case' : undefined}
          >
            {runLabel}
          </button>
        </div>
      </header>

      {error && <p className="error">Relate error: {error}</p>}

      <div className="ops-summary">
        <div className="ops-summary-card accent-high">
          <span className="ops-summary-value">{actionCount}</span>
          <span className="ops-summary-label">Need follow-up</span>
        </div>
        <div className="ops-summary-card accent-medium">
          <span className="ops-summary-value">{rows.filter((r) => r.risk === 'MEDIUM').length}</span>
          <span className="ops-summary-label">Booked</span>
        </div>
        <div className="ops-summary-card">
          <span className="ops-summary-value">{rows.length}</span>
          <span className="ops-summary-label">Panel</span>
        </div>
      </div>

      <div className="layout ops-layout">
        <section className="card ops-queue">
          <div className="ops-queue-head">
            <h2>Queue <span className="count">· {filtered.length}</span></h2>
            <div className="ops-filters" role="tablist" aria-label="Queue filter">
              {QUEUE_FILTERS.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  role="tab"
                  aria-selected={filter === f.id}
                  className={filter === f.id ? 'active' : ''}
                  onClick={() => setQueueFilter(f.id)}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>

          <div className="panel-scroll">
            <table className="ops-table">
              <thead>
                <tr>
                  <th>Patient</th>
                  <th>Priority</th>
                  <th>Why</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {loading && Array.from({ length: 5 }, (_, i) => (
                  <tr key={i} className="skeleton">
                    <td><span style={{ width: '70%' }} /></td>
                    <td><span style={{ width: 48 }} /></td>
                    <td><span style={{ width: '90%' }} /></td>
                    <td><span style={{ width: 56 }} /></td>
                  </tr>
                ))}
                {filtered.map((r) => (
                  <tr
                    key={r.id}
                    tabIndex={0}
                    role="button"
                    aria-pressed={r.id === selected?.id}
                    onClick={() => setSelected(r)}
                    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSelected(r) } }}
                    className={[
                      r.id === selected?.id ? 'selected' : '',
                      r.risk === 'HIGH' ? 'risk-high' : '',
                    ].filter(Boolean).join(' ')}
                  >
                    <td>
                      <div className="ops-patient-cell">
                        <strong title={r.name}>{r.name}</strong>
                        <span className="muted" title={r.hospital || 'No recent facility'}>
                          {r.hospital || 'No recent facility'}
                        </span>
                      </div>
                    </td>
                    <td><span className={`badge ${r.risk.toLowerCase()}`}>{r.risk}</span></td>
                    <td className="muted">{reasonFor(r)}</td>
                    <td>
                      <span className={`status-chip ${statuses[r.id] || 'open'}`}>
                        {statusLabel(statuses[r.id] || 'open')}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        {selected
          ? (
            <OpsCase
              key={selected.id}
              patient={selected}
              status={statuses[selected.id] || 'open'}
              onStatus={setStatus}
              onOpenDemo={onOpenDemo}
              onError={onError}
            />
          )
          : (
            <div className="card empty">
              <strong>Select a case</strong>
              Open a patient from today’s queue to review coverage and next actions.
            </div>
          )}
      </div>

      <div className="otel-ops-slot">
        <TraceTimeline patientId={selected?.id || null} defaultOpen={false} />
      </div>
    </main>
  )
}

function App() {
  const [view, setView] = useState('ops')
  const [rows, setRows] = useState([])
  const [selected, setSelected] = useState(null)
  const [error, setError] = useState(null)
  const [statuses, setStatuses] = useState({})

  useEffect(() => {
    const since = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10)
    cypher(PANEL, { manager: MANAGER, since })
      .then((result) => setRows(result.sort((a, b) => RISKS.indexOf(a.risk) - RISKS.indexOf(b.risk) || a.name.localeCompare(b.name))))
      .catch((e) => setError(e.message))
  }, [])

  const setStatus = (id, status) => setStatuses((prev) => ({ ...prev, [id]: status }))

  const openDemo = async (patient, { run = false } = {}) => {
    // Flip into the graph demo immediately so the CTA doesn't feel stuck on Work queue.
    setSelected({ ...patient, nonce: Date.now() })
    setView('demo')
    if (!run) return
    try {
      await simulateNotification(patient.id)
      setSelected({ ...patient, nonce: Date.now() })
    } catch (e) {
      setError(e.message)
    }
  }

  const runAgentFor = async (preferred = null) => {
    const patient = pickRunnablePatient(rows, preferred)
    if (!patient) {
      setError('Pick a HIGH or MEDIUM case to run the agent.')
      return
    }
    await openDemo(patient, { run: true })
  }

  return (
    <div className="shell">
      <div className="shell-bar">
        <ViewSwitch view={view} onChange={setView} />
      </div>
      {view === 'ops' && (
        <OpsView
          rows={rows}
          loading={!rows.length && !error}
          selected={selected}
          setSelected={setSelected}
          error={error}
          statuses={statuses}
          setStatus={setStatus}
          onOpenDemo={openDemo}
          onRunAgent={runAgentFor}
          onError={setError}
        />
      )}
      {view === 'demo' && (
        <DemoView
          rows={rows}
          loading={!rows.length && !error}
          selected={selected}
          setSelected={setSelected}
          error={error}
          setError={setError}
          onBack={() => setView('ops')}
          onRunAgent={runAgentFor}
        />
      )}
      {view === 'dashboard' && (
        <DashboardView
          onError={setError}
          onOpenSession={(patientId) => {
            const patient = rows.find((r) => r.id === patientId)
            if (patient) {
              setSelected({ ...patient, nonce: Date.now() })
              setView('demo')
            }
          }}
        />
      )}
    </div>
  )
}

createRoot(document.getElementById('root')).render(<App />)
