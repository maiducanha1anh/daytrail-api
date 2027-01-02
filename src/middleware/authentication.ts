import type { NextFunction, Request, Response } from 'express'
import type { Types } from 'mongoose'
import { hashSessionToken, requestSessionToken } from '../auth/session.js'
import { Session } from '../models/Session.js'
import { User } from '../models/User.js'

type AuthSession = {
  _id: Types.ObjectId
  credentialVersion?: number
  userId: Types.ObjectId
  users: { credentialVersion?: number }[]
}

const UNAUTHORIZED_MESSAGE = 'Bạn chưa đăng nhập hoặc phiên đã hết hạn.'

export async function requireAuthentication(request: Request, response: Response, next: NextFunction) {
  try {
    const token = requestSessionToken(request)
    if (!token) {
      response.status(401).json({ error: UNAUTHORIZED_MESSAGE })
      return
    }
    const tokenHash = hashSessionToken(token)
    // One question to the database instead of two: every request and every picture passes here.
    const [session] = await Session.aggregate<AuthSession>([
      { $match: { expiresAt: { $gt: new Date() }, tokenHash } },
      { $limit: 1 },
      { $lookup: { as: 'users', foreignField: '_id', from: User.collection.name, localField: 'userId', pipeline: [{ $project: { credentialVersion: 1 } }] } },
      { $project: { credentialVersion: 1, userId: 1, users: 1 } },
    ])
    if (!session) {
      await Session.deleteOne({ tokenHash })
      response.status(401).json({ error: UNAUTHORIZED_MESSAGE })
      return
    }
    const [user] = session.users
    if (!user || (user.credentialVersion ?? 0) !== (session.credentialVersion ?? 0)) {
      await Session.deleteOne({ _id: session._id })
      response.status(401).json({ error: UNAUTHORIZED_MESSAGE })
      return
    }
    request.auth = { sessionId: session._id.toString(), userId: session.userId.toString() }
    next()
  } catch (error: unknown) {
    next(error)
  }
}
