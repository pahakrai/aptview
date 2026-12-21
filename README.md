# AIGov — AI Code Governance

A human-in-the-loop (HITL) code-review platform that governs the
requirement → task → code pipeline for AI-assisted development. Every PR is
scored against your coding standards, reviewed by an AI, held at a human gate,
and — over time — the platform learns **which model/agent architecture to keep**
via A/B experiments.

> **Note on naming:** the repository directory is `aptview`, but the product and
> the root `package.json` name are **`aigov`**. The two are the same project.

---

## Main Goals

The project revolves around **two pillars**, with several supporting features.

### Pillar 1 — Human-in-the-loop code review

An AI reviews every PR against your standards, then **pauses** for a human
approval before anything is written back to GitHub. The human gate is enforced
by LangGraph `interruptBefore`, not by convention — the AI review *cannot* reach
GitHub until a human acts.

```
PR opened → AI review (DeepSeek/Claude + ReadFile tool loop)
          → ✋ human gate (approve / revise ≤3 / cancel)
          → approve → post review comment to GitHub
          → (optional) AI generates tests → ✋ second human gate
          → approve-tests → commit test file → CI runs tests
```

### Pillar 2 — A/B "deliberate flow" layer (choose the best architecture)

An experiment arm is a full `AuditStrategy` (engine · model · temperature ·
prompt · flow graph · tool chain) — so it tests the **agent architecture**, not
just the model. Results feed a promotion flywheel:

```
live experiment (hash-bucketed PRs)
  → deliberate benchmark (all arms side-by-side on a snapshot)
    → admin ranking → composite + significance → PROMOTE
      → active_flows ("the plugin") becomes the default reviewer
        → keeps collecting live HITL acceptance (the flywheel)
```

This layer is **feature-flagged and inert by default** (`EXPERIMENTS_ENABLED=false`
and no running experiment). When disabled, the audit/review pipelines run exactly
as they did before the layer existed. See
[docs/experiments.md](docs/experiments.md) for the full methodology.

### Supporting features

| Feature | Purpose |
|---|---|
| **Scoring / audits** | Automatic compliance/efficiency/coverage scoring per PR (feeds Pillar 2) |
| **Standards** | Org-scoped coding guidelines (CRUD + PDF upload) |
| **Task decomposition** | Break sprints/tasks into quantifiable sub-tasks with file boundaries |
| **SSO** | OAuth 2.0 / OpenID Connect authorization server |
| **Metrics** | Prometheus `/metrics` + Grafana dashboards |

---

## Metric & Telemetry Collection (for A/B)

A/B testing needs every observation to record **what ran**, **how it scored**,
**what it cost**, and **whether a human accepted it**. These raw signals are
written **durably to PostgreSQL at collection time** — they are not reconstructed
later from logs.

### Where the raw metrics come from

| Signal | Collected by | Written to |
|---|---|---|
| Scores (compliance / efficiency / coverage, 0–100) | `AuditProcessor` — LLM self-report (`sdk`/`deepseek`) or deterministic (`inline`) | `experiment_runs` · `ai_audits` |
| Verdict (pass / fail / warning) | audit engine | `experiment_runs` |
| Latency | `AuditProcessor` wall-clock (`Date.now() - start`) | `experiment_runs.latency_ms` |
| Tokens (prompt / completion) | LLM response `usage` | `experiment_runs.prompt_tokens` / `completion_tokens` |
| Tool-call count | flow-runner counts every LLM call in the loop | `experiment_runs.tool_calls` (benchmark) · `active_flow_runs.tool_calls` |
| Agreement vs inline baseline | `AuditProcessor.computeAgreedWithInline` | `experiment_runs.agreed_with_inline` |
| Parse success | did the LLM return valid JSON | `experiment_runs.parse_ok` |
| Strategy snapshot | the exact `AuditStrategy` arm (engine/model/prompt/flow/toolchain) | `experiment_runs.strategy_snapshot` |
| Human decision (approve / revise / cancel) | `recordHumanDecision` on the HITL action | `review_decisions` → folded into `experiment_runs.human_decision`/`human_accepted` + `active_flow_runs` |
| Revision count, star rating, decider | human action payload | `review_decisions` · `review_telemetry` |
| Reference telemetry (snippet, AI output, cost) | `evalService.recordTelemetry` | `review_telemetry` → gold/silver `gold_standard_references` |

### The three collection points

1. **Audit time** — `AuditProcessor` resolves the bucketed arm (deterministic
   FNV-1a hash of `repositoryFullName + prNumber`), runs the strategy, then calls
   `experimentsService.recordRun(...)` with the automated signals. Promoted flows
   call `promotionsService.recordActiveFlowRun(...)` instead.

