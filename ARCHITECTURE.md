# ReState — Distributed Workspace Recovery & Synchronization Platform

**Hackathon track:** SNH-WD-01 — StateSync Web  
**Status:** Target architecture. Phases 1-7 are implemented in the repository. Production hosting and provider-specific deployment configuration have not been performed; implementation and verification status must not be interpreted as a production-readiness claim.
**Architecture style:** Modular monolith, with API, outbox dispatcher/reconciler, and BullMQ worker processes deployed as separate processes from the same logically organized backend.

## 1. Executive summary

ReState recovers **explicitly captured, application-owned, serializable workspace state** across devices after reloads, crashes, network interruptions, and offline editing. It does not inspect arbitrary browser tabs, cookies, passwords, browser sessions, or unrelated applications.

The architecture has two distinct synchronization systems:

- **General workspace JSON:** Client-generated operations are persisted in IndexedDB before transmission. The API validates them, applies optimistic versioning and three-way merge under a PostgreSQL row lock, and stores each outcome with a durable operation receipt. Overlapping changes become explicit conflicts; non-overlapping changes can merge.
- **Collaborative text:** Yjs CRDT updates use a separate document/update protocol, durable update receipts, per-document sequence numbers, and Yjs snapshots. Yjs does not replace JSON versioning or JSON conflict handling.

PostgreSQL is the source of truth. IndexedDB/Dexie is the durable browser cache and outbox; Zustand is transient in-memory UI state. REST provides reliable commands and reconciliation. Socket.IO events are ephemeral hints. Redis supports cross-instance Socket.IO fanout and BullMQ queues, but it is never authoritative. A PostgreSQL transactional outbox ensures committed business changes do not lose their associated jobs. API requests, socket events, outbox dispatch, and jobs may be delivered more than once; stable IDs and idempotent handlers make repeats safe. The system does **not** claim exactly-once delivery or execution.

## 2. Problem decomposition and requirements

### Problem decomposition

1. **Capture:** Convert meaningful application events into versioned JSON state or Yjs document edits.
2. **Local durability:** Persist workspace JSON, pending operations, and Yjs updates to IndexedDB before reporting local durability.
3. **Synchronization:** Submit general state through versioned REST operations; submit collaborative content through the Yjs update protocol.
4. **Conflict management:** Merge safe independent JSON changes and require user-directed resolution for overlapping changes.
5. **Background work:** Persist export and Yjs snapshot requests transactionally, dispatch them through BullMQ, and recover incomplete dispatches from PostgreSQL.
6. **Recovery:** Restore local data, reconcile against PostgreSQL, recover missed socket hints, retry uncertain operations, and recover jobs after Redis/worker failures.

### Functional requirements

- Capture only state explicitly provided by integrated applications.
- Create, list, retrieve, and authorize workspace access.
- Persist local state and an ordered outbox in IndexedDB.
- Restore local state after browser reload/crash and synchronize it across devices.
- Use monotonically increasing workspace versions and stable client-generated operation UUIDs.
- Detect stale operations and merge non-overlapping changes using base/current/proposed state.
- Preserve overlapping changes and present conflict resolution to the user.
- Record durable operation outcomes so retries do not duplicate state effects.
- Store Yjs updates, deduplicate them, and reconcile clients using Yjs state vectors.
- Notify connected devices of workspace/document changes without treating notifications as durable state.
- Generate asynchronous workspace exports and Yjs snapshots using the transactional outbox and BullMQ.
- Maintain revision, operation, export, and collaborative document history subject to explicit retention policies.

### Non-functional requirements and targets

- PostgreSQL is the canonical server-side source of truth.
- IndexedDB is the browser's durable cache and local operation outbox; Zustand is never the durability boundary.
- A successful local-save indication follows a successful IndexedDB transaction.
- A successful API acknowledgement means required database state and operation receipt committed atomically.
- All API, export, document, and socket operations require authentication and authorization.
- Payloads, document updates, histories, and job concurrency are bounded.
- Sync and job delivery are at-least-once. Exactly-once network delivery and exactly-once job execution are not claimed.
- Keep transactions short, deterministic, and testable. Do not make network or Redis calls while holding database locks.

The following are proposed, **unmeasured** hackathon targets, not performance guarantees: local edits are durable before acknowledgement; restore uses cached content immediately; JSON workspace state is limited to 1 MiB; small API operations target p95 below 500 ms under demo load. Measure actual latency and storage behavior before making production claims.

## 3. Agreed technology stack and responsibilities

| Layer | Technology | Responsibility |
|---|---|---|
| Frontend | React, TypeScript, Vite | Capture/render integrated workspace state and expose sync/conflict status. |
| In-memory UI state | Zustand | Transient UI state and rendering; not the durable cache. |
| Local durability | IndexedDB, Dexie | Workspace cache, local operation queue, and Dexie-backed Yjs update persistence. |
| General state synchronization | Optimistic versions, PostgreSQL row locks, three-way merge | Safe operations and explicit conflict detection for JSON. |
| Collaborative text | Yjs | Offline-capable concurrent text edits and CRDT update convergence. |
| Backend | Node.js, Express, TypeScript | Modular monolith hosting REST APIs and Socket.IO. |
| Validation / ORM | Zod, Prisma | Runtime validation; schema, migrations, queries, and interactive transactions. |
| Canonical database | PostgreSQL | Workspaces, immutable revisions, operation receipts, membership, outbox, exports, Yjs data. |
| Realtime | Socket.IO | Ephemeral workspace/document change hints and live update transport. |
| Cross-instance fanout / queue | Managed Redis, Socket.IO Redis adapter, BullMQ | Cross-instance room broadcasts and background job delivery. |
| Testing | Jest, Supertest | Domain, API, transaction, retry, and failure-path tests. |
| Local development | Docker Compose | Repeatable PostgreSQL/Redis/API/worker development topology. |
| Deployment | Vercel, Render, managed PostgreSQL, managed Redis | Static frontend, long-lived Node/WebSocket service, and managed persistence/queue infrastructure. |

### Five primary responsibilities

1. **Capture:** Convert application events into serializable, versioned workspace JSON and Yjs document edits.
2. **Local durability:** Persist workspace JSON, pending operations, and Yjs updates through Dexie before claiming local durability.
3. **Synchronization:** Apply idempotent JSON operations with versioning/three-way merge; synchronize Yjs updates with a separate protocol.
4. **Background work:** Use a PostgreSQL transactional outbox and BullMQ for exports and Yjs snapshots.
5. **Recovery:** Restore local content, reconcile with PostgreSQL, recover missed realtime hints, retry uncertain operations, and redispatch jobs after queue loss.

## 4. System and component architecture

```mermaid
flowchart LR
  subgraph Device["User device"]
    UI["React + TypeScript + Vite"]
    Z["Zustand\ntransient UI state"]
    Capture["Capture adapters"]
    Sync["JSON sync coordinator\nserial per workspace"]
    Dexie[("IndexedDB / Dexie\nJSON cache + operation outbox")]
    YClient["Yjs client"]
    YPersist["Dexie Yjs persistence"]
    SClient["Socket.IO client"]
    UI --> Z
    UI --> Capture
    Capture --> Dexie
    Sync <--> Dexie
    Z <--> Dexie
    YClient <--> YPersist
    YPersist <--> Dexie
    SClient --> Sync
    SClient <--> YClient
  end

  subgraph Render["Render: long-lived Node.js service"]
    API["Express REST API\nTypeScript modular monolith"]
    Socket["Socket.IO gateway"]
    Auth["OIDC/JWT validation + authorization"]
    Dispatcher["Transactional outbox dispatcher\nand reconciler"]
    Worker["BullMQ worker process"]
    API --> Auth
    API --> Socket
  end

  IdP["External OIDC identity provider"]
  PG[("Managed PostgreSQL\ncanonical state + outbox")]
  Redis[("Managed Redis\nSocket.IO adapter + BullMQ")]

  UI <-->|"OIDC sign-in"| IdP
  Sync <-->|"HTTPS: operations + reconciliation"| API
  YClient <-->|"HTTPS: updates + state-vector sync"| API
  SClient <-->|"WSS: hints + live updates"| Socket
  API <--> PG
  API <--> Redis
  Dispatcher <--> PG
  Dispatcher <--> Redis
  Worker <--> PG
  Worker <--> Redis
```

### Component responsibilities

| Component | Responsibility |
|---|---|
| Capture adapters | Allowlist app-owned serializable fields; version the capture schema; exclude secrets and browser internals. |
| React UI | Show recovered workspace, local durability, offline/syncing status, conflicts, and export/document status. |
| Zustand | Hold transient view state. Persisted state is read/written through Dexie. |
| Dexie repositories | Atomically store JSON working state and operation intents; store Yjs local update records and sync metadata. |
| JSON sync coordinator | Maintain one ordered send loop per workspace, retry uncertain sends unchanged, detect remote changes, rebase only unsent operations, and pause on conflict. |
| Yjs client/provider | Apply local/remote Yjs updates, persist locally, exchange state vectors, and submit deduplicated updates. |
| Express API modules | Authenticate, authorize, Zod-validate, bound payloads, execute domain transactions, and serve canonical reads/history. |
| JSON sync domain module | Normalize/hash operation requests, perform base/current/proposed merge, record conflict/accepted receipts, and increment versions. |
| Yjs module | Persist deduplicated updates, assign sequences, serve missing updates, and enqueue snapshots. |
| PostgreSQL | Canonical state, immutable revision history, idempotency receipts, conflicts, outbox jobs, export metadata, and Yjs persistence. |
| Outbox dispatcher/reconciler | Claim outbox rows via leases; enqueue BullMQ jobs; recover expired or missing jobs using PostgreSQL as authority. |
| BullMQ workers | Process export and Yjs snapshot jobs with database idempotency and generation fencing. |
| Redis | Socket.IO adapter fanout and BullMQ transport only; never canonical data or a workspace lock service. |
| Socket.IO gateway | Authenticate, authorize room joins, emit version/update hints, and tolerate missed events through REST/Yjs reconciliation. |

