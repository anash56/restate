# ReState

ReState is an offline-first workspace recovery and synchronization platform. The repository implements PostgreSQL-backed authenticated workspace APIs, Phase 3 local editing with an IndexedDB outbox and REST synchronization coordinator, and Phase 4 asynchronous exports with a PostgreSQL transactional outbox and BullMQ.

The [architecture document](./ARCHITECTURE.md) remains the source of truth. Socket.IO notifications and collaborative Yjs synchronization remain later phases.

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

PostgreSQL is available on `localhost:5433`; Redis is available on `localhost:6379`. Redis uses AOF persistence and `noeviction`; both services use persistent named volumes and Compose health checks. Redis carries queue delivery only. PostgreSQL remains the source of truth for export requests, job state, and completion.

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

Dexie stores cached workspaces, ordered local operation intents, binary Yjs updates, sync conflicts, and workspace leases in IndexedDB. `captureWorkspaceEdit` atomically persists the changed workspace and its outbox intent before the edit is reported as durable. The React app hydrates the last workspace on startup, saves JSON edits locally first, and triggers synchronization on startup and when connectivity returns. `WorkspaceSyncCoordinator` submits intents in order through the authenticated REST client, retries uncertain submissions with the same operation ID and body, reconciles canonical state, and pauses on conflicts. The UI displays both conflict candidates without selecting or overwriting either one. OIDC access tokens entered in the app are held in memory only and must be re-entered after a reload. Socket.IO notifications, background workers, and Yjs server synchronization remain out of scope.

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
The frontend API base URL is read from the `restate-api-base-url` meta tag in `apps/web/index.html` (default: `http://localhost:3000`); set it to the deployed API origin when hosting the frontend elsewhere.

The frontend and API can also be started independently:

```powershell
npm run dev --workspace @restate/web
npm run dev --workspace @restate/server
```

### Run the API, dispatcher, and worker separately

The API does not connect to Redis and remains available when the dispatcher or worker is offline. Start each process in a separate terminal:

```powershell
npm run dev:api
npm run dev:dispatcher
npm run dev:worker
```

Or run the backend processes and local dependencies in Compose after applying database migrations:

```powershell
npm run db:deploy
npm run dev:stack
```

The Compose application services use a shared private development artifact volume. To stop the stack without deleting named data volumes, run `docker compose --profile app down`.

Delivery is **at-least-once**, not exactly-once. A PostgreSQL transaction creates the export record and its outbox request together. The dispatcher claims outbox rows with `FOR UPDATE SKIP LOCKED`, publishes a deterministic `outbox-<id>-g<generation>` BullMQ ID, and marks the row dispatched only after enqueue succeeds. If the enqueue response or dispatcher acknowledgement is lost, PostgreSQL retains the request and a later generation may be published. Worker leases and generation fencing ensure stale attempts cannot publish a result; duplicate delivery observes the durable PostgreSQL completion and does not repeat the export effect.

BullMQ applies configurable exponential retry/backoff and bounded job retention. The dispatcher retries queue submission with bounded jitter, reconciles missing/terminal Redis jobs from PostgreSQL, and surfaces exhausted/permanent failures through the export status API. Redis outages pause delivery; they do not remove committed export requests. The dispatcher also periodically removes only old generation-specific artifacts that are not referenced by completed exports or protected by a live worker lease.

Development exports use a private local filesystem directory (`EXPORT_STORAGE_DIRECTORY`). Production must set `EXPORT_STORAGE_DRIVER=s3` and configure a private S3-compatible bucket using `EXPORT_S3_REGION`, `EXPORT_S3_BUCKET`, `EXPORT_S3_ACCESS_KEY_ID`, `EXPORT_S3_SECRET_ACCESS_KEY`, and optionally `EXPORT_S3_ENDPOINT`. Production filesystem storage is rejected. Artifacts are bounded by the shared 10 MiB contract limit, and downloads stream through an authenticated API route rather than exposing storage keys or public URLs. Completed artifacts expire after `EXPORT_RETENTION_DAYS`; the status/download APIs hide expired artifacts, and the dispatcher cleanup process removes expired objects after the safety grace period. A provider lifecycle rule can also be configured as a backstop.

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
| `npm test` | Generate the client, apply migrations, then run Jest unit and PostgreSQL/Redis integration tests. |
| `npm run dev:infra` | Start PostgreSQL and Redis with Docker Compose. |
| `npm run dev:api` | Start the API process independently. |
| `npm run dev:dispatcher` | Start the PostgreSQL outbox dispatcher/reconciler independently. |
| `npm run dev:worker` | Start the BullMQ export worker independently. |
| `npm run dev:stack` | Build and run API, dispatcher, worker, PostgreSQL, and Redis with Compose. |
| `npm run start --workspace @restate/server` | Start the compiled API process. |
| `npm run start:dispatcher --workspace @restate/server` | Start the compiled dispatcher process. |
| `npm run start:worker --workspace @restate/server` | Start the compiled worker process. |
| `npm run dev:infra:down` | Stop Compose services; named data volumes are preserved. |

`npm test` requires PostgreSQL and Redis to be running, `DATABASE_URL` to point to a dedicated development/test database, and `REDIS_URL` to point at the Redis instance. PostgreSQL/Redis integration tests use uniquely named fixtures and a unique BullMQ prefix, then clean them up; they do not drop the database, shared Redis keys, or existing tables.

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

## Authenticated API

Authenticated API routes include:

- `GET /v1/auth/me`
- `POST /v1/workspaces`
- `GET /v1/workspaces`
- `GET /v1/workspaces/:workspaceId/state`
- `POST /v1/workspaces/:workspaceId/operations`
- `GET /v1/workspaces/:workspaceId/operations`
- `GET /v1/workspaces/:workspaceId/operations/:operationId`
- `DELETE /v1/workspaces/:workspaceId/members/:userId`
- `POST /v1/workspaces/:workspaceId/exports`
- `GET /v1/exports/:exportId`
- `GET /v1/exports/:exportId/download`

Operation receipts and conflict outcomes are durable in PostgreSQL. Reusing an operation ID with a different workspace, actor, or canonical body returns `IDEMPOTENCY_KEY_REUSE`. The API does not claim exactly-once network delivery.

### Workspace export API

Request an export of the current immutable revision, or specify an available revision:

```http
POST /v1/workspaces/{workspaceId}/exports
Authorization: Bearer <OIDC access token>
Content-Type: application/json
```

```json
{ "revisionVersion": 12, "format": "json" }
```

The `revisionVersion` and `format` fields are optional; the default format is JSON and the current revision is captured transactionally when the version is omitted. A successful request returns `202 Accepted`:

```json
{ "exportId": "uuid", "revisionVersion": 12, "status": "pending" }
```

Poll `GET /v1/exports/{exportId}`. Only the requester who remains a current workspace member can read its status or download it. A completed response includes a relative `downloadUrl`; `GET /v1/exports/{exportId}/download` returns the JSON artifact. Failed requests expose a non-sensitive `errorCode`; worker/storage internals are not returned.