2. **Human decision time** — `recordHumanDecision(...)` writes a `review_decisions`
   row, then **folds** `humanDecision` / `humanAccepted` back into the matching
   `experiment_runs` (and `active_flow_runs`) correlated by
   `repositoryFullName + prNumber`, and emits a `review_telemetry` row for
   reference-based eval.

3. **Reference-based eval** — production reviews are auto-promoted into a growing
   reference set (gold = human-modified, silver = accepted unchanged); variants
   are then replayed against those references and scored into `reference_evals`.

### Design properties that satisfy the A/B requirements

- **Deterministic bucketing** — the same PR always maps to the same arm.
- **One observation per PR** — re-audits (`synchronize`) are deduped so hot PRs
  can't skew the means.
- **Blinded** — the reviewer sees only review text, never which arm produced it.
- **Independent automated + human signals** — captured separately, correlated by
  `repositoryFullName + prNumber`.
- **Durable** — runs, decisions, and telemetry live in Postgres (not in-memory).

From there the Python `analytics` service reads `experiment_runs` +
`reference_evals`, computes the statistics (Welch t-test, Cohen's d, Wilson/t
CIs, two-proportion z-test, chi-square screen), and writes `eval_summaries` back.
Prometheus `/metrics` additionally exports per-arm counters (e.g.
`aigov_experiment_arm_acceptance_rate`, `aigov_experiment_arm_f1`) for Grafana.
Full methodology: [docs/experiments.md](docs/experiments.md) and
[docs/quick-reference.md](docs/quick-reference.md).

---

## Project Structure

```
aptview/
├── apps/
│   ├── backend/              NestJS monolith — API + BullMQ workers
│   │   └── src/
│   │       ├── modules/
│   │       │   ├── auth/              API-key auth, JWT
│   │       │   ├── organizations/     tenants + enforcement mode
│   │       │   ├── repositories/      repo linking, webhook config
│   │       │   ├── webhooks/          GitHub/Jira/Linear ingestion (HMAC)
│   │       │   ├── audits/            scoring pipeline (inline | sdk | deepseek)
│   │       │   ├── reviews/           HITL pipeline (LangGraph + DeepSeek)
│   │       │   ├── decomposition/     task → sub-task breakdown
│   │       │   ├── standards/         coding guidelines CRUD
│   │       │   ├── experiments/       A/B live + benchmark + ranking + promotion
│   │       │   ├── flow-runner/       flow-graph interpreter + tool catalog
│   │       │   ├── agent-structures/  named, reusable agent designs
│   │       │   ├── sso/               OAuth2/OIDC authorization server
│   │       │   ├── metrics/           Prometheus metrics
│   │       │   └── settings/          persisted feature flags
│   │       ├── common/                structured logging
│   │       └── database/              Drizzle schema, client, seed
│   ├── frontend/             React + Vite + Tailwind dashboard
│   │   └── src/pages/        Dashboard · Audit History · Standards ·
│   │                         Experiments · Agent Structures · Settings
│   └── desktop/              Electron HITL review panel (human-approval gate)
│                             (a yarn workspace, NOT an Nx project)
├── libs/
│   ├── shared-types/         @aigov/shared-types (AuditStrategy, weights, flows)
│   └── utils/                @aigov/utils
├── services/
│   └── analytics/            Python FastAPI — stats (Welch t, Wilson CI, Cohen's d)
├── tools/
│   ├── grafana/              dashboards + provisioning
│   ├── prometheus/           prometheus.yml
│   └── postgres-init/        DB init scripts
├── k8s/                      Kubernetes manifests (Skaffold deploys these)
├── docs/                     setup, architecture, reviews, scoring, experiments…
├── scripts/                  db-reset.sh, generate-sso-keys.sh
├── skaffold.yaml             dev deploy (watch + port-forward)
├── skaffold.prod.yaml        staging/prod deploy
└── docker-compose.yml        full dev stack (infra + backend + frontend + obs)
```

**Monorepo tooling:** Nx 19.8 + Yarn 4 (node-modules linker). The four Nx
projects are `frontend`, `backend`, `shared-types`, `utils` (see
`workspace.json`). `apps/desktop` is a Yarn workspace but is deliberately
**not** an Nx project — it runs directly via `yarn workspace aigov-desktop start`.

---

## Workflow (end-to-end)

Every GitHub PR (`opened` / `synchronize` / `reopened`, targeting a reviewed
branch) triggers **two independent pipelines in parallel**:

| Pipeline | Queue | Engine | Output | Where you see it |
|---|---|---|---|---|
| **Scoring** (automatic) | BullMQ `audits` | `inline` \| `sdk` \| `deepseek` | compliance / efficiency / coverage % | Dashboard, desktop score bar, feeds A/B `experiment_runs` |
| **Review** (HITL) | BullMQ `reviews` | LangGraph (interrupt + MemorySaver) | markdown review + human gate | Desktop monitor, GitHub PR comment |

