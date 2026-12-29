import { safeEmailFailureCode, type EmailSender } from '../email/sender.js'
import { storageUsageEmail } from '../email/templates.js'
import { StorageAlert } from '../models/StorageAlert.js'
import { MediaStorageOperationError } from './storage.js'

// Cloudflare R2 includes 10 GB-month of Standard storage per account for free.
export const FREE_STORAGE_BYTES = 10_000_000_000
const ALERT_LEVELS = [100, 90, 70] as const
// A level is only re-armed once usage falls clearly below it, so hovering around it sends one email.
const REARM_MARGIN = 5

type StorageUsageAlertOptions = {
  bucket: string
  emailSender: EmailSender
  freeBytes?: number
  recipient: string
  totalBytes: () => Promise<number>
}

export async function checkStorageUsage({ bucket, emailSender, freeBytes = FREE_STORAGE_BYTES, recipient, totalBytes }: StorageUsageAlertOptions) {
  const usedBytes = await totalBytes()
  const percent = (usedBytes / freeBytes) * 100
  const level = ALERT_LEVELS.find((value) => percent >= value) ?? 0
  const previousLevel = (await StorageAlert.findById(bucket).lean())?.level ?? 0
  const alerted = level > previousLevel
  // Saved only after the email is accepted, so a failed delivery is retried on the next check.
  if (alerted) await emailSender.send(storageUsageEmail(recipient, { bucket, freeBytes, usedBytes }))
  if (alerted || percent < previousLevel - REARM_MARGIN) {
    await StorageAlert.updateOne({ _id: bucket }, { $set: { level } }, { upsert: true })
  }
  return { alerted, level, percent, usedBytes }
}

function failureCode(error: unknown) {
  return error instanceof MediaStorageOperationError ? error.safeCode : safeEmailFailureCode(error)
}

export function startStorageUsageWorker(options: StorageUsageAlertOptions, intervalMs = 6 * 60 * 60 * 1_000) {
  let running = false
  const run = async () => {
    if (running) return
    running = true
    try {
      const result = await checkStorageUsage(options)
      console.log(`Photo storage: ${(result.usedBytes / 1_000_000).toFixed(1)} MB used (${result.percent.toFixed(2)}% of the free allowance)${result.alerted ? '; warning email sent' : ''}`)
    } catch (error: unknown) {
      console.error(`Storage usage check failed (${failureCode(error)})`)
    } finally {
      running = false
    }
  }
  void run()
  const timer = setInterval(() => void run(), intervalMs)
  timer.unref()
  return () => clearInterval(timer)
}
