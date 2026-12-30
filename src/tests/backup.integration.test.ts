import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import mongoose, { type mongo } from 'mongoose'
import { createBackup, listSnapshots, restoreBackup, snapshotsToKeep } from '../backup/service.js'
import { loadTestConfig } from '../config/env.js'
import { connectDatabase, disconnectDatabase } from '../database/mongoose.js'
import type { MediaStorage, StoredMediaObject } from '../media/storage.js'

const owner = new mongoose.Types.ObjectId()
const prefix = `daytrail/test/backup/${randomUUID()}`
const objects = new Map<string, StoredMediaObject>()
let reads = 0
const storage: MediaStorage = {
  async deleteObject(key) { objects.delete(key) },
  async getObject(key) {
    reads += 1
    const found = objects.get(key)
    if (!found) throw new Error('missing')
    return found
  },
  async listKeys(start) { return [...objects.keys()].filter((key) => key.startsWith(start)) },
  async putObject(key, body, contentType) { objects.set(key, { body, contentType }) },
}
let directory = ''
let database: mongo.Db

/** The shared test database limited to this test's own rows, so other tests are never copied or changed. */
function onlyOwnRows(real: mongo.Db): mongo.Db {
  const names = ['journals', 'mediaassets', 'sessions', 'tasks']
  return {
    collection: (name: string) => ({
      find: (_filter: unknown, options?: object) => real.collection(name).find({ userId: owner }, options),
      insertOne: (row: mongo.Document) => real.collection(name).insertOne(row),
    }),
    listCollections: () => ({ toArray: async () => names.map((name) => ({ name })) }),
  } as unknown as mongo.Db
}

function addClip(name: string) {
  const body = randomBytes(700)
  const objectKey = `${prefix}/${name}/video.mp4`
  objects.set(objectKey, { body, contentType: 'video/mp4' })
  return { ...addPhoto(name), video: { byteSize: 700, mimeType: 'video/mp4', objectKey } }
}

function addPhoto(name: string, status = 'ready') {
  const body = randomBytes(500)
  const key = `${prefix}/${name}`
  objects.set(`${key}/full.webp`, { body, contentType: 'image/webp' })
  objects.set(`${key}/thumbnail.webp`, { body: body.subarray(0, 90), contentType: 'image/webp' })
  return {
    _id: new mongoose.Types.ObjectId(), byteSize: 500, clientUploadId: randomUUID(), mimeType: 'image/webp', objectKeyFull: `${key}/full.webp`,
    objectKeyThumbnail: `${key}/thumbnail.webp`, ownerKey: name, ownerType: 'moment', quotaSlot: 1, status, thumbnailByteSize: 90, userId: owner,
  }
}

const real = (name: string) => mongoose.connection.db!.collection(name)
const ownRows = async () => Object.fromEntries(await Promise.all(['journals', 'mediaassets', 'tasks'].map(async (name) =>
  [name, await real(name).find({ userId: owner }).sort({ _id: 1 }).toArray()] as const)))
const photoFiles = async () => (await readdir(join(directory, 'anh'), { recursive: true })).filter((name) => name.endsWith('.webp'))

before(async () => {
  const config = loadTestConfig()
  assert.equal(config.databaseName, 'daytrail_test')
  await connectDatabase({
    connectTimeoutMs: config.mongodbConnectTimeoutMs, databaseName: config.databaseName, pingTimeoutMs: config.mongodbPingTimeoutMs, uri: config.mongodbUri,
  })
  directory = await mkdtemp(join(tmpdir(), 'daytrail-backup-'))
  database = onlyOwnRows(mongoose.connection.db!)
  await real('journals').insertMany([
    { content: 'Nhật ký có dấu, "ngoặc" và 🌿', createdAt: new Date('2026-12-01T01:02:03.004Z'), date: '2026-12-01', userId: owner, version: 3 },
    { content: 'Ngày thứ hai', createdAt: new Date(), date: '2026-12-02', userId: owner, version: 1 },
  ])
  await real('tasks').insertOne({ completed: false, completedAt: null, date: '2026-12-01', name: 'Việc', seriesId: null, userId: owner })
  await real('sessions').insertOne({ expiresAt: new Date(Date.now() + 60_000), tokenHash: randomUUID(), userId: owner })
  await real('mediaassets').insertMany([addPhoto('2026-12-01'), addClip('2026-12-02')])
})

after(async () => {
  if (mongoose.connection.readyState === 1) {
    assert.equal(mongoose.connection.name, 'daytrail_test')
    await Promise.all(['journals', 'mediaassets', 'sessions', 'tasks'].map((name) => real(name).deleteMany({ userId: owner })))
    await disconnectDatabase()
  }
  if (directory) await rm(directory, { force: true, recursive: true })
})