```
GitHub PR webhook  (inbound only — HMAC x-hub-signature-256)
  → WebhooksService validates + filters (pull_request, target branch)
    ├─▶ audits queue   → AuditProcessor → scores → PostgreSQL (ai_audits)
    └─▶ reviews queue  → ReviewProcessor → LangGraph
          fetchDiff → generateReview (ReadFile tool loop) → humanGate ✋
            approve → review-post job → Octokit → PR comment
              └─ (optional) generateTests → reviewTests → testHumanGate ✋
                   approve-tests → commit file → GitHub Actions CI → merge
```

Direction matters — the webhook never writes back. Outbound writes (comments,
test-file commits) use the GitHub REST API via Octokit, and the PR is **never**
auto-approved. See [docs/quick-reference.md](docs/quick-reference.md) for the
precise semantics.

---

## Background Processing

These run **asynchronously** — a browser/desktop app only needs to be open when a
human wants to act. Here is everything that runs in the background, mapped to
the goal it serves.

### BullMQ workers (Redis-backed, inside the NestJS backend)

| Worker | Queue | Trigger | Serves | What it does |
|---|---|---|---|---|
| `AuditProcessor` | `audits` | PR webhook (parallel with review) | Pillar 2 (feeds scoring) | Scores a PR in `inline` / `sdk` / `deepseek` mode |
| `ReviewProcessor` | `reviews` | PR webhook | **Pillar 1** | Runs the LangGraph review; jobs: analyze → revise → post → test-post |
| `DecompositionProcessor` | `decomposition` | Jira/Linear webhook or manual | Supporting | Breaks a task into sub-tasks with file boundaries |
| `BenchmarksProcessor` | `benchmarks` | Experiments page / API | **Pillar 2** | Runs all experiment arms against one snapshot (cancellable, one at a time) |

### Background services (outside BullMQ)

| Service | Port | Serves | What it does |
|---|---|---|---|
| **Python `analytics`** (`services/analytics`) | 8000 | Pillar 2 | Reads `experiment_runs`/`reference_evals`, computes Welch t-test, Cohen's d, Wilson/t CIs, writes `eval_summaries` back to Postgres |
| **Prometheus metrics** (`metrics` module) | `/metrics` | Both | Exposes review/experiment/benchmark counters → Grafana |
| **Socket.IO WebSocket** | 3000 | Pillar 1 | Streams review tokens to the desktop HITL panel |

### State that is NOT in the background

- **PostgreSQL** holds all durable records (`ai_audits`, `experiment_runs`,
  `review_decisions`, `active_flows`, `pending_reviews`, …).
- **Redis** holds only BullMQ job transport (queues `audits`, `reviews`,
  `decomposition`, `benchmarks`).
- **In-memory / LangGraph `MemorySaver`** holds paused review checkpoints.
  ⚠️ This is **not durable** — a backend restart drops in-flight reviews
  (the durable `pending_reviews` table exists, but the LangGraph checkpoint
  itself is in memory). See the gotchas in
  [docs/quick-reference.md](docs/quick-reference.md).

---

## Quick Start

```bash
# Prerequisites: Node 20+, Docker Desktop, kubectl, Skaffold, GitHub PAT, DeepSeek/Anthropic key

# 1. Install
git clone <repo> && cd aptview && yarn install

# 2. Configure
cp .env.example .env
# Fill in: DEEPSEEK_API_KEY (or ANTHROPIC_API_KEY), GITHUB_TOKEN, WEBHOOK_SECRET, JWT_SECRET

# 3. Start the platform (Terminal 1 — keep running)
skaffold dev
# → builds images, deploys to K8s, port-forwards :3000 + :5173, watches for changes

# 4. (Optional) Launch the desktop HITL panel (Terminal 2)
yarn workspace aigov-desktop start
```

**No Skaffold?** Use Docker Compose instead:

```bash
docker compose -f docker-compose.infra.yml up -d   # PostgreSQL + Redis
yarn db:push                                        # push schema
yarn workspace backend dev                          # backend :3000
yarn workspace frontend dev                         # frontend :5173
```

Full setup (Cloudflare Tunnel, GitHub webhook, env vars): [docs/setup.md](docs/setup.md).

---

## Analysis Modes

| Mode | Engine | Speed | Best for |
|---|---|---|---|
| `sdk` | Claude Agent SDK / direct DeepSeek | 15–45s | Daily use |
| `inline` | Regex matching | <1s | Pattern-only checks |
| `deepseek` | Direct DeepSeek chat (additive engine) | 15–45s | A/B arms, flow runner |

`AUDIT_MODE` sets the fallback (`inline` or `sdk`). With Pillar 2 enabled, a
running experiment's bucketed arm or a promoted `active_flow` overrides it.

