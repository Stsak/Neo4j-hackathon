import { useEffect, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import './style.css'

const MANAGER = 'cm1'
const RISKS = ['HIGH', 'MEDIUM', 'LOW']
const QUEUE_FILTERS = [
  { id: 'action', label: 'Needs action' },
  { id: 'all', label: 'All patients' },
  { id: 'stable', label: 'Stable' },
]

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

function reasonFor(row) {
  if (row.risk === 'HIGH') return 'Discharge with no follow-up scheduled'
  if (row.risk === 'MEDIUM') return 'Post-discharge follow-up on calendar'
  return 'No recent discharge in window'
}

function nextActionFor(row) {
  if (row.risk === 'HIGH') return 'Schedule follow-up · check care-team coverage'
  if (row.risk === 'MEDIUM') return 'Confirm follow-up kept · review meds'
  return 'Routine outreach only'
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
        Graph demo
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
  const steps = selected?.steps || []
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
          <p className="eyebrow">Agent observability</p>
          <h1>Session dashboard</h1>
          <p className="subtitle">
            Each discharge alert is a session: status, tool-call trace, gaps written, and summary.
          </p>
        </div>
        <div className="topbar-actions">
          <button type="button" onClick={load} disabled={loading}>Refresh</button>
        </div>
      </header>

      {(error) && <p className="error">Relate error: {error}</p>}

      <div className="ops-summary dash-summary">
        <div className="ops-summary-card">
          <span className="ops-summary-value">{counts.total}</span>
          <span className="ops-summary-label">Sessions</span>
        </div>
        <div className="ops-summary-card">
          <span className="ops-summary-value">{counts.watching}</span>
          <span className="ops-summary-label">Fill watching</span>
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
        <section className="card">
          <h2>Sessions <span className="count">· {sessions.length}</span></h2>
          {loading && !sessions.length && <p className="conditions">Loading sessions…</p>}
          {!loading && !sessions.length && (
            <p className="conditions">No agent sessions yet. Run Try me on Grace to create one.</p>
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
                    {(s.steps || []).length} tool call{(s.steps || []).length === 1 ? '' : 's'}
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
      <h2>Panel <span className="count">· {rows.length} patients</span></h2>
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
                <Label x={(cx + x) / 2} y={(cy + y) / 2} text="MISSING TREATS" kind="role" />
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
        <p className="graph-caption">
          Dashed edges are care gaps: a condition on the patient with no <code>TREATS</code> link from the care team.
        </p>
      )}
    </div>
  )
}

const AGENT_PHASES = [
  { id: 'map', label: 'Read map' },
  { id: 'traverse', label: 'Traverse graph' },
  { id: 'signals', label: 'Pull signals' },
  { id: 'write', label: 'Write gaps' },
  { id: 'outreach', label: 'Draft outreach' },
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

  const liveSteps = alert?.steps || []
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
          disabled={working}
        >
          {working ? 'Agent working…' : 'Simulate discharge notification'}
        </button>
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
        <p className="status wait">
          Notification received — waiting for the worker. In another terminal run: <code>python3 workflow.py run</code>
        </p>
      )}
      {alert?.status === 'RUNNING' && (
        <p className="status wait">
          Live agentic loop on Relate
          {alert.phase ? <> · phase <code>{alert.phase}</code></> : null}
          : traverse condition paths, pull only needed signals, write missing TREATS gaps as <code>HAS_CARE_GAP</code>…
        </p>
      )}
      {watching && (
        <div className="watch-banner">
          <strong>12-hour fill watch</strong>
          <p>
            Agent keeps re-calling <code>fetch_external(pharmacy_fills)</code> until{' '}
            {alert.watch_until ? new Date(alert.watch_until).toLocaleString() : 'the window closes'}.
            {alert.watch_note ? <> · {alert.watch_note}</> : null}
          </p>
          <div className="watch-actions">
            <button type="button" className="primary" disabled={fillBusy || metforminFilled} onClick={markMetforminFilled}>
              {metforminFilled ? 'Metformin marked filled' : 'Demo: mark metformin filled'}
            </button>
            <button type="button" disabled={fillBusy} onClick={forceCheck}>
              Check fills now
            </button>
          </div>
        </div>
      )}
      {(working || watching) && liveSteps.length > 0 && (
        <>
          <h3>{watching ? 'Tool calls (including watch re-checks)' : 'Live tool calls'}</h3>
          <ol className="steps">{liveSteps.map((step, i) => <li key={i}><code>{step}</code></li>)}</ol>
        </>
      )}
      {alert?.status === 'FAILED' && <p className="status fail">Agent failed: {alert.error}</p>}
      {settled && (
        <>
          <div className="coord-packet">
            <strong>{watching ? 'Coordinating · fill watch open' : 'Ready to coordinate'}</strong>
            <ul>
              <li>Chart chase replaced by graph traversal + selective retrieval</li>
              {writtenGaps.length > 0
                ? <li>Care gaps written back: <strong>{writtenGaps.join(', ')}</strong></li>
                : <li>No missing TREATS edges written this run</li>}
              <li>
                {watching
                  ? 'Pharmacy fills stay on a 12h watch — re-check even after a successful pull'
                  : 'Outreach draft ready for the care manager to send'}
              </li>
            </ul>
          </div>
          {!watching && (
            <>
              <h3>What the agent chose to look up</h3>
              <ol className="steps">{liveSteps.map((step, i) => <li key={i}><code>{step}</code></li>)}</ol>
            </>
          )}
          <h3>Summary</h3>
          <div className="prose">{alert.summary}</div>
          <h3>Outreach draft</h3>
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
          <strong>Care gap on the map:</strong>{' '}
          {mapGaps.map((g) => g.name).join(', ')}
          {' '}— no treating specialist on the care team
          {writtenNames.length > 0 && <> · agent wrote <strong>{writtenNames.join(', ')}</strong> back to the graph</>}
        </p>
      )}
      {mapGaps.length === 0 && writtenNames.length > 0 && (
        <p className="gaps"><strong>Agent writeback:</strong> {writtenNames.join(', ')}</p>
      )}
      <h3>Care team map</h3>
      {context ? (
        <CareTeamGraph patient={patient} team={team} gaps={mapGaps} />
      ) : (
        <div className="graph graph-loading" aria-hidden="true" />
      )}
      <h3>Pharmacy fills on the graph</h3>
      {!context && <p className="conditions">Loading…</p>}
      {context && fills.length === 0 && (
        <p className="conditions">No Fill nodes yet — the agent seeds them on the first pharmacy_fills tool call.</p>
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
      <div className="path-row">
        <label htmlFor="path-target">Shared-provider path</label>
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
    </section>
  )
}