test('deleted data and photos come back exactly as they were', async () => {
  const original = await ownRows()
  const photos = new Map(objects)
  const result = await createBackup({ database, directory, now: new Date(2026, 11, 2, 12), storage })
  assert.deepEqual({ ...result, name: '' }, { counts: { journals: 2, mediaassets: 2, tasks: 1 }, downloaded: 5, missing: 0, name: '', photos: 5 })

  await Promise.all(['journals', 'mediaassets', 'tasks'].map((name) => real(name).deleteMany({ userId: owner })))
  objects.clear()
  const preview = await restoreBackup({ apply: false, database, directory, name: result.name, storage })
  assert.deepEqual([preview.collections.journals?.restored, preview.photos.restored, objects.size], [2, 5, 0])
  assert.equal((await ownRows()).journals!.length, 0, 'a preview changes nothing')

  await restoreBackup({ apply: true, database, directory, name: result.name, storage })
  assert.deepEqual(await ownRows(), original)
  assert.deepEqual(new Map([...objects].sort()), new Map([...photos].sort()))
})

test('a second backup downloads only new photos', async () => {
  reads = 0
  await real('mediaassets').insertOne(addPhoto('2026-12-03'))
  const result = await createBackup({ database, directory, now: new Date(2026, 11, 3, 12), storage })
  assert.deepEqual([result.downloaded, result.photos, reads], [2, 7, 2])
})

test('restoring never overwrites newer data', async () => {
  const [, latest] = await listSnapshots(directory)
  await real('journals').updateOne({ date: '2026-12-01', userId: owner }, { $set: { content: 'Bản mới hơn' } })
  await real('journals').deleteOne({ date: '2026-12-02', userId: owner })
  await real('journals').insertOne({ content: 'Viết lại', date: '2026-12-02', userId: owner, version: 1 })
  const result = await restoreBackup({ apply: true, database, directory, name: latest!, storage })
  assert.deepEqual(result.collections.journals, { conflicts: 1, restored: 0 })
  assert.deepEqual((await ownRows()).journals!.map((row) => row.content).sort(), ['Bản mới hơn', 'Viết lại'])
})

test('an incomplete backup is reported and removes nothing old', async () => {
  const lost = addPhoto('2026-12-04')
  objects.delete(lost.objectKeyFull)
  await real('mediaassets').insertOne(lost)
  const before = await listSnapshots(directory)
  const result = await createBackup({ database, directory, now: new Date(2027, 5, 1, 12), storage })
  assert.equal(result.missing, 1)
  assert.deepEqual((await listSnapshots(directory)).slice(0, -1), before)
  await real('mediaassets').deleteOne({ _id: lost._id })
})

test('photos leave the disk only when no kept backup needs them', async () => {
  // Only the backup of 2 June contains this photo.
  await real('mediaassets').insertOne(addPhoto('2027-06-02'))
  await createBackup({ database, directory, now: new Date(2027, 5, 2, 12), storage })
  await real('mediaassets').deleteOne({ ownerKey: '2027-06-02', userId: owner })
  await createBackup({ database, directory, now: new Date(2027, 5, 3, 12), storage })
  assert.equal((await photoFiles()).filter((name) => name.includes('2027-06-02')).length, 2, 'an older backup still shows it')
  // Later days push it out, while the first backup of each month stays.
  for (let day = 4; day <= 17; day += 1) await createBackup({ database, directory, now: new Date(2027, 5, day, 12), storage })
  const names = await listSnapshots(directory)
  assert.equal(names.length, 16)
  assert.ok(names[0]!.startsWith('2026-12-02'))
  const files = await photoFiles()
  assert.equal(files.some((name) => name.includes('2027-06-02')), false)
  assert.equal(files.filter((name) => name.includes('2026-12-01')).length, 2)
})

test('a damaged backup stops the clean-up', async () => {
  const [first] = await listSnapshots(directory)
  await writeFile(join(directory, 'du-lieu', first!), 'hỏng')
  const files = (await photoFiles()).length
  await assert.rejects(createBackup({ database, directory, now: new Date(2027, 5, 18, 12), storage }))
  assert.equal((await photoFiles()).length, files)
})

test('the retention rule keeps every backup of a day it keeps', () => {
  const names = ['2026-01-05_08-00-00.json.gz', '2026-01-06_08-00-00.json.gz', ...Array.from({ length: 14 }, (_, index) => `2026-03-${String(index + 1).padStart(2, '0')}_08-00-00.json.gz`), '2026-03-14_20-00-00.json.gz']
  assert.deepEqual(snapshotsToKeep(names), names.filter((name) => !name.startsWith('2026-01-06')))
})