## 5. PostgreSQL data model

### Entities and fields

The following is a logical schema. Prisma can map UUIDs to `String @db.Uuid`, timestamps to `DateTime @db.Timestamptz`, JSON to `Json @db.JsonB`, binary Yjs payloads to `Bytes @db.ByteA`, and large version/sequence counters to `BigInt`. Exact enum names and Prisma relation syntax are implementation details.

| Entity | Purpose and representative fields |
|---|---|
| `User` | Identity mapping: `id TEXT PRIMARY KEY` (OIDC subject), `created_at TIMESTAMPTZ`. Store only necessary profile fields. |
| `Workspace` | Current materialized JSON: `id UUID PK`, `owner_id TEXT FK`, `name TEXT`, `version BIGINT`, `state JSONB`, timestamps. Initial version is 1. |
| `WorkspaceMember` | Authorization: `workspace_id UUID FK`, `user_id TEXT FK`, `role TEXT/ENUM`, timestamp. Roles: owner/editor/viewer. |
| `WorkspaceRevision` | Immutable full snapshot for every accepted JSON operation: `id UUID PK`, `workspace_id UUID FK`, `version BIGINT`, `actor_id TEXT FK`, `state JSONB`, `checksum TEXT`, `created_at`. |
| `Operation` | Durable request receipt: `id UUID PK` (global client operation ID), `workspace_id UUID FK`, `actor_id TEXT FK`, `scope TEXT`, `base_version BIGINT`, `request_hash TEXT`, `status TEXT`, `result_version BIGINT NULL`, `response_data JSONB`, timestamps. |
| `Conflict` | Original durable conflict result: `id UUID PK`, `operation_id UUID UNIQUE FK`, `base_version BIGINT`, `current_version BIGINT`, `conflicting_paths JSONB`, bounded `base_values/current_values/proposed_values JSONB`, `resolution_status TEXT`, `created_at TIMESTAMPTZ`, `resolved_at TIMESTAMPTZ NULL`. |
| `OutboxJob` | Durable job request and dispatch state: `id UUID PK`, `job_type TEXT`, polymorphic `aggregate_type TEXT/aggregate_id UUID`, immutable `payload JSONB`, `status TEXT`, `attempt_count INT`, `max_attempts INT`, `dispatch_generation BIGINT`, `lease_token UUID NULL`, `lease_expires_at TIMESTAMPTZ NULL`, `worker_lease_token UUID NULL`, `worker_lease_expires_at TIMESTAMPTZ NULL`, `available_at TIMESTAMPTZ`, `created_at/updated_at/last_attempt_at/dispatched_at/completed_at/failed_at TIMESTAMPTZ`, `last_error_code TEXT NULL`, bounded `last_error TEXT NULL`. |
| `WorkspaceExport` | Export request/result: `id UUID PK`, `workspace_id UUID FK`, `requested_by TEXT FK`, `revision_version BIGINT`, `format TEXT`, `outbox_job_id UUID UNIQUE FK`, `status TEXT`, `artifact_key TEXT NULL`, `expires_at TIMESTAMPTZ NULL`, `created_at/updated_at/completed_at TIMESTAMPTZ`, `last_error_code TEXT NULL`. References the exact immutable revision exported. |
| `YjsDocument` | Document metadata: `id UUID PK`, `workspace_id UUID FK`, name, `latest_sequence BIGINT`, `latest_snapshot_sequence BIGINT`, `snapshot_generation BIGINT`, `snapshot_lease_token UUID NULL`, `snapshot_lease_expires_at TIMESTAMPTZ NULL`, `created_at/updated_at TIMESTAMPTZ`. Snapshot bytes and state vectors live only in `YjsSnapshot`. |
| `YjsUpdate` | Immutable accepted update: `id UUID PK`, `document_id UUID FK`, `sequence BIGINT`, `actor_id TEXT FK`, `client_update_id UUID`, `update_hash TEXT`, `update_bytes BYTEA`, `created_at TIMESTAMPTZ`. Keep bytes out of workspace JSON. |
| `YjsUpdateReceipt` | Idempotency record: `id UUID PK`, `document_id UUID FK`, `client_update_id UUID`, `actor_id TEXT FK`, `request_hash TEXT`, `update_hash TEXT`, `result_sequence BIGINT NULL`, `status TEXT`, `created_at TIMESTAMPTZ`. |
| `YjsSnapshot` | Materialized Yjs checkpoint: `id UUID PK`, `document_id UUID FK`, `through_sequence BIGINT`, `snapshot_bytes BYTEA`, `state_vector BYTEA`, `snapshot_hash TEXT`, `created_at TIMESTAMPTZ`. |

`Device` is intentionally omitted: device identity is not needed for workspace correctness. Add it only if device revocation, per-device sync cursors, or device-specific audit becomes a real product requirement.

### Keys, relationships, and indexes

- `WorkspaceRevision`: unique `(workspace_id, version)`. `WorkspaceExport(workspace_id, revision_version)` has a composite FK to this key. `Operation.base_version` is validated against a retained revision while the workspace row is locked, but is not a permanent FK: this permits retention to prune old revisions after the retry/history policy allows it.
- `WorkspaceMember`: primary key `(workspace_id, user_id)`; index `(user_id, workspace_id)` for listing memberships.
- `Operation.id`: globally unique UUID. Add indexes `(workspace_id, created_at DESC)` and `(workspace_id, status, created_at)`.
- `Conflict.operation_id`: unique, one original conflict outcome per operation.
- `OutboxJob`: index `(status, available_at, created_at)` for dispatcher claims; indexes `(status, lease_expires_at)` and `(status, worker_lease_expires_at)` for dispatcher/worker lease recovery; index `(aggregate_type, aggregate_id, created_at)` for aggregate history.
- `WorkspaceExport`: FK to the exact `(workspace_id, revision_version)` revision; index `(requested_by, created_at DESC)`.
- `YjsUpdate`: unique `(document_id, sequence)`; its unique index serves sequence lookups.
- `YjsUpdateReceipt`: unique `(document_id, client_update_id)`; index `(document_id, created_at)`. It records the result sequence but intentionally has no FK to the prunable update-bytes row.
- `YjsSnapshot`: unique `(document_id, through_sequence)`; the unique index supports latest-snapshot lookups.
- Workspace revisions and Yjs updates/snapshots reference their owning aggregate with foreign keys. Define deletion as an explicit retention workflow, not cascading deletion that bypasses policy.
- Keep current workspace state in `Workspace.state` for fast reads and an immutable duplicate in each revision for restore/merge. This deliberate duplication makes canonical reads cheap and historical bases exact.
- `OutboxJob.aggregate_type/aggregate_id` is intentionally polymorphic and therefore has no direct aggregate FK. The creating transaction validates the target aggregate; `WorkspaceExport` has explicit workspace/revision/outbox FKs, while Yjs snapshot jobs validate their document and target sequence in the worker transaction.
- `Operation.base_version` is a logical reference validated during operation processing, not a permanent FK; an old base may be pruned only after the configured history and retry policies permit it. If the base is unavailable, the API returns `422 BASE_VERSION_EXPIRED`.

### ER diagram

