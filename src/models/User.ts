import mongoose, { type HydratedDocument, type Model } from 'mongoose'

export type UserRecord = {
  createdAt: Date
  credentialVersion?: number
  displayName: string
  email: string
  emailVerifiedAt?: Date
  /** Google's permanent id of the linked account; the address on it may change. */
  googleSubject?: string
  /** Missing while the person only signs in with Google. */
  passwordHash?: string
  updatedAt: Date
}

const userSchema = new mongoose.Schema<UserRecord>({
  displayName: { type: String, required: true, trim: true, maxlength: 80 },
  email: { type: String, required: true, trim: true, lowercase: true, maxlength: 254 },
  emailVerifiedAt: { type: Date },
  credentialVersion: { type: Number, default: 0, min: 0 },
  googleSubject: { type: String, maxlength: 255 },
  passwordHash: { type: String, required(this: UserRecord) { return !this.googleSubject }, select: false },
}, {
  timestamps: true,
  versionKey: false,
})

userSchema.index({ email: 1 }, { name: 'unique_user_email', unique: true })
userSchema.index({ googleSubject: 1 }, { name: 'unique_user_google_subject', partialFilterExpression: { googleSubject: { $exists: true } }, unique: true })

export type UserDocument = HydratedDocument<UserRecord>
export const User = (mongoose.models.User as Model<UserRecord> | undefined) ?? mongoose.model<UserRecord>('User', userSchema)
