import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { Readable, type Writable } from 'node:stream'
import yazl from 'yazl'
import { MediaStorageOperationError, type MediaStorage } from '../media/storage.js'
import { AccountToken } from '../models/AccountToken.js'
import { User } from '../models/User.js'
import { collectUserData } from './data.js'
import { renderPage } from './page.js'

/** Long enough for the phone's browser to open the link and to retry once; useless afterwards. */
export const EXPORT_LINK_TTL_MS = 5 * 60 * 1_000

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')

/** The download opens in the phone's browser, which has no session, so the link itself carries a short-lived key. */
export async function createExportToken(userId: string) {
  const user = await User.findById(userId).orFail()
  const token = randomBytes(32).toString('base64url')
  const expiresAt = new Date(Date.now() + EXPORT_LINK_TTL_MS)
  await AccountToken.deleteMany({ purpose: 'data_export', userId: user._id })
  await AccountToken.create({ email: user.email, expiresAt, purpose: 'data_export', tokenHash: hashToken(token), userId: user._id })
  return { expiresAt, token }
}

export async function findExportUser(token: string) {
  if (!/^[\w-]{43}$/.test(token)) return undefined
  const record = await AccountToken.findOne({ expiresAt: { $gt: new Date() }, purpose: 'data_export', tokenHash: hashToken(token) })
  return record?.userId.toString()
}

const isMissing = (error: unknown) => error instanceof MediaStorageOperationError && /^NoSuchKey|:404$/.test(error.safeCode)

/** Returns undefined for a photo that no longer exists; other failures are retried, then thrown. */
async function readPhoto(storage: MediaStorage, key: string) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return (await storage.getObject(key)).body
    } catch (error: unknown) {
      if (isMissing(error)) return undefined
      if (attempt === 3) throw error
      await new Promise((resolve) => setTimeout(resolve, 300 * attempt))
    }
  }
}

/** Writes the archive one photo at a time, so its size does not depend on the server's memory. */
export async function writeExport(storage: MediaStorage, { data, sources }: Awaited<ReturnType<typeof collectUserData>>, output: Writable) {
  const zip = new yazl.ZipFile()
  const closed = new AbortController()
  output.once('close', () => closed.abort())
  zip.outputStream.pipe(output)
  for (const { field, image, key } of sources) {
    if (closed.signal.aborted) return
    const body = await readPhoto(storage, key)
    const path = image[field]
    if (!body || !path) {
      image[field] = null
      continue
    }
    const stream = Readable.from([body])
    zip.addReadStream(stream, path, { compress: false, mtime: image.createdAt })
    await once(stream, 'end', { signal: closed.signal }).catch((error: unknown) => {
      if (!closed.signal.aborted) throw error
    })
  }
  if (closed.signal.aborted) return
  // Written last, because by now it is known which photos are missing.
  zip.addBuffer(Buffer.from(renderPage(data)), 'mo-file-nay.html')
  zip.addBuffer(Buffer.from(JSON.stringify(data, null, 2)), 'du-lieu.json')
  zip.end()
}