```mermaid
erDiagram
  USER ||--o{ WORKSPACE : owns
  USER ||--o{ WORKSPACE_MEMBER : member
  WORKSPACE ||--o{ WORKSPACE_MEMBER : grants
  WORKSPACE ||--|{ WORKSPACE_REVISION : revisions
  USER ||--o{ WORKSPACE_REVISION : authors
  WORKSPACE ||--o{ OPERATION : accepts
  USER ||--o{ OPERATION : submits
  OPERATION ||--o| CONFLICT : outcome
  OUTBOX_JOB ||--o| WORKSPACE_EXPORT : creates
  WORKSPACE ||--o{ WORKSPACE_EXPORT : exports
  WORKSPACE_REVISION ||--o{ WORKSPACE_EXPORT : "exported revision"
  USER ||--o{ WORKSPACE_EXPORT : requests
  WORKSPACE ||--o{ YJS_DOCUMENT : contains
  YJS_DOCUMENT ||--o{ YJS_UPDATE : updates
  YJS_DOCUMENT ||--o{ YJS_UPDATE_RECEIPT : receipts
  YJS_DOCUMENT ||--o{ YJS_SNAPSHOT : snapshots

  USER {
    string id PK
    datetime created_at
  }
  WORKSPACE {
    uuid id PK
    string owner_id FK
    string name
    bigint version
    jsonb state
    datetime created_at
    datetime updated_at
  }
  WORKSPACE_MEMBER {
    uuid workspace_id PK, FK
    string user_id PK, FK
    string role
    datetime created_at
  }
  WORKSPACE_REVISION {
    uuid id PK
    uuid workspace_id FK
    bigint version
    string actor_id FK
    jsonb state
    string checksum
    datetime created_at
  }
  OPERATION {
    uuid id PK
    uuid workspace_id FK
    string actor_id FK
    string scope
    bigint base_version
    string request_hash
    string status
    bigint result_version
    jsonb response_data
    datetime created_at
  }
  CONFLICT {
    uuid id PK
    uuid operation_id FK
    bigint base_version
    bigint current_version
    jsonb conflicting_paths
    jsonb base_values
    jsonb current_values
    jsonb proposed_values
    string resolution_status
    datetime created_at
    datetime resolved_at
  }
  OUTBOX_JOB {
    uuid id PK
    string job_type
    string aggregate_type
    uuid aggregate_id
    jsonb payload
    string status
    int attempt_count
    int max_attempts
    bigint dispatch_generation
    uuid lease_token
    datetime lease_expires_at
    uuid worker_lease_token
    datetime worker_lease_expires_at
    datetime available_at
    datetime created_at
    datetime updated_at
    datetime last_attempt_at
    datetime dispatched_at
    datetime completed_at
    datetime failed_at
    string last_error_code
    string last_error
  }
  WORKSPACE_EXPORT {
    uuid id PK
    uuid workspace_id FK
    string requested_by FK
    bigint revision_version
    string format
    uuid outbox_job_id FK
    string status
    string artifact_key
    datetime expires_at
    datetime created_at
    datetime updated_at
    datetime completed_at
    string last_error_code
  }
  YJS_DOCUMENT {
    uuid id PK
    uuid workspace_id FK
    string name
    bigint latest_sequence
    bigint latest_snapshot_sequence
    bigint snapshot_generation
    uuid snapshot_lease_token
    datetime snapshot_lease_expires_at
    datetime created_at
    datetime updated_at
  }
  YJS_UPDATE {
    uuid id PK
    uuid document_id FK
    bigint sequence
    string actor_id FK
    uuid client_update_id
    string update_hash
    bytes update_bytes
    datetime created_at
  }
  YJS_UPDATE_RECEIPT {
    uuid id PK
    uuid document_id FK
    uuid client_update_id
    string actor_id FK
    string request_hash
    string update_hash
    bigint result_sequence
    string status
    datetime created_at
  }
  YJS_SNAPSHOT {
    uuid id PK
    uuid document_id FK
    bigint through_sequence
    bytes snapshot_bytes
    bytes state_vector
    string snapshot_hash
    datetime created_at
  }
```

## 6. General workspace JSON synchronization

### Operation contract and lifecycle

Every operation has a stable client-generated UUID, a base workspace version, explicit JSON Pointer changes, and enough local metadata to preserve its original base and intent. Validate with Zod on client and server. Persist the operation and updated local working state atomically in Dexie before sending. Submit one at a time per workspace.

Example:

```json
{
  "operationId": "c0a80123-4567-489a-8abc-0123456789ab",
  "baseVersion": 12,
  "changes": [
    { "op": "set", "path": "/draft/title", "value": "Quarterly plan" },
    { "op": "remove", "path": "/draft/obsoleteField" }
  ]
}
```

Use JSON Pointer escaping. `set` replaces/adds an object value; `remove` deletes a value. Reject malformed paths and root replacement for the MVP. Arrays are atomic at their containing path.

```mermaid
sequenceDiagram
  participant UI as React UI
  participant IDB as Dexie / IndexedDB
  participant Sync as Sync coordinator
  participant API as Express API
  participant PG as PostgreSQL
  participant Socket as Socket.IO

  UI->>IDB: Transaction: update local JSON + persist operation UUID/base/intent
  IDB-->>UI: Durable local acknowledgement
  Sync->>API: POST operation (serial per workspace)
  API->>PG: Interactive transaction + workspace row lock
  API->>PG: Check receipt, load base/current, merge, write revision + receipt
  PG-->>API: Commit resultVersion
  API-->>Sync: Immutable operation outcome
  API->>Socket: Emit workspace:changed after commit
  Sync->>API: GET canonical current state
  API->>PG: Read current version/state
  PG-->>API: Canonical snapshot
  API-->>Sync: Current state + version
  Sync->>IDB: Persist acknowledgement/canonical state; rebase remaining unsent intents
```

### Three-way merge

For base version `B`, the server reads:

- **Base:** immutable `WorkspaceRevision` at `B`.
- **Current:** latest canonical `Workspace.state` and version.
- **Proposed:** base with this operation's changes applied.

Compute paths changed from base to current and paths touched by the proposed operation. Paths overlap if equal or if one is an ancestor/descendant of the other. If there is no overlap, apply the operation's intent to current and validate the resulting full state. If there is overlap, persist a conflict outcome and return `409 STATE_CONFLICT`.

Rules:

- Separate object fields can merge.
- Replacing a parent conflicts with any change to a descendant.
- Delete-versus-modify and modify-versus-delete are conflicts.
- Arrays are treated atomically. Do not merge array edits by index.
- Root replacement is rejected in the MVP.
- Validation runs after merge and before any canonical write.
- Never silently select one side. User resolution creates a new operation ID based on the latest canonical version.

Example: `/draft/title` and `/tabs/0/scrollY` can merge when independently changed. Two writes to `/draft/title` conflict, even if one value seems newer.

### Offline rebase requirements

The local record for each operation retains its original base version/snapshot or the minimum immutable base data needed to recompute overlaps, plus a semantic intent separate from its wire body.

1. Detect a newer server version through REST reconciliation after reconnect/app focus or a socket hint.
2. An operation that may have reached the server is **uncertain**. Query its receipt or retry the exact same UUID and exact same semantic body. Never mutate its ID/body until its outcome is known.
3. Once uncertain operations are resolved, compare each pending intent against remote changes from its preserved original base.
4. If any pending intent overlaps a remote change, pause the workspace queue and require user resolution.
5. Otherwise replay safe local intents in their original order over canonical server state.
6. Rebuild only operations that have never been sent. Preserve their UUID if they have not been transmitted; their revised body is safe because no server receipt can exist. Store updated base information/body atomically in IndexedDB.
7. Send the first rebased operation against the current server version. Persist its acknowledgement and canonical state before assigning the next operation's server base version and sending it.
8. Continue serially. A resolved conflict is a new intent with a new UUID.

Never mutate a possibly delivered operation. Never treat a socket hint as sufficient proof that an operation was accepted.

```mermaid
sequenceDiagram
  participant UI as Device A
  participant IDB as Dexie
  participant API as REST API
  participant PG as PostgreSQL
  participant B as Device B

  UI->>IDB: Persist offline state + ordered intents + original bases
  Note over UI,IDB: Reload/crash restores cache and queue
  UI->>API: Reconnect: fetch canonical version/state
  API->>PG: Read current canonical state
  PG-->>API: State/version
  API-->>UI: Canonical snapshot
  UI->>UI: Compare remote paths; replay safe intents locally
  alt Overlapping path
    UI->>IDB: Persist conflict and pause workspace queue
    UI-->>UI: Ask user; preserve both candidates
  else Safe rebase
    UI->>IDB: Rebuild only never-sent operation body
    UI->>API: Send oldest intent with stable ID
    API->>PG: Commit revision + durable receipt
    PG-->>API: Accepted result
    API-->>UI: Acknowledgement
    UI->>IDB: Persist ack/canonical state before next send
    B->>API: Fetch latest state on hint/reconnect
    API-->>B: Canonical workspace state
  end
```

```mermaid
sequenceDiagram
  participant A as Device A
  participant B as Device B
  participant API as API
  participant PG as PostgreSQL
  participant UI as Conflict UI

  A->>API: Submit edit based on version 12
  API->>PG: Lock workspace; merge; commit version 13
  B->>API: Submit overlapping edit based on version 12
  API->>PG: Lock; compare base/current/proposed
  PG-->>API: Persist conflict receipt; leave canonical version unchanged
  API-->>B: 409 with original conflict paths and values
  B->>UI: Show current and proposed values
  UI->>B: User chooses/edits resolution
  B->>API: Submit resolution as new operation ID based on version 13
  API->>PG: Process normal transactional operation
  API-->>B: Accepted result version
```

## 7. Idempotency, canonical hashing, and transaction boundaries

### Canonical request hashing

Compute a deterministic hash over a normalized semantic envelope containing:

- Operation UUID.
- Workspace ID and operation scope/type.
- Authenticated actor subject.
- Base version.
- Normalized changes and values.

Exclude transport headers, bearer tokens, request IDs, and timestamps unrelated to the operation. Normalize JSON recursively by sorting object keys lexicographically; preserve array order. Zod applies defaults before hashing. Omitted/`undefined` optional fields are omitted; explicit `null` remains distinct unless the schema explicitly normalizes it to the same semantic value. Restrict numbers to finite JSON-safe values, normalize negative zero to zero, and reject values outside the agreed numeric range. Serialize canonical UTF-8 JSON and hash it with a cryptographic digest such as SHA-256.

### Prisma interactive transaction

Use a Prisma interactive transaction for each operation. Within the transaction:

1. Lock the workspace row with PostgreSQL `SELECT ... FOR UPDATE`, issued using `tx.$queryRaw` (with bound parameters), then lock/read the actor's `WorkspaceMember` row and verify editor role.
2. Check for an existing operation receipt.
3. Verify workspace, actor, scope, and canonical hash for a replay.
4. Load base revision and current canonical state.
5. Compute merge/conflict and validate the final state.
6. On conflict, write `Operation` and `Conflict` rows without changing workspace state/version.
7. On acceptance, insert the next immutable `WorkspaceRevision`, update `Workspace.state/version`, and insert the `Operation` receipt. Any associated export/job request also writes its `OutboxJob` in this same transaction.
8. Commit.

