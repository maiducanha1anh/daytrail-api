import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, describe, test } from 'node:test'
import type { Express } from 'express'
import mongoose, { Types } from 'mongoose'
import request from 'supertest'
import { createApp } from '../app.js'
import { loadTestConfig } from '../config/env.js'
import { connectDatabase, disconnectDatabase, pingDatabase } from '../database/mongoose.js'
import { collectUserData } from '../export/data.js'
import { renderPage } from '../export/page.js'
import { DayMood } from '../models/DayMood.js'
import { DayStickers } from '../models/DayStickers.js'
import { ensureDatabaseIndexes } from '../models/indexes.js'
import { Journal } from '../models/Journal.js'
import { Session } from '../models/Session.js'
import { Task } from '../models/Task.js'
import { User } from '../models/User.js'

const origin = 'http://localhost:5173'
const domain = `${randomUUID().replaceAll('-', '')}.discovery.test`
const password = 'MatKhauTimKiem!123'
const ids: Record<'owner' | 'other', string> = { other: '', owner: '' }
let app: Express
let owner: ReturnType<typeof request.agent>
let other: ReturnType<typeof request.agent>

async function login(name: 'owner' | 'other') {
  const agent = request.agent(app)
  const email = `${name}@${domain}`
  const registered = await agent.post('/api/auth/register').set('Origin', origin).send({ displayName: name, email, password })
  assert.equal(registered.status, 201)
  ids[name] = registered.body.user.id
  assert.equal((await agent.post('/api/auth/login').set('Origin', origin).send({ email, password })).status, 200)
  return agent
}

const setMood = (agent: typeof owner, date: string, mood: unknown) => agent.put(`/api/moods/${date}`).set('Origin', origin).send({ mood })
const search = (agent: typeof owner, q: string) => agent.get('/api/search').query({ q })
const task = (date: string, name: string, extra = {}) => ({ date, endTime: '10:00', name, startTime: '09:00', userId: ids.owner, ...extra })

before(async () => {
  const config = loadTestConfig()
  await connectDatabase({
    connectTimeoutMs: config.mongodbConnectTimeoutMs,
    databaseName: config.databaseName,
    pingTimeoutMs: config.mongodbPingTimeoutMs,
    uri: config.mongodbUri,
  })
  assert.equal(mongoose.connection.name, 'daytrail_test')
  await ensureDatabaseIndexes()
  app = createApp({
    authRateLimitMax: 100,
    authRateLimitWindowMs: 60_000,
    cookieSecure: false,
    frontendOrigin: origin,
    isDatabaseReady: () => pingDatabase(config.mongodbPingTimeoutMs),
    sessionTtlMs: 60 * 60 * 1_000,
  })
  owner = await login('owner')
  other = await login('other')
})

after(async () => {
  if (mongoose.connection.readyState !== 1) return
  const userId = { $in: Object.values(ids).filter(Boolean).map((id) => new Types.ObjectId(id)) }
  await Promise.all([DayMood.deleteMany({ userId }), DayStickers.deleteMany({ userId }), Journal.deleteMany({ userId }), Session.deleteMany({ userId }), Task.deleteMany({ userId })])
  await User.deleteMany({ _id: userId })
  await disconnectDatabase()
})

