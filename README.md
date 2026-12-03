# ReState

ReState is an offline-first workspace recovery and synchronization platform. The repository implements the Phase 1 persistence foundations and Phase 2 authenticated workspace APIs with transactional JSON operation processing.

The [architecture proposal](./ARCHITECTURE.md) remains the source of truth. Offline synchronization orchestration, background workers, and realtime collaboration are later phases.

## Prerequisites

- Node.js 24 or newer
- npm 11 or compatible npm with workspaces
- Docker Desktop or Docker Engine with Docker Compose

## Installation

From the repository root:

```powershell
npm install
Copy-Item .env.example .env
```

`.env.example` contains local-only development defaults. `.env` is ignored by Git. Do not reuse these values outside local development.

Before starting the API, configure `OIDC_ISSUER`, `OIDC_AUDIENCE`, and `OIDC_JWKS_URL` with the exact values from the chosen OIDC provider. The API requires HTTPS for issuer/JWKS URLs except loopback URLs used by tests. No development token verifier or password-authentication fallback is provided.

## Start PostgreSQL and Redis

```powershell
npm run dev:infra
docker compose ps
```

PostgreSQL is available on `localhost:5433`; Redis is available on `localhost:6379`. Both services use persistent named volumes and Compose health checks.

## Prisma and database migrations

The Prisma schema is in `apps/server/prisma/schema.prisma`; its migration history is stored alongside it. The schema targets Prisma 6 and the standard schema-level `DATABASE_URL` configuration.

After creating `.env` and starting PostgreSQL:

```powershell
npm run db:generate
npm run db:migrate -- --name phase1_followup
```

`npm run db:migrate` creates/applies a development migration. For an existing migration history, use `npm run db:deploy` to apply migrations without creating one.

## Contracts and local persistence

Shared Zod schemas and deterministic request hashing are in `packages/contracts`. Initial limits are centralized there: workspace JSON and operation envelopes are capped at 1 MiB, JSON nesting at 64 levels, operations at 100 changes, JSON Pointers at 1,024 characters/64 segments, Yjs updates at 256 KiB, Yjs state vectors at 64 KiB, and exports at 10 MiB. The architecture specifies the 1 MiB workspace-state target; the remaining numeric caps are initial implementation choices.

Dexie stores cached workspaces, ordered local operation intents, and binary Yjs updates in IndexedDB. `persistWorkspaceAndOperation` commits a workspace cache update and its outbox intent in one IndexedDB transaction. This phase does not include network synchronization or automatic rebase.

Stop the infrastructure without deleting its data:

```powershell
npm run dev:infra:down
```

## Start frontend and backend

```powershell
npm run dev
```

The frontend is served by Vite at <http://localhost:5173>. The API listens on `0.0.0.0` and defaults to port `3000`.
Protected `/v1` routes require a JWT signed with RS256 by a key in the configured JWKS. The API verifies issuer, audience, expiry, and subject, and requires a well-formed issue-time claim before using the subject as the user ID.

The frontend and API can also be started independently:

```powershell
npm run dev --workspace @restate/web
npm run dev --workspace @restate/server
```

## Available root scripts

| Command | Purpose |
|---|---|
| `npm run dev` | Generate Prisma client, build shared contracts, then run frontend and API concurrently. |
| `npm run build` | Generate Prisma client and build contracts, API, and frontend in dependency order. |
| `npm run lint` | Run ESLint over the workspace source. |
| `npm run typecheck` | Build contracts, then type-check API and frontend. |
| `npm run db:generate` | Generate the Prisma client from the backend schema. |
| `npm run db:migrate` | Create/apply a Prisma development migration. |
| `npm run db:deploy` | Apply committed migrations to the configured PostgreSQL database. |
| `npm run start --workspace @restate/server` | Start the compiled API with deployment-provided environment variables. |
| `npm test` | Generate the client, apply migrations, then run Jest unit and PostgreSQL integration tests. |
| `npm run dev:infra` | Start PostgreSQL and Redis with Docker Compose. |
| `npm run dev:infra:down` | Stop Compose services; named data volumes are preserved. |

`npm test` requires PostgreSQL to be running and `DATABASE_URL` to point to a dedicated development/test database. Database integration tests use uniquely named fixtures and clean them up; they do not drop the database or existing tables.

## Health endpoint

The API health endpoint is:

```text
GET http://localhost:3000/health
```

Expected response:

```json
{ "status": "ok", "service": "restate-api" }
```

PowerShell verification:

```powershell
Invoke-RestMethod http://localhost:3000/health
```

## Phase 2 API

Authenticated API routes include:

- `GET /v1/auth/me`
- `POST /v1/workspaces`
- `GET /v1/workspaces`
- `GET /v1/workspaces/:workspaceId/state`
- `POST /v1/workspaces/:workspaceId/operations`
- `GET /v1/workspaces/:workspaceId/operations`
- `GET /v1/workspaces/:workspaceId/operations/:operationId`
- `DELETE /v1/workspaces/:workspaceId/members/:userId`

Operation receipts and conflict outcomes are durable in PostgreSQL. Reusing an operation ID with a different workspace, actor, or canonical body returns `IDEMPOTENCY_KEY_REUSE`. The API does not claim exactly-once network delivery.
