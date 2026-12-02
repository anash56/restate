import express, { type ErrorRequestHandler } from 'express'
import type { HealthResponse } from '@restate/contracts'

const app = express()

const port = Number(process.env.PORT ?? 3000)

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('PORT must be an integer between 1 and 65535')
}

app.get('/health', (_request, response) => {
  const body: HealthResponse = {
    status: 'ok',
    service: 'restate-api',
  }

  response.status(200).json(body)
})

app.use((_request, response) => {
  response.status(404).json({ error: 'Not found' })
})

const errorHandler: ErrorRequestHandler = (error: unknown, _request, response, next) => {
  console.error(error)

  if (response.headersSent) {
    next(error)
    return
  }

  response.status(500).json({ error: 'Internal server error' })
}

app.use(errorHandler)

app.listen(port, '0.0.0.0', () => {
  console.log(`ReState API listening on 0.0.0.0:${port}`)
})
