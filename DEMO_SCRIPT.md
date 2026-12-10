# Cascade — submit demo script

**Time:** ~2 minutes (optional +30s fill-watch).  
**Hero patient:** Grace Tanaka (`pt07`) — Type 2 diabetes care gap (missing `TREATS`).  
**Optional contrast:** Clara Lindqvist (`pt03`) — heart failure, covered specialist, patient drill-down.  
**URL:** http://127.0.0.1:5173/

### Core idea

The agent does the work the care coordinator would otherwise do by hand: pull data from different places (graph map, claims, pharmacy, public health), decide what matters, and organize it into one coordination packet. Once that packet is ready, the coordinator goes straight into the action they should already be taking — **Call**, **Email**, or **Schedule Appointment** — instead of chart-chasing. Those same buttons are also the natural next agentic steps: the loop that gathered the packet can hand off into outreach and booking. That handoff — agent retrieves and organizes, human (or agent) acts — is the demo.

---

## Pre-flight (before you record / submit walkthrough)

Three terminals, same shell env:

```bash
export RELATE_AUTH=relate:demo
# Terminal must see OTel deps (user site). If `otel: install…` appears, set:
# export PYTHONPATH=/Users/sangye/Library/Python/3.9/lib/python/site-packages
```

| # | Command | Expect |
|---|---------|--------|
| 1 | `relate serve --http 7474 --database ./care.rl` | Relate up |
| 2 | `python3 ingest.py && python3 -u workflow.py run` | Prints `otel: dashboard API on http://127.0.0.1:4318` then waits |
| 3 | `cd ui && npm run dev` | Vite → open http://127.0.0.1:5173/ |

Checks:

- [ ] `.env` has a real `LLM_API_KEY` (Grok).
- [ ] Re-ingest **right before** the take (`python3 ingest.py`) so HIGH/MEDIUM dates stay fresh.
- [ ] UI loads **Work queue**; worker + OTel health: `curl -sf http://127.0.0.1:4318/health`.
- [ ] Hard-refresh the browser once after restarting Vite/worker.

---

## Recommended take (~2:00) — Work queue → Grace → agent → spans

**Story:** Coordinators live in a queue. Relate makes care gaps *missing edges*. The agent does the manual gather-and-organize work so the coordinator can go straight to Call / Email / Schedule Appointment — actions that can also become agentic steps.

| Time | Do | Say |
|------|----|-----|
| 0:00 | **Work queue** tab | “Cascade — a care coordinator work queue on Relate by Neo4j. Goal isn’t more charts. It’s spend time coordinating care, not chasing documents after every discharge.” |
| 0:15 | Summary chips (Need follow-up / Booked / Panel) | “Risk comes live from the graph: HIGH = recent discharge, no follow-up. MEDIUM = booked. LOW = quiet.” |
| 0:25 | Click **Grace Tanaka** | “Grace is HIGH — Riverside discharge, no follow-up. Case pane is a patient drill-down: last visit, discharge, fills, alerts, care gaps — all from Neo4j. Call, Email, Schedule Appointment are the next actions once the packet is ready — and they can be agentic steps too.” |
| 0:40 | Problems + care-team map (dashed diabetes gap) | “Type 2 diabetes has **no TREATS edge** on the care team. CKD is covered. That’s the Relate thesis: a care gap is a missing relationship, not a buried note.” |
| 0:55 | **Run agent →** (or top-bar **Run agent · Grace**) | “Simulate the discharge notification. This is the activity the coordinator used to do by hand — collect from the graph, claims, pharmacy, public health, and organize it. Agentic loop: read map → traverse → pull signals → write gaps → draft outreach.” |
| 1:10 | Graph demo: phases + live tool steps | “Tools stream while RUNNING. When traverse finds the missing TREATS, it writes `HAS_CARE_GAP` — durable on the graph, not just prose. Depression stays filtered as sensitive.” |
| 1:25 | Status **WATCHING** + summary / outreach; point at **Call / Email / Schedule Appointment** | “Coordinator packet: gap written back, outreach ready. Retrieval is done — she can call to check in, email, or schedule, instead of hunting charts. Those buttons are the human next step today and the natural agentic handoff next.” |
| 1:35 | Open **Trace timeline** (Observability) | “OpenTelemetry in-process — root `workflow.alert`, then one `agent.turn` per think-act iteration, each with its own `llm.chat` and tools. No collector required.” |
| 1:50 | End on packet / action buttons / queue | “Relate for the missing edge. Agent for the gather-and-organize work. Cascade so care managers go straight to Call, Email, Schedule — coordinate instead of chart-chase.” |

---

## Optional 20s — Clara drill-down (coverage contrast)

Only if judges ask “what about a covered patient?” or you want a second click:

1. **Work queue** → **Clara Lindqvist**.
2. Show header (DOB, St. Mary), discharge **2026-12-05**, stats, problem **Heart failure / I50.9** treated by Dr. Maya Patel, fills (lisinopril overdue / furosemide filled).
3. One line: “Same UI — no care-gap writeback here because Cardiology already TREATS heart failure. Next action is Call / Email / Schedule Appointment + meds, not find a specialist — the agent already did the gather work.”

Do **not** run the agent on Clara in the main take unless you have time; Grace owns the gap story.

---

## Optional +30s — Fill watch (after Grace is WATCHING)

1. On Grace’s graph/agent pane: **Pharmacy fills** — metformin **overdue**.
2. **Mark metformin filled** → **Check fills now**.
3. Summary gains **Fill watch update**; steps show `fetch_external(pharmacy_fills)@watch`.
4. Say: “Product story is a 12-hour watch; local demo is 30 minutes, poll ~20s. Quiet polls collapse in the timeline so it stays readable.”

---

## Direction B — Graph first (if you prefer)

| Time | Do | Say |
|------|----|-----|
| 0:00 | **Graph** tab | “Built on Relate. Care gaps aren’t a chart note — they’re a missing TREATS edge.” |
| 0:15 | Select Grace / run agent | Same agent beat as above. |
| 1:00 | **← Work queue** | “That’s the engine. Here’s the product a coordinator opens every day.” |
| 1:15 | Grace case drill-down + close | Same close line. |

---

## Backup lines

- **Worker not running / stuck OPEN:** “Alert is OPEN — `python3 workflow.py run` picks it up.” Wait for RUNNING → WATCHING.
- **`otel: install…` in Terminal:** export `PYTHONPATH` to the user site-packages (see pre-flight), restart worker.
- **Why graph?** “Follow-up risk and specialist coverage are relationships. Missing edges are the signal; writeback makes the finding durable.”
- **Why agent?** “It’s doing the coordinator’s manual gather — graph, claims, pharmacy, recalls — so she opens a packet and hits Call, Email, or Schedule Appointment. Those actions can be agentic steps next.”
- **Sensitivity:** “Depression is tagged sensitive and never leaves the graph to the model.”
- **Synthetic data:** “Synthetic panel, real Relate + agent pattern.”

## Don’t

- Don’t open LOW patients in the main take.
- Don’t wander into shared-provider path unless asked.
- Don’t apologize for synthetic data.
- Don’t let quiet fill-watch spam become the story — collapse/ignore and stay on the agent packet.

---

## One-page checklist (you run this)

1. Fresh ingest + worker with OTel + Vite.
2. Work queue → Grace → show missing TREATS / drill-down.
3. Run agent → WATCHING → summary + outreach + `HAS_CARE_GAP`.
4. Trace timeline → multiple `agent.turn #N`.
5. (Optional) Mark metformin filled → Check fills now.
6. Point at Call / Email / Schedule Appointment → close on coordinate-not-chase.
