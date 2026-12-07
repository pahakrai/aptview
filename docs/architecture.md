# Architecture: AI Code Governance Platform

## Overview

A SaaS platform governing the requirement→task→code pipeline for AI-assisted development. Unlike code review tools that react to bad code, this platform prevents it by:

1. **Sharpening requirements** before they reach the AI
2. **Defining task boundaries** (which files, max LOC)
3. **Enforcing code standards** via automated audits

## System Architecture

```
┌─────────────────────────────────────────────────┐
│                    Frontend                      │
│              React + Vite + Tailwind             │
│         Dashboard | Audits | Standards | Settings │
└──────────────────────┬──────────────────────────┘
                       │ HTTP (REST)
                       ▼
┌─────────────────────────────────────────────────┐
│                NestJS Backend (Monolith)          │
│                                                   │
│  auth · organizations · repositories · webhooks   │
│  audits · reviews · decomposition · standards     │
│  experiments · flow-runner · agent-structures     │
│  log-analyzer · sso · metrics · settings          │
│                                                   │
│  ┌─────────────────────────────────────────────┐  │
│  │        BullMQ workers (Redis Queue)         │  │
│  │  audits · reviews · decomposition ·         │  │
│  │  benchmarks · log-analyzer                  │  │
│  └─────────────────────────────────────────────┘  │
└──────────────────────────────────────────────────┘
         │                   │
    ┌────▼────┐          ┌───▼───┐
    │PostgreSQL│          │ Redis │
    └─────────┘          └───────┘
```

## Data Flow

```
GitHub PR webhook (inbound only, HMAC-validated)
  → webhooks module validates & enqueues two parallel jobs
    ├─▶ BullMQ 'audits' queue  → AuditProcessor (scoring)
    │     → PostgreSQL: ai_audits (+ experiment_runs when an A/B runs)
    └─▶ BullMQ 'reviews' queue → ReviewProcessor (LangGraph, HITL)
          → human gate ✋ → approve → Octokit → PR comment

When an A/B experiment is running (EXPERIMENTS_ENABLED=true + status=running):
  audit job resolves the bucketed arm (deterministic FNV-1a hash of repo+PR)
    → records experiment_runs (scores, latency, tokens)
      → human decision folded back → review_decisions / acceptance
        → Python analytics service computes stats → eval_summaries
          → benchmark + ranking → promote → active_flows ("the plugin")
```

## HITL Review Pipeline (Desktop App)

```
┌─────────────────────────────────────────────────────────────────────┐
│                      Electron Desktop App                            │
│  Service Control | Status | Activity Board | HITL Gate | Config    │
└────────────────────────────┬────────────────────────────────────────┘
                             │ WebSocket + HTTP
                             ▼
┌─────────────────────────────────────────────────────────────────────┐
│                        NestJS Backend                                 │
│                                                                       │
│  Webhook → HMAC Validation                                           │
│      │                                                                │
│      ├─→ BullMQ 'audits' queue → AuditProcessor (scoring)            │
│      │     └─→ PostgreSQL: ai_audits (compliance%, efficiency%)       │
│      │                                                                 │
│      └─→ BullMQ 'reviews' queue → ReviewProcessor                     │
│            └─→ LangGraph Pipeline (two-phase):                        │
│                                                                       │
│            Phase 1: Code Review                                       │
│              fetchDiff → generateReview ⇄ ReadFile tool loop         │
│                │                                                      │
│                ▼                                                      │
│              humanGate ✋ (desktop shows diff + review)               │
│                │                                                      │
│                ▼ (human clicks Approve)                               │
│              postToGitHub → Octokit → PR comment                     │
│                │                                                      │
│                ├─ no tests requested → END                            │
│                │                                                      │
│                └─ tests requested ↓                                   │
│                                                                       │
│            Phase 2: Test Generation (optional)                        │
│              generateTests ⇄ ReadFile tool loop                      │
│                │                                                      │
│                ▼                                                      │
│              reviewTests (AI self-reviews generated tests)            │
│                │                                                      │
│                ▼                                                      │
│              testHumanGate ✋ (desktop shows test code + AI review)  │
│                │                                                      │
│                ├─ Approve → commit file to PR branch (Octokit)        │
│                │              │                                       │
│                │              ▼                                       │
│                │           GitHub Actions → test.yml runs tests      │
│                │              │                                       │
│                │              ├─ ✅ → merge                           │
│                │              └─ ❌ → fix → re-run → merge           │
│                │                                                      │
│                └─ Discard → tests dropped, review complete            │
│                                                                       │
│  Checkpoints: In-memory (MemorySaver)                                │
│  Streaming:   WebSocket (Socket.IO) → Electron                       │
└───────────────────────────────────────────────────────────────────────┘
```

### Three-Actor Model

The pipeline separates responsibilities across three actors:

| Actor | Role | Phase |
|---|---|---|
| **AI** (DeepSeek) | Writes reviews and test code | generateReview, generateTests, reviewTests |
| **Human** (Desktop) | Judges correctness and intent | humanGate, testHumanGate |
| **CI** (GitHub Actions) | Verifies execution deterministically | test.yml (post-commit) |

