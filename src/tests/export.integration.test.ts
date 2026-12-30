import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import { inflateRawSync } from 'node:zlib'
import type { Express } from 'express'
import mongoose from 'mongoose'
import sharp from 'sharp'
import request from 'supertest'
import { createApp } from '../app.js'
import { loadTestConfig } from '../config/env.js'
import { connectDatabase, disconnectDatabase } from '../database/mongoose.js'
import { MediaStorageOperationError, type MediaStorage, type StoredMediaObject } from '../media/storage.js'
import { AccountToken } from '../models/AccountToken.js'
import { ensureDatabaseIndexes } from '../models/indexes.js'
import { User } from '../models/User.js'

const frontendOrigin = 'http://localhost:5173'
const testDomain = `${randomUUID().replaceAll('-', '')}.export.test`
const password = 'MatKhauTaiVe!12345'
const objects = new Map<string, StoredMediaObject>()
/** The outcome of the next reads; undefined lets one succeed. */
const failures: (MediaStorageOperationError | undefined)[] = []
const storage: MediaStorage = {
  async deleteObject(key) { objects.delete(key) },
  async getObject(key) {
    const failure = failures.shift()
    if (failure) throw failure
    const found = objects.get(key)
    if (!found) throw new MediaStorageOperationError('NoSuchKey:404')
    return found
  },
  async listKeys(prefix) { return [...objects.keys()].filter((key) => key.startsWith(prefix)) },
  async putObject(key, body, contentType) { objects.set(key, { body, contentType }) },
}
let app: Express
let owner: ReturnType<typeof request.agent>
let other: ReturnType<typeof request.agent>

async function signUp(name: string) {
  const agent = request.agent(app)
  const email = `${name}@${testDomain}`
  assert.equal((await agent.post('/api/auth/register').set('Origin', frontendOrigin).send({ displayName: name, email, password })).status, 201)
  assert.equal((await agent.post('/api/auth/login').set('Origin', frontendOrigin).send({ email, password })).status, 200)
  return agent
}

const clip = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypmp42 đoạn quay')])

async function addDay(agent: typeof owner, date: string, words: string, video?: Buffer) {
  assert.equal((await agent.put(`/api/journals/${date}`).set('Origin', frontendOrigin).send({ content: words, version: null })).status, 201)
  assert.equal((await agent.post('/api/tasks').set('Origin', frontendOrigin).send({ date, endTime: '10:00', name: `Việc ${words}`, repeat: 'none', startTime: '09:00' })).status, 201)
  const photo = await sharp({ create: { background: '#78b84d', channels: 3, height: 40, width: 60 } }).jpeg().toBuffer()
  const moment = agent.post(`/api/moments/${date}/images`).set('Origin', frontendOrigin)
    .field('clientUploadId', randomUUID()).field('caption', `Ảnh ${words}`).attach('file', photo, { contentType: 'image/jpeg', filename: 'a.jpg' })
  if (video) moment.attach('clip', video, { contentType: 'video/mp4', filename: 'a.mp4' })
  assert.equal((await moment).status, 201)
}

async function createLink(agent: typeof owner) {
  const result = await agent.post('/api/export').set('Origin', frontendOrigin).send({})
  assert.equal(result.status, 201)
  return result.body.path as string
}

function download(path: string) {
  // No cookie: the phone's browser opens the link without a session.
  return request(app).get(path).buffer(true).parse((response, done) => {
    const chunks: Buffer[] = []
    response.on('data', (chunk: Buffer) => chunks.push(chunk))
    response.on('end', () => done(null, Buffer.concat(chunks)))
    response.on('error', (error) => done(error, undefined))
  })
}

function unzip(archive: Buffer) {
  const files = new Map<string, Buffer>()
  const end = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]))
  assert.ok(end >= 0, 'the archive is complete')
  let entry = archive.readUInt32LE(end + 16)
  for (let index = 0; index < archive.readUInt16LE(end + 10); index += 1) {
    const nameLength = archive.readUInt16LE(entry + 28)
    const local = archive.readUInt32LE(entry + 42)
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28)
    const body = archive.subarray(start, start + archive.readUInt32LE(entry + 20))
    files.set(archive.toString('utf8', entry + 46, entry + 46 + nameLength), archive.readUInt16LE(entry + 10) === 8 ? inflateRawSync(body) : body)
    entry += 46 + nameLength + archive.readUInt16LE(entry + 30) + archive.readUInt16LE(entry + 32)
  }
  return files
}

before(async () => {
  const config = loadTestConfig()
  assert.equal(config.databaseName, 'daytrail_test')
  await connectDatabase({
    connectTimeoutMs: config.mongodbConnectTimeoutMs, databaseName: config.databaseName, pingTimeoutMs: config.mongodbPingTimeoutMs, uri: config.mongodbUri,
  })
  await ensureDatabaseIndexes()
  app = createApp({
    authRateLimitMax: 100, authRateLimitWindowMs: 60_000, cookieSecure: false, emailSender: { send: async () => undefined }, frontendOrigin,
    isDatabaseReady: async () => true, mediaKeyPrefix: 'daytrail/test/export', mediaStorage: storage, sessionTtlMs: 86_400_000,
  })
  owner = await signUp('owner')
  other = await signUp('other')
  await addDay(owner, '2026-12-28', 'của tôi <script>alert(1)</script>')
  await addDay(owner, '2026-12-29', 'ngày thứ hai', clip)
  await addDay(other, '2026-12-28', 'bí mật người khác')
})

