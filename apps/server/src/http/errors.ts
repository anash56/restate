import { randomUUID } from 'node:crypto'
import type { ErrorRequestHandler, RequestHandler } from 'express'

export class ApiError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

export const requestIdMiddleware: RequestHandler = (request, response, next) => {
  request.requestId = randomUUID()
  response.setHeader('X-Request-Id', request.requestId)
  next()
}

export const errorHandler: ErrorRequestHandler = (error: unknown, request, response, next) => {
  if (response.headersSent) {
    next(error)
    return
  }

  const requestId = request.requestId ?? randomUUID()
  let statusCode = 500
  let code = 'SERVER_ERROR'
  let message = 'An unexpected server error occurred.'

  if (error instanceof ApiError) {
    statusCode = error.statusCode
    code = error.code
    message = error.message
  } else if (isBodyParserError(error, 'entity.too.large')) {
    statusCode = 413
    code = 'STATE_TOO_LARGE'
    message = 'The request payload exceeds the allowed size.'
  } else if (isBodyParserError(error, 'entity.parse.failed')) {
    statusCode = 400
    code = 'INVALID_OPERATION'
    message = 'The request body is not valid JSON.'
  } else {
    console.error('Unhandled API error', { requestId })
  }

  response.status(statusCode).json({ code, message, requestId })
}

function isBodyParserError(error: unknown, type: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'type' in error &&
    error.type === type
  )
}
