import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { CodeChallengeMethod, OAuth2Client } from 'google-auth-library'
import type { Types } from 'mongoose'
import { AccountToken } from '../models/AccountToken.js'
import { User, type UserDocument } from '../models/User.js'

const APP_LOGIN_TTL_MS = 2 * 60 * 1_000

export type GoogleLoginConfig = { clientId: string; clientSecret: string; redirectUri: string }

export type GoogleIdentity = {
  email: string
  emailVerified: boolean
  /** Set when Google itself manages the address: a Google Workspace domain. */
  hostedDomain?: string
  name?: string
  nonce?: string
  subject: string
}

export type GoogleLogin = {
  authorizationUrl: (input: { codeVerifier: string; nonce: string; state: string }) => string
  exchange: (input: { code: string; codeVerifier: string }) => Promise<GoogleIdentity>
}

/** `link`: the address already has a DayTrail account that Google cannot safely be joined to. */
export type GoogleLoginFailure = 'cancelled' | 'expired' | 'failed' | 'link' | 'unverified'

export class GoogleLoginError extends Error {
  override name = 'GoogleLoginError'
  constructor(readonly reason: GoogleLoginFailure) {
    super(`Google login failed (${reason})`)
  }
}

export function sha256url(value: string) {
  return createHash('sha256').update(value).digest('base64url')
}

export function randomToken() {
  return randomBytes(32).toString('base64url')
}

export function sameValue(left: string, right: string) {
  return timingSafeEqual(createHash('sha256').update(left).digest(), createHash('sha256').update(right).digest())
}

export function createGoogleLogin({ clientId, clientSecret, redirectUri }: GoogleLoginConfig): GoogleLogin {
  const createClient = () => new OAuth2Client({ clientId, clientSecret, redirectUri })
  return {
    authorizationUrl({ codeVerifier, nonce, state }) {
      return createClient().generateAuthUrl({
        code_challenge: sha256url(codeVerifier),
        code_challenge_method: CodeChallengeMethod.S256,
        nonce,
        prompt: 'select_account',
        scope: ['openid', 'email', 'profile'],
        state,
      })
    },
    async exchange({ code, codeVerifier }) {
      const client = createClient()
      const { tokens } = await client.getToken({ code, codeVerifier })
      if (!tokens.id_token) throw new GoogleLoginError('failed')
      const payload = (await client.verifyIdToken({ audience: clientId, idToken: tokens.id_token })).getPayload()
      if (!payload?.sub || !payload.email) throw new GoogleLoginError('failed')
      return {
        email: payload.email.trim().toLowerCase(),
        emailVerified: payload.email_verified === true,
        hostedDomain: payload.hd,
        name: payload.name,
        nonce: payload.nonce,
        subject: payload.sub,
      }
    },
  }
}

function isDuplicateKeyError(error: unknown) {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 11000)
}

/** Finds, links or creates the DayTrail account of a Google identity. */
export async function resolveGoogleUser(identity: GoogleIdentity): Promise<UserDocument> {
  const known = await User.findOne({ googleSubject: identity.subject })
  if (known) return known
  if (!identity.emailVerified) throw new GoogleLoginError('unverified')

  const existing = await User.findOne({ email: identity.email })
  if (existing) {
    // Anyone can register an address they do not own, so only an account whose address was
    // confirmed is joined. Google also only vouches for the current owner of addresses it manages.
    const googleManaged = identity.email.endsWith('@gmail.com') || Boolean(identity.hostedDomain)
    if (!existing.emailVerifiedAt || !googleManaged) throw new GoogleLoginError('link')
    const linked = await User.findOneAndUpdate(
      { _id: existing._id, email: identity.email, emailVerifiedAt: { $exists: true }, googleSubject: { $exists: false } },
      { $set: { googleSubject: identity.subject } },
      { returnDocument: 'after' },
    )
    if (!linked) throw new GoogleLoginError('link')
    return linked
  }

  try {
    return await User.create({
      credentialVersion: 0,
      displayName: (identity.name?.trim() || identity.email.split('@')[0] || 'DayTrail').slice(0, 80).trim(),
      email: identity.email,
      emailVerifiedAt: new Date(),
      googleSubject: identity.subject,
    })
  } catch (error: unknown) {
    if (!isDuplicateKeyError(error)) throw error
    // Two sign-ins of the same new person at once: the other one created the account.
    const created = await User.findOne({ googleSubject: identity.subject })
    if (created) return created
    throw new GoogleLoginError('link')
  }
}

/** A short-lived code the phone app exchanges for its session; useless without the app's own verifier. */
export async function createAppLoginCode(user: UserDocument, challenge: string) {
  const code = randomToken()
  await AccountToken.create({
    challenge,
    email: user.email,
    expiresAt: new Date(Date.now() + APP_LOGIN_TTL_MS),
    purpose: 'app_login',
    tokenHash: createHash('sha256').update(code).digest('hex'),
    userId: user._id,
  })
  return code
}

export async function consumeAppLoginCode(code: string, verifier: string): Promise<Types.ObjectId | undefined> {
  const record = await AccountToken.findOneAndDelete({
    challenge: sha256url(verifier),
    expiresAt: { $gt: new Date() },
    purpose: 'app_login',
    tokenHash: createHash('sha256').update(code).digest('hex'),
  })
  return record?.userId
}
