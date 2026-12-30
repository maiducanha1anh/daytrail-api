import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, test } from 'node:test'
import type { Express } from 'express'
import request from 'supertest'
import { createApp } from '../app.js'
import { createGoogleLogin, type GoogleIdentity, type GoogleLogin } from '../auth/google.js'
import { SESSION_COOKIE_NAME } from '../auth/session.js'
import { loadTestConfig } from '../config/env.js'
import { connectDatabase, disconnectDatabase } from '../database/mongoose.js'
import { AccountToken } from '../models/AccountToken.js'
import { ensureDatabaseIndexes } from '../models/indexes.js'
import { Session } from '../models/Session.js'
import { User } from '../models/User.js'

const frontendOrigin = 'http://localhost:5173'
const appOrigin = 'capacitor://localhost'
const runId = randomUUID().replaceAll('-', '')
const password = 'MatKhauRatManh!123'
let app: Express
let identity: Omit<GoogleIdentity, 'nonce'>
let nonce = ''
let exchanges = 0

const fakeGoogle: GoogleLogin = {
  authorizationUrl: (input) => {
    nonce = input.nonce
    return `https://accounts.google.test/?state=${input.state}`
  },
  exchange: async () => {
    exchanges += 1
    return { ...identity, nonce }
  },
}

function buildApp(googleLogin?: GoogleLogin) {
  return createApp({
    authRateLimitMax: 100,
    authRateLimitWindowMs: 60_000,
    cookieSecure: false,
    frontendOrigin,
    googleLogin,
    isDatabaseReady: async () => true,
    sessionTtlMs: 60 * 60 * 1_000,
  })
}

/** gmail.com keeps the "managed by Google" rule in play; the run id keeps the address unique to this run. */
function person(label: string, changes: Partial<GoogleIdentity> = {}) {
  identity = { email: `${runId}.${label}@gmail.com`, emailVerified: true, name: `Người ${label}`, subject: `${runId}-${label}`, ...changes }
  return identity
}

const cookies = (response: request.Response) => (response.headers['set-cookie'] as unknown as string[] | undefined) ?? []
const sessionCookie = (response: request.Response) => cookies(response).find((value) => value.startsWith(`${SESSION_COOKIE_NAME}=`))?.split(';')[0]

async function start(challenge?: string) {
  const response = await request(app).get('/api/auth/google/start').query(challenge ? { challenge } : {})
  assert.equal(response.status, 303)
  const cookie = cookies(response)[0] ?? ''
  assert.match(cookie, /HttpOnly/)
  return { cookie: cookie.split(';')[0] ?? '', state: new URL(response.headers.location ?? '').searchParams.get('state') ?? '' }
}

async function signIn(challenge?: string) {
  const flow = await start(challenge)
  return request(app).get('/api/auth/google/callback').set('Cookie', flow.cookie).query({ code: 'google-code', state: flow.state })
}

function register(email: string) {
  return request(app).post('/api/auth/register').set('Origin', frontendOrigin).send({ displayName: 'Chủ cũ', email, password })
}

before(async () => {
  const config = loadTestConfig()
  await connectDatabase({ connectTimeoutMs: config.mongodbConnectTimeoutMs, databaseName: config.databaseName, pingTimeoutMs: config.mongodbPingTimeoutMs, uri: config.mongodbUri })
  await ensureDatabaseIndexes()
  app = buildApp(fakeGoogle)
})

after(async () => {
  const users = await User.find({ email: { $regex: `^${runId}` } }).select('_id')
  const owner = { userId: { $in: users.map((user) => user._id) } }
  await Promise.all([Session.deleteMany(owner), AccountToken.deleteMany(owner)])
  await User.deleteMany({ email: { $regex: `^${runId}` } })
  await disconnectDatabase()
})

test('a new person gets a verified account and the same one next time', async () => {
  const { email } = person('moi')
  const first = await signIn()
  assert.equal(first.headers.location, `${frontendOrigin}/`)
  const me = await request(app).get('/api/auth/me').set('Cookie', sessionCookie(first) ?? '')
  assert.equal(me.body.user.email, email)
  assert.equal(me.body.user.displayName, 'Người moi')
  assert.ok(me.body.user.emailVerifiedAt)
  // Google's id decides, even when the address on the Google account changed.
  person('moi', { email: `${runId}.doi@gmail.com` })
  assert.ok(sessionCookie(await signIn()))
  assert.equal(await User.countDocuments({ googleSubject: `${runId}-moi` }), 1)
})

test('an account without a password refuses password login and change, and can create one', async () => {
  const { email } = person('khong-mat-khau')
  const cookie = sessionCookie(await signIn()) ?? ''
  const login = await request(app).post('/api/auth/login').set('Origin', frontendOrigin).send({ email, password })
  assert.equal(login.status, 401)
  const change = await request(app).post('/api/auth/password/change').set('Origin', frontendOrigin).set('Cookie', cookie).send({ currentPassword: 'x', newPassword: password })
  assert.equal(change.status, 400)
  assert.match(change.body.error, /Google/)
})

