import { spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createBackup, listSnapshots, restoreBackup } from '../backup/service.js'
import { ConfigurationError, loadConfig } from '../config/env.js'
import { connectDatabase, databaseConnection, DatabaseConnectionError, disconnectDatabase } from '../database/mongoose.js'
import { createR2MediaStorage } from '../media/storage.js'

// npm run backup                          make a backup now
// npm run backup -- --restore             show what the latest backup would put back
// npm run backup -- --restore --apply     put it back (add a file name to choose another backup)
const directory = resolve(process.env.BACKUP_DIR?.trim() || 'E:/daytrail-backup')
const options = process.argv.slice(2)
const scheduled = options.includes('--scheduled')
const WARN_AFTER_DAYS = 3

const time = () => new Date().toLocaleString('vi-VN')

async function connect() {
  const config = loadConfig()
  if (!config.mediaStorage) throw new ConfigurationError('R2 storage is not configured')
  // Right after the computer wakes up the network is often not ready yet.
  for (let attempt = 1; ; attempt += 1) {
    try {
      await connectDatabase({
        connectTimeoutMs: config.mongodbConnectTimeoutMs, databaseName: config.databaseName, pingTimeoutMs: config.mongodbPingTimeoutMs, uri: config.mongodbUri,
      })
      break
    } catch (error: unknown) {
      if (!scheduled || attempt === 10) throw error
      await new Promise((done) => setTimeout(done, 60_000))
    }
  }
  return { database: databaseConnection(), directory, storage: createR2MediaStorage(config.mediaStorage) }
}

async function writeStatus(text: string) {
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'tinh-trang.txt'), `\uFEFF${text}\r\n`)
}

/** A backup that fails quietly is worse than none, so say it on screen once it matters. */
async function warnWhenOld() {
  const latest = (await listSnapshots(directory)).at(-1)
  if (latest && Date.now() - new Date(latest.slice(0, 10)).getTime() < WARN_AFTER_DAYS * 86_400_000) return
  const message = `DayTrail chưa sao lưu được dữ liệu trong ${WARN_AFTER_DAYS} ngày qua. Xem file tinh-trang.txt trong ${directory}.`
  const command = `(New-Object -ComObject WScript.Shell).Popup('${message.replaceAll("'", "''")}', 0, 'DayTrail', 48)`
  spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], { detached: true, stdio: 'ignore' }).unref()
}

async function run() {
  const target = await connect()
  if (options.includes('--restore')) {
    const name = options.find((option) => !option.startsWith('--')) ?? (await listSnapshots(directory)).at(-1)
    if (!name) throw new Error('NoBackupFound')
    const apply = options.includes('--apply')
    console.log(apply ? `Đang khôi phục từ ${name}` : `Xem trước ${name}, chưa thay đổi gì. Thêm --apply để khôi phục.`)
    const result = await restoreBackup({ ...target, apply, name })
    console.table(result.collections)
    console.log(`Ảnh thêm lại: ${result.photos.restored}, không có trong bản sao lưu: ${result.photos.failed}`)
    return
  }
  const result = await createBackup(target)
  const total = Object.values(result.counts).reduce((sum, count) => sum + count, 0)
  const summary = `Sao lưu ${result.missing ? 'CHƯA ĐỦ ẢNH' : 'thành công'} lúc ${time()}: ${total} mục dữ liệu, ${result.photos - result.missing}/${result.photos} file ảnh (${result.downloaded} file mới).`
  await writeStatus(summary)
  console.log(summary)
  if (result.missing) process.exitCode = 1
}

run().catch(async (error: unknown) => {
  const safe = error instanceof DatabaseConnectionError || error instanceof ConfigurationError ? error.message : error instanceof Error ? ('code' in error ? `${error.name}:${String(error.code)}` : error.name) : 'UnknownError'
  console.error(`Backup failed (${safe})`)
  process.exitCode = 1
  if (options.includes('--restore')) return
  await writeStatus(`Sao lưu bị lỗi lúc ${time()}: ${safe}. Các bản sao lưu trước đó vẫn còn nguyên.`).catch(() => undefined)
  if (scheduled) await warnWhenOld().catch(() => undefined)
}).finally(() => disconnectDatabase())
