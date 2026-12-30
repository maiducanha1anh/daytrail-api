import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import mongoose, { type mongo } from 'mongoose'
import type { MediaStorage } from '../media/storage.js'

const { EJSON } = mongoose.mongo.BSON
const DATA_FOLDER = 'du-lieu'
const PHOTO_FOLDER = 'anh'
/** Logins and one-time links are useless after a restore, so they never leave the database. */
const SKIPPED_COLLECTIONS = new Set(['_connection_checks', 'accounttokens', 'sessions', 'storagealerts'])
const PHOTO_COLLECTIONS = ['mediaassets', 'profileimages']
const KEPT_DAYS = 14
const KEPT_MONTHS = 12
const SNAPSHOT_NAME = /^\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d\.json\.gz$/

type Row = mongo.Document & { _id: mongo.ObjectId }
type Snapshot = { collections: Record<string, Row[]>; format: 'daytrail-backup'; version: 1 }
type Photo = { contentType: string; key: string; size: number }

/** Every stored file of one photo; a moment can also have a short clip. */
function filesOf(row: Row): Photo[] {
  return [
    { contentType: String(row.mimeType), key: String(row.objectKeyFull), size: Number(row.byteSize) },
    { contentType: String(row.mimeType), key: String(row.objectKeyThumbnail), size: Number(row.thumbnailByteSize) },
    ...(row.video ? [{ contentType: String(row.video.mimeType), key: String(row.video.objectKey), size: Number(row.video.byteSize) }] : []),
  ]
}

function photosOf(snapshot: Snapshot): Photo[] {
  return PHOTO_COLLECTIONS.flatMap((name) => snapshot.collections[name] ?? []).filter((row) => row.status === 'ready').flatMap(filesOf)
}

function photoPath(directory: string, key: string) {
  if (!/^[\w-]+(?:[./][\w-]+)*$/.test(key)) throw new Error('Unexpected photo key')
  return join(directory, PHOTO_FOLDER, ...key.split('/'))
}

const fileSize = (path: string) => stat(path).then((entry) => entry.size, () => undefined)

/** An interrupted run leaves a .tmp file, never half a backup under the real name. */
async function writeSafely(path: string, body: Buffer) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(`${path}.tmp`, body, { flush: true })
  await rename(`${path}.tmp`, path)
}

async function inParallel<T>(items: T[], work: (item: T) => Promise<void>) {
  const queue = [...items]
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item)
  }))
}

export async function listSnapshots(directory: string) {
  const names = await readdir(join(directory, DATA_FOLDER)).catch(() => [])
  return names.filter((name) => SNAPSHOT_NAME.test(name)).sort()
}

export async function readSnapshot(directory: string, name: string) {
  const snapshot = EJSON.parse(gunzipSync(await readFile(join(directory, DATA_FOLDER, name))).toString('utf8')) as Snapshot
  if (snapshot.format !== 'daytrail-backup' || snapshot.version !== 1) throw new Error('Not a DayTrail backup')
  return snapshot
}

/** Every backup of the latest days, plus the first one of each recent month. */
export function snapshotsToKeep(names: string[]) {
  const days = [...new Set(names.map((name) => name.slice(0, 10)))].slice(-KEPT_DAYS)
  const months = [...new Set(names.map((name) => name.slice(0, 7)))].slice(-KEPT_MONTHS)
  const monthly = new Set(months.map((month) => names.find((name) => name.startsWith(month))))
  return names.filter((name) => days.includes(name.slice(0, 10)) || monthly.has(name))
}

async function removeOldFiles(directory: string) {
  const names = await listSnapshots(directory)
  const kept = snapshotsToKeep(names)
  const wanted = new Set<string>()
  // Read every kept backup before removing anything: an unreadable one stops the clean-up.
  for (const name of kept) for (const { key } of photosOf(await readSnapshot(directory, name))) wanted.add(key)
  for (const name of names) if (!kept.includes(name)) await rm(join(directory, DATA_FOLDER, name))
  const root = join(directory, PHOTO_FOLDER)
  const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const path = join(entry.parentPath, entry.name)
    if (!wanted.has(relative(root, path).split(sep).join('/'))) await rm(path)
  }
}

