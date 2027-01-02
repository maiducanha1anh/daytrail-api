import { join } from 'node:path'
import cors from 'cors'
import express from 'express'
import cookieParser from 'cookie-parser'
import { isAppRequest } from './auth/session.js'
import type { GoogleLogin } from './auth/google.js'
import { APP_ORIGINS } from './middleware/requestSecurity.js'
import { createAuthRouter } from './routes/auth.js'
import { createExportRouter } from './routes/export.js'
import { createJournalRouter } from './routes/journals.js'
import { createJourneyRouter } from './routes/journey.js'
import { createTaskRouter } from './routes/tasks.js'
import { createImageRouter, createJournalMediaRouter, createMomentRouter, createTaskMediaRouter } from './routes/media.js'
import { createMoodRouter } from './routes/moods.js'
import { createStickerRouter } from './routes/stickers.js'
import { createProfileRouter } from './routes/profile.js'
import { createSearchRouter } from './routes/search.js'
import type { MediaStorage } from './media/storage.js'
import { isDatabaseUnavailableError, safeDatabaseFailureCode } from './database/mongoose.js'
import { createUnavailableEmailSender, type EmailSender } from './email/sender.js'

type AppDependencies = {
  authRateLimitMax: number
  authRateLimitWindowMs: number
  cookieSecure: boolean
  emailCooldownMs?: number
  emailSender?: EmailSender
  frontendBaseUrl?: string
  frontendDistDir?: string
  frontendOrigin: string
  googleLogin?: GoogleLogin
  isDatabaseReady: () => Promise<boolean>
  mediaKeyPrefix?: string
  mediaStorage?: MediaStorage
  mediaUploadConcurrency?: number
  sessionTtlMs: number
  trustProxy?: boolean | number
}

export function createApp({ authRateLimitMax, authRateLimitWindowMs, cookieSecure, emailCooldownMs = 60_000, emailSender = createUnavailableEmailSender(), frontendDistDir, frontendOrigin, frontendBaseUrl = frontendOrigin, googleLogin, isDatabaseReady, mediaKeyPrefix, mediaStorage, mediaUploadConcurrency = 2, sessionTtlMs, trustProxy = false }: AppDependencies) {
  const app = express()
  if (trustProxy) app.set('trust proxy', trustProxy)
  app.disable('x-powered-by')
  const allowFrontend = cors({
    credentials: true,
    origin: (origin, callback) => callback(null, !origin || origin === frontendOrigin),
  })
  const allowApp = cors({ credentials: false, maxAge: 600, origin: APP_ORIGINS })
  app.use((request, response, next) => (isAppRequest(request) ? allowApp : allowFrontend)(request, response, next))
  app.use(cookieParser())
  app.get('/api/health', (_request, response) => response.json({ status: 'ok', service: 'daytrail-api' }))
  app.get('/api/ready', async (_request, response) => {
    const ready = await isDatabaseReady().catch(() => false)
    response.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'not_ready' })
  })
  app.use('/api/auth', createAuthRouter({
    cookieSecure,
    emailCooldownMs,
    emailSender,
    frontendBaseUrl,
    frontendOrigin,
    googleLogin,
    rateLimitMax: authRateLimitMax,
    rateLimitWindowMs: authRateLimitWindowMs,
    sessionTtlMs,
  }))
  const mediaOptions = { frontendOrigin, keyPrefix: mediaKeyPrefix, storage: mediaStorage, uploadConcurrency: mediaUploadConcurrency }
  app.use('/api/tasks', createTaskMediaRouter(mediaOptions))
  app.use('/api/journals', createJournalMediaRouter(mediaOptions))
  app.use('/api/moments', createMomentRouter(mediaOptions))
  app.use('/api/images', createImageRouter(mediaOptions))
  app.use('/api/profile', createProfileRouter(mediaOptions))
  app.use('/api/export', createExportRouter({ frontendOrigin, storage: mediaStorage }))
  app.use('/api/journey', createJourneyRouter(frontendOrigin))
  app.use('/api/moods', createMoodRouter(frontendOrigin))
  app.use('/api/stickers', createStickerRouter(frontendOrigin))
  app.use('/api/search', createSearchRouter())
  app.use('/api/tasks', createTaskRouter({ frontendOrigin, mediaStorage }))
  app.use('/api/journals', createJournalRouter({ frontendOrigin, mediaStorage }))
  app.use('/api', (_request, response) => response.status(404).json({
    code: 'API_NOT_FOUND',
    error: 'API không tồn tại.',
  }))
  if (frontendDistDir) {
    // These file names change with their content, so a browser never has to ask for them again.
    app.use('/assets', express.static(join(frontendDistDir, 'assets'), { dotfiles: 'deny', immutable: true, index: false, maxAge: '1y', redirect: false }))
    app.use(express.static(frontendDistDir, {
      dotfiles: 'deny',
      fallthrough: true,
      index: 'index.html',
      redirect: false,
    }))
  }
  app.use((error: unknown, _request: express.Request, response: express.Response, next: express.NextFunction) => {
    void next
    if (error instanceof SyntaxError && 'status' in error && error.status === 400) {
      response.status(400).json({ error: 'JSON không hợp lệ.' })
      return
    }
    if (isDatabaseUnavailableError(error)) {
      console.error(`Request failed (DatabaseUnavailable:${safeDatabaseFailureCode(error)})`)
      response.set('Retry-After', '5').status(503).json({
        code: 'DATABASE_UNAVAILABLE',
        error: 'Dữ liệu tạm thời không sẵn sàng. Vui lòng thử lại sau.',
      })
      return
    }
    const errorCode = error && typeof error === 'object'
      ? ('codeName' in error && typeof error.codeName === 'string' ? error.codeName : 'code' in error && typeof error.code === 'number' ? String(error.code) : undefined)
      : undefined
    console.error(`Request failed (${error instanceof Error ? error.name : 'UnknownError'}${errorCode ? `:${errorCode}` : ''})`)
    response.status(500).json({ error: 'Đã xảy ra lỗi máy chủ.' })
  })
  return app
}
