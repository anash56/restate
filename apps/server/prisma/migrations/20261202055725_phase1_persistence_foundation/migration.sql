-- CreateEnum
CREATE TYPE "workspace_role" AS ENUM ('owner', 'editor', 'viewer');

-- CreateEnum
CREATE TYPE "operation_status" AS ENUM ('accepted', 'conflict');

-- CreateEnum
CREATE TYPE "conflict_resolution_status" AS ENUM ('unresolved', 'resolved');

-- CreateEnum
CREATE TYPE "outbox_job_status" AS ENUM ('pending', 'leased', 'dispatched', 'completed', 'failed');

-- CreateEnum
CREATE TYPE "workspace_export_status" AS ENUM ('pending', 'completed', 'failed');

-- CreateEnum
CREATE TYPE "yjs_update_status" AS ENUM ('accepted');

-- CreateTable
CREATE TABLE "users" (
    "id" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workspaces" (
    "id" UUID NOT NULL,
    "owner_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "version" BIGINT NOT NULL DEFAULT 1,
    "state" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "workspaces_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workspace_members" (
    "workspace_id" UUID NOT NULL,
    "user_id" TEXT NOT NULL,
    "role" "workspace_role" NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "workspace_members_pkey" PRIMARY KEY ("workspace_id","user_id")
);

-- CreateTable
CREATE TABLE "workspace_revisions" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "version" BIGINT NOT NULL,
    "actor_id" TEXT NOT NULL,
    "state" JSONB NOT NULL,
    "checksum" CHAR(64) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "workspace_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "operations" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "actor_id" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "base_version" BIGINT NOT NULL,
    "request_hash" CHAR(64) NOT NULL,
    "status" "operation_status" NOT NULL,
    "result_version" BIGINT,
    "response_data" JSONB,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "operations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "conflicts" (
    "id" UUID NOT NULL,
    "operation_id" UUID NOT NULL,
    "base_version" BIGINT NOT NULL,
    "current_version" BIGINT NOT NULL,
    "conflicting_paths" JSONB NOT NULL,
    "base_values" JSONB NOT NULL,
    "current_values" JSONB NOT NULL,
    "proposed_values" JSONB NOT NULL,
    "resolution_status" "conflict_resolution_status" NOT NULL DEFAULT 'unresolved',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMPTZ(6),

    CONSTRAINT "conflicts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "outbox_jobs" (
    "id" UUID NOT NULL,
    "job_type" TEXT NOT NULL,
    "aggregate_type" TEXT NOT NULL,
    "aggregate_id" UUID NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "outbox_job_status" NOT NULL DEFAULT 'pending',
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "max_attempts" INTEGER NOT NULL DEFAULT 5,
    "dispatch_generation" BIGINT NOT NULL DEFAULT 0,
    "lease_token" UUID,
    "lease_expires_at" TIMESTAMPTZ(6),
    "worker_lease_token" UUID,
    "worker_lease_expires_at" TIMESTAMPTZ(6),
    "available_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_attempt_at" TIMESTAMPTZ(6),
    "dispatched_at" TIMESTAMPTZ(6),
    "completed_at" TIMESTAMPTZ(6),
    "failed_at" TIMESTAMPTZ(6),
    "last_error_code" VARCHAR(64),
    "last_error" VARCHAR(2048),

    CONSTRAINT "outbox_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workspace_exports" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "requested_by" TEXT NOT NULL,
    "revision_version" BIGINT NOT NULL,
    "format" TEXT NOT NULL,
    "outbox_job_id" UUID NOT NULL,
    "status" "workspace_export_status" NOT NULL DEFAULT 'pending',
    "artifact_key" TEXT,
    "expires_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(6),
    "last_error_code" VARCHAR(64),

    CONSTRAINT "workspace_exports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "yjs_documents" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "latest_sequence" BIGINT NOT NULL DEFAULT 0,
    "latest_snapshot_sequence" BIGINT NOT NULL DEFAULT 0,
    "snapshot_generation" BIGINT NOT NULL DEFAULT 0,
    "snapshot_lease_token" UUID,
    "snapshot_lease_expires_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "yjs_documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "yjs_updates" (
    "id" UUID NOT NULL,
    "document_id" UUID NOT NULL,
    "sequence" BIGINT NOT NULL,
    "actor_id" TEXT NOT NULL,
    "client_update_id" UUID NOT NULL,
    "update_hash" CHAR(64) NOT NULL,
    "update_bytes" BYTEA NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "yjs_updates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "yjs_update_receipts" (
    "id" UUID NOT NULL,
    "document_id" UUID NOT NULL,
    "client_update_id" UUID NOT NULL,
    "actor_id" TEXT NOT NULL,
    "request_hash" CHAR(64) NOT NULL,
    "update_hash" CHAR(64) NOT NULL,
    "result_sequence" BIGINT,
    "status" "yjs_update_status" NOT NULL DEFAULT 'accepted',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "yjs_update_receipts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "yjs_snapshots" (
    "id" UUID NOT NULL,
    "document_id" UUID NOT NULL,
    "through_sequence" BIGINT NOT NULL,
    "snapshot_bytes" BYTEA NOT NULL,
    "state_vector" BYTEA NOT NULL,
    "snapshot_hash" CHAR(64) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "yjs_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "workspaces_owner_id_idx" ON "workspaces"("owner_id");

-- CreateIndex
CREATE INDEX "workspace_members_user_id_workspace_id_idx" ON "workspace_members"("user_id", "workspace_id");

-- CreateIndex
CREATE INDEX "workspace_revisions_workspace_id_created_at_idx" ON "workspace_revisions"("workspace_id", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "workspace_revisions_workspace_id_version_key" ON "workspace_revisions"("workspace_id", "version");

-- CreateIndex
CREATE INDEX "operations_workspace_id_created_at_idx" ON "operations"("workspace_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "operations_workspace_id_status_created_at_idx" ON "operations"("workspace_id", "status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "conflicts_operation_id_key" ON "conflicts"("operation_id");

-- CreateIndex
CREATE INDEX "outbox_jobs_status_available_at_created_at_idx" ON "outbox_jobs"("status", "available_at", "created_at");

-- CreateIndex
CREATE INDEX "outbox_jobs_status_lease_expires_at_idx" ON "outbox_jobs"("status", "lease_expires_at");

-- CreateIndex
CREATE INDEX "outbox_jobs_status_worker_lease_expires_at_idx" ON "outbox_jobs"("status", "worker_lease_expires_at");

-- CreateIndex
CREATE INDEX "outbox_jobs_aggregate_created_at_idx" ON "outbox_jobs"("aggregate_type", "aggregate_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "workspace_exports_outbox_job_id_key" ON "workspace_exports"("outbox_job_id");

-- CreateIndex
CREATE INDEX "workspace_exports_requested_by_created_at_idx" ON "workspace_exports"("requested_by", "created_at" DESC);

-- CreateIndex
CREATE INDEX "yjs_documents_workspace_id_idx" ON "yjs_documents"("workspace_id");

-- CreateIndex
CREATE UNIQUE INDEX "yjs_updates_document_id_sequence_key" ON "yjs_updates"("document_id", "sequence");

-- CreateIndex
CREATE INDEX "yjs_update_receipts_document_id_created_at_idx" ON "yjs_update_receipts"("document_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "yjs_update_receipts_doc_client_update_key" ON "yjs_update_receipts"("document_id", "client_update_id");

-- CreateIndex
CREATE UNIQUE INDEX "yjs_snapshots_document_id_through_sequence_key" ON "yjs_snapshots"("document_id", "through_sequence");

-- AddForeignKey
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workspace_members" ADD CONSTRAINT "workspace_members_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workspace_members" ADD CONSTRAINT "workspace_members_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workspace_revisions" ADD CONSTRAINT "workspace_revisions_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workspace_revisions" ADD CONSTRAINT "workspace_revisions_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "operations" ADD CONSTRAINT "operations_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "operations" ADD CONSTRAINT "operations_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conflicts" ADD CONSTRAINT "conflicts_operation_id_fkey" FOREIGN KEY ("operation_id") REFERENCES "operations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workspace_exports" ADD CONSTRAINT "workspace_exports_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workspace_exports" ADD CONSTRAINT "workspace_exports_workspace_id_revision_version_fkey" FOREIGN KEY ("workspace_id", "revision_version") REFERENCES "workspace_revisions"("workspace_id", "version") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workspace_exports" ADD CONSTRAINT "workspace_exports_requested_by_fkey" FOREIGN KEY ("requested_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workspace_exports" ADD CONSTRAINT "workspace_exports_outbox_job_id_fkey" FOREIGN KEY ("outbox_job_id") REFERENCES "outbox_jobs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "yjs_documents" ADD CONSTRAINT "yjs_documents_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "yjs_updates" ADD CONSTRAINT "yjs_updates_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "yjs_documents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "yjs_updates" ADD CONSTRAINT "yjs_updates_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "yjs_update_receipts" ADD CONSTRAINT "yjs_update_receipts_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "yjs_documents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "yjs_update_receipts" ADD CONSTRAINT "yjs_update_receipts_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "yjs_snapshots" ADD CONSTRAINT "yjs_snapshots_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "yjs_documents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "workspaces"
ADD CONSTRAINT "workspaces_version_positive_check" CHECK ("version" > 0);

ALTER TABLE "workspace_revisions"
ADD CONSTRAINT "workspace_revisions_version_positive_check" CHECK ("version" > 0);

ALTER TABLE "operations"
ADD CONSTRAINT "operations_base_version_positive_check" CHECK ("base_version" > 0),
ADD CONSTRAINT "operations_result_version_positive_check" CHECK ("result_version" IS NULL OR "result_version" > 0),
ADD CONSTRAINT "operations_outcome_result_check" CHECK (
    ("status" = 'accepted' AND "result_version" IS NOT NULL)
    OR ("status" = 'conflict' AND "result_version" IS NULL)
);

ALTER TABLE "conflicts"
ADD CONSTRAINT "conflicts_versions_positive_check" CHECK ("base_version" > 0 AND "current_version" > 0);

ALTER TABLE "outbox_jobs"
ADD CONSTRAINT "outbox_jobs_attempt_bounds_check" CHECK (
    "attempt_count" >= 0 AND "max_attempts" > 0 AND "attempt_count" <= "max_attempts"
),
ADD CONSTRAINT "outbox_jobs_generation_nonnegative_check" CHECK ("dispatch_generation" >= 0),
ADD CONSTRAINT "outbox_jobs_dispatch_lease_pair_check" CHECK (
    ("lease_token" IS NULL) = ("lease_expires_at" IS NULL)
),
ADD CONSTRAINT "outbox_jobs_worker_lease_pair_check" CHECK (
    ("worker_lease_token" IS NULL) = ("worker_lease_expires_at" IS NULL)
);

ALTER TABLE "workspace_exports"
ADD CONSTRAINT "workspace_exports_revision_version_positive_check" CHECK ("revision_version" > 0),
ADD CONSTRAINT "workspace_exports_completion_artifact_check" CHECK (
    ("status" = 'completed' AND "artifact_key" IS NOT NULL AND "completed_at" IS NOT NULL)
    OR ("status" <> 'completed' AND "artifact_key" IS NULL AND "completed_at" IS NULL)
);

ALTER TABLE "yjs_documents"
ADD CONSTRAINT "yjs_documents_sequences_nonnegative_check" CHECK (
    "latest_sequence" >= 0
    AND "latest_snapshot_sequence" >= 0
    AND "latest_snapshot_sequence" <= "latest_sequence"
    AND "snapshot_generation" >= 0
),
ADD CONSTRAINT "yjs_documents_snapshot_lease_pair_check" CHECK (
    ("snapshot_lease_token" IS NULL) = ("snapshot_lease_expires_at" IS NULL)
);

ALTER TABLE "yjs_updates"
ADD CONSTRAINT "yjs_updates_sequence_positive_check" CHECK ("sequence" > 0),
ADD CONSTRAINT "yjs_updates_payload_size_check" CHECK (
    octet_length("update_bytes") > 0 AND octet_length("update_bytes") <= 262144
);

ALTER TABLE "yjs_update_receipts"
ADD CONSTRAINT "yjs_update_receipts_sequence_positive_check" CHECK (
    "result_sequence" IS NULL OR "result_sequence" > 0
);

ALTER TABLE "yjs_snapshots"
ADD CONSTRAINT "yjs_snapshots_sequence_nonnegative_check" CHECK ("through_sequence" >= 0);
