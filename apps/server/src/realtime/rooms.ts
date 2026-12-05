export function workspaceRoom(workspaceId: string): string {
  return `workspace:${workspaceId}`
}

export function workspaceMemberRoom(workspaceId: string, subject: string): string {
  return `workspace-member:${workspaceId}:${subject}`
}

export function authenticatedUserRoom(subject: string): string {
  return `user:${subject}`
}