The AI writes, the human judges, the CI proves. No actor crosses into another's lane.

See [reviews.md](reviews.md) for a detailed explanation of the LangGraph
orchestration, the DeepSeek tool loop, the BullMQ job lifecycle, and the
WebSocket + polling dual channel.

## Log Analyzer Pipeline (Cluster Debugger)

```
Desktop App (🔍 Cluster Debugger button)
  │  natural language prompt ("Scan logs for errors in payment-gateway...")
  ▼
POST /api/v1/log-analyzer/analyze
  │
  ▼
BullMQ 'log-analyzer' queue
  │
  ▼
LogAnalyzerProcessor
  │  1. Reads feature flags from ConfigMap (LOG_ANALYZER_MCP_K8S, ...)
  │  2. Auto-generates MCP connection config (no manual secrets)
  │  3. Builds UnifiedToolbox (4 core tools + 3 skills + up to 12 MCP tools)
  │  4. graph.invoke()
  ▼
LangGraph (single node: analyzeLogs)
  │
  ├─ DeepSeek API with SSE streaming + AbortSignal for cancellation
  │   ├─ tool_calls? → dispatch to toolbox router (core/skill/MCP)
  │   └─ content?    → streaming tokens → WebSocket → desktop
  │
  ▼
LogAnalyzerService.saveAnalysis()
  │  emits 'log-analyzer:complete' via WebSocket
  ▼
Desktop renders structured diagnostic report
```

**MCP servers** run as sidecar containers in the backend pod:
- `mcp-k8s` (port 8081) — Kubernetes pod/log access
- `mcp-aws` (port 8082) — AWS CloudWatch log groups
- `mcp-kubetail` (port 8084) — cross-replica log aggregation
- `mcp-gcp` (port 8083) — Google Cloud Logging entries

**Local business skills** provide domain context:
- `prioritize_by_sla` — P1-CRITICAL → P4-LOW with response SLA windows
- `correlate_cross_cloud_trace` — distributed trace timeline construction
- `route_diagnostic_to_owner` — team, Slack, repo, PagerDuty mapping

