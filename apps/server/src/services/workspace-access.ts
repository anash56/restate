import type { Prisma } from '@prisma/client'
import { ApiError } from '../http/errors.js'

export type WorkspaceRole = 'owner' | 'editor' | 'viewer'
export type WorkspaceLockMode = 'share' | 'update'
export type WorkspacePermission = 'read' | 'edit' | 'manage'

interface MembershipRow {
  role: WorkspaceRole
}

function assertPermission(role: WorkspaceRole, permission: WorkspacePermission): void {
  if (permission === 'edit' && role === 'viewer') {
    throw new ApiError(403, 'WORKSPACE_FORBIDDEN', 'This workspace is read-only for your role.')
  }

  if (permission === 'manage' && role !== 'owner') {
    throw new ApiError(403, 'WORKSPACE_FORBIDDEN', 'Only workspace owners may manage members.')
  }
}

export async function lockAuthorizedWorkspace(
  transaction: Prisma.TransactionClient,
  workspaceId: string,
  subject: string,
  permission: WorkspacePermission,
  workspaceLock: WorkspaceLockMode,
): Promise<WorkspaceRole> {
  const workspace =
    workspaceLock === 'update'
      ? await transaction.$queryRaw<Array<{ id: string }>>`
          SELECT "id" FROM "workspaces" WHERE "id" = ${workspaceId}::uuid FOR UPDATE
        `
      : await transaction.$queryRaw<Array<{ id: string }>>`
          SELECT "id" FROM "workspaces" WHERE "id" = ${workspaceId}::uuid FOR SHARE
        `

  if (workspace.length === 0) {
    throw new ApiError(404, 'WORKSPACE_NOT_FOUND', 'Workspace was not found.')
  }

  const memberships = await transaction.$queryRaw<MembershipRow[]>`
    SELECT "role"::text AS "role"
    FROM "workspace_members"
    WHERE "workspace_id" = ${workspaceId}::uuid AND "user_id" = ${subject}
    FOR SHARE
  `

  const membership = memberships[0]
  if (!membership) {
    throw new ApiError(404, 'WORKSPACE_NOT_FOUND', 'Workspace was not found.')
  }

  assertPermission(membership.role, permission)
  return membership.role
}

export async function lockMemberForRevocation(
  transaction: Prisma.TransactionClient,
  workspaceId: string,
  subject: string,
): Promise<WorkspaceRole | undefined> {
  const memberships = await transaction.$queryRaw<MembershipRow[]>`
    SELECT "role"::text AS "role"
    FROM "workspace_members"
    WHERE "workspace_id" = ${workspaceId}::uuid AND "user_id" = ${subject}
    FOR UPDATE
  `
  return memberships[0]?.role
}
