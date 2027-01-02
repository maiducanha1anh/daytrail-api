import express, { type NextFunction, type Request, type Response } from 'express'
import { Types } from 'mongoose'
import { JournalInputError, journalDate, validateJournalListQuery } from '../journals/validation.js'
import { requireAuthentication } from '../middleware/authentication.js'
import { requireAllowedOrigin, requireJson } from '../middleware/requestSecurity.js'
import { DAY_STICKERS_MAX, DayStickers, STICKER_NAME } from '../models/DayStickers.js'

function ownerId(request: Request) {
  if (!request.auth?.userId) throw new Error('Authenticated request is missing userId')
  return new Types.ObjectId(request.auth.userId)
}

function stickersOf(body: unknown): string[] {
  const stickers = body && typeof body === 'object' && 'stickers' in body ? body.stickers : undefined
  if (!Array.isArray(stickers) || !stickers.every((name) => typeof name === 'string' && STICKER_NAME.test(name))) {
    throw new JournalInputError('Nhãn dán không hợp lệ.')
  }
  if (stickers.length > DAY_STICKERS_MAX) throw new JournalInputError(`Mỗi ngày dán được tối đa ${DAY_STICKERS_MAX} nhãn.`)
  return stickers as string[]
}

async function setStickers(userId: Types.ObjectId, date: string, stickers: string[]) {
  if (stickers.length === 0) return void await DayStickers.deleteOne({ userId, date })
  const save = () => DayStickers.updateOne({ userId, date }, { $set: { stickers } }, { runValidators: true, upsert: true })
  // Two first stickers at the same moment both try to insert; the second then finds the row.
  await save().catch((error: unknown) => {
    if (error && typeof error === 'object' && 'code' in error && error.code === 11_000) return save()
    throw error
  })
}

/** The stickers on a day's journal page, kept apart from its text so adding one never conflicts with a draft. */
export function createStickerRouter(frontendOrigin: string) {
  const router = express.Router()
  router.use(requireAuthentication)

  router.get('/', (request: Request, response: Response, next: NextFunction) => {
    void (async () => {
      const { from, to } = validateJournalListQuery(request.query)
      const days = await DayStickers.find({ userId: ownerId(request), date: { $gte: from, $lte: to } }).sort({ date: 1 })
      response.json({ days: days.map(({ date, stickers }) => ({ date, stickers })) })
    })().catch(next)
  })

  router.put('/:date', requireAllowedOrigin(frontendOrigin), requireJson, express.json({ limit: '2kb' }), (request: Request, response: Response, next: NextFunction) => {
    void (async () => {
      const date = journalDate(request.params.date)
      const stickers = stickersOf(request.body)
      await setStickers(ownerId(request), date, stickers)
      response.json({ date, stickers })
    })().catch(next)
  })

  router.use((error: unknown, _request: Request, response: Response, next: NextFunction) => {
    if (error instanceof JournalInputError) response.status(400).json({ error: error.message })
    else next(error)
  })
  return router
}