---

## Key Features

- **Dual pipeline** — scoring runs automatically; review waits for a human.
- **Two-phase review** — Phase 1 code review with a revision loop; Phase 2 AI
  test generation, human gate, CI verification.
- **A/B "deliberate flow" experiments** — test agent architectures end-to-end,
  with significance gating (Holm-corrected) and a promotion flywheel.
- **Reference-based evaluation** — implicit gold/silver labels from production
  reviews, replayed as F1 / t-test / Cohen's d.
- **Agent Structures + visual canvas** — design named agent architectures and
  edit them as a node/edge flow graph.
- **Percentage scores** — compliance, efficiency, coverage (not just pass/fail).
- **Task decomposition, PDF standards upload, Cloudflare Tunnel, GitHub Actions CI.**

---

## Cleanup & Scope

What's in-scope vs. out-of-scope relative to the two main goals.

### ✅ Removed already

- **`polydom/`** — a separate, unrelated Nx monorepo ("Event Booking App for
  Casual Musicians"); moved out (belongs in its own repo).
- **Local build/cache artifacts** (all git-ignored, cleared from disk):
  `apps/desktop/node_modules/`, `dist/`, `.codewhale/`, `.corepack/`,
  `.yarnglobal/`, `services/analytics/__pycache__/`.
- **`libs/database-client/`** — unused shared lib (never imported; the backend
  uses its own `apps/backend/src/database/client.ts`). Also dropped its
  `workspace.json` entry, `tsconfig.base.json` path, `apps/backend/package.json`
  dependency, and jest mapper.
- **Sandbox scoring mode** — removed `sandbox.service.ts`, `processViaSandbox`,
  `SandboxService` wiring (`audit.processor.ts`, `decomposition.processor.ts`,
  `audits.module.ts`), `Dockerfile.runner`, `entrypoint.sh`, the
  `codewhale-runner` namespace + RBAC + network-policy, and the `SANDBOX_*` env
  vars. Scoring is now `inline` / `sdk` / `deepseek`.
- **Cluster debugger + MCP log servers** — removed the `log-analyzer` module,
  `mcp-bridge.ts`, `mcp-discovery.controller.ts`, the flow-runner MCP path +
  `MCP_SOURCES`/guard skill in `tool-catalog.ts`, the desktop `log-checker.js`
  + debugger UI, `k8s/mcp-config.yaml` + `rbac.yaml` + MCP sidecars (8081–8084)
  + Dockerfile MCP installs + MCP secret placeholders. Orchestrator arms still
  work with in-process skills only.
- **`k8s/cloudflared.yaml`** — optional Cloudflare Tunnel manifest (not in
  Skaffold). The **`cloudflared` CLI** workflow for testing local GitHub webhooks
  is unaffected.

### ✅ Keep (do NOT remove)

- **`metrics` module + Prometheus + Grafana** — the **visualization layer** for
  the A/B metrics (acceptance rate, F1 vs reference, latency, cost). In-scope for
  Pillar 2; decisions still read Postgres, Grafana only displays.
- **`apps/desktop/` HITL gate** (`review-gate.js`, `main.js`) — the actual
  human-approval gate (Pillar 1); the web frontend has no approve page.
- **`libs/shared-types`**, **`libs/utils`** (`paginate`), **`structured-log.ts`**,
  **SSO**, **webhooks**, **standards**, **decomposition** — all live, wired features.

### Minor (optional, low priority)

- `libs/utils/src/index.ts` — 6 of 7 helpers unused (only `paginate` imported).
- Docs overlap: `agent-design.md`, `langgraph-guide.md`, `quick-reference.md`
  vs `experiments.md` / `reviews.md`.

---

## Documentation

| Doc | Covers |
|---|---|
| [docs/setup.md](docs/setup.md) | Complete setup from zero |
| [docs/architecture.md](docs/architecture.md) | System design and endpoints |
| [docs/quick-reference.md](docs/quick-reference.md) | HITL review + A/B re-entry map |
| [docs/reviews.md](docs/reviews.md) | HITL review pipeline, end-to-end |
| [docs/experiments.md](docs/experiments.md) | A/B strategy, methodology, promotion |
| [docs/scoring.md](docs/scoring.md) | How scores are computed |
| [docs/configuration.md](docs/configuration.md) | Desktop UI, GitHub, K8s settings |
| [docs/cicd.md](docs/cicd.md) | Webhooks, GitHub Actions, Cloudflare |
| [docs/desktop.md](docs/desktop.md) | Electron app usage |
| [docs/github-setup.md](docs/github-setup.md) | GitHub configuration |
| [docs/agent-design.md](docs/agent-design.md) | Agent architecture design |
| [docs/langgraph-guide.md](docs/langgraph-guide.md) | LangGraph usage notes |
