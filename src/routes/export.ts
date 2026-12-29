import express, { type NextFunction, type Request, type Response } from 'express'
import { collectUserData } from '../export/data.js'
import { createExportToken, findExportUser, writeExport } from '../export/service.js'
import type { MediaStorage } from '../media/storage.js'
import { requireAuthentication } from '../middleware/authentication.js'
import { requireAllowedOrigin, requireJson } from '../middleware/requestSecurity.js'

const MAX_RUNNING_EXPORTS = 2

type AsyncHandler = (request: Request, response: Response) => Promise<void>

function asyncHandler(handler: AsyncHandler) {
  return (request: Request, response: Response, next: NextFunction) => {
    void handler(request, response).catch(next)
  }
}

export function createExportRouter({ frontendOrigin, storage }: { frontendOrigin: string; storage?: MediaStorage }) {
  const router = express.Router()
  let running = 0

  router.post('/', requireAuthentication, requireAllowedOrigin(frontendOrigin), requireJson, asyncHandler(async (request, response) => {
    if (!request.auth?.userId) throw new Error('Authenticated request is missing userId')
    if (!storage) {
      response.set('Retry-After', '5').status(503).json({ code: 'MEDIA_STORAGE_UNAVAILABLE', error: 'Kho ảnh tạm thời không sẵn sàng. Vui lòng thử lại sau.' })
      return
    }
    const { expiresAt, token } = await createExportToken(request.auth.userId)
    response.set('Cache-Control', 'no-store').status(201).json({ expiresAt: expiresAt.toISOString(), path: `/api/export/${token}` })
  }))

  router.get('/:token', asyncHandler(async (request, response) => {
    response.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex' })
    const userId = await findExportUser(String(request.params.token))
    if (!userId || !storage) {
      response.status(404).type('text/plain; charset=utf-8').send('Liên kết tải dữ liệu đã hết hạn. Hãy mở DayTrail và bấm "Tải dữ liệu của tôi" lần nữa.')
      return
    }
    response.set({
      'Content-Disposition': `attachment; filename="daytrail-${new Date().toISOString().slice(0, 10)}.zip"`,
      'Content-Type': 'application/zip',
    })
    if (request.method === 'HEAD') {
      response.end()
      return
    }
    if (running >= MAX_RUNNING_EXPORTS) {
      response.removeHeader('Content-Disposition')
      response.set('Retry-After', '30').status(429).type('text/plain; charset=utf-8').send('Đang có người khác tải dữ liệu. Hãy thử lại sau ít phút.')
      return
    }
    running += 1
    try {
      const collected = await collectUserData(userId)
      await writeExport(storage, collected, response)
    } catch (error: unknown) {
      if (!response.headersSent) {
        response.removeHeader('Content-Disposition')
        throw error
      }
      // Cutting the connection makes the browser report a failed download instead of keeping half a file.
      console.error(`Data export failed (${error instanceof Error ? error.name : 'UnknownError'})`)
      response.destroy()
    } finally {
      running -= 1
    }
  }))

  return router
}
