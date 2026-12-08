import { expect, jest as jestRuntime, test } from '@jest/globals'
import { createEmptySavedContextV1 } from '@restate/contracts'
import { createWorkspaceApiClient } from './client.js'

const workspaceId = '11111111-1111-4111-8111-111111111111'
const revisionId = '22222222-2222-4222-8222-222222222222'
const createdAt = '2026-12-07T08:00:00.000Z'
const checksum = 'a'.repeat(64)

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
  const getAccessToken = jestRuntime.fn(async () => 'test-access-token')
  const api = createWorkspaceApiClient({
    baseUrl: 'https://api.example.test',
    getAccessToken,
    fetchImplementation,
  })
  return { api, requests, getAccessToken }
}

test('lists bounded workspace revision pages with a stable version cursor', async () => {
  const page = {
    revisions: [{
      id: revisionId,
      workspaceId,
      version: 2,
      actorId: 'test-user',
      checksum,
      createdAt,
    }],
    nextBeforeVersion: 1,
  }
  const { api, requests, getAccessToken } = makeApi([page])

  const result = await api.listWorkspaceRevisions!(workspaceId, {
    limit: 25,
    beforeVersion: 4,
  })

  expect(result).toEqual(page)
  expect(requests[0]?.url).toBe(
    `https://api.example.test/v1/workspaces/${workspaceId}/revisions?limit=25&beforeVersion=4`,
  )
  expect(requests[0]?.init?.method).toBe('GET')
  expect((requests[0]?.init?.headers as Record<string, string>).Authorization).toBe(
    'Bearer test-access-token',
  )
  expect(getAccessToken).toHaveBeenCalledTimes(1)
})

test('loads and validates a complete immutable workspace revision snapshot', async () => {
  const revision = {
    id: revisionId,
    workspaceId,
    version: 2,
    actorId: 'test-user',
    state: createEmptySavedContextV1(),
    checksum,
    createdAt,
  }
  const { api, requests } = makeApi([revision])

  const result = await api.getWorkspaceRevision!(workspaceId, 2)

  expect(result).toEqual(revision)
  expect(requests[0]?.url).toBe(
    `https://api.example.test/v1/workspaces/${workspaceId}/revisions/2`,
  )
  expect(requests[0]?.init?.method).toBe('GET')
})