Emit Socket.IO events and access Redis/BullMQ only after the transaction releases its locks. PostgreSQL `READ COMMITTED`, explicit row locking, and unique constraints are adequate for the MVP.

### Membership revocation serialization

Membership revocation takes effect at the commit of its PostgreSQL transaction. To make that point deterministic, all workspace-scoped authorization transactions use the same lock order: workspace row first, then the relevant membership row. JSON operations and export requests use `FOR UPDATE` on the workspace and `FOR SHARE` on membership; Yjs updates use a workspace lock compatible with other document updates, then `FOR SHARE` on membership, then `FOR UPDATE` on the document. Membership revocation locks the workspace `FOR UPDATE`, then the membership row `FOR UPDATE`, changes/removes membership, and commits. A mutation that acquires the workspace lock first commits before revocation can commit; one that obtains the lock after revocation sees the revoked membership and is denied. A read or download already authorized before revocation may be in flight and cannot be recalled, but no new authorization check after the revocation commit succeeds. Do not check membership before acquiring this serialization lock.

Apply the same rule to workspace/state/history/operation/conflict reads, export status/download requests, Yjs state-vector reads, and socket room subscription: authorization is checked while holding the workspace and membership locks, with shared locks for reads and exclusive workspace locks for workspace mutations/revocation. An export accepted before revocation may finish as an already-authorized job, but a status/download request after revocation is denied unless the requester still has membership. A download stream authorized before revocation may finish as an in-flight response.

Socket room joins are authorized under the same lock order, followed by a membership recheck after joining to close the check/join race. After a revocation commits, attempt to evict that user's sockets from workspace and document rooms through the Socket.IO adapter, but do not rely on that ephemeral request for authorization safety. Each API instance handles workspace-change notifications by locking the workspace and all current membership rows `FOR SHARE`, then emitting only to that instance's rooms before releasing the transaction. Revocation takes the workspace `FOR UPDATE` lock, so it either commits before delivery and the revoked subject is excluded, or waits until an already-authorized local emission completes. Redis-delayed notifications are revalidated against PostgreSQL when they reach each instance. Socket events carry only non-content hints; they cannot authorize a subsequent REST/Yjs fetch, which rechecks current membership. Do not send workspace state or Yjs update bytes in those hints.

### Receipt replay

- An accepted replay returns the immutable revision identified by `result_version`, not the workspace's latest revision.
- A conflict replay reproduces the original stored conflict outcome even if newer revisions now exist.
- The client may separately fetch current canonical state to reconcile after receiving an operation acknowledgement.
- Keep accepted revisions and conflict outcome data available for at least the operation-receipt retry horizon.

### Global operation-ID uniqueness race

The same globally unique operation UUID can race across two different workspace locks. Both transactions may initially observe no receipt. The unique constraint on `Operation.id` is the final arbiter.

1. Catch only the specific operation-ID uniqueness violation (Prisma `P2002` mapped to the `Operation.id` constraint).
2. Let the failed transaction roll back.
3. In a new transaction, read the winning receipt.
4. Compare actor, workspace, scope, and canonical request hash.
5. Return the original outcome only when all match.
6. Otherwise return `409 IDEMPOTENCY_KEY_REUSE`, revealing no winning receipt data from another actor or workspace.

### Accepted operation response

`200 OK`:

```json
{
  "operationId": "c0a80123-4567-489a-8abc-0123456789ab",
  "status": "accepted",
  "resultVersion": 13,
  "resultState": { "draft": { "title": "Quarterly plan" } },
  "replayed": false
}
```

The result state is the immutable revision at `resultVersion`; clients needing the latest state subsequently call the canonical state endpoint.

### Conflict response

`409 Conflict`:

```json
{
  "code": "STATE_CONFLICT",
  "operationId": "c0a80123-4567-489a-8abc-0123456789ab",
  "status": "conflict",
  "baseVersion": 12,
  "currentVersion": 14,
  "conflictingPaths": ["/draft/title"],
  "baseValues": { "/draft/title": "Plan" },
  "currentValues": { "/draft/title": "Roadmap" },
  "proposedValues": { "/draft/title": "Quarterly plan" },
  "replayed": false
}
```

Conflict response data is retained as the immutable outcome for that operation ID, not recomputed on retry.
For each conflicting path, a value map contains an entry only when that path exists in the corresponding state; an explicit JSON `null` remains a `null` value, while an omitted entry means the path is missing.

## 8. Transactional outbox, BullMQ, and Redis

### Outbox lifecycle and fields

Outbox status values are `pending`, `leased`, `dispatched`, `completed`, and `failed`. A dispatched job may have an active worker lease recorded separately; worker execution does not require adding a misleading queue status.

Each `OutboxJob` stores job type, aggregate type/ID, immutable payload, status, retry/attempt information, dispatch generation, lease token and expiry, worker lease token and expiry, timestamps, and bounded error details.

### Dispatcher and reconciliation lifecycle

1. Business transaction inserts/updates its data and the `OutboxJob` row atomically.
2. Dispatcher claims eligible `pending` jobs or expired `leased` jobs with `FOR UPDATE SKIP LOCKED`.
3. In a short transaction, set status to `leased`, generate a fresh lease token, increment `dispatch_generation` and `attempt_count`, set `last_attempt_at`, and set lease expiry.
4. Outside the transaction, enqueue to BullMQ using custom job ID `outbox-<outboxId>-g<generation>` (no colon characters).
5. Mark `dispatched` only if outbox ID, generation, lease token, and `leased` status still match. If a worker already completed the job, do not overwrite `completed`.
6. Dispatcher/reconciler recovers expired leases. It also examines dispatched-but-incomplete jobs. If Redis reports the queued job missing, terminally failed, stalled beyond its bounded execution/heartbeat lease, or lost after Redis recovery, claim a new generation and enqueue again.
7. A scheduled reconciler treats PostgreSQL as final truth. BullMQ state is evidence for delivery, not proof of durable business completion.

Transient dispatch or worker failures return the row to `pending` with a future `available_at` and bounded backoff. Exhausted retries or permanent validation failures move it to terminal `failed`, with an operator-visible error code. An explicit authorized retry creates a new dispatch generation. A live worker lease prevents routine redispatch; its heartbeat expiry and a job-specific grace period are required before the reconciler can supersede it.

### Worker idempotency and generation fencing

When a worker starts, it records a worker lease/heartbeat for its outbox ID and generation. Before committing any business effect, a short PostgreSQL transaction locks the outbox row and verifies:

- The job is not completed/failed terminally.
- The worker's generation equals the current `dispatch_generation`.
- The worker lease is valid and belongs to this worker attempt.

The business effect and durable completion record/status update commit atomically in PostgreSQL. If a newer generation has superseded this worker, it must not commit an effect. If an old worker acquired the row lock and committed before supersession, its completion is authoritative and the newer worker observes `completed` and no-ops.

Keep external side effects out of the database transaction. Export workers upload only to generation- and worker-lease-specific temporary keys; they never overwrite a shared canonical object. The final PostgreSQL transaction validates the current fencing tokens and atomically records the canonical artifact reference with export/outbox completion. The authenticated download endpoint streams the artifact only after rechecking current workspace membership; it does not issue a direct artifact-store URL. APIs expose the reference only after commit; orphaned temporary objects are cleaned up separately.

### Crash handling

| Crash point | Recovery |
|---|---|
| Before business/outbox transaction commit | Both roll back; API retries or client resubmits. |
| After commit, before dispatcher sees row | Pending row remains and will be claimed. |
| After lease claim, before enqueue | Lease expires; reconciler claims a newer generation. |
| After enqueue, before marking dispatched | Same generation may be enqueued again; deterministic BullMQ job ID can suppress duplicates while retained; worker idempotency remains required. |
| During worker execution | Worker lease expires or BullMQ redelivers; new attempt checks generation and durable completion. |
| After business effect/completion commit, before BullMQ acknowledgement | Redelivery sees completed state and does no repeated effect. |
| Redis loses queued job data | Reconciler detects absent/non-progressing job and redispatches from PostgreSQL with a new generation. |

Delivery is at-least-once. Deterministic IDs reduce redundant enqueueing but do not constitute exactly-once execution.

```mermaid
sequenceDiagram
  participant API
  participant PG as PostgreSQL
  participant D as Outbox dispatcher
  participant Redis as Redis / BullMQ
  participant W as Worker

  API->>PG: Transaction: business record + pending OutboxJob
  PG-->>API: Commit
  D->>PG: Claim pending row with SKIP LOCKED
  PG-->>D: Lease token + incremented generation
  D->>Redis: Enqueue outbox-id + generation job ID
  Redis-->>D: Enqueued
  D->>PG: Mark dispatched if lease token/generation match
  Redis->>W: Deliver job (at least once)
  W->>PG: Lock row; verify generation/lease; apply effect + mark completed
  PG-->>W: Commit
  W-->>Redis: Acknowledge job
```

### Initial jobs

**Workspace export (first business use case):**

