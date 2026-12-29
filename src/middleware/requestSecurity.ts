import type { NextFunction, Request, Response } from 'express'

// Fixed origin of the installed Android app. It authenticates with a Bearer token, never with cookies.
export const APP_ORIGIN = 'https://localhost'

export function requireJson(request: Request, response: Response, next: NextFunction) {
  if (!request.is('application/json')) {
    response.status(415).json({ error: 'Content-Type phải là application/json.' })
    return
  }
  next()
}

export function requireAllowedOrigin(frontendOrigin: string) {
  return (request: Request, response: Response, next: NextFunction) => {
    const origin = request.get('origin')
    const fetchSite = request.get('sec-fetch-site')
    if ((origin && origin !== frontendOrigin && origin !== APP_ORIGIN) || (!origin && fetchSite === 'cross-site')) {
      response.status(403).json({ error: 'Origin không được phép.' })
      return
    }
    next()
  }
}
