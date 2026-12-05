import { createServer } from 'node:http'
import { createApp } from './app.js'
import { createOidcJwtVerifier, oidcVerifierConfigFromEnvironment } from './auth/oidc.js'
import { prisma } from './db/prisma.js'
import { createExportArtifactStore } from './services/export-storage.js'
import { workspaceRealtimeConfigFromEnvironment } from './realtime/config.js'
import { createWorkspaceRealtimeServer } from './realtime/workspace-gateway.js'

const verifier = createOidcJwtVerifier(oidcVerifierConfigFromEnvironment())
const artifactStore = createExportArtifactStore()
const httpServer = createServer()
const realtimeServer = createWorkspaceRealtimeServer(
  httpServer,
  prisma,
  verifier,
  workspaceRealtimeConfigFromEnvironment(),
)
const app = createApp({
  prisma,
  verifier,
  artifactStore,
  realtime: realtimeServer.gateway,
})
httpServer.on('request', app)

const port = Number(process.env.PORT ?? 3000)

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('PORT must be an integer between 1 and 65535')
}

httpServer.listen(port, '0.0.0.0', () => {
  console.log(`ReState API listening on 0.0.0.0:${port}`)
})

let shuttingDown = false
const shutdown = async (): Promise<void> => {
  if (shuttingDown) {
    return
  }
  shuttingDown = true
  await closeResource(
    'HTTP and Socket.IO server',
    () => realtimeServer.close(),
  )
  await closeResource('artifact store', () => artifactStore.close?.() ?? Promise.resolve())
  await closeResource('PostgreSQL', () => prisma.$disconnect())
}

process.once('SIGINT', () => {
  void shutdown().catch((error: unknown) => {
    console.error('API shutdown failed', {
      name: error instanceof Error ? error.name : 'UnknownError',
    })
    process.exitCode = 1
  })
})
process.once('SIGTERM', () => {
  void shutdown().catch((error: unknown) => {
    console.error('API shutdown failed', {
      name: error instanceof Error ? error.name : 'UnknownError',
    })
    process.exitCode = 1
  })
})

async function closeResource(name: string, close: () => Promise<unknown>): Promise<void> {
  try {
    await close()
  } catch (error) {
    console.error(`Failed to close ${name}`, {
      name: error instanceof Error ? error.name : 'UnknownError',
    })
    process.exitCode = 1
  }
}