- Trigger: Authorized user requests export.
- Transaction: Lock workspace, verify membership under the revocation serialization rule, select current or requested retained immutable revision, create `WorkspaceExport`, and create `OutboxJob` referencing exact `workspace_id + revision_version`.
- Worker: Re-read that immutable revision and generate an artifact under an immutable, generation-specific temporary key such as `exports/<exportId>/g-<dispatchGeneration>/<workerLeaseToken>.json`. A stale generation/worker therefore cannot overwrite another attempt's bytes.
- Finalize: In one short PostgreSQL transaction, lock the outbox/export rows, verify the current `dispatch_generation` and worker lease token, then set `WorkspaceExport.artifact_key` to the winning immutable temporary object's key, mark the export completed, and mark the outbox job completed. These PostgreSQL business effects and durable completion records commit atomically. The artifact reference is not exposed before commit; export status/download APIs only publish a URL after reading the committed `completed` row and rechecking current workspace membership.
- Retry/idempotency: Export ID and outbox ID are stable; each generation/worker attempt writes a distinct temporary key. Never read a later workspace revision by accident.
- Orphan cleanup: After the maximum worker lease/retry window plus a safety grace period, cleanup lists generation-specific temporary objects and deletes only keys not referenced by a committed `WorkspaceExport.artifact_key` whose associated outbox generation is no longer active. It must not delete an artifact referenced by a completed export or a temporary object owned by a live worker lease.
- Failure: Retry transient failures with bounded backoff; mark permanent failures and expose status.

The implementation uses private local filesystem storage for development and configurable private S3-compatible storage for production. Production rejects filesystem storage and requires explicit bucket credentials/configuration. Export artifacts are JSON envelopes containing the workspace ID, immutable revision version, checksum, and state, bounded by the shared 10 MiB export limit. Downloads are streamed through the authenticated API; storage keys are never returned to clients. The default retention is seven days. The dispatcher periodically scans artifacts with bounded memory and removes only keys older than the configured safety grace that are not referenced by a completed export or protected by a live worker lease.

**Yjs snapshot:**

- Trigger: Update-count/size threshold or scheduled maintenance.
- Outbox payload fixes `document_id` and `through_sequence`.
- Worker reconstructs a Yjs snapshot through that fixed sequence, uses a document snapshot-generation fence, stores the snapshot, and prunes only covered updates as specified in section 10.
- Concurrent/repeated snapshot jobs are idempotent for the same document/sequence.

```mermaid
sequenceDiagram
  participant U as User
  participant API
  participant PG as PostgreSQL
  participant D as Dispatcher
  participant Q as BullMQ / Redis
  participant W as Export worker

  U->>API: Request export (optional exact revision)
  API->>PG: Authorize; create export + outbox for fixed revision
  PG-->>API: Commit
  API-->>U: 202 + exportId
  D->>PG: Lease pending outbox job
  D->>Q: Enqueue deterministic generation ID
  Q->>W: Deliver export job
  W->>PG: Read referenced immutable revision only
  W->>W: Upload to generation-specific temporary artifact key
  W->>PG: Lock rows; validate generation + worker lease
  W->>PG: Set canonical artifact reference + export/outbox completed
  PG-->>W: Commit; reference becomes visible
  U->>API: Poll export status
  API->>PG: Recheck membership and read committed reference
  API-->>U: Ready + expiring download URL
```

### Redis operational requirements

- Redis is infrastructure, not an authority for workspace state, receipts, or job completion.
- Configure `maxmemory-policy noeviction` for BullMQ compatibility; monitor memory and capacity rather than allowing silent key eviction.
- Enable provider-supported persistence (AOF where available) and backups appropriate to the managed service. Persistence reduces recovery work; it does not replace PostgreSQL outbox reconciliation.
- Use separate Redis connections for BullMQ and Socket.IO adapter publisher/subscriber roles; configure required duplicated pub/sub clients instead of sharing a blocked connection.
- Namespace keys by environment and application, for example distinct development/staging/production prefixes.
- Keep Redis private, require credentials, use TLS where supported, and restrict network access.
- Use safe deterministic BullMQ IDs with hyphens; do not use colons in custom IDs.
- If Redis is unavailable, API/PostgreSQL writes can continue where applicable; queue dispatch pauses and socket fanout degrades. Reconcile from PostgreSQL when Redis recovers.

## 9. Socket.IO architecture

### Events and delivery semantics

- `workspace:changed`: `{ eventType, workspaceId, version, operationId }` after a new JSON revision commits.
- `workspace:access-revoked`: `{ eventType, workspaceId }` sent to the revoked subject's authenticated sockets so clients can stop realtime activity.
- `yjs:changed`: `{ documentId, sequence, updateId }` after a Yjs update commits. It is a hint only; clients fetch missing update bytes through authorized state-vector sync rather than relying on socket payload delivery.

Rooms are `workspace:<workspaceId>` and `document:<documentId>`. Authenticate the handshake, authorize membership before joining, and authorize document edit permissions separately from read permissions. Events are ephemeral hints, not event history or canonical state.

**Phase 5 implementation:** Socket.IO is attached to the API's HTTP server and uses the existing `REDIS_URL` and `QUEUE_PREFIX` configuration with distinct Redis publisher/subscriber connections. The handshake uses the existing OIDC verifier with `auth.accessToken`; the server disconnects sockets at token expiry. Strict shared Zod contracts validate join/leave requests and event metadata. A join checks current membership under the workspace/member lock order, joins server-derived rooms, then checks membership again. Accepted JSON operation hints are published by the domain service only after the PostgreSQL transaction commits; replayed operations do not emit another hint. The originating API emits locally under PostgreSQL `FOR SHARE` locks, then uses a Redis adapter inter-server notification; every receiving API re-reads and locks current workspace membership before local delivery. Revocation also sends a private notice and attempts local and adapter-wide room eviction, but safety does not depend on either ephemeral action. Neither the join payload nor the event payload accepts a role or workspace document.

The React client authenticates and joins on each connection, coalesces higher-version hints, ignores duplicates/out-of-order versions, and asks the existing sync coordinator to fetch canonical REST state. It never writes workspace data from a socket event. Every successful socket connection also performs canonical reconciliation, so reconnect repairs missed hints. Redis failure can lose fanout but cannot roll back PostgreSQL state or prevent REST reconciliation; Socket.IO itself is not a durable message system.

`SOCKET_CORS_ORIGINS` configures exact allowed origins and is required in production. `SOCKET_TRANSPORTS` configures `websocket`, `polling`, or both. The client and local deployment default to WebSocket-only. If polling is enabled for clients, the load balancer must provide sticky sessions in addition to the Redis adapter.

The Socket.IO Redis adapter provides cross-instance room broadcast; it does **not** provide sticky sessions. Production target uses WebSocket-only transport behind a WebSocket-capable Render service. WebSocket-only transport avoids HTTP long-polling affinity requirements. If polling is enabled later, sticky sessions are required for transport affinity, and the Redis adapter is still required for cross-instance room fanout; neither substitutes for the other.

On reconnect:

1. Authenticate again.
2. Rejoin only currently authorized rooms.
3. Fetch canonical workspace versions/state through REST and reconcile pending operations.
4. Exchange Yjs state vectors / fetch missing updates.
5. Ignore duplicate and out-of-order hints safely.

```mermaid
sequenceDiagram
  participant AClient as Client A
  participant A as Backend A
  participant PG as PostgreSQL
  participant R as Redis Adapter
  participant B as Backend B
  participant BClient as Client B

  BClient->>B: Authenticate and join authorized workspace room
  AClient->>A: Submit JSON operation
  A->>PG: Lock, merge, commit revision and receipt
  PG-->>A: Commit version 42
  A->>R: Publish workspace:changed(version 42)
  R->>B: Fanout room hint
  B->>BClient: workspace:changed(version 42)
  BClient->>B: GET canonical workspace state
  B->>PG: Read current state/version
  PG-->>B: Canonical snapshot
  B-->>BClient: REST reconciliation response
```

## 10. Yjs collaborative document architecture

Yjs is mandatory for explicitly collaborative text documents. It is separate from generic JSON versioning, operation receipts, and three-way merge.

### Local persistence and update protocol

- Use a Dexie-backed Yjs persistence provider.
- Assign each locally generated update a stable `client_update_id`; persist the update bytes and ID before transmission.
- Reconstruct the local `Y.Doc` from persisted local updates after reload.
- Retain local updates until the server acknowledges them and state-vector reconciliation confirms server inclusion.
- Server verifies workspace membership/edit permission, payload limits, document ID, and update hash.
- Under a PostgreSQL interactive transaction, lock the workspace row `FOR SHARE` first, verify/lock membership `FOR SHARE` under the revocation serialization rule, then lock the `YjsDocument` row with `tx.$queryRaw` and `SELECT ... FOR UPDATE`. This lets independent document updates proceed concurrently while a workspace revocation's `FOR UPDATE` lock waits for in-flight authorized work.
- Check `YjsUpdateReceipt(document_id, client_update_id)`. Matching hash returns the original sequence; altered reuse is rejected.
- For a new valid update, increment per-document sequence, insert immutable `YjsUpdate`, insert receipt, update document sequence, and commit atomically.
- After commit, broadcast `yjs:changed`; clients use Yjs update/state-vector synchronization, not JSON merge.

Yjs updates are designed to converge when merged in different delivery orders, but the service still persists/deduplicates them and reconciles missing updates. Network and socket delivery can repeat or be missed.

### Yjs state-vector reconciliation

1. Client sends its encoded state vector to the authorized document sync endpoint.
2. Server loads the latest applicable snapshot and updates after it, computes the missing encoded update, and returns it with server sequence/state vector.
3. Client applies missing data to its `Y.Doc`, then sends locally persisted updates not acknowledged by receipt.
4. Duplicate update IDs replay their original receipt; newly accepted updates receive monotonic server sequences.
5. Socket events can accelerate freshness but are not necessary for convergence; reconnect repeats state-vector synchronization.

