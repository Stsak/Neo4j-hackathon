# Cascade: care coordination on Relate, with an agentic workflow on the graph

Care coordinators should spend time coordinating care — scheduling the right specialist, closing follow-ups, reaching the patient — not digging charts, claims, and med lists after every discharge.

**Cascade** is a care-manager work queue on [Relate by Neo4j](https://relatedb.ai): risk and coverage come from the graph, and an LLM agent runs an agentic workflow on discharge alerts so the coordinator gets a coordination packet instead of a retrieval chore.

A care manager owns a panel of 20 patients. The **Work queue** prioritizes who needs action. Risk is computed live from the graph: **HIGH** is a discharge in the last 30 days with no follow-up scheduled, **MEDIUM** is a recent discharge with a follow-up scheduled, and **LOW** is no recent discharge. The **Graph demo** shows the same patient as a care-team map: conditions, providers, discharge events, shared-provider paths, and **care gaps as missing `TREATS` edges**.

**The agent.** Press **Try me** (or **Simulate notification** on a patient) to simulate an incoming discharge notification. An LLM agent then takes over:

1. It reads the patient's graph map: care team, discharge events and conditions.
2. It decides which conditions to follow. Each condition has its own path in the graph: the measure it is monitored by (A1C for diabetes, ejection fraction for heart failure, eGFR for kidney disease), the patient's history on that measure, and the providers who treat it. A condition with no treating provider on the care team is a **care gap**, a missing edge.
3. It decides whether to fetch external data: claims and pharmacy fills (a synthetic feed in `data/external.json`, standing in for payer and pharmacy APIs) and a live openFDA drug recall lookup.
4. It writes a summary tailored to the patient's condition types and an outreach draft. The UI shows the tools the agent chose to call, in order.
5. **Writeback.** When a traversed condition has no treating provider on the care team, the agent writes `(Patient)-[:HAS_CARE_GAP]->(Condition)` (and `(Alert)-[:FLAGGED_GAP]->(Condition)`). The patient view also shows **care gaps on the map** as soon as you open them (missing `TREATS` edge on the care team), and marks them when the agent writes them back.
6. **12-hour fill watch (30 min for demo).** After the first triage the alert stays **WATCHING** — product story is 12 hours; local demo defaults to 30 minutes and re-checks fills about every 20 seconds (`WATCH_HOURS` / `WATCH_POLL_SECONDS`). The worker keeps re-calling `fetch_external(pharmacy_fills)` (fills live as `(Patient)-[:HAS_FILL]->(Fill)` on Relate). Even after a successful pull it checks again; if status changes, it appends a **Fill watch update** to the summary. Demo control: **Mark metformin filled** then **Check fills now**.

The model chooses what to fetch; there is no fixed sequence in the code.

Built on [Relate by Neo4j](https://relatedb.ai) for the Relate by Neo4j Hackathon 2026. All patient data is synthetic.

## Graph model

`(CareManager)-[:MANAGES]->(Patient)-[:CARED_BY {role}]->(Provider)`, `(Patient)-[:HAD_DISCHARGE]->(DischargeEvent)`, `(Patient)-[:HAS_CONDITION]->(Condition)`, `(Provider)-[:TREATS]->(Condition)`, `(Condition)-[:MONITORED_BY]->(Measure)`, `(Patient)-[:MEASURED {value, date}]->(Measure)`, `(Alert)-[:FOR]->(Patient)`, agent writeback `(Patient)-[:HAS_CARE_GAP]->(Condition)` / `(Alert)-[:FLAGGED_GAP]->(Condition)`, and pharmacy watch `(Patient)-[:HAS_FILL]->(Fill)`. A care gap is a condition on the patient with **no** care-team provider `TREATS` edge.

**Sensitivity guardrail.** A sensitive condition (Depression, in the seed data) carries `sensitive: true`. Every graph read the agent can make has the one line `WHERE NOT coalesce(c.sensitive, false)`, so tagged conditions never reach the model, even if it guesses a code. The agent is also bound to the alerted patient in code and cannot ask for another.

## Configure the model

The agent calls the xAI Grok API (OpenAI-compatible chat completions with tool calling). `agent.py` loads `.env` from the project root. A variable already exported in the shell wins over the file.

```bash
# .env  (gitignored — put the real key in this file, not in chat or git)
LLM_MODEL=grok-4.7
LLM_BASE_URL=https://api.x.ai/v1
LLM_API_KEY=your-xai-api-key-here
```

Without `LLM_MODEL` the alert is marked FAILED and the UI shows why. A placeholder key reaches the Grok host and is rejected until you replace it.

## Demo (happy path)

Needs the `relate` CLI, Python 3.9+, Node 18+, a filled-in `.env`, and (for the live trace timeline) `pip install -r requirements.txt`.

```bash
export RELATE_AUTH=relate:demo
pip install -r requirements.txt                 # OpenTelemetry + FastAPI for the in-app timeline
relate serve --http 7474 --database ./care.rl   # terminal 1
python3 ingest.py && python3 workflow.py run    # terminal 2 (re-ingest before any recording)
cd ui && npm install && npm run dev             # terminal 3 → open the printed URL
```

Start in the **Work queue**. Open **Grace Tanaka**, review the patient drill-down (dates, fills, problems, care-team map with the dashed diabetes gap), then **Run agent →** / **Open graph →**. HIGH and MEDIUM cases can run the agent; LOW is view-only. Open **Dashboard** for session summaries. Full timed talk track: [`DEMO_SCRIPT.md`](./DEMO_SCRIPT.md).

**Expected on pt07:** map shows a Type 2 diabetes care gap (no endocrinologist). The agent traverses diabetes and CKD, pulls pharmacy fills, looks up metformin (and usually losartan), writes `HAS_CARE_GAP` for diabetes, and drafts outreach about the rising A1C and overdue fill. Depression never appears. Trace timeline shows one `agent.turn` per think-act iteration under `workflow.alert`.

**Re-run `python3 ingest.py` right before a recording.** Dates in `data/` are relative to ingest day; an old ingest slowly turns MEDIUM patients LOW.

## Try it

- **UI:** Work queue first; flip to Graph demo for Grace. **Try me** / **Simulate discharge notification** run the agent. Watch steps, summary, outreach, and the care-gap banner.
- **CLI:** `python3 workflow.py fire pt07 && python3 workflow.py run --once` (only `pt01`–`pt20`).
- **Eval:** `python3 evals/run.py --graph` (cheap) or `--smoke` (one live Grok run).

## Eval / benchmark

Cases live in `evals/agent_cases.json`. The runner is `evals/run.py` (stdlib only):

```bash
python3 evals/run.py --graph    # no LLM: expected care gaps vs the graph
python3 evals/run.py --smoke    # one live Grok run (pt07)
python3 evals/run.py --live     # all cases live (API cost)
```

`--graph` is the cheap structural benchmark. `--live` / `--smoke` also check tool steps, must-not phrases, and that care gaps were written back. Results go to `evals/last_run.jsonl` (gitignored).

## Observability (in-app OpenTelemetry)

Cascade ships an **in-process** tracer — no Collector, Jaeger, or Grafana.

1. `pip install -r requirements.txt`
2. Run the worker as usual: `python3 workflow.py run` (starts a tiny FastAPI receiver on `127.0.0.1:4318`)
3. Open the UI. The **Work queue** shows a live **Trace timeline** under the case panel; Graph demo / Sessions also poll the same feed.

**What the dashboard shows.** Root `workflow.alert` with one `agent.turn` child per think-act iteration (labeled `#1`, `#2`, …); each turn nests that iteration’s `llm.chat` and `tool.*` spans, plus optional `neo4j.query` children. Fill-watch polls appear as `workflow.fill_watch` → `watch.fill_check` → `tool.fetch_external`. The UI polls `GET /otel/api/traces` every 2s (Vite proxies `/otel` → the worker). You can also POST OTLP/HTTP **JSON** to `POST /v1/traces` on that port; protobuf is not supported.

Env knobs: `OTEL_HTTP_PORT` (default `4318`), `OTEL_NEO4J_SPANS=0` to disable Cypher child spans, `OTEL_SPAN_BUFFER` for ring-buffer size. Fill-watch defaults stay **12h story / 30 min demo, 20s poll**.

## Layout

- `data/`: synthetic CSVs for the panel, providers, care links, discharges, conditions (with the measure each is monitored by and the provider who treats it), patient conditions and measurement history, plus `external.json`, the synthetic claims and pharmacy feed.
- `relate_http.py`: the one helper that sends Cypher to Relate's HTTP Query API.
- `ingest.py`: loads `data/` with `UNWIND` and `MERGE`.
- `agent.py`: the LLM agent: its tools, the graph queries behind them, the tool-calling loop, and care-gap writeback.
- `workflow.py`: fires alerts and runs the worker that hands them to the agent and records the result; also hosts the in-process OTel HTTP API.
- `telemetry.py`: OpenTelemetry setup, in-memory span store, OTLP/JSON receiver, `/api/traces` for the UI.
- `evals/`: hand-authored cases plus `run.py` for graph and live scoring.
- `ui/`: Vite + React. `vite.config.js` proxies `/relate` to Relate and `/otel` to the worker OTel API. `src/App.jsx` holds the Cypher queries and the whole UI.

## Talk track (~2 min)

See [`DEMO_SCRIPT.md`](./DEMO_SCRIPT.md) for the timed click path (Work queue → Grace drill-down → Run agent → WATCHING packet → multi-turn OTel timeline; optional Clara contrast + fill-watch).

## Limits

- The Vite proxy gives the browser the same access as the credential, including writes, so run this on localhost with synthetic data only.
- The sensitivity filter covers graph reads. The synthetic external feed contains nothing for sensitive conditions, but a real claims or pharmacy feed would need the same filtering.
- `lookup_public_health` sends only a drug name to openFDA, never patient data.
