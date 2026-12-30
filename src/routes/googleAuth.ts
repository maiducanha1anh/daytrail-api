import express, { type Request, type RequestHandler, type Response } from 'express'
import { consumeAppLoginCode, createAppLoginCode, GoogleLoginError, type GoogleLogin, type GoogleLoginFailure, randomToken, resolveGoogleUser, sameValue, sha256url } from '../auth/google.js'
import { createSession, isAppRequest, SESSION_COOKIE_NAME, sessionCookieOptions } from '../auth/session.js'
import { requireAllowedOrigin, requireJson } from '../middleware/requestSecurity.js'
import { User, type UserDocument } from '../models/User.js'

const FLOW_COOKIE_NAME = 'daytrail_google'
const FLOW_COOKIE_PATH = '/api/auth/google'
const FLOW_TTL_MS = 10 * 60 * 1_000
const APP_CALLBACK_URL = 'com.daytrail.app://google'
const VALUE_PATTERN = /^[\w-]{43}$/

type GoogleAuthRouterOptions = {
  cookieSecure: boolean
  frontendBaseUrl: string
  frontendOrigin: string
  googleLogin?: GoogleLogin
  limiter: RequestHandler
  publicUser: (user: UserDocument) => unknown
  sessionTtlMs: number
}

/** What this browser must bring back from Google. `challenge` is present when the phone app started it. */
type Flow = { challenge?: string; codeVerifier: string; nonce: string; state: string }

function readFlow(request: Request): Flow | undefined {
  const raw: unknown = request.cookies?.[FLOW_COOKIE_NAME]
  if (typeof raw !== 'string') return undefined
  const [state, nonce, codeVerifier, challenge, ...rest] = raw.split('.')
  if (rest.length || ![state, nonce, codeVerifier].every((value) => value && VALUE_PATTERN.test(value))) return undefined
  if (challenge !== undefined && !VALUE_PATTERN.test(challenge)) return undefined
  return { challenge, codeVerifier: codeVerifier as string, nonce: nonce as string, state: state as string }
}

/** Browsers may block an automatic jump into an app, so the page also has a button. Only fixed-pattern values reach it. */
function returnToApp(response: Response, query: string) {
  const url = `${APP_CALLBACK_URL}?${query}`
  response.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'").type('html').send(`<!doctype html>
<html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="refresh" content="0;url=${url}"><title>DayTrail</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;text-align:center;color:#182c24;background:#f7f5ee;font:17px/1.6 system-ui,sans-serif}a{display:inline-block;padding:13px 24px;border-radius:10px;color:#fff;background:#496a42;font-weight:700;text-decoration:none}</style></head>
<body><main><p>Đang quay lại DayTrail…</p><a href="${url}">Mở DayTrail</a></main></body></html>`)
}

export function createGoogleAuthRouter(options: GoogleAuthRouterOptions) {
  const router = express.Router()
  const { googleLogin } = options
  router.use((_request, response, next) => {
    response.set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer')
    next()
  })
  router.get('/', (_request, response) => response.json({ enabled: Boolean(googleLogin) }))
  if (!googleLogin) return router

  const flowCookie = { httpOnly: true, path: FLOW_COOKIE_PATH, sameSite: 'lax', secure: options.cookieSecure } as const
  const fail = (response: Response, flow: Flow | undefined, reason: GoogleLoginFailure) => flow?.challenge
    ? returnToApp(response, `error=${reason}`)
    : response.redirect(303, `${options.frontendBaseUrl}/#google-error=${reason}`)

  router.get('/start', options.limiter, (request, response) => {
    const challenge = request.query.challenge
    if (challenge !== undefined && (typeof challenge !== 'string' || !VALUE_PATTERN.test(challenge))) {
      return void response.status(400).json({ error: 'Yêu cầu đăng nhập không hợp lệ.' })
    }
    const flow = { codeVerifier: randomToken(), nonce: randomToken(), state: randomToken() }
    const value = [flow.state, flow.nonce, flow.codeVerifier, ...(challenge ? [challenge] : [])].join('.')
    response.cookie(FLOW_COOKIE_NAME, value, { ...flowCookie, maxAge: FLOW_TTL_MS })
    response.redirect(303, googleLogin.authorizationUrl(flow))
  })

  router.get('/callback', options.limiter, async (request, response) => {
    const flow = readFlow(request)
    response.clearCookie(FLOW_COOKIE_NAME, flowCookie)
    const { code, error, state } = request.query
    // Without this browser's own cookie the answer may belong to someone else's sign-in.
    if (!flow || typeof state !== 'string' || !sameValue(state, flow.state)) return void fail(response, flow, 'expired')
    if (error !== undefined) return void fail(response, flow, error === 'access_denied' ? 'cancelled' : 'failed')
    if (typeof code !== 'string' || !code) return void fail(response, flow, 'failed')
    try {
      const identity = await googleLogin.exchange({ code, codeVerifier: flow.codeVerifier })
      if (!identity.nonce || !sameValue(identity.nonce, flow.nonce)) throw new GoogleLoginError('failed')
      const user = await resolveGoogleUser(identity)
      if (flow.challenge) return void returnToApp(response, `code=${await createAppLoginCode(user, flow.challenge)}`)
      const { token } = await createSession(user._id, options.sessionTtlMs, user.credentialVersion ?? 0)
      response.cookie(SESSION_COOKIE_NAME, token, sessionCookieOptions(options.cookieSecure, options.sessionTtlMs))
      response.redirect(303, `${options.frontendBaseUrl}/`)
    } catch (caught: unknown) {
      const reason = caught instanceof GoogleLoginError ? caught.reason : 'failed'
      if (reason === 'failed') console.error(`Google login failed (${caught instanceof Error ? caught.name : 'UnknownError'})`)
      fail(response, flow, reason)
    }
  })

  const appRequest = [requireAllowedOrigin(options.frontendOrigin), requireJson, express.json({ limit: '4kb' }), options.limiter]
  // The app keeps the verifier and opens /start with the challenge. Made here because hashing
  // is not available in every phone web view.
  router.post('/app/start', ...appRequest, (_request, response) => {
    const verifier = randomToken()
    response.json({ challenge: sha256url(verifier), verifier })
  })

  router.post('/app', ...appRequest, async (request, response) => {
    const { code, verifier } = (request.body ?? {}) as Record<string, unknown>
    const userId = isAppRequest(request) && typeof code === 'string' && VALUE_PATTERN.test(code) && typeof verifier === 'string' && VALUE_PATTERN.test(verifier)
      ? await consumeAppLoginCode(code, verifier)
      : undefined
    const user = userId ? await User.findById(userId) : undefined
    if (!user) return void response.status(400).json({ code: 'GOOGLE_LOGIN_EXPIRED', error: 'Lượt đăng nhập Google đã hết hạn. Vui lòng thử lại.' })
    const { token } = await createSession(user._id, options.sessionTtlMs, user.credentialVersion ?? 0)
    response.json({ sessionToken: token, user: options.publicUser(user) })
  })
  return router
}
