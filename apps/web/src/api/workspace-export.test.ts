import { expect, jest as jestRuntime, test } from '@jest/globals'
import { createWorkspaceApiClient } from './client.js'

const workspaceId = '11111111-1111-4111-8111-111111111111'
const exportId = '33333333-3333-4333-8333-333333333333'
const completedStatus = {
  exportId,
  status: 'completed',
  revisionVersion: 4,
  createdAt: '2026-12-08T08:00:00.000Z',
  completedAt: '2026-12-08T08:00:03.000Z',
  expiresAt: '2026-12-09T08:00:03.000Z',
  downloadUrl: `/v1/exports/${exportId}/download`,
  errorCode: null,
}

test('creates an export for a selected revision and reads its status', async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = []
  const responses: unknown[] = [
    { exportId, revisionVersion: 4, status: 'pending' },
    completedStatus,
  ]
  const fetchImplementation: typeof fetch = async (input, init) => {
    requests.push({ url: String(input), init })
    return { ok: true, status: 200, json: async () => responses.shift() } as Response
  }
  const api = createWorkspaceApiClient({
    baseUrl: 'https://api.example.test',
    getAccessToken: async () => 'test-access-token',
    fetchImplementation,
  })

  const created = await api.createWorkspaceExport(workspaceId, 4)
  const status = await api.getWorkspaceExport(created.exportId)

  expect(created).toEqual({ exportId, revisionVersion: 4, status: 'pending' })
  expect(status).toEqual(completedStatus)
  expect(requests[0]?.url).toBe(`https://api.example.test/v1/workspaces/${workspaceId}/exports`)
  expect(requests[0]?.init?.method).toBe('POST')
  expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({ revisionVersion: 4, format: 'json' })
  expect(requests[1]?.url).toBe(`https://api.example.test/v1/exports/${exportId}`)
})

test('downloads through the authenticated API route', async () => {
  const payload = new Blob(['{"revisionVersion":4}'], { type: 'application/json' })
  let request: { url: string; init?: RequestInit } | undefined
  const fetchImplementation: typeof fetch = async (input, init) => {
    request = { url: String(input), init }
    return { ok: true, status: 200, blob: async () => payload } as Response
  }
  const api = createWorkspaceApiClient({
    baseUrl: 'https://api.example.test',
    getAccessToken: async () => 'test-access-token',
    fetchImplementation,
  })

  expect(await api.downloadWorkspaceExport(exportId)).toBe(payload)
  expect(request?.url).toBe(`https://api.example.test/v1/exports/${exportId}/download`)
  expect(request?.init?.method).toBe('GET')
  expect((request?.init?.headers as Record<string, string>).Authorization).toBe('Bearer test-access-token')
})

test('rejects downloads without an access token', async () => {
  const fetchImplementation = jestRuntime.fn(async () => {
    throw new Error('Fetch must not run without authentication')
  }) as unknown as typeof fetch
  const api = createWorkspaceApiClient({
    baseUrl: 'https://api.example.test',
    getAccessToken: async () => null,
    fetchImplementation,
  })

  await expect(api.downloadWorkspaceExport(exportId)).rejects.toMatchObject({
    status: 401,
    code: 'UNAUTHENTICATED',
  })
  expect(fetchImplementation).not.toHaveBeenCalled()
})