```mermaid
sequenceDiagram
  participant A as Client A Y.Doc
  participant API
  participant PG as PostgreSQL
  participant R as Redis Adapter
  participant B as Client B Y.Doc

  A->>A: Edit text; persist update locally in Dexie
  A->>API: POST stable clientUpdateId + update bytes
  API->>PG: Lock document; dedupe, sequence, store update + receipt
  PG-->>API: Commit sequence
  API->>R: Publish yjs:changed hint
  R->>B: Deliver document hint
  B->>API: State-vector sync request
  API->>PG: Read snapshot + updates missing from vector
  PG-->>API: Encoded missing update
  API-->>B: Missing update + server vector/sequence
  B->>B: Apply update to Y.Doc; persist local state
  Note over A,B: Offline edits reconcile on reconnect through state vectors
```

### Snapshotting and pruning

Snapshot creation is a BullMQ job whose payload fixes `document_id` and `through_sequence`.

1. Briefly lock the document row and claim a new `snapshot_generation` / snapshot lease for the requested target. Do not hold this lock while reconstructing.
2. Reconstruct outside the document row lock in a bounded read-only `REPEATABLE READ` transaction from the latest snapshot at or below the target plus immutable updates through the fixed target. This pins a consistent MVCC view while another snapshot worker may prune rows; bound job duration so long-running snapshots do not retain old row versions indefinitely.
3. Open a short final transaction and lock the document row.
4. Verify the snapshot generation/lease still matches, the target remains valid, and no existing snapshot already covers it.
5. Insert the full snapshot and state vector, unique on `(document_id, through_sequence)`.
6. Prune raw `YjsUpdate` rows only where `sequence <= committed through_sequence`. Never prune later updates.
7. Retain `YjsUpdateReceipt` and deduplication/sequence records for the configured retry horizon, even if update bytes are pruned.
8. Release/complete the snapshot lease and commit.

Concurrent jobs for an already covered target no-op. A superseded worker fails the generation check. Updates accepted after the fixed target are never removed by that snapshot. Yjs snapshot pruning is distinct from JSON revision retention.

## 11. REST API specification

All application endpoints are under `/v1`. Except health checks, require `Authorization: Bearer <OIDC access token>`. Sign-in and token issuance are handled by the external OIDC provider; the API does not mint credentials. Validate request bodies and query parameters with Zod. Use stable machine-readable error codes.

Common error:

```json
{
  "code": "INVALID_OPERATION",
  "message": "The operation payload is invalid.",
  "requestId": "req_01J..."
}
```

### Authentication and workspace APIs

| Method / URL | Purpose and authorization | Request / response |
|---|---|---|
| `GET /v1/auth/me` | Return verified caller identity; authenticated. | `200 { "userId": "oidc-subject" }`. OIDC sign-in/token issuance is external. |
| `POST /v1/workspaces` | Create workspace; caller becomes owner/member. | `{ "name": "Planning", "initialState": { "tabs": [], "draft": {} } }`; `201` includes ID, version 1, initial state. Workspace and initial revision commit atomically. |
| `GET /v1/workspaces` | List caller-visible workspaces; membership-filtered. | `200 { "workspaces": [{ "id": "...", "name": "Planning", "role": "owner", "version": 12, "updatedAt": "..." }] }`. |
| `GET /v1/workspaces/{workspaceId}` | Read metadata/version; member. | `200` metadata, role, current version. |
| `GET /v1/workspaces/{workspaceId}/state` | Restore/reconcile canonical state; member. | `200 { "workspaceId": "...", "version": 12, "state": { ... }, "updatedAt": "..." }`. |
| `POST /v1/workspaces/{workspaceId}/operations` | Submit one operation; editor/owner. | Operation ID, base version, pointer changes. `200` accepted receipt/result revision; `409 STATE_CONFLICT` with original conflict details. |
| `GET /v1/workspaces/{workspaceId}/operations?cursor=...&limit=...` | Paginated audit summaries; member. | IDs, actors, base/result versions, status, timestamps; no raw payload by default. |
| `GET /v1/workspaces/{workspaceId}/operations/{operationId}` | Look up own/authorized operation receipt to resolve uncertain send; workspace member, actor/scope checks. | Original immutable accepted/conflict result, or not found. Never disclose another actor/workspace's receipt. |
| `GET /v1/workspaces/{workspaceId}/conflicts/{operationId}` | Read persisted conflict result; editor/owner. | Original paths and bounded base/current/proposed values. |
| `POST /v1/workspaces/{workspaceId}/conflicts/{operationId}/resolve` | Convenience endpoint for explicit resolution; editor/owner. | Resolution changes and a **new** operation ID/base version. Returns normal operation outcome. |
| `GET /v1/workspaces/{workspaceId}/history?cursor=...` | Paginated immutable revisions; member. | Version, actor, timestamp, checksum; full state fetch can be a separate authorized endpoint. |
| `DELETE /v1/workspaces/{workspaceId}/members/{userId}` | Revoke membership; owner only. | Locks workspace then membership row and commits the revocation. This commit is the effective point; previously serialized actions may finish before it, and later actions are denied. |

### Export APIs

| Method / URL | Purpose and authorization | Request / response |
|---|---|---|
| `POST /v1/workspaces/{workspaceId}/exports` | Request export; member. | `{ "revisionVersion": 12, "format": "json" }`; `202 { "exportId": "...", "revisionVersion": 12, "status": "pending" }`. If version omitted, capture current version inside the request transaction. |
| `GET /v1/exports/{exportId}` | Check export status; requester and current workspace member. | `200 { "exportId": "...", "status": "completed", "revisionVersion": 12, "downloadUrl": "/v1/exports/.../download", "expiresAt": "..." }`. Return no download path until ready. |
| `GET /v1/exports/{exportId}/download` | Download completed artifact; requester and current workspace member at request time. | Streams the artifact only after rechecking membership and reading the committed canonical artifact reference. No direct storage URL is exposed, so a revocation blocks later download requests. |

Export references an exact retained immutable revision. A later workspace edit cannot change the contents of an already requested export.

### Collaborative document APIs

| Method / URL | Purpose and authorization | Request / response |
|---|---|---|
| `GET /v1/workspaces/{workspaceId}/documents` | List documents; workspace member. | Document IDs/names and sequence metadata, no raw update payloads. |
| `POST /v1/workspaces/{workspaceId}/documents` | Create document; editor/owner. | `{ "name": "Design notes" }`; `201` document ID and initial sequence/state vector. |
| `GET /v1/workspaces/{workspaceId}/documents/{documentId}/sync?stateVector=...` | Return missing encoded Yjs update and server state vector; reader/member. | Encoded update, sequence, state vector. Enforce URL/body size limits; large sync payloads should use POST body. |
| `POST /v1/workspaces/{workspaceId}/documents/{documentId}/sync` | Preferred state-vector sync for larger vectors; reader/member. | `{ "stateVector": "<base64>" }`; response contains missing update/state vector/sequence. |
| `POST /v1/workspaces/{workspaceId}/documents/{documentId}/updates` | Submit persisted update; editor/owner. | `{ "clientUpdateId": "...", "update": "<base64>" }`; `200` receipt with `sequence`, `replayed`. |

### Common errors

- `400 INVALID_OPERATION` / `INVALID_DOCUMENT_UPDATE`: malformed schema, pointer, or update.
- `401 UNAUTHENTICATED`: refresh/sign in; retry uncertain operation unchanged.
- `403 WORKSPACE_FORBIDDEN` or `404 WORKSPACE_NOT_FOUND`: do not reveal inaccessible state.
- `409 STATE_CONFLICT`: preserve local intent and require explicit resolution.
- `409 IDEMPOTENCY_KEY_REUSE`: ID reused with different scope/body/hash; stop and report.
- `413 PAYLOAD_TOO_LARGE`: preserve local data and show a useful error.
- `422 BASE_VERSION_EXPIRED`: base revision unavailable; fetch current state and require explicit reconciliation.
- `429 RATE_LIMITED`, transient `5xx`: exponential backoff; reuse the same operation/update ID and body.
- Export terminal failure returns a status/error code from `GET /v1/exports/{exportId}` without sensitive internals.

Socket events complement these APIs by signaling changes. REST remains responsible for JSON commands, canonical snapshots, histories, receipts, and export status. Yjs state-vector sync repairs missed document updates.

## 12. Security architecture

- Use an established OIDC identity provider. Verify JWT signature, issuer, audience, expiry, and subject.
- Treat user identity exclusively from verified tokens, never from client-supplied actor fields.
- Authorize every workspace read/write, operation history/receipt, conflict, export request/status/download, socket room join, and Yjs document read/write.
- Enforce roles server-side (`owner`, `editor`, `viewer`). Workspace IDs are identifiers, not credentials.
- Authenticate Socket.IO at handshake and reauthorize workspace/document room membership before joining; apply the post-join membership recheck and cross-instance room eviction on revocation described in section 7.
- Zod-validate JSON and query parameters. Bound workspace JSON, pointer depth/length, change count, Yjs update bytes, state-vector size, export size, and request rate.
- Use TLS, strict environment-specific CORS, secure token handling, and rate limiting. Shared Redis-backed limiting is appropriate when multiple API instances must enforce one limit; in-process limits alone are not globally consistent.
- Keep captured state allowlisted and app-owned. Exclude credentials, auth tokens, cookies, passwords, payment details, and unrelated page contents.
- Use least-privilege PostgreSQL and Redis credentials, private networking, parameterized Prisma access, and TLS to managed services where supported.
- Never log bearer tokens, full workspace state, conflict values, Yjs update bytes, or export contents. Log request IDs, operation/update IDs, workspace/document IDs, actor IDs, generation, and outcome.
- Require current workspace membership for every export download request and apply explicit data deletion/retention policies.