function snapshotName(now: Date) {
  const two = (value: number) => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}_${two(now.getHours())}-${two(now.getMinutes())}-${two(now.getSeconds())}.json.gz`
}

/** Only reads from the database and the photo storage. */
export async function createBackup({ database, directory, now = new Date(), storage }: {
  database: mongo.Db
  directory: string
  now?: Date
  storage: MediaStorage
}) {
  const snapshot: Snapshot = { collections: {}, format: 'daytrail-backup', version: 1 }
  const names = (await database.listCollections({}, { nameOnly: true }).toArray()).map(({ name }) => name)
  for (const name of names.sort()) {
    if (SKIPPED_COLLECTIONS.has(name) || name.startsWith('system.')) continue
    snapshot.collections[name] = await database.collection<Row>(name).find().sort({ _id: 1 }).toArray()
  }
  const photos = photosOf(snapshot)
  let downloaded = 0
  const missing: string[] = []
  await inParallel(photos, async ({ key, size }) => {
    const path = photoPath(directory, key)
    if (await fileSize(path) === size) return
    const body = await storage.getObject(key).then((object) => object.body, () => undefined)
    if (body?.length !== size) {
      missing.push(key)
      return
    }
    await writeSafely(path, body)
    downloaded += 1
  })
  const name = snapshotName(now)
  await writeSafely(join(directory, DATA_FOLDER, name), gzipSync(EJSON.stringify(snapshot, { relaxed: false })))
  // Prove the file can be read back before older ones are removed.
  const saved = await readSnapshot(directory, name)
  const counts = Object.fromEntries(Object.entries(saved.collections).map(([collection, rows]) => [collection, rows.length]))
  if (missing.length === 0) await removeOldFiles(directory)
  return { counts, downloaded, missing: missing.length, name, photos: photos.length }
}

/** Puts back what is missing. Nothing that exists is changed; without `apply` it only counts. */
export async function restoreBackup({ apply, database, directory, name, storage }: {
  apply: boolean
  database: mongo.Db
  directory: string
  name: string
  storage: MediaStorage
}) {
  const snapshot = await readSnapshot(directory, name)
  const photos = { failed: 0, restored: 0 }
  const available = new Set(photosOf(snapshot).length ? await storage.listKeys('') : [])
  const unavailable = new Set<string>()
  await inParallel(photosOf(snapshot).filter(({ key }) => !available.has(key)), async ({ contentType, key, size }) => {
    const body = await readFile(photoPath(directory, key)).catch(() => undefined)
    if (body?.length !== size) {
      photos.failed += 1
      unavailable.add(key)
      return
    }
    if (apply) await storage.putObject(key, body, contentType)
    photos.restored += 1
  })
  const collections: Record<string, { conflicts: number; restored: number }> = {}
  for (const [collectionName, rows] of Object.entries(snapshot.collections)) {
    const collection = database.collection<Row>(collectionName)
    const existing = new Set((await collection.find({}, { projection: { _id: 1 } }).toArray()).map((row) => String(row._id)))
    const isPhoto = PHOTO_COLLECTIONS.includes(collectionName)
    const absent = rows.filter((row) => !existing.has(String(row._id))
      && (!isPhoto || (row.status === 'ready' && filesOf(row).every(({ key }) => !unavailable.has(key)))))
    const result = { conflicts: 0, restored: absent.length }
    if (apply) {
      result.restored = 0
      for (const row of absent) {
        try {
          await collection.insertOne(row)
          result.restored += 1
        } catch (error: unknown) {
          // Something newer already takes its place, such as a new journal for the same day.
          if (!(error instanceof mongoose.mongo.MongoServerError && error.code === 11000)) throw error
          result.conflicts += 1
        }
      }
    }
    collections[collectionName] = result
  }
  return { collections, photos }
}
