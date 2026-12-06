import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import './style.css'

const MANAGER = 'cm1'
const RISKS = ['HIGH', 'MEDIUM', 'LOW']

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
  RETURN team, discharges, conditions, map_gaps, collect(g {.code, .name}) AS care_gaps`

// The simulated notification: an OPEN alert that workflow.py hands to the LLM agent. Keep in sync with FIRE there.
const FIRE = `
  MATCH (:CareManager {id: $manager})-[:MANAGES]->(p:Patient {id: $patient})
  CREATE (a:Alert {id: $id, reason: $reason, status: 'OPEN', created_at: $now})-[:FOR]->(p)
  RETURN a.id AS id`

const LATEST_ALERT = `
  MATCH (a:Alert)-[:FOR]->(:Patient {id: $id})
  RETURN a.status AS status, a.summary AS summary, a.outreach AS outreach, a.steps AS steps, a.error AS error
  ORDER BY a.created_at DESC LIMIT 1`

// C. How two patients connect through shared providers.
const PATH = `
  MATCH path = shortestPath((:Patient {id: $a})-[:CARED_BY*..6]-(:Patient {id: $b}))
  RETURN [n IN nodes(path) | n.name] AS names`

// Runs one statement through the Vite proxy and returns rows as objects.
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

// Simulates an incoming discharge notification for a managed patient.
const simulateNotification = (patientId) =>
  cypher(FIRE, {
    manager: MANAGER, patient: patientId, id: crypto.randomUUID(),
    reason: 'Simulated discharge notification', now: new Date().toISOString(),
  })

function Panel({ rows, loading, selected, onSelect }) {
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

// A text label on a white pill; the pill width is estimated from the text length.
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

// Patient in the center, providers on a circle, role on each edge.
function CareTeamGraph({ patient, team }) {
  const cx = 200, cy = 170, radius = 120
  return (
    <div className="graph">
      <svg viewBox="0 0 400 340" width="100%">
        {team.map((provider, i) => {
          const angle = (2 * Math.PI * i) / team.length - Math.PI / 2
          const x = cx + radius * Math.cos(angle)
          const y = cy + radius * Math.sin(angle)
          return (
            <g key={provider.id} className="member">
              <line className="edge" x1={cx} y1={cy} x2={x} y2={y} />
              <Label x={(cx + x) / 2} y={(cy + y) / 2} text={provider.role.toUpperCase()} kind="role" />
              <circle className="node provider" cx={x} cy={y} r="8" />
              <Label x={x} y={y + 28} text={provider.name} kind="provider" />
            </g>
          )
        })}
        <circle className={`node patient ${patient.risk.toLowerCase()}`} cx={cx} cy={cy} r="13" />
        <Label x={cx} y={cy + 34} text={patient.name} kind="patient" />
      </svg>
    </div>
  )
}

// Simulates a notification for this patient and shows what the LLM agent did with it.
function AlertBox({ patient, onError, onTriaged }) {
  const [alert, setAlert] = useState(null)
  const load = () => cypher(LATEST_ALERT, { id: patient.id }).then((r) => setAlert(r[0] ?? null)).catch(onError)
  const working = alert?.status === 'OPEN' || alert?.status === 'RUNNING'

  useEffect(() => { load() }, [])

  // Poll until the worker has handled the alert; an LLM run takes several seconds.
  useEffect(() => {
    if (!working) return
    const timer = setInterval(load, 1500)
    return () => clearInterval(timer)
  }, [working])

  // Refresh map gaps when the run starts (old writebacks cleared) and when it finishes (new ones written).
  useEffect(() => {
    if (alert?.status === 'RUNNING' || alert?.status === 'TRIAGED') onTriaged?.()
    if (alert?.status === 'TRIAGED') {
      document.querySelector('.agent')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    }
  }, [alert?.status])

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
      {alert?.status === 'OPEN' && (
        <p className="status wait">
          Notification received — waiting for the worker. In another terminal run: <code>python3 workflow.py run</code>
        </p>
      )}
      {alert?.status === 'RUNNING' && (
        <p className="status wait">Agent running: reading the graph map, fetching what it needs, writing care gaps back…</p>
      )}
      {alert?.status === 'FAILED' && <p className="status fail">Agent failed: {alert.error}</p>}
      {alert?.status === 'TRIAGED' && (
        <>
          <h3>What the agent chose to look up</h3>
          <ol className="steps">{alert.steps.map((step, i) => <li key={i}><code>{step}</code></li>)}</ol>
          <h3>Summary</h3>
          <div className="prose">{alert.summary}</div>
          <h3>Outreach draft</h3>
          <div className="prose outreach">{alert.outreach}</div>
        </>
      )}
    </div>
  )
}

// Remounted per patient (see key in App), so its state resets on selection.
function Detail({ patient, rows, onError }) {
  const [context, setContext] = useState(null)
  const [target, setTarget] = useState('')
  const [path, setPath] = useState(null)

  const loadContext = () =>
    cypher(CONTEXT, { id: patient.id })
      .then((r) => setContext(r[0]))
      .catch(onError)

  useEffect(() => { loadContext() }, [])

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
        <CareTeamGraph patient={patient} team={team} />
      ) : (
        <div className="graph graph-loading" aria-hidden="true" />
      )}
      <AlertBox patient={patient} onError={onError} onTriaged={loadContext} />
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

function App() {
  const [rows, setRows] = useState([])
  const [selected, setSelected] = useState(null)
  const [error, setError] = useState(null)

  useEffect(() => {
    const since = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10)
    cypher(PANEL, { manager: MANAGER, since })
      .then((result) => setRows(result.sort((a, b) => RISKS.indexOf(a.risk) - RISKS.indexOf(b.risk) || a.name.localeCompare(b.name))))
      .catch((e) => setError(e.message))
  }, [])

  // "Try me": always Grace Tanaka (pt07) when she is HIGH — the recorded demo path (diabetes care gap).
  const tryMe = async () => {
    const high = rows.filter((r) => r.risk === 'HIGH')
    const patient = high.find((r) => r.id === 'pt07') || high[0]
    if (!patient) return
    try {
      await simulateNotification(patient.id)
      setSelected({ ...patient, nonce: Date.now() }) // a new nonce remounts the detail so it loads the new alert
    } catch (e) {
      setError(e.message)
    }
  }

  return (
    <main className="page">
      <header className="topbar">
        <div>
          <h1>Care panel</h1>
          <p className="subtitle">Missing edges are care gaps. The agent reads the map, then writes them back.</p>
        </div>
        <button className="primary" onClick={tryMe} disabled={!rows.some((r) => r.risk === 'HIGH')}>
          Try me · Grace Tanaka
        </button>
      </header>
      {error && <p className="error">Relate error: {error}</p>}
      <div className="layout">
        <Panel rows={rows} loading={!rows.length && !error} selected={selected} onSelect={setSelected} />
        {selected
          ? <Detail key={`${selected.id}-${selected.nonce}`} patient={selected} rows={rows} onError={(e) => setError(e.message)} />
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

createRoot(document.getElementById('root')).render(<App />)
