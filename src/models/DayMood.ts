import mongoose, { type Model, type Types } from 'mongoose'

/** From best to worst. */
export const MOODS = ['great', 'good', 'okay', 'low', 'bad'] as const
export type Mood = typeof MOODS[number]

export type DayMoodRecord = {
  createdAt: Date
  date: string
  mood: Mood
  updatedAt: Date
  userId: Types.ObjectId
}

const dayMoodSchema = new mongoose.Schema<DayMoodRecord>({
  userId: { type: mongoose.Schema.Types.ObjectId, required: true, ref: 'User' },
  date: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
  mood: { type: String, enum: MOODS, required: true },
}, {
  timestamps: true,
  versionKey: false,
})

dayMoodSchema.index({ userId: 1, date: 1 }, { name: 'unique_mood_user_date', unique: true })

export const DayMood = (mongoose.models.DayMood as Model<DayMoodRecord> | undefined) ?? mongoose.model<DayMoodRecord>('DayMood', dayMoodSchema)