after(async () => {
  if (mongoose.connection.readyState !== 1) return
  assert.equal(mongoose.connection.name, 'daytrail_test')
  const users = await User.find({ email: { $regex: `@${testDomain.replaceAll('.', '\\.')}$` } }).select('_id')
  const userId = { $in: users.map((user) => user._id) }
  await Promise.all(Object.values(mongoose.models).filter((model) => model.schema.path('userId')).map((model) => model.deleteMany({ userId })))
  await User.deleteMany({ _id: userId })
  await disconnectDatabase()
})

test('the archive holds all of the owner’s data and nothing from anyone else', async () => {
  const result = await download(await createLink(owner))
  assert.equal(result.status, 200)
  assert.equal(result.headers['content-type'], 'application/zip')
  assert.match(result.headers['content-disposition'] ?? '', /^attachment; filename="daytrail-\d{4}-\d\d-\d\d\.zip"$/)
  assert.equal(result.headers['cache-control'], 'no-store')
  const files = unzip(result.body as Buffer)
  assert.deepEqual([...files.keys()].sort(), ['anh/2026-12-28/khoanh-khac-1.webp', 'anh/2026-12-29/khoanh-khac-1.mp4', 'anh/2026-12-29/khoanh-khac-1.webp', 'du-lieu.json', 'mo-file-nay.html'])
  assert.equal((await sharp(files.get('anh/2026-12-28/khoanh-khac-1.webp')).metadata()).format, 'webp')

  const json = files.get('du-lieu.json')!.toString('utf8')
  const data = JSON.parse(json)
  assert.deepEqual(data.journals.map((item: { date: string }) => item.date), ['2026-12-28', '2026-12-29'])
  assert.equal(data.tasks.length, 2)
  assert.equal(data.images.length, 2)
  const page = files.get('mo-file-nay.html')!.toString('utf8')
  assert.ok(page.includes('ngày thứ hai') && page.includes('src="anh/2026-12-28/khoanh-khac-1.webp"'))
  assert.ok(clip.equals(files.get('anh/2026-12-29/khoanh-khac-1.mp4')!))
  assert.ok(page.includes('<video controls preload="metadata" src="anh/2026-12-29/khoanh-khac-1.mp4"'))
  assert.ok(!page.includes('<script>'), 'user text is escaped')
  for (const content of [json, page]) assert.ok(!content.includes('bí mật người khác'))
  assert.doesNotMatch(json, /passwordHash|tokenHash|objectKey|daytrail\/test/)
})

test('a link needs a session to create, expires, and is replaced by a newer one', async () => {
  assert.equal((await request(app).post('/api/export').set('Origin', frontendOrigin).send({})).status, 401)
  assert.equal((await owner.post('/api/export').set('Origin', 'https://evil.test').send({})).status, 403)
  const first = await createLink(owner)
  const second = await createLink(owner)
  assert.equal((await request(app).get(first)).status, 404)
  assert.equal((await request(app).head(second)).status, 200)
  await AccountToken.updateMany({ purpose: 'data_export' }, { $set: { expiresAt: new Date(Date.now() - 1_000) } })
  const expired = await request(app).get(second)
  assert.equal(expired.status, 404)
  assert.equal(expired.headers['content-disposition'], undefined)
  assert.equal((await request(app).get('/api/export/khong-hop-le')).status, 404)
})

test('a brief storage failure is retried and a missing photo is reported, not hidden', async () => {
  failures.push(new MediaStorageOperationError('TimeoutError'))
  const key = [...objects.keys()].find((item) => item.includes('full'))!
  const saved = objects.get(key)!
  objects.delete(key)
  try {
    const files = unzip((await download(await createLink(owner))).body as Buffer)
    const data = JSON.parse(files.get('du-lieu.json')!.toString('utf8'))
    assert.equal(data.images.filter((image: { file: string | null }) => image.file === null).length, 1)
    assert.ok(files.get('mo-file-nay.html')!.toString('utf8').includes('Không tải được ảnh này'))
  } finally {
    objects.set(key, saved)
  }
})

test('a lasting storage failure breaks the download instead of delivering half an archive', async () => {
  const outage = Array.from({ length: 3 }, () => new MediaStorageOperationError('ServiceUnavailable:503'))
  const path = await createLink(owner)
  failures.push(...outage)
  const refused = await request(app).get(path)
  assert.equal(refused.status, 500)
  assert.equal(refused.headers['content-disposition'], undefined)
  failures.push(undefined, ...outage)
  await assert.rejects(async () => { await download(path) })
})

test('changing the password cancels an open link', async () => {
  const path = await createLink(other)
  assert.equal((await other.post('/api/auth/password/change').set('Origin', frontendOrigin).send({ currentPassword: password, newPassword: `${password}moi` })).status, 200)
  assert.equal((await request(app).get(path)).status, 404)
})