test('joins an existing account only when its address was confirmed', async () => {
  const { email } = person('co-san')
  assert.equal((await register(email)).status, 201)
  const refused = await signIn()
  assert.equal(refused.headers.location, `${frontendOrigin}/#google-error=link`)
  assert.equal(sessionCookie(refused), undefined)

  await User.updateOne({ email }, { $set: { emailVerifiedAt: new Date() } })
  const joined = await signIn()
  const me = await request(app).get('/api/auth/me').set('Cookie', sessionCookie(joined) ?? '')
  assert.equal(me.body.user.displayName, 'Chủ cũ')
  assert.equal((await request(app).post('/api/auth/login').set('Origin', frontendOrigin).send({ email, password })).status, 200)
  // A different Google account that now shows this address must not take it over.
  person('co-san', { subject: `${runId}-ke-khac` })
  assert.equal((await signIn()).headers.location, `${frontendOrigin}/#google-error=link`)
})

test('refuses unconfirmed Google addresses and addresses Google does not manage', async () => {
  person('chua-xac-minh', { emailVerified: false })
  assert.equal((await signIn()).headers.location, `${frontendOrigin}/#google-error=unverified`)
  const { email } = person('ngoai', { email: `${runId}.ngoai@example.test` })
  await register(email)
  await User.updateOne({ email }, { $set: { emailVerifiedAt: new Date() } })
  assert.equal((await signIn()).headers.location, `${frontendOrigin}/#google-error=link`)
})

test('ignores an answer that this browser did not ask for', async () => {
  person('gia-mao')
  const flow = await start()
  const before = exchanges
  const other = await start()
  const callback = (cookie: string, query: Record<string, string>) => {
    const call = request(app).get('/api/auth/google/callback').query(query)
    return cookie ? call.set('Cookie', cookie) : call
  }
  for (const response of [
    await callback('', { code: 'x', state: flow.state }),
    await callback(other.cookie, { code: 'x', state: flow.state }),
    await callback(flow.cookie, { code: 'x' }),
  ]) assert.equal(response.headers.location, `${frontendOrigin}/#google-error=expired`)
  assert.equal((await callback(flow.cookie, { error: 'access_denied', state: flow.state })).headers.location, `${frontendOrigin}/#google-error=cancelled`)
  // The identity must carry the nonce of this very sign-in.
  assert.equal((await callback(flow.cookie, { code: 'x', state: flow.state })).headers.location, `${frontendOrigin}/#google-error=failed`)
  assert.equal(exchanges, before + 1)
})

test('the phone app swaps a one-time code and its own secret for a session', async () => {
  const { email } = person('dien-thoai')
  const appPost = (path: string, body: object, origin = appOrigin) => request(app).post(`/api/auth/google${path}`).set('Origin', origin).send(body)
  const { challenge, verifier } = (await appPost('/app/start', {})).body as { challenge: string; verifier: string }
  const page = await signIn(challenge)
  assert.equal(page.status, 200)
  assert.equal(sessionCookie(page), undefined)
  const code = /com\.daytrail\.app:\/\/google\?code=([\w-]{43})"/.exec(page.text)?.[1] ?? ''
  assert.ok(code)

  assert.equal((await appPost('/app', { code, verifier: 'x'.repeat(43) })).status, 400)
  assert.equal((await appPost('/app', { code, verifier }, frontendOrigin)).status, 400)
  const session = await appPost('/app', { code, verifier })
  assert.equal(session.status, 200)
  assert.equal(session.body.user.email, email)
  const me = await request(app).get('/api/auth/me').set('Origin', appOrigin).set('Authorization', `Bearer ${session.body.sessionToken}`)
  assert.equal(me.status, 200)
  assert.equal((await appPost('/app', { code, verifier })).status, 400)

  const flow = await start(challenge)
  const cancelled = await request(app).get('/api/auth/google/callback').set('Cookie', flow.cookie).query({ error: 'access_denied', state: flow.state })
  assert.match(cancelled.text, /com\.daytrail\.app:\/\/google\?error=cancelled/)
  assert.equal((await request(app).get('/api/auth/google/start').query({ challenge: '"><script>' })).status, 400)
})

test('is off without a Google client, and asks Google only for the identity', async () => {
  const off = buildApp()
  assert.equal((await request(off).get('/api/auth/google')).body.enabled, false)
  assert.equal((await request(off).get('/api/auth/google/start')).status, 404)
  assert.equal((await request(app).get('/api/auth/google')).body.enabled, true)
  const url = new URL(createGoogleLogin({ clientId: 'id', clientSecret: 'secret', redirectUri: 'http://localhost:4000/api/auth/google/callback' })
    .authorizationUrl({ codeVerifier: 'verifier', nonce: 'nonce', state: 'state' }))
  assert.equal(url.hostname, 'accounts.google.com')
  assert.equal(url.searchParams.get('scope'), 'openid email profile')
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(url.searchParams.get('nonce'), 'nonce')
  assert.doesNotMatch(url.href, /secret/)
})
