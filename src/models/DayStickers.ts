import mongoose, { type Model, type Types } from 'mongoose'

export const DAY_STICKERS_MAX = 12
/** Names, not pictures: the app draws them, so new stickers need no change here. */
export const STICKER_NAME = /^[a-z0-9-]{1,32}$/

export type DayStickersRecord = {
  createdAt: Date
  date: string
  stickers: string[]
  updatedAt: Date
  userId: Types.ObjectId
}

const dayStickersSchema = new mongoose.Schema<DayStickersRecord>({
  userId: { type: mongoose.Schema.Types.ObjectId, required: true, ref: 'User' },
  date: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
  stickers: { type: [{ type: String, match: STICKER_NAME }], required: true },
}, {
  timestamps: true,
  versionKey: false,
})

dayStickersSchema.index({ userId: 1, date: 1 }, { name: 'unique_stickers_user_date', unique: true })

export const DayStickers = (mongoose.models.DayStickers as Model<DayStickersRecord> | undefined) ?? mongoose.model<DayStickersRecord>('DayStickers', dayStickersSchema)
