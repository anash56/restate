# ReState

ReState is an offline-first workspace recovery and synchronization platform. This repository contains the initial monorepo foundation: a React/Vite frontend, an Express API health endpoint, shared TypeScript contracts, and local PostgreSQL/Redis infrastructure.

The existing [architecture proposal](./ARCHITECTURE.md) describes the target system. Application features are not implemented in this foundation task.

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

## Start PostgreSQL and Redis

```powershell
npm run dev:infra
docker compose ps
```

PostgreSQL is available on `localhost:5433`; Redis is available on `localhost:6379`. Both services use persistent named volumes and Compose health checks.

Stop the infrastructure without deleting its data:

```powershell
npm run dev:infra:down
```

## Start frontend and backend

```powershell
npm run dev
```

The frontend is served by Vite at <http://localhost:5173>. The API listens on `0.0.0.0` and defaults to port `3000`.

The frontend and API can also be started independently:

```powershell
npm run dev --workspace @restate/web
npm run dev --workspace @restate/server
```

## Available root scripts

| Command | Purpose |
|---|---|
| `npm run dev` | Build shared contracts, then run frontend and API concurrently. |
| `npm run build` | Build contracts, API, and frontend in dependency order. |
| `npm run lint` | Run ESLint over the workspace source. |
| `npm run typecheck` | Build contracts, then type-check API and frontend. |
| `npm run dev:infra` | Start PostgreSQL and Redis with Docker Compose. |
| `npm run dev:infra:down` | Stop Compose services; named data volumes are preserved. |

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
