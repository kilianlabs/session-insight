import { once } from 'node:events'
import { serve } from '@hono/node-server'
import type { ServerType } from '@hono/node-server'
import { buildApp } from './app.ts'
import { readConfig } from './config.ts'
import { openGeoDatabase } from './geoip.ts'
import { logger, startLogExport, stopLogExport } from './logging.ts'

const controller = new AbortController()
let database: Awaited<ReturnType<typeof openGeoDatabase>> | undefined
let server: ServerType | undefined

function shutdown(signal: NodeJS.Signals) {
  if (controller.signal.aborted) return
  logger.info({ signal }, 'Stopping Session Insight')
  controller.abort()
  if (!server) return

  // Drain active requests, but finish before Docker's default stop timeout.
  const timeout = setTimeout(() => {
    if (server && 'closeAllConnections' in server) server.closeAllConnections()
  }, 5_000).unref()
  server.close(() => clearTimeout(timeout))
}

// Register before the first download so startup can also be interrupted cleanly.
process.once('SIGINT', () => shutdown('SIGINT'))
process.once('SIGTERM', () => shutdown('SIGTERM'))

try {
  await startLogExport()
  logger.info('Starting Session Insight')
  const config = readConfig()
  database = await openGeoDatabase({
    directory: config.GEOIP_DATABASE_DIR,
    signal: controller.signal,
  })
  if (!controller.signal.aborted) {
    const app = buildApp({ lookup: database.lookup, isReady: database.isReady })
    server = serve(
      {
        fetch: app.fetch,
        hostname: config.HOST,
        port: config.PORT,
        serverOptions: { requestTimeout: 30_000, headersTimeout: 10_000, keepAliveTimeout: 5_000 },
      },
      (info) => {
        const address = info.family === 'IPv6' ? `[${info.address}]` : info.address
        logger.info(
          { event: 'service_listening', address: `http://${address}:${info.port}` },
          'Session Insight listening',
        )
      },
    )

    await once(server, 'close')
  }
} catch (error) {
  if (!controller.signal.aborted) {
    logger.error({ event: 'service_stopped', error }, 'Failed to start Session Insight')
    process.exitCode = 1
  }
} finally {
  await database?.close()
  if (!process.exitCode)
    logger.info({ event: 'service_stopped' }, 'Session Insight HTTP server stopped')
  await stopLogExport()
}
