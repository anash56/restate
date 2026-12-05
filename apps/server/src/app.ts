import express, { type ErrorRequestHandler } from 'express'
import { LIMITS } from '@restate/contracts'
import type { PrismaClient } from '@prisma/client'
import type { TokenVerifier } from './auth/oidc.js'
import { errorHandler, requestIdMiddleware } from './http/errors.js'
import { apiCorsOriginsFromEnvironment, createApiCorsMiddleware } from './http/cors.js'
import { createV1Router } from './routes.js'
import type { ExportArtifactStore } from './services/export-storage.js'
import type { WorkspaceRealtimeService } from './realtime/workspace-events.js'

export interface AppDependencies {
  prisma: PrismaClient
  verifier: TokenVerifier
  artifactStore?: ExportArtifactStore
  realtime?: WorkspaceRealtimeService
}

export function createApp(dependencies: AppDependencies) {
  const app = express()

  app.use(requestIdMiddleware)
  app.use(createApiCorsMiddleware(apiCorsOriginsFromEnvironment()))
  app.use(express.json({ limit: LIMITS.workspaceJsonBytes + 16_384 }))

  app.get('/health', (_request, response) => {
    response.status(200).json({ status: 'ok', service: 'restate-api' })
  })

  app.use('/v1', createV1Router(dependencies))
  app.use((request, response) => {
    response.status(404).json({
      code: 'ROUTE_NOT_FOUND',
      message: 'Route was not found.',
      requestId: request.requestId,
    })
  })

  const apiErrorHandler: ErrorRequestHandler = errorHandler
  app.use(apiErrorHandler)

  return app
}
