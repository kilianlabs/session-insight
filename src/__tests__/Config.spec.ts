import { describe, expect, it } from 'vitest'
import { readConfig, readOtlpConfig } from '../config.ts'

describe('server configuration', () => {
  it('defaults to loopback and ignores unrelated environment variables', () => {
    expect(readConfig({ SOMETHING_ELSE: 'value' })).toEqual({
      HOST: '127.0.0.1',
      PORT: 3000,
      GEOIP_DATABASE_DIR: 'geoip-data',
    })
  })

  it('accepts explicit bind settings', () => {
    expect(
      readConfig({ HOST: '0.0.0.0', PORT: '8080', GEOIP_DATABASE_DIR: '/data/geoip' }),
    ).toEqual({
      HOST: '0.0.0.0',
      PORT: 8080,
      GEOIP_DATABASE_DIR: '/data/geoip',
    })
  })

  it('rejects an empty database directory', () => {
    expect(() => readConfig({ GEOIP_DATABASE_DIR: '' })).toThrow(/GEOIP_DATABASE_DIR/)
  })

  it.each(['', '0', '-1', '65536', '3000junk', '1.5', ' 3000'])(
    'fails early for invalid PORT %j',
    (PORT) => {
      expect(() => readConfig({ PORT })).toThrow(/PORT/)
    },
  )
})

describe('OTLP configuration', () => {
  const endpoint = 'https://collector.example/otlp/v1/logs'

  it('only enables export for a logs-specific endpoint', () => {
    expect(
      readOtlpConfig({
        OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
        OTEL_EXPORTER_OTLP_HEADERS: 'invalid',
      }),
    ).toBeUndefined()
  })

  it.each([
    'https://collector.example',
    'https://user:secret@collector.example/v1/logs',
    'http://collector/v1/logs?token=secret',
    'http://collector/v1/logs#secret',
    'http://collector:0/v1/logs',
    'http://collector/logs/%zz',
    'http://collector:65536/v1/logs',
    'grpc://collector/v1/logs',
  ])('rejects invalid endpoints without echoing them', (value) => {
    expect(() => readOtlpConfig({ OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: value })).toThrow(
      /^OTEL_EXPORTER_OTLP_LOGS_ENDPOINT must be a full HTTP\(S\) logs URL with a path and without credentials, query or fragment$/,
    )
  })

  it.each(['missing-secret-value', 'bad key=secret', 'key=secret%0d%0a', 'key=secret%zz'])(
    'rejects malformed headers without echoing them',
    (value) => {
      expect(() =>
        readOtlpConfig({
          OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: endpoint,
          OTEL_EXPORTER_OTLP_LOGS_HEADERS: value,
        }),
      ).toThrow(/^Invalid OTLP export headers$/)
    },
  )

  it('falls back to generic headers and preserves literal plus and equals characters', () => {
    expect(
      readOtlpConfig({
        OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: endpoint,
        OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer%20abc+123=, X-Scope-OrgID=one%2Ctwo',
      }),
    ).toEqual({
      url: new URL(endpoint),
      headers: { authorization: 'Bearer abc+123=', 'x-scope-orgid': 'one,two' },
    })
  })
})
