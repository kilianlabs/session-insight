import { validateHeaderName, validateHeaderValue } from 'node:http'
import { z } from 'zod'

const configSchema = z.object({
  HOST: z.string().min(1).default('127.0.0.1'),
  PORT: z
    .string()
    .regex(/^\d+$/)
    .default('3000')
    .pipe(z.coerce.number<string>().int().min(1).max(65535)),
  GEOIP_DATABASE_DIR: z.string().min(1).default('geoip-data'),
})

export function readConfig(environment: NodeJS.ProcessEnv = process.env) {
  return configSchema.parse(environment)
}

export type OtlpConfig = { url: URL; headers: Record<string, string> }

export function readOtlpConfig(
  environment: NodeJS.ProcessEnv = process.env,
): OtlpConfig | undefined {
  const endpoint = environment.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT
  if (!endpoint) return undefined

  const url = URL.parse(endpoint)
  // URL normalizes a missing path to "/" and accepts credentials and backslashes.
  if (
    !url ||
    !/^https?:\/\/[^/@?#\\\s]+\/[^?#\\\s]*$/i.test(endpoint) ||
    /%(?![\da-f]{2})/i.test(endpoint) ||
    url.port === '0'
  ) {
    throw new Error(
      'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT must be a full HTTP(S) logs URL with a path and without credentials, query or fragment',
    )
  }

  const headers: Record<string, string> = Object.create(null)
  const raw = environment.OTEL_EXPORTER_OTLP_LOGS_HEADERS || environment.OTEL_EXPORTER_OTLP_HEADERS
  if (raw) {
    try {
      for (const pair of raw.split(',')) {
        const separator = pair.indexOf('=')
        if (separator < 0) throw new Error()
        const key = pair.slice(0, separator).trim().toLowerCase()
        const value = decodeURIComponent(pair.slice(separator + 1).trim())
        validateHeaderName(key)
        validateHeaderValue(key, value)
        headers[key] = value
      }
    } catch {
      throw new Error('Invalid OTLP export headers')
    }
  }
  return { url, headers }
}