## 13. Failure scenarios and recovery

| Failure | Expected behavior |
|---|---|
| Browser crash/reload | Reconstruct local state, outbox, and Yjs documents from Dexie; resume sync. |
| IndexedDB quota/persistence failure | Show persistence error; do not claim durable local save or silently fall back to volatile success. |
| Network loss during request | Keep operation uncertain; retry exact UUID/body or query receipt. Do not regenerate ID. |
| Server commits, response is lost | Receipt replay returns original immutable result revision/conflict; no duplicate state effect. |
| Duplicate JSON operation | Same ID/scope/hash returns stored outcome; changed body/scope returns idempotency conflict. |
| Global operation UUID race | Unique constraint chooses winner; loser rolls back and performs restricted replay comparison in a new transaction. |
| Concurrent disjoint JSON edits | Row-lock serialization plus path comparison preserves both changes. |
| Concurrent overlapping JSON edits | Record conflict and leave canonical state unchanged for the losing operation; user resolves with new ID. |
| Offline rebase overlap | Pause workspace queue, preserve both candidates, and request user resolution. |
| PostgreSQL failure | Roll back business state, revision, receipt, and outbox together; retain client data and retry transient failures. |
| Socket disconnect/missed event | Reauthenticate/rejoin authorized rooms, fetch canonical versions/state, and reconcile through REST/Yjs state vectors. |
| Redis data loss/outage | PostgreSQL remains authoritative; outbox reconciler redispatches missing jobs; clients repair missed hints through reconciliation. |
| Dispatcher crash before enqueue | Lease expires; dispatcher claims new generation and retries. |
| Dispatcher crash after enqueue before marking dispatched | Re-enqueue may occur; deterministic job ID helps and worker idempotency prevents duplicate business effects. |
| Lease expiration | New generation is issued; stale worker cannot commit after supersession. |
| Duplicate BullMQ delivery | Worker checks outbox status/generation and idempotency data; completed effect is not repeated. |
| Worker crash before commit | Transaction rolls back; retry/reconciliation processes job. |
| Worker crash after commit before queue acknowledgement | Redelivery sees completed state and exits without repeating effect. |
| Stale worker generation | Generation/lease check inside the same transaction as the business effect rejects stale commit. |
| Export worker generations race | Each attempt uploads to a distinct temporary key; only the generation/worker lease validated in the final PostgreSQL transaction can publish `WorkspaceExport.artifact_key`. Stale temporary objects are orphan-cleaned after a grace period. |
| Yjs duplicate update | `(document_id, client_update_id)` receipt returns original sequence; altered reuse is rejected. |
| Yjs snapshot race | Fixed through-sequence, snapshot generation fencing, final document lock, and unique snapshot key prevent conflicting checkpoint effects. |
| Yjs prune boundary | Prune only updates through committed snapshot sequence; later accepted updates remain. Receipts outlive update-byte pruning for retry horizon. |
| Membership revocation races with an action | Workspace/member lock order serializes authorization. If the action holds its lock first, it completes before revocation commits; if revocation commits first, the action is denied. Previously accepted exports may finish, but post-revocation status/download requests require current membership. |
| Membership revocation races with a socket | Room joins are rechecked after joining; a committed revocation evicts the user from workspace/document rooms. An already-emitted hint may be in flight, but contains no state and cannot authorize a subsequent fetch. |
| User access revoked | Deny future reads/writes/socket joins/export access; stop sync and show local data as unsynced according to product policy. |
| Unauthorized workspace ID guessed | Membership check denies access without returning state or receipt metadata. |

## 14. Scalability and operations

- **API horizontal scaling:** Express instances are stateless except process-local connections. PostgreSQL remains canonical. Configure bounded Prisma pools and a managed connection pooler appropriate to Render/PostgreSQL limits.
- **Workspace contention:** Row locks serialize writes to the same workspace; unrelated workspaces proceed independently. A hot workspace is a per-aggregate bottleneck. Measure lock wait time before considering a different concurrency model.
- **Realtime scaling:** Redis adapter is required for cross-instance room fanout. WebSocket-only transport is the target. If enabling HTTP polling, deploy sticky sessions as well as the adapter.
- **Workers:** Scale BullMQ workers independently by job type and bounded concurrency. Keep database connections bounded; export and snapshot work must not starve API transactions.
- **Redis:** Monitor memory, connections, eviction policy, queue lag, and pub/sub health. Set `noeviction`, persistence/backups, private network access, and environment namespaces.
- **Revision growth:** Full JSON snapshot per accepted revision is intentionally simple but storage grows with revision count × state size. Enforce size limits and retention; do not label revision deletion as compaction.
- **Yjs growth:** Snapshot/prune through a fixed sequence using the rules above; keep receipts/sequence metadata for deduplication retention.
- **Payloads and history:** Enforce limits and cursor pagination; do not return all workspace snapshots from list APIs.
- **Caching:** Cache only non-authoritative metadata if needed. Do not cache a response in a way that bypasses authorization or makes the client treat Redis as canonical.
- **Targets vs measurements:** API p95, queue completion latency, conflict rates, state sizes, and recovery times are hypotheses until load and failure tests measure them.

## 15. Deployment architecture

```mermaid
flowchart TB
  Browser["Browser: React/Vite + Dexie + Yjs"]
  Vercel["Vercel: static frontend"]
  RenderAPI["Render: long-lived Express + Socket.IO API"]
  RenderDispatch["Render: outbox dispatcher/reconciler process"]
  RenderWorker["Render: BullMQ worker process"]
  PG[("Managed PostgreSQL")]
  Redis[("Managed Redis")]
  IdP["OIDC identity provider"]

  Browser --> Vercel
  Browser <-->|"HTTPS / WSS"| RenderAPI
  Browser <-->|"OIDC"| IdP
  RenderAPI <--> PG
  RenderAPI <--> Redis
  RenderDispatch <--> PG
  RenderDispatch <--> Redis
  RenderWorker <--> PG
  RenderWorker <--> Redis
```

Deployment responsibilities:

- Vercel serves the Vite build; configure API origin and strict CORS allowlist.
- Render runs the long-lived Node API with WebSocket support. Configure WebSocket-only Socket.IO transport for the target deployment.
- Run dispatcher/reconciler and BullMQ workers as separate Render processes from the same backend codebase; this is not a microservice decomposition.
- Use managed PostgreSQL with migrations applied as a controlled release step and bounded connection pooling.
- Use managed Redis with private access, credentials, TLS where available, `noeviction`, persistence/backups, and separate client connections for queue and adapter roles.
- Keep environment-specific OIDC issuer/audience, origins, database URLs, Redis URLs, artifact-store credentials, and limits in secret configuration, never in the frontend bundle except public OIDC client settings.
- Docker Compose should provide local PostgreSQL, Redis, API, dispatcher, and worker services for repeatable integration/failure tests.

## 16. Technology decisions and trade-offs

| Decision | Why | Alternative | Accepted trade-off |
|---|---|---|---|
| PostgreSQL over MongoDB | Relational authorization, transactions, unique constraints, row locks, and JSONB suit both state and workflow metadata. | MongoDB is document-oriented and viable; selected relational constraints and transaction flow are clearer here. | JSONB needs explicit Zod/schema validation and payload limits. |
| IndexedDB/Dexie over localStorage | Structured durable cache/outbox, larger capacity, and local transactions. | localStorage is simpler but synchronous, size-limited, and cannot atomically coordinate queue records. | More schema/versioning and browser-storage failure handling. |
| REST plus Socket.IO | REST provides retryable commands and canonical reconciliation; sockets improve freshness. | WebSocket-only commands or polling. | Socket events may be missed; REST reconciliation is mandatory. |
| Redis adapter over direct in-process events | Cross-instance room fanout. | In-process broadcasting works only for one instance. | Additional managed infrastructure and outage mode; PostgreSQL/REST preserves correctness. |
| BullMQ plus transactional outbox over synchronous work | Exports and Yjs snapshots should not block API request latency and must survive process failure. | Synchronous processing is simpler but loses decoupling/retry durability. | Redis and worker operations add complexity; idempotency/fencing are necessary. |
| Three-way merge over last-write-wins | Preserves independent edits and exposes overlap. | Last-write-wins is simpler but can silently destroy user changes. | Some users must resolve conflicts manually. |
| Yjs over custom text merge/OT | Yjs provides CRDT convergence suited to offline collaborative text. | Operational transformation is also valid but needs a different server transformation model. | Yjs persistence, update receipts, snapshots, and pruning require their own lifecycle. |
| Modular monolith over microservices | Shared transaction boundaries, simpler deployment, and solo development. | Services scale independently but introduce distributed consistency and operations. | API/workers scale as processes, while domain code remains one application. |
| Full immutable JSON snapshots over event sourcing | Base revision lookup and restore are straightforward and explainable. | Event sourcing reduces snapshot duplication but requires replay/projection/schema evolution. | Storage grows; retain bounded history and measure before evolving to a delta/checkpoint model. |
| PostgreSQL row locks over Redis distributed locks | Locks and state writes share one transaction and authority. | Distributed locks add lease/fencing failure modes without a demonstrated need. | Writes to one workspace serialize. |
| OIDC over custom passwords | Avoids implementing credential lifecycle/security in a hackathon. | Local password auth. | Depends on provider configuration and token verification. |

