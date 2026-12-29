import mongoose, { type Model } from 'mongoose'

// One document per bucket: remembers the last warning so a restart does not repeat it.
export type StorageAlertRecord = {
  _id: string
  level: number
}

const storageAlertSchema = new mongoose.Schema<StorageAlertRecord>({
  _id: { type: String, required: true },
  level: { type: Number, required: true },
}, {
  timestamps: true,
  versionKey: false,
})

export const StorageAlert = (mongoose.models.StorageAlert as Model<StorageAlertRecord> | undefined)
  ?? mongoose.model<StorageAlertRecord>('StorageAlert', storageAlertSchema)