See [reviews.md#log-analyzer-pipeline](reviews.md#log-analyzer-pipeline) for
the full three-layer toolbox architecture, tool router, and analysis protocol.

## Key Design Decisions

1. **Monolith, not microservices**: Single NestJS app with feature modules. Simpler to develop and deploy until you have 100+ customers. The module boundaries are clean — extracting a service later is a refactor, not a rewrite.

2. **Drizzle ORM, not Prisma**: Better SQL control, lighter, no code generation step. Schema is defined as TypeScript tables — single source of truth.

3. **Redis-backed job queue (BullMQ)**: Audits and decomposition are async jobs. Redis is fast, simple, and sufficient for this workload.

4. **Graduated enforcement**: `advisory → scope_only → full`. Teams adopt without velocity shock, then progressively tighten governance.

5. **Three analysis modes**: `inline` (regex), `sdk` (Claude Agent SDK), `sandbox` (K8s CodeWhale). Desktop defaults to `sdk` for fast local analysis. Production can switch to `sandbox` for container isolation.

## Database Schema (29 tables)

### Core governance
- `organizations` — tenants with enforcement mode
- `repositories` — linked repos with webhook secrets + review branches
- `api_keys` — org-scoped API tokens (SHA-256 hashed)
- `code_guidelines` — regex-based coding standards
- `enforcement_events` — audit log of enforcement-mode changes

### Audits & decomposition
- `ai_audits` — audit results per PR (verdict, scores, scope creep)
- `scope_violations` — detected scope-creep events
- `decomposed_tasks` — AI task breakouts with file boundaries
- `decomposition_feedback` — developer quality ratings
- `sub_tasks` — quantifiable sub-task breakdowns

### SSO (OAuth 2.0 / OIDC)
- `sso_users` — internal user accounts
- `oauth_clients` — registered OAuth clients
- `oauth_authorization_codes` — single-use auth codes

### A/B experiments & deliberate flow
- `experiments` — feature-flagged A/B tests (control vs N treatments)
- `agent_structures` — reusable named agent designs
- `settings` — persisted feature flags
- `experiment_runs` — one observation per bucketed PR
- `review_decisions` — durable human approve/revise/cancel
- `admin_rankings` — manual arm ranking per PR
- `active_flows` — promoted flows ("the plugin", versioned)
- `active_flow_runs` — per-PR observations of promoted flows
- `benchmark_jobs` — async deliberate benchmark runs
- `notifications` — durable in-app notices

### Reference-based evaluation
- `review_telemetry` — structured log of production reviews
- `gold_standard_references` — auto-promoted gold/silver references
- `reference_evals` — variant output scored against a reference
- `eval_summaries` — stats written by the Python analytics service

### HITL review state
- `pending_reviews` — durable in-flight review threads
- `pending_test_reviews` — durable Phase-2 test reviews

## API Endpoints

All routes use the `/api/v1` prefix **except** `GET /metrics` (Prometheus scrape
target, excluded from the prefix). `GET /api/v1/health` is the health check.

### Auth
```
POST   /auth/api-keys                  Create API key
POST   /auth/api-keys/revoke           Revoke API key
```

### Organizations
```
POST   /organizations                  Create org
GET    /organizations/:id              Get org
GET    /organizations/slug/:slug       Get by slug
PATCH  /organizations/:id/enforcement  Change enforcement mode
```

### Repositories
```
POST   /repositories                   Link repo
GET    /repositories/org/:orgId        List repos
GET    /repositories/:id               Get repo
PATCH  /repositories/:id               Update repo
```

### Audits (scoring)
```
POST   /audits                         Trigger audit
GET    /audits/repo/:repoId            List audits (paginated)
GET    /audits/org/:orgId/stats        Org aggregate stats
GET    /audits/org/:orgId/score-trends Weekly score averages
GET    /audits/by-pr/:repoId/:prNumber Get audits for a PR
GET    /audits/:id                     Get audit
GET    /audits/:id/scores              Get compliance/efficiency/coverage scores
GET    /audits/:id/violations          Get scope violations
```

### Decomposition
```
POST   /decomposition                  Decompose task
POST   /decomposition/sprint           Decompose a sprint
GET    /decomposition/org/:orgId       List tasks
GET    /decomposition/:id              Get task
GET    /decomposition/:id/sub-tasks    List quantifiable sub-tasks
POST   /decomposition/:id/feedback     Submit feedback
```

### Standards
```
POST   /standards                      Create guideline
POST   /standards/upload               Upload guidelines (PDF/paste)
GET    /standards/org/:orgId           List guidelines
GET    /standards/:id                  Get guideline
PATCH  /standards/:id                  Update guideline
DELETE /standards/:id                  Delete guideline
GET    /standards/org/:orgId/context   Get Markdown context
GET    /standards/org/:orgId/violations/top  Top violations
```

### Webhooks
```
POST   /webhooks/github                GitHub PR webhook (HMAC validated)
POST   /webhooks/jira                  Jira issue webhook
POST   /webhooks/linear                Linear issue webhook
```

### Reviews (HITL)
```
POST   /reviews/start                  Start review (webhook → LangGraph)
POST   /reviews/:id/action             Human action: approve | revise | cancel (+ generateTests/testTypes)
GET    /reviews/pending                List pending reviews
GET    /reviews/tests/pending          List pending Phase-2 test reviews
GET    /reviews/:id                    Get review status + text
```

### Experiments (A/B + deliberate flow)
```
POST   /experiments                    Create experiment
POST   /experiments/from-structures    Create from two agent structures
GET    /experiments                    List experiments
GET    /experiments/:id                Get experiment
PATCH  /experiments/:id                Update experiment
GET    /experiments/:id/report         Composite + CI report
GET    /experiments/:id/benchmark      Side-by-side benchmark results
POST   /experiments/:id/benchmark-runs Enqueue async benchmark (one at a time)
GET    /experiments/:id/benchmark-jobs List benchmark jobs
POST   /experiments/:id/rankings       Admin arm ranking
POST   /experiments/:id/promote        Promote winner → active_flows
POST   /experiments/active-flows/:id/revert  Revert a promotion
GET    /experiments/active-flows       Promotion history
GET    /experiments/active-flows/:id/runs  Runs of a promoted flow
GET    /experiments/benchmark-jobs/:id Poll benchmark job status
POST   /experiments/benchmark-jobs/:id/cancel  Cancel benchmark job
GET    /experiments/notifications      In-app notices
GET    /experiments/:id/eval-report    Reference-eval F1/t-test/Cohen's d
GET    /experiments/:id/stats          Aggregate stats
POST   /experiments/telemetry          Record a review interaction
POST   /experiments/telemetry/outcome  Record an objective outcome
POST   /experiments/:id/references/generate  Promote gold/silver references
POST   /experiments/:id/reference-evals/run   Replay variants vs references
```

### Agent structures
```
GET    /agent-structures               List designs
GET    /agent-structures/:id           Get design
POST   /agent-structures               Create design
PATCH  /agent-structures/:id           Update design
DELETE /agent-structures/:id           Delete design
```

### Flow runner / tools
```
GET    /tool-catalog                   List skills + MCP tools
POST   /mcp/discover                   Probe an MCP server
```

### Log analyzer (cluster debugger)
```
POST   /log-analyzer/analyze           Submit prompt
POST   /log-analyzer/:id/cancel        Cancel running analysis
GET    /log-analyzer/:id               Get analysis session
```

### SSO (OAuth 2.0 / OIDC)
```
GET    /oauth/authorize                Authorization endpoint
POST   /oauth/login                    Login
POST   /oauth/token                    Token endpoint
GET    /oauth/.well-known/jwks.json    JWKS
```

### Settings
```
GET    /settings/:key                  Read a feature flag
PUT    /settings/:key                  Set a feature flag
```

### Metrics & health (no `/api/v1` on metrics)
```
GET    /metrics                        Prometheus scrape target
GET    /api/v1/health                  Health check
```
