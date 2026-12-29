import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, afterEach, before, describe, test } from 'node:test'
import { loadConfig, loadTestConfig, loadTestMediaConfig } from '../config/env.js'
import { connectDatabase, disconnectDatabase } from '../database/mongoose.js'
import type { EmailMessage } from '../email/sender.js'
import { createR2MediaStorage } from '../media/storage.js'
import { checkStorageUsage } from '../media/usageAlert.js'
import { StorageAlert } from '../models/StorageAlert.js'

const bucket = `usage-test-${randomUUID()}`
const recipient = 'owner@example.test'
let sent: EmailMessage[] = []

function check(usedBytes: number, send = async (message: EmailMessage) => { sent.push(message) }) {
  return checkStorageUsage({ bucket, emailSender: { send }, freeBytes: 1_000, recipient, totalBytes: async () => usedBytes })
}

before(async () => {
  const config = loadTestConfig()
  await connectDatabase({ connectTimeoutMs: config.mongodbConnectTimeoutMs, databaseName: config.databaseName, pingTimeoutMs: config.mongodbPingTimeoutMs, uri: config.mongodbUri })
})

afterEach(async () => {
  sent = []
  await StorageAlert.deleteOne({ _id: bucket })
})

after(async () => {
  await disconnectDatabase()
})

describe('Storage usage alert', () => {
  test('stays silent below 70 percent', async () => {
    assert.equal((await check(699)).alerted, false)
    assert.equal(sent.length, 0)
  })

  test('sends one email per level and does not repeat it', async () => {
    for (const used of [700, 750, 900, 950, 1_000, 1_500]) await check(used)
    assert.equal(sent.length, 3)
    assert.ok(sent.every((message) => message.to === recipient))
    assert.match(sent[0].subject, /70%/)
    assert.match(sent[1].subject, /90%/)
    assert.match(sent[2].subject, /vượt mức miễn phí/)
  })

  test('jumping past several levels sends only the highest warning', async () => {
    await check(1_200)
    assert.equal(sent.length, 1)
    assert.match(sent[0].subject, /vượt mức miễn phí/)
  })

  test('re-arms only after usage falls clearly below a level', async () => {
    await check(700)
    await check(680)
    await check(710)
    assert.equal(sent.length, 1)
    await check(600)
    await check(710)
    assert.equal(sent.length, 2)
  })

  test('retries on the next check when the email could not be sent', async () => {
    await assert.rejects(check(700, async () => { throw new Error('offline') }))
    assert.equal(await StorageAlert.findById(bucket), null)
    assert.equal((await check(700)).alerted, true)
    assert.equal(sent.length, 1)
  })

  test('measures the real bucket, including newly stored objects', async () => {
    const config = loadTestMediaConfig(`usage-${randomUUID()}`)
    const storage = createR2MediaStorage(config)
    const key = `${config.keyPrefix}/probe`
    // Other suites may share this bucket in parallel, so only a lower bound is stable.
    await storage.putObject(key, Buffer.alloc(300_000), 'application/octet-stream')
    try {
      assert.ok(await storage.totalBytes() >= 300_000)
    } finally {
      await storage.deleteObject(key)
    }
  })
})

describe('Storage alert recipient', () => {
  const names = ['EMAIL_PROVIDER', 'MONGODB_DATABASE', 'MONGODB_URI', 'SMTP_FROM', 'SMTP_HOST', 'SMTP_PASSWORD', 'SMTP_PORT', 'SMTP_USER', 'STORAGE_ALERT_EMAIL']
  const original = new Map(names.map((name) => [name, process.env[name]]))
  afterEach(() => {
    for (const [name, value] of original) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  test('defaults to the sender address and accepts an explicit address', () => {
    Object.assign(process.env, { EMAIL_PROVIDER: 'smtp', MONGODB_DATABASE: 'daytrail', MONGODB_URI: 'mongodb://localhost/daytrail', SMTP_FROM: 'sender@example.test', SMTP_HOST: 'localhost', SMTP_PORT: '1025', STORAGE_ALERT_EMAIL: '' })
    delete process.env.SMTP_USER
    delete process.env.SMTP_PASSWORD
    assert.equal(loadConfig().storageAlertEmail, 'sender@example.test')
    process.env.STORAGE_ALERT_EMAIL = recipient
    assert.equal(loadConfig().storageAlertEmail, recipient)
    process.env.STORAGE_ALERT_EMAIL = 'not-an-email'
    assert.throws(() => loadConfig(), /STORAGE_ALERT_EMAIL/)
  })
})