describe('DayTrail moods, search and memories', { concurrency: 1 }, () => {
  test('all three need a session, and moods also the right origin', async () => {
    assert.equal((await request(app).get('/api/moods?from=2026-01-01&to=2026-01-31')).status, 401)
    assert.equal((await request(app).get('/api/search?q=abc')).status, 401)
    assert.equal((await request(app).get('/api/journey/memories/2026-01-01')).status, 401)
    assert.equal((await owner.put('/api/moods/2026-01-01').set('Origin', 'https://example.invalid').send({ mood: 'good' })).status, 403)
  })

  test('a mood can be chosen, changed and cleared, and stays private', async () => {
    assert.equal((await setMood(owner, '2026-03-05', 'low')).status, 200)
    assert.deepEqual((await setMood(owner, '2026-03-05', 'great')).body, { date: '2026-03-05', mood: 'great' })
    assert.equal((await setMood(owner, '2026-03-06', 'bad')).status, 200)
    assert.equal((await setMood(owner, '2026-03-06', null)).status, 200)
    const month = '/api/moods?from=2026-03-01&to=2026-03-31'
    assert.deepEqual((await owner.get(month)).body, { moods: [{ date: '2026-03-05', mood: 'great' }] })
    assert.deepEqual((await other.get(month)).body, { moods: [] })
    for (const [date, mood] of [['2026-03-05', 'angry'], ['2026-03-05', undefined], ['2026-02-30', 'good']] as const) {
      assert.equal((await setMood(owner, date, mood)).status, 400)
    }
    const { data } = await collectUserData(ids.owner)
    assert.deepEqual(data.moods, [{ date: '2026-03-05', mood: 'great' }])
    assert.match(renderPage(data), /Tâm trạng: Tuyệt vời/)
  })

  test('stickers of a day keep their order, can be removed, and stay private', async () => {
    const put = (stickers: unknown, from = origin) => owner.put('/api/stickers/2026-03-07').set('Origin', from).send({ stickers })
    assert.equal((await request(app).get('/api/stickers?from=2026-03-01&to=2026-03-31')).status, 401)
    assert.equal((await put(['vui'], 'https://example.invalid')).status, 403)
    assert.deepEqual((await put(['vui', 'ca-phe', 'vui'])).body, { date: '2026-03-07', stickers: ['vui', 'ca-phe', 'vui'] })
    const month = '/api/stickers?from=2026-03-01&to=2026-03-31'
    assert.deepEqual((await owner.get(month)).body, { days: [{ date: '2026-03-07', stickers: ['vui', 'ca-phe', 'vui'] }] })
    assert.deepEqual((await other.get(month)).body, { days: [] })
    for (const bad of [undefined, 'vui', [1], ['<b>'], [''], Array.from({ length: 13 }, () => 'vui')]) assert.equal((await put(bad)).status, 400)
    assert.deepEqual((await collectUserData(ids.owner)).data.stickers, [{ date: '2026-03-07', stickers: ['vui', 'ca-phe', 'vui'] }])
    assert.equal((await put([])).status, 200)
    assert.equal(await DayStickers.countDocuments({ userId: ids.owner }), 0)
  })

  test('simultaneous first choices keep one mood', async () => {
    const results = await Promise.all((['good', 'okay', 'low'] as const).map((mood) => setMood(owner, '2026-04-01', mood)))
    assert.deepEqual(results.map((result) => result.status), [200, 200, 200])
    assert.equal(await DayMood.countDocuments({ date: '2026-04-01', userId: ids.owner }), 1)
  })

  test('search ignores accents unless they are typed, and never crosses accounts', async () => {
    const userId = ids.owner
    await Journal.create([
      { content: `${'Mở đầu. '.repeat(20)}Đi Đà Lạt cùng gia đình.${' Kết thúc.'.repeat(30)}`, date: '2026-05-01', userId },
      { content: 'Cơm má nấu (rất ngon).'.normalize('NFD'), date: '2026-05-02', userId },
      { content: 'Con ma trong truyện.', date: '2026-05-03', userId },
    ])
    const seriesId = new Types.ObjectId()
    await Task.create([
      task('2026-05-01', 'Đặt vé Đà Lạt'),
      task('2026-05-02', 'Mua đồ', { note: 'mang đi đà lạt' }),
      ...['2020-01-01', '2020-01-02', '2020-01-03'].map((date) => task(date, 'Tập yoga', { originalDate: date, seriesId })),
    ])
    const found = (await search(owner, 'DA LAT')).body
    assert.deepEqual(found.journals.map((item: { date: string }) => item.date), ['2026-05-01'])
    assert.match(found.journals[0].excerpt, /^….*Đà Lạt cùng gia đình.*…$/)
    assert.deepEqual(found.tasks.map((item: { excerpt: string | null; name: string }) => [item.name, item.excerpt]), [['Mua đồ', 'mang đi đà lạt'], ['Đặt vé Đà Lạt', null]])
    assert.equal((await search(owner, 'ma')).body.journals.length, 2)
    assert.deepEqual((await search(owner, 'má')).body.journals.map((item: { date: string }) => item.date), ['2026-05-02'])
    assert.equal((await search(owner, '(rất')).body.journals.length, 1)
    assert.deepEqual((await search(owner, 'yoga')).body.tasks.map((item: { date: string }) => item.date), ['2020-01-03'])
    assert.deepEqual((await search(other, 'da lat')).body, { journals: [], tasks: [] })
    assert.equal((await search(owner, ' a ')).status, 400)
    assert.equal((await owner.get('/api/search?q=ab&q=cd')).status, 400)
  })

  test('memories are the same day one month, six months and whole years ago', async () => {
    const userId = ids.owner
    await Journal.create(['2027-07-31', '2027-02-28', '2026-08-31', '2024-08-31', '2026-08-30'].map((date) => ({ content: `Ngày ${date}`, date, userId })))
    await Journal.create({ content: '', date: '2025-08-31', userId })
    const { body } = await owner.get('/api/journey/memories/2027-08-31')
    assert.deepEqual(body.memories.map((item: { date: string; monthsAgo: number }) => [item.date, item.monthsAgo]), [['2027-07-31', 1], ['2026-08-31', 12], ['2024-08-31', 36]])
    assert.equal(body.memories[0].excerpt, 'Ngày 2027-07-31')
    assert.deepEqual((await other.get('/api/journey/memories/2027-08-31')).body, { memories: [] })
    assert.equal((await owner.get('/api/journey/memories/2027-02-30')).status, 400)
  })
})
