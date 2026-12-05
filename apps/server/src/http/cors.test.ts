import express from 'express'
import request from 'supertest'
import {
  apiCorsOriginsFromEnvironment,
  createApiCorsMiddleware,
} from './cors.js'

describe('API CORS configuration', () => {
  test('requires an exact production allowlist and rejects wildcard origins', () => {
    expect(() =>
      apiCorsOriginsFromEnvironment({ NODE_ENV: 'production' } as NodeJS.ProcessEnv),
    ).toThrow('must be configured')
    expect(() =>
      apiCorsOriginsFromEnvironment({
        NODE_ENV: 'production',
        API_CORS_ORIGINS: '*',
      } as NodeJS.ProcessEnv),
    ).toThrow('cannot include a wildcard')
  })

  test('answers preflight for an allowed origin and rejects an unlisted origin', async () => {
    const app = express()
    app.use(createApiCorsMiddleware(['https://app.example.test']))
    app.get('/resource', (_request, response) => response.status(200).end())

    await request(app)
      .options('/resource')
      .set('Origin', 'https://app.example.test')
      .set('Access-Control-Request-Method', 'GET')
      .expect('Access-Control-Allow-Origin', 'https://app.example.test')
      .expect(204)

    await request(app)
      .get('/resource')
      .set('Origin', 'https://other.example.test')
      .expect(403)
  })
})
