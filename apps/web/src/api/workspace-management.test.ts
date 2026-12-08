import { expect, jest as jestRuntime, test } from '@jest/globals'
import { createWorkspaceApiClient } from './client.js'

const workspaceId = '11111111-1111-4111-8111-111111111111'
const createdAt = '2026-12-08T08:00:00.000Z'

function makeApi(responses: unknown[]) {
  const requests: Array<{ url: string; init?: RequestInit }> = []
  const fetchImplementation: typeof fetch = async (input, init) => {
    requests.push({ url: String(input), init })
    const body = responses.shift()
    return {
      ok: true,
      status: 200,
      json: async () => body,
    } as Response
  }
  const api = createWorkspaceApiClient({
    baseUrl: 'https://api.example.test',
    getAccessToken: async () => 'test-access-token',
    fetchImplementation,
  })
  return { api, requests }
}

test('renames a workspace with a validated PATCH request', async () => {
  const { api, requests } = makeApi([{ id: workspaceId, name: 'Renamed workspace' }])

  await expect(api.renameWorkspace(workspaceId, '  Renamed workspace  ')).resolves.toEqual({
    id: workspaceId,
    name: 'Renamed workspace',
  })

  expect(requests[0]?.url).toBe(`https://api.example.test/v1/workspaces/${workspaceId}`)
  expect(requests[0]?.init?.method).toBe('PATCH')
  expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({ name: 'Renamed workspace' })
})

test('lists validated workspace members', async () => {
  const members = [
    { userId: 'owner-subject', role: 'owner', createdAt },
    { userId: 'editor-subject', role: 'editor', createdAt },
  ]
  const { api, requests } = makeApi([{ members }])

  await expect(api.listWorkspaceMembers(workspaceId)).resolves.toEqual(members)
  expect(requests[0]?.url).toBe(`https://api.example.test/v1/workspaces/${workspaceId}/members`)
  expect(requests[0]?.init?.method).toBe('GET')
})

test('removes a workspace member using the existing DELETE endpoint', async () => {
  const { api, requests } = makeApi([undefined])

  await expect(api.removeWorkspaceMember(workspaceId, 'editor-subject')).resolves.toBeUndefined()
  expect(requests[0]?.url).toBe(
    `https://api.example.test/v1/workspaces/${workspaceId}/members/editor-subject`,
  )
  expect(requests[0]?.init?.method).toBe('DELETE')
  expect(requests[0]?.init?.body).toBeUndefined()
})

test('rejects invalid workspace names before sending a request', async () => {
  const { api, requests } = makeApi([])

  await expect(api.renameWorkspace(workspaceId, '   ')).rejects.toThrow()
  expect(requests).toHaveLength(0)
})