No Kafka, Kubernetes, Elasticsearch, or additional microservices are introduced; they do not solve a demonstrated requirement in this architecture.

## 17. Implementation roadmap and acceptance tests

All technologies in the agreed stack remain part of the target architecture. The phases express dependency order, not removal or optionality.

### Phase 1 — Contracts and persistence foundations

- Agree on workspace JSON schema, JSON Pointer operations, limits, and OIDC identity shape.
- Define Prisma models and migrations for users, workspaces, members, revisions, operations, conflicts, outbox, exports, and Yjs entities.
- Define Dexie schema for cached workspaces, local operation intents, and Yjs update persistence.
- Add Zod DTOs and canonical request hashing rules.

**Acceptance:** Migrations create all uniqueness/FK/index constraints; malformed/oversized payload tests fail before mutation; Dexie transaction persists state and outbox together.

### Phase 2 — Authenticated JSON API and transactional synchronization

- Implement OIDC/JWT verification, membership/role checks, workspace create/list/read.
- Implement Prisma interactive transaction, `tx.$queryRaw` row lock, three-way merge, durable operation/conflict receipts, global UUID race recovery.
- Implement revision history and operation receipt read.

**Acceptance:** Test accepted operation, immutable replay result, conflict replay after newer revisions, disjoint merge, overlapping/delete-modify conflict, altered ID reuse, global unique-ID race, authorization denial, both operation-vs-revocation lock orderings, and DB rollback with PostgreSQL.

### Phase 3 — Offline outbox, recovery, and safe rebase

- Implement Dexie cache/outbox and stable operation UUID generation.
- Persist before UI success, serialize sends by workspace, retry uncertain sends unchanged, reconcile remote versions, rebase only never-sent intents.
- Implement conflict queue pause and explicit resolution with a new operation ID.

**Acceptance:** Disable network, edit and reload, reconnect, verify server state; interrupt response after commit and retry; test sequential offline edits plus a remote disjoint edit and an overlapping edit.

### Phase 4 — Redis, BullMQ, transactional outbox, exports, recovery

- Deploy/configure managed Redis with namespaces, credentials, `noeviction`, persistence expectations, and separate queue/pub-sub clients.
- Implement OutboxJob claim/lease/generation fields, dispatcher, deterministic BullMQ IDs, worker-side fencing, and scheduled reconciliation.
- Implement asynchronous workspace export against an exact immutable revision.

**Acceptance:** Crash dispatcher before/after enqueue, crash worker before/after DB commit, redeliver the same job, supersede a generation, remove a queued Redis job, and verify PostgreSQL reconciliation completes the export without duplicate durable effects while delivery remains at-least-once. Race two export generations and verify distinct temporary keys, stale-generation rejection, canonical reference publication only on final transaction commit, atomic export/outbox completion, orphan temporary-object cleanup, and denied download after membership revocation.

### Phase 5 — Multi-instance Socket.IO and reconnect reconciliation

- **Implemented:** Socket.IO Redis adapter, authenticated workspace rooms, metadata-only post-commit hints, membership-revocation eviction, and React reconciliation on hints/reconnect.
- **Verified:** Two API instances connected to PostgreSQL/Redis; authorized cross-instance fanout; rejected invalid/expired credentials and unauthorized/malformed room joins; confirmed duplicate/out-of-order hint handling and canonical REST repair. An integration test stops and restarts the repository's Redis Compose container while an operation and membership revocation occur, confirms PostgreSQL commits and the outage notification is missed, then injects the captured stale hint after recovery to verify revalidation blocks the revoked socket. It also verifies unauthorized rejoin is denied and reconnect restores canonical state through REST.

**Acceptance:** Two backend instances; edit through A and observe hint on a client connected to B; stop/restart Redis and verify PostgreSQL commits, receiving instances revalidate membership, and clients repair through REST after reconnect. Verify unauthorized room joins and reconnects are rejected, including when a revocation notice/eviction could not cross instances during the outage. The Redis stop/restart test requires Docker and the running Redis container created by this repository's Compose project; Jest skips that case when the matching container is unavailable.

### Phase 6 — Yjs local persistence and server synchronization

- **Implemented:** Dexie-backed Yjs local updates and snapshots, stable client update IDs, authorized document APIs, durable server receipts, per-document row locking/sequences, state-vector reconciliation, and metadata-only Yjs change hints.

**Verification:** PostgreSQL integration tests exercise duplicate update retries and altered-ID rejection, independent edits and state-vector reconciliation, role enforcement, offline reload/reconnect, malformed updates, and authorization serialization.

### Phase 7 — Yjs snapshot jobs, safe pruning, deployment, and end-to-end verification

- **Implemented:** Outbox-triggered fixed-sequence Yjs snapshot jobs, snapshot generation and worker lease fencing, state-vector persistence, and bounded pruning of only updates covered by the committed snapshot. Environment examples and deployment guidance are documented.
- **Not performed:** Deploying to Vercel, a backend host, or managed PostgreSQL/Redis. Production secrets, OIDC provider registration, S3-compatible export storage, and host configuration must be supplied by an operator.

**Verification:** PostgreSQL integration tests cover snapshot generation, state reconstruction, bounded pruning, durable receipts, and stale-generation behavior. Full verification results are reported with the implementation task; no production deployment or production-scale performance result is implied.

### Hackathon feasibility

A solo developer has roughly 1.5 days. The complete target above is substantially larger than a reliable 1.5-day implementation. Prioritize a coherent demonstration in dependency order: authenticated JSON sync, durable local queue, merge/conflict semantics, and tests first; then integrate Redis/BullMQ/outbox export, cross-instance sockets, and Yjs in stages. Do not claim a later phase works until implemented and tested. Keep all components in the target design; stage delivery rather than pretending the full distributed system is complete.

## 18. Demonstration strategy

| Scenario | What judges see | Internal behavior | Verification / concept |
|---|---|---|---|
| Offline recovery | Edit a workspace offline, reload/close, reconnect, and open on another device. | Dexie persists state/outbox; stable operation is submitted; PostgreSQL revision becomes canonical. | Inspect pending queue, then compare server version/state on second device. Demonstrates local durability and recovery. |
| Concurrent JSON changes | Two devices edit disjoint fields, then the same field. | Row locks serialize writes; three-way merge preserves disjoint fields; overlapping edit becomes durable conflict. | Verify both disjoint changes survive; conflict path/values are returned and resolution creates a new operation ID. |
| Cross-instance notification | Device A writes through backend A; device B is connected to backend B. | PostgreSQL commit, Redis adapter fanout, Socket.IO hint, REST fetch. | Run two backend instances; verify event and then authoritative REST read. |
| Background export | Request an export while continuing to edit. | Export captures a revision, outbox commits with request, dispatcher enqueues, BullMQ worker exports that exact revision. | Confirm returned export version/content matches requested revision even after later edits; restart worker and verify recovery. |
| Collaborative text | Two users type concurrently; one goes offline and returns. | Dexie stores Yjs updates, server receipts/sequences updates, state vectors repair missed messages. | Compare converged documents and server update sequences after reconnect. |
| Safe Yjs snapshot | Continue editing while a fixed-sequence snapshot runs. | Worker reconstructs outside row lock, fences at commit, prunes only covered updates. | Verify post-target updates remain and a stale generation cannot commit. |

## 19. Major risks and unresolved decisions

1. **Capture boundary:** Integrated applications must define precisely which fields are serializable and safe. Arbitrary browser-session recovery remains out of scope.
2. **JSON merge semantics:** Confirm path normalization, value limits, array atomicity, and delete-versus-modify behavior before clients depend on it.
3. **Offline rebase correctness:** Preserving original base information and distinguishing unsent from uncertain operations is essential; test crash/reconnect paths early.
4. **Receipt retention:** Choose an operation retry horizon and retain accepted result revisions/conflict outcomes long enough to make retries safe.
5. **Outbox reconciliation policy:** Choose lease durations, worker heartbeat interval, job-specific maximum execution time, and stale-dispatch grace to avoid fencing healthy long jobs.
6. **Export artifact storage:** Development uses a private local filesystem directory; production requires private S3-compatible storage configured through environment variables. Exports expire after seven days by default, downloads are authenticated, and generation/lease-specific keys prevent stale workers from replacing committed results.
7. **Yjs schema and retention:** Decide supported document types, maximum update sizes, receipt horizon, snapshot cadence, and how long state vectors/sequence metadata remain available.
8. **Redis service configuration:** Confirm provider support for `noeviction`, persistence, TLS, private networking, connection limits, and separate pub/sub clients.
9. **Deployment topology:** Confirm Render service/process sizing and connection limits for API, dispatcher, worker, managed PostgreSQL, and Redis.
10. **Schedule:** Auth, multi-instance WebSockets, BullMQ recovery, and Yjs snapshots are each meaningful work; the complete target is not a credible 1.5-day solo build. Stage implementation and make demo claims match actual tests.

**Review gate for future phases:** Confirm the workspace capture boundary, conflict UX, receipt retention, Yjs snapshot cadence, and deployment sizing before expanding those features. This document describes the target architecture; implementation and verification status must be reported separately.
