# aigov — Project Agent Instructions

This file provides guidance to AI agents (CodeWhale, Claude Code, etc.) when working with code in this repository.

## Project Overview

AI Code Governance Platform — a SaaS that governs the requirement→task→code pipeline for AI-assisted development.

- **Backend**: NestJS monolith (`apps/backend`) — API + BullMQ workers
- **Frontend**: React + Vite + Tailwind (`apps/frontend`)
- **Desktop**: Electron HITL review panel + cluster debugger (`apps/desktop`) — a Yarn workspace, *not* an Nx project
- **Analytics**: Python FastAPI microservice (`services/analytics`) — A/B statistics
- **Shared libs**: TypeScript types, database client, utilities (`libs/`)
- **Package manager**: Yarn 4 (node-modules linker)
- **Monorepo tool**: Nx 19.8

### Main goals (two pillars)

1. **Human-in-the-loop code review** — an AI reviews each PR and *pauses* at a
   human gate (LangGraph `interruptBefore`) before anything is posted to GitHub.
2. **A/B "deliberate flow" layer** — evaluates whole `AuditStrategy` arms
   (engine · model · prompt · flow graph · tool chain) and promotes a winner to
   the default reviewer (`active_flows`). Feature-flagged via
   `EXPERIMENTS_ENABLED`; inert by default.

Supporting features: scoring/audits, standards, task decomposition, cluster
debugger (log-analyzer), SSO, and Prometheus metrics. See `README.md` and
`docs/` for detail.

## Build and Development Commands

```bash
# Install dependencies
yarn install

# Start all services (Docker)
yarn dev

# Start infrastructure only (PostgreSQL + Redis)
yarn dev:infra

# Run backend in watch mode (local)
yarn workspace backend dev

# Run frontend in dev mode (local)
yarn workspace frontend dev

# Database
yarn db:generate       # Generate Drizzle migrations
yarn db:migrate        # Run migrations
yarn db:seed           # Seed dev data
yarn db:push           # Push schema directly (dev only)

# Build all
yarn build

# Lint all
yarn lint

# Test all
yarn test
```

## Architecture Overview

### Modules (apps/backend/src/modules/)

| Module | Purpose |
|--------|---------|
| `auth` | API key validation, JWT, organization-scoped auth |
| `organizations` | Org CRUD, enforcement mode, settings |
| `repositories` | Repository linking, webhook configuration |
| `webhooks` | GitHub / Jira / Linear webhook ingestion, HMAC validation |
| `audits` | Scoring pipeline — `inline` / `sdk` / `sandbox` engines (BullMQ `audits`) |
| `reviews` | HITL pipeline — LangGraph + human gate (BullMQ `reviews`) |
| `decomposition` | Task → sub-task breakdown, scope boundaries, feedback (BullMQ `decomposition`) |
| `standards` | Code guidelines CRUD + PDF upload, violation patterns |
| `experiments` | A/B live + benchmark + ranking + promotion + reference eval (BullMQ `benchmarks`) |
| `flow-runner` | Flow-graph interpreter, tool catalog, MCP discovery |
| `agent-structures` | Named, reusable agent architecture designs |
| `log-analyzer` | Cluster debugger — LangGraph + MCP tools (BullMQ `log-analyzer`) |
| `sso` | OAuth 2.0 / OIDC authorization server |
| `metrics` | Prometheus `/metrics` endpoint |
| `settings` | Persisted feature flags |

Also: `health.controller.ts` (health check), `common/structured-log.ts`, and
`database/` (Drizzle schema, client, seed).

### Data Flow

```
GitHub PR webhook (inbound only, HMAC-validated)
  → webhooks module validates & enqueues TWO parallel jobs
    ├─▶ BullMQ 'audits' queue  → AuditProcessor (scoring: inline/sdk/sandbox)
    │     → PostgreSQL: ai_audits (+ experiment_runs when an A/B runs)
    └─▶ BullMQ 'reviews' queue → ReviewProcessor (LangGraph, HITL)
          → human gate ✋ → approve → Octokit → PR comment

When an A/B experiment is running:
  audit job resolves the bucketed arm (deterministic FNV-1a hash of repo+PR)
    → experiment_runs (scores, latency, tokens)
      → human decision folded back → review_decisions / acceptance
        → Python analytics service → eval_summaries
          → benchmark + ranking → promote → active_flows ("the plugin")
```

The webhook never writes back; outbound GitHub writes use the REST API (Octokit),
and the PR is never auto-approved.

### Key Tables (apps/backend/src/database/schema.ts)

29 tables total. Grouped by domain:

**Core governance:** `organizations`, `repositories`, `api_keys`, `code_guidelines`, `enforcement_events`

**Audits & decomposition:** `ai_audits`, `scope_violations`, `decomposed_tasks`, `decomposition_feedback`, `sub_tasks`

**SSO:** `sso_users`, `oauth_clients`, `oauth_authorization_codes`

**A/B experiments & deliberate flow:** `experiments`, `agent_structures`, `settings`, `experiment_runs`, `review_decisions`, `admin_rankings`, `active_flows`, `active_flow_runs`, `benchmark_jobs`, `notifications`

**Reference-based evaluation:** `review_telemetry`, `gold_standard_references`, `reference_evals`, `eval_summaries`

**HITL review state:** `pending_reviews`, `pending_test_reviews`

## Commit Messages

Use conventional commits: `feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`
