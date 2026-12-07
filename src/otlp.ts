import { Agent as HttpAgent } from 'node:http'
import { Agent as HttpsAgent } from 'node:https'
import { diag, DiagLogLevel, SeverityNumber } from '@opentelemetry/api'
import { createOtlpHttpExportDelegate } from '@opentelemetry/otlp-exporter-base/node-http'
import { LogsExporterMetricsHelper, ProtobufLogsSerializer } from '@opentelemetry/otlp-transformer'
import { resourceFromAttributes } from '@opentelemetry/resources'
import { BatchLogRecordProcessor, LoggerProvider } from '@opentelemetry/sdk-logs'
import type { Logger } from 'pino'
import { z } from 'zod'
import type { OtlpConfig } from './config.ts'

const ignore = () => {}
const exportTimeoutMs = 3_000
const optionalText = (pattern: RegExp) => z.string().regex(pattern).optional().catch(undefined)

// Zod strips extra Pino fields, including addresses, raw errors and stack traces.
const exportRecord = z.object({
  event: z.enum(['http_request', 'enrichment_failed', 'service_listening', 'service_stopped']),
  time: z.iso.datetime(),
  level: z.enum(['INFO', 'ERROR']),
  msg: z.string(),
  status: z.number().optional(),
  size: z.number().optional(),
  duration_ms: z.number().optional(),
  proto: optionalText(/^HTTP\/\d+(?:\.\d+)?$/),
  operation: z.literal('enrich').optional(),
  error_type: z.literal('urn:session-insight:error:internal').optional(),
  request_id: optionalText(/^[A-Za-z0-9_-]{1,128}$/),
  path: z.enum(['/health', '/api/enrich', '/api/openapi.json']).optional().catch(undefined),
  method: optionalText(/^(GET|HEAD|POST|PUT|DELETE|PATCH|OPTIONS|CONNECT|TRACE)$/),
})

export function createLogStream({ url, headers }: OtlpConfig, service: string, local: Logger) {
  // SDK diagnostics can contain the collector response or credentials.
  const warn = () => local.warn('OTLP log export error')
  diag.setLogger(
    { warn, error: warn, info: ignore, debug: ignore, verbose: ignore },
    DiagLogLevel.WARN,
  )
  const agent =
    url.protocol === 'https:'
      ? new HttpsAgent({ keepAlive: true })
      : new HttpAgent({ keepAlive: true })
  // Configure the SDK transport directly. Its environment loader merges generic
  // headers with logs-specific credentials, even when a different receiver is used.
  const exporter = createOtlpHttpExportDelegate(
    {
      url: url.href,
      headers: async () => ({ ...headers, 'content-type': 'application/x-protobuf' }),
      agentFactory: () => agent,
      timeoutMillis: exportTimeoutMs,
      compression: 'none',
      concurrencyLimit: 1,
    },
    ProtobufLogsSerializer,
    'otlp_http_log_exporter',
    LogsExporterMetricsHelper,
    undefined,
  )
  const provider = new LoggerProvider({
    resource: resourceFromAttributes({ 'service.name': service }),
    processors: [
      new BatchLogRecordProcessor({
        exporter,
        maxQueueSize: 1024,
        maxExportBatchSize: 64,
        exportTimeoutMillis: exportTimeoutMs,
      }),
    ],
  })
  const logger = provider.getLogger(service)
  return {
    write(line: string) {
      const record = exportRecord.safeParse(JSON.parse(line))
      if (!record.success) return
      const { time, level, msg, ...attributes } = record.data
      logger.emit({
        timestamp: Date.parse(time),
        severityNumber: SeverityNumber[level],
        severityText: level,
        body: msg,
        attributes,
      })
    },
    async shutdown() {
      // The SDK times out each batch separately. Bound the total process shutdown.
      const deadline = setTimeout(() => {
        local.warn('OTLP log delivery incomplete at shutdown')
        process.exit(process.exitCode ?? 0)
      }, exportTimeoutMs)
      try {
        await provider.shutdown()
      } catch {
        local.warn('OTLP log delivery incomplete at shutdown')
      } finally {
        clearTimeout(deadline)
        agent.destroy()
        diag.disable()
      }
    },
  }
}
