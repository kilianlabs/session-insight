import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { IncomingMessage, RequestListener } from 'node:http'
import { buffer, text } from 'node:stream/consumers'
import { ProtobufLogsSerializer } from '@opentelemetry/otlp-transformer'
import { expect, it, vi } from 'vitest'
import { buildApp } from '../app.ts'
import { logger, startLogExport, stopLogExport } from '../logging.ts'

async function listen(handler: RequestListener) {
  const server = createServer(handler).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected TCP listener')
  return {
    endpoint: `http://127.0.0.1:${address.port}/prefix/v1/logs`,
    [Symbol.asyncDispose]: () => server[Symbol.asyncDispose](),
  }
}

it('delivers filtered service events to the configured protobuf receiver alongside stdout', async () => {
  let request: IncomingMessage | undefined
  const batches: Buffer[] = []
  await using receiver = await listen(async (req, res) => {
    request = req
    batches.push(await buffer(req))
    res.writeHead(200, { 'content-type': 'application/x-protobuf' }).end()
  })
  using output = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  using serialize = vi.spyOn(ProtobufLogsSerializer, 'serializeRequest')
  vi.stubEnv('OTEL_EXPORTER_OTLP_HEADERS', 'X-Other-Receiver=private-credential')
  vi.stubEnv('OTEL_EXPORTER_OTLP_LOGS_ENDPOINT', receiver.endpoint)
  vi.stubEnv('OTEL_EXPORTER_OTLP_LOGS_HEADERS', 'Authorization=Bearer%20abc+123')
  try {
    await startLogExport()
    const app = buildApp({
      lookup: () => {
        throw new Error('private-error')
      },
    })
    await app.request('/api/enrich?private-query', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-request-id': 'smoke-123',
        authorization: 'private-token',
      },
      body: JSON.stringify({ ip: '8.8.8.8', user_agent: 'private-agent' }),
    })
    await app.request('/private-path', { headers: { 'x-request-id': 'private-id@example.org' } })
    await app.request('/health', { headers: { 'x-request-id': 'x'.repeat(129) } })
    logger.warn({ error: new Error('private-diagnostic') }, 'private-library-message')
  } finally {
    await stopLogExport()
    vi.unstubAllEnvs()
  }
  expect(request).toMatchObject({
    method: 'POST',
    url: '/prefix/v1/logs',
    headers: { authorization: 'Bearer abc+123', 'content-type': 'application/x-protobuf' },
  })
  expect(request?.headers).not.toHaveProperty('x-other-receiver')
  const records = serialize.mock.calls.flatMap(([batch]) => batch)
  expect(records[0]?.resource.attributes).toEqual({ 'service.name': 'session-insight' })
  expect(
    records.map(({ severityNumber, attributes: a }) => [
      severityNumber,
      a.event,
      a.status,
      a.path,
      a.request_id,
    ]),
  ).toEqual([
    [17, 'enrichment_failed', 500, undefined, 'smoke-123'],
    [9, 'http_request', 500, '/api/enrich', 'smoke-123'],
    [9, 'http_request', 404, undefined, undefined],
    [9, 'http_request', 200, '/health', undefined],
  ])
  expect(records[0]?.attributes).toMatchObject({
    operation: 'enrich',
    error_type: 'urn:session-insight:error:internal',
  })
  expect(records[1]?.attributes).toMatchObject({
    method: 'POST',
    duration_ms: expect.any(Number),
    size: expect.any(Number),
  })
  expect(batches).toEqual(serialize.mock.results.map(({ value }) => Buffer.from(value)))
  expect(Buffer.concat(batches).toString('latin1')).not.toMatch(/private-|8\.8\.8\.8|x{129}/)
  expect(output.mock.calls.join('\n')).toContain('private-library-message')
  expect(output.mock.calls.join('\n')).toContain('private-id@example.org')
})

it('flushes the final service event when startup fails and keeps collector errors local', async () => {
  const batches: string[] = []
  await using receiver = await listen(async (req, res) => {
    req.setEncoding('latin1')
    batches.push(await text(req))
    res.writeHead(403, 'private-receiver-error').end('private-response')
  })
  const child = spawn(process.execPath, ['src/server.ts'], {
    env: {
      ...process.env,
      PORT: '0',
      OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: receiver.endpoint,
      OTEL_EXPORTER_OTLP_LOGS_HEADERS: 'Authorization=private-credential',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const [[code], stdout, stderr] = await Promise.all([
    once(child, 'exit'),
    text(child.stdout),
    text(child.stderr),
  ])
  expect(code).toBe(1)
  expect(batches).toHaveLength(1)
  expect(batches[0]).toContain('service_stopped')
  expect(batches[0]).not.toMatch(/private-|ZodError|PORT/)
  expect(stdout).toContain('Failed to start Session Insight')
  expect(stdout).toContain('OTLP log export error')
  expect(stdout + stderr).not.toContain('private-')
})
