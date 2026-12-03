CREATE INDEX "operations_workspace_created_id_desc_idx"
ON "operations"("workspace_id", "created_at" DESC, "id" DESC);
