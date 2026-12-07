import { pino } from 'pino'
import { readOtlpConfig } from './config.ts'
import type { createLogStream } from './otlp.ts'

let otlp: ReturnType<typeof createLogStream> | undefined
const service = 'session-insight'

export const logger = pino(
  {
    base: { service },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label.toUpperCase() }) },
    serializers: { error: pino.stdSerializers.err },
  },
  {
    write(line: string) {
      process.stdout.write(line)
      otlp?.write(line)
    },
  },
)

export async function startLogExport() {
  const config = readOtlpConfig()
  if (config) {
    const { createLogStream } = await import('./otlp.ts')
    otlp = createLogStream(config, service, logger)
  }
}

export async function stopLogExport() {
  const stream = otlp
  otlp = undefined
  await stream?.shutdown()
}
