import type { Server } from 'node:http'
import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import { join } from 'node:path'
import { createApp } from './app.js'
import { createGoogleLogin } from './auth/google.js'
import { ConfigurationError, loadConfig } from './config/env.js'
import { connectDatabase, DatabaseConnectionError, disconnectDatabase, pingDatabase } from './database/mongoose.js'
import { ensureDatabaseIndexes } from './models/indexes.js'
import { startMediaCleanupWorker } from './media/service.js'
import { createR2MediaStorage } from './media/storage.js'
import { startStorageUsageWorker } from './media/usageAlert.js'
import { startProfileCleanupWorker } from './profile/service.js'
import { createSmtpEmailSender, createUnavailableEmailSender } from './email/sender.js'
import { createGmailApiEmailSender } from './email/gmailApi.js'

let server: Server | undefined
let shuttingDown = false
let stopMediaCleanupWorker: (() => void) | undefined
let stopProfileCleanupWorker: (() => void) | undefined
let stopStorageUsageWorker: (() => void) | undefined

async function shutdown(signal: NodeJS.Signals) {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`Received ${signal}; shutting down DayTrail API`)
  const forceExitTimer = setTimeout(() => {
    console.error('Shutdown timed out')
    process.exit(1)
  }, 10_000)
  forceExitTimer.unref()
  stopMediaCleanupWorker?.()
  stopProfileCleanupWorker?.()
  stopStorageUsageWorker?.()
  if (server) {
    await new Promise<void>((resolve, reject) => {
      server?.close((error) => error ? reject(error) : resolve())
    })
  }
  await disconnectDatabase()
  clearTimeout(forceExitTimer)
}

async function start() {
  const config = loadConfig()
  if (config.frontendDistDir) {
    await access(join(config.frontendDistDir, 'index.html'), constants.R_OK).catch(() => {
      throw new ConfigurationError('Frontend production build is missing or unreadable')
    })
  }
  await connectDatabase({
    connectTimeoutMs: config.mongodbConnectTimeoutMs,
    databaseName: config.databaseName,
    pingTimeoutMs: config.mongodbPingTimeoutMs,
    uri: config.mongodbUri,
  })
  await ensureDatabaseIndexes()
  const mediaStorage = config.mediaStorage ? createR2MediaStorage(config.mediaStorage) : undefined
  const emailSender = config.emailProvider.provider === 'gmail_api'
    ? createGmailApiEmailSender(config.emailProvider.gmail)
    : config.emailProvider.provider === 'smtp'
      ? createSmtpEmailSender(config.emailProvider.smtp)
      : createUnavailableEmailSender()
  const app = createApp({
    authRateLimitMax: config.authRateLimitMax,
    authRateLimitWindowMs: config.authRateLimitWindowMs,
    cookieSecure: config.cookieSecure,
    emailCooldownMs: config.emailCooldownMs,
    emailSender,
    frontendBaseUrl: config.frontendBaseUrl,
    frontendDistDir: config.frontendDistDir,
    frontendOrigin: config.frontendOrigin,
    googleLogin: config.googleLogin && createGoogleLogin(config.googleLogin),
    isDatabaseReady: () => pingDatabase(config.mongodbPingTimeoutMs),
    mediaKeyPrefix: config.mediaStorage?.keyPrefix,
    mediaStorage,
    mediaUploadConcurrency: config.mediaUploadConcurrency,
    sessionTtlMs: config.sessionTtlMs,
    trustProxy: config.trustProxy,
  })
  server = app.listen(config.port, '0.0.0.0', () => console.log(`DayTrail API listening on 0.0.0.0:${config.port}`))
  server.requestTimeout = config.httpRequestTimeoutMs
  server.headersTimeout = 35_000
  if (mediaStorage) {
    stopMediaCleanupWorker = startMediaCleanupWorker(mediaStorage)
    stopProfileCleanupWorker = startProfileCleanupWorker(mediaStorage)
    if (config.mediaStorage && config.storageAlertEmail) {
      stopStorageUsageWorker = startStorageUsageWorker({
        bucket: config.mediaStorage.bucket,
        emailSender,
        recipient: config.storageAlertEmail,
        totalBytes: mediaStorage.totalBytes,
      })
    }
  }
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => void shutdown(signal).then(() => process.exit(0)).catch(() => process.exit(1)))
  }
}

start().catch(async (error: unknown) => {
  await disconnectDatabase().catch(() => undefined)
  const errorSummary = error instanceof DatabaseConnectionError || error instanceof ConfigurationError ? `${error.name}: ${error.message}` : error instanceof Error ? error.name : 'UnknownError'
  console.error(`DayTrail API startup failed (${errorSummary})`)
  process.exitCode = 1
})