function DemoView({ rows, loading, selected, setSelected, error, setError, onBack, tryMe }) {
  return (
    <main className="page demo-page">
      <header className="topbar">
        <div>
          <p className="eyebrow">Graph demo · Relate by Neo4j</p>
          <h1>Care panel</h1>
          <p className="subtitle">
            Care gaps are missing <code>TREATS</code> edges. The agentic workflow traverses the map, pulls signals, writes <code>HAS_CARE_GAP</code>, then drafts outreach.
          </p>
        </div>
        <div className="topbar-actions">
          <button type="button" onClick={onBack}>← Work queue</button>
          <button className="primary" onClick={tryMe} disabled={!rows.some((r) => r.risk === 'HIGH')}>
            Try me · Grace Tanaka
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
              <strong>Pick a patient</strong>
              Select a row, or press Try me to open Grace Tanaka’s discharge path.
              <p className="hint">HIGH risk = recent discharge with no follow-up scheduled.</p>
            </div>
          )}
      </div>
    </main>
  )
}

function OpsCase({ patient, status, onStatus, onOpenDemo, onError }) {
  const [context, setContext] = useState(null)

  useEffect(() => {
    let cancelled = false
    setContext(null)
    cypher(CONTEXT, { id: patient.id })
      .then((r) => { if (!cancelled) setContext(r[0]) })
      .catch((e) => { if (!cancelled) onError(e.message) })
    // Re-read the graph periodically so writeback / clears don't leave a stale banner.
    const timer = setInterval(() => {
      cypher(CONTEXT, { id: patient.id })
        .then((r) => { if (!cancelled) setContext(r[0]) })
        .catch(() => {})
    }, 4000)
    return () => { cancelled = true; clearInterval(timer) }
  }, [patient.id])

  const mapGaps = context?.map_gaps || []
  const writtenNames = (context?.care_gaps || []).map((g) => g.name)
  const team = context?.team || []
  const discharges = [...(context?.discharges || [])].sort((a, b) => b.discharged_at.localeCompare(a.discharged_at))
  const conditions = context?.conditions || []
  const latest = discharges[0]

  return (
    <section className="card ops-case">
      <div className="detail-head">
        <div>
          <p className="eyebrow">Case</p>
          <h2>{patient.name}</h2>
        </div>
        <span className={`badge ${patient.risk.toLowerCase()}`}>{patient.risk}</span>
      </div>

      <div className="ops-meta">
        <div>
          <span className="ops-meta-label">Assigned</span>
          <span>You · Care manager</span>
        </div>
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
      </div>

      <p className="conditions">
        {context
          ? `Conditions: ${conditions.map((c) => c.name).join(', ') || 'none recorded'}`
          : 'Loading chart…'}
      </p>

      <div className="ops-callout">
        <strong>Why it’s in the queue</strong>
        <p>{reasonFor(patient)}</p>
        <p className="hint">Next: {nextActionFor(patient)}</p>
      </div>

      {mapGaps.length > 0 && (
        <p className="gaps">
          <strong>Missing TREATS edge:</strong>{' '}
          {mapGaps.map((g) => g.name).join(', ')} — on the patient, not covered by anyone on the care team
          {writtenNames.length > 0 && <> · agent wrote <strong>{writtenNames.join(', ')}</strong> back as <code>HAS_CARE_GAP</code></>}
        </p>
      )}

      <h3>Care team on the graph</h3>
      {context ? (
        <CareTeamGraph patient={patient} team={team} gaps={mapGaps} />
      ) : (
        <div className="graph graph-loading" aria-hidden="true" />
      )}
      {!context && <p className="conditions">Loading…</p>}
      {context && team.length === 0 && mapGaps.length === 0 && <p className="conditions">No providers on file.</p>}
      <ul className="ops-team">
        {team.map((m) => (
          <li key={m.id}>
            <span className="ops-team-name">{m.name}</span>
            <span className="muted">{m.role}{m.specialty ? ` · ${m.specialty}` : ''}</span>
          </li>
        ))}
      </ul>

      <h3>Latest discharge</h3>
      {!context && <p className="conditions">Loading…</p>}
      {context && !latest && <p className="conditions">None in the active window.</p>}
      {latest && (
        <p className="ops-discharge">
          {latest.discharged_at} · {latest.hospital} ·{' '}
          {latest.followup_date
            ? `follow-up ${latest.followup_date}`
            : <span className="flag">no follow-up scheduled</span>}
        </p>
      )}

      <div className="ops-actions">
        <button
          type="button"
          className="primary"
          onClick={() => onOpenDemo(patient, { run: false })}
        >
          Inspect on graph map →
        </button>
        <p className="hint">
          Flip into the demo view to see missing edges and the agent. Use See how it works / Try me to fire a new alert.
        </p>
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
  onOpenDemo, onOpenGraceDemo, onError,
}) {
  const [filter, setFilter] = useState('action')

  const rowsForFilter = (nextFilter) => {
    if (nextFilter === 'action') return rows.filter((r) => r.risk === 'HIGH' || r.risk === 'MEDIUM')
    if (nextFilter === 'stable') return rows.filter((r) => r.risk === 'LOW')
    return rows
  }

  const filtered = useMemo(() => rowsForFilter(filter), [rows, filter])

  const actionCount = rows.filter((r) => r.risk === 'HIGH').length

  const selectInFilter = (list) => {
    if (!list.length) {
      setSelected(null)
      return
    }
    if (selected && list.some((r) => r.id === selected.id)) return
    const grace = list.find((r) => r.id === 'pt07')
    setSelected(grace || list[0])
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
          <p className="eyebrow">Cascade · Care coordination</p>
          <h1>Work queue</h1>
          <p className="subtitle">
            Spend time coordinating care — not digging charts. Risk and coverage come from the Relate graph; the agent retrieves what you need and writes gaps back.
          </p>
        </div>
        <div className="topbar-actions">
          <button
            type="button"
            className="primary"
            onClick={onOpenGraceDemo}
            disabled={!rows.some((r) => r.id === 'pt07' || r.risk === 'HIGH')}
          >
            See how it works · Grace
          </button>
        </div>
      </header>

      {error && <p className="error">Relate error: {error}</p>}

      <div className="story-strip">
        <div>
          <strong>Without this</strong>
          <p>Chase notes, claims, and meds by hand after every discharge.</p>
        </div>
        <div>
          <strong>With Relate + agent</strong>
          <p>Missing <code>TREATS</code> edges surface as care gaps; the agent drafts outreach you can act on.</p>
        </div>
      </div>

      <div className="ops-summary">
        <div className="ops-summary-card">
          <span className="ops-summary-value">{actionCount}</span>
          <span className="ops-summary-label">Need follow-up</span>
        </div>
        <div className="ops-summary-card">
          <span className="ops-summary-value">{rows.filter((r) => r.risk === 'MEDIUM').length}</span>
          <span className="ops-summary-label">Follow-up booked</span>
        </div>
        <div className="ops-summary-card">
          <span className="ops-summary-value">{rows.length}</span>
          <span className="ops-summary-label">On your panel</span>
        </div>
      </div>

      <div className="layout ops-layout">
        <section className="card">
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
                        <strong>{r.name}</strong>
                        <span className="muted">{r.hospital || 'No recent facility'}</span>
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

  const openGraceDemo = async () => {
    const patient = rows.find((r) => r.id === 'pt07') || rows.find((r) => r.risk === 'HIGH')
    if (!patient) return
    await openDemo(patient, { run: true })
  }

  const tryMe = async () => {
    const high = rows.filter((r) => r.risk === 'HIGH')
    const patient = high.find((r) => r.id === 'pt07') || high[0]
    if (!patient) return
    await openDemo(patient, { run: true })
  }

  return (
    <div className="shell">
      <div className="shell-bar">
        <ViewSwitch view={view} onChange={setView} />
        <span className="shell-note">
          {view === 'ops' && 'Coordinator workspace'}
          {view === 'demo' && 'Thesis view · missing edges + agent'}
          {view === 'dashboard' && 'Agent sessions · tool-call traces'}
        </span>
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
          onOpenGraceDemo={openGraceDemo}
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
          tryMe={tryMe}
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
