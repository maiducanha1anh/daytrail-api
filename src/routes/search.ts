import express from 'express'
import { requireAuthentication } from '../middleware/authentication.js'
import { SEARCH_MAX_LENGTH, SEARCH_MIN_LENGTH, searchUser } from '../search/service.js'

export function createSearchRouter() {
  const router = express.Router()
  router.use(requireAuthentication)
  router.get('/', (request, response, next) => {
    void (async () => {
      if (!request.auth?.userId) throw new Error('Authenticated request is missing userId')
      const query = typeof request.query.q === 'string' ? request.query.q.trim() : ''
      if (query.length < SEARCH_MIN_LENGTH || query.length > SEARCH_MAX_LENGTH) {
        response.status(400).json({ error: `Từ cần tìm phải từ ${SEARCH_MIN_LENGTH} đến ${SEARCH_MAX_LENGTH} ký tự.` })
        return
      }
      response.json(await searchUser(request.auth.userId, query))
    })().catch(next)
  })
  return router
}
