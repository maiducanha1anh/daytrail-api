import { createHash, randomBytes } from 'node:crypto'
import type { CookieOptions, Request } from 'express'
import { APP_ORIGINS } from '../middleware/requestSecurity.js'
import type { Types } from 'mongoose'
import { Session } from '../models/Session.js'

export const SESSION_COOKIE_NAME = 'daytrail_session'

export function createSessionToken() {
  return randomBytes(32).toString('base64url')
}

export function hashSessionToken(token: string) {
  return createHash('sha256').update(token).digest('hex')
}

export function isAppRequest(request: Request) {
  return APP_ORIGINS.includes(request.get('origin') ?? '')
}

/** The app sends its token in the Authorization header; browsers send the HttpOnly cookie. */
export function requestSessionToken(request: Request) {
  const bearer = /^Bearer ([\w-]{43})$/.exec(request.get('authorization') ?? '')?.[1]
  if (bearer || isAppRequest(request)) return bearer
  const cookie: unknown = request.cookies?.[SESSION_COOKIE_NAME]
  return typeof cookie === 'string' && cookie ? cookie : undefined
}

export function sessionCookieOptions(secure: boolean, maxAge: number): CookieOptions {
  return {
    httpOnly: true,
    maxAge,
    path: '/',
    sameSite: 'lax',
    secure,
  }
}

export function clearSessionCookieOptions(secure: boolean): CookieOptions {
  return {
    httpOnly: true,
    path: '/',
    sameSite: 'lax',
    secure,
  }
}

export async function createSession(userId: Types.ObjectId, ttlMs: number, credentialVersion = 0) {
  const token = createSessionToken()
  const expiresAt = new Date(Date.now() + ttlMs)
  const session = await Session.create({
    expiresAt,
    credentialVersion,
    tokenHash: hashSessionToken(token),
    userId,
  })
  return { expiresAt, session, token }
}
