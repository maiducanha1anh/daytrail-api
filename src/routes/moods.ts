import express, { type NextFunction, type Request, type Response } from 'express'
import { Types } from 'mongoose'
import { JournalInputError, journalDate, validateJournalListQuery } from '../journals/validation.js'
import { requireAuthentication } from '../middleware/authentication.js'
import { requireAllowedOrigin, requireJson } from '../middleware/requestSecurity.js'
import { DayMood, MOODS, type Mood } from '../models/DayMood.js'

function ownerId(request: Request) {
  if (!request.auth?.userId) throw new Error('Authenticated request is missing userId')
  return new Types.ObjectId(request.auth.userId)
}

function moodOf(body: unknown): Mood | null {
  const mood = body && typeof body === 'object' && 'mood' in body ? body.mood : undefined
  if (mood === null || MOODS.includes(mood as Mood)) return mood as Mood | null
  throw new JournalInputError('Tâm trạng không hợp lệ.')
}

async function setMood(userId: Types.ObjectId, date: string, mood: Mood | null) {
  if (mood === null) return void await DayMood.deleteOne({ userId, date })
  const save = () => DayMood.updateOne({ userId, date }, { $set: { mood } }, { runValidators: true, upsert: true })
  // Two first choices at the same moment both try to insert; the second then finds the row.
  await save().catch((error: unknown) => {
    if (error && typeof error === 'object' && 'code' in error && error.code === 11_000) return save()
    throw error
  })
}

/** One mood per day, kept apart from the journal so choosing one never conflicts with a draft. */
export function createMoodRouter(frontendOrigin: string) {
  const router = express.Router()
  router.use(requireAuthentication)

  router.get('/', (request: Request, response: Response, next: NextFunction) => {
    void (async () => {
      const { from, to } = validateJournalListQuery(request.query)
      const moods = await DayMood.find({ userId: ownerId(request), date: { $gte: from, $lte: to } }).sort({ date: 1 })
      response.json({ moods: moods.map(({ date, mood }) => ({ date, mood })) })
    })().catch(next)
  })

  router.put('/:date', requireAllowedOrigin(frontendOrigin), requireJson, express.json({ limit: '1kb' }), (request: Request, response: Response, next: NextFunction) => {
    void (async () => {
      const date = journalDate(request.params.date)
      const mood = moodOf(request.body)
      await setMood(ownerId(request), date, mood)
      response.json({ date, mood })
    })().catch(next)
  })

  router.use((error: unknown, _request: Request, response: Response, next: NextFunction) => {
    if (error instanceof JournalInputError) response.status(400).json({ error: error.message })
    else next(error)
  })
  return router
}
