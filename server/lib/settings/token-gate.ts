import { timingSafeEqual } from 'crypto'
import type { RequestHandler } from 'express'

// The desktop app adds this header to every request its window makes. Anything else that
// reaches the loopback port (another program, a browser) doesn't know the token.
export const DESKTOP_TOKEN_HEADER = 'x-pgconsole-desktop-token'

export function desktopTokenGate(token: string): RequestHandler {
  const expected = Buffer.from(token, 'utf8')
  return (req, res, next) => {
    const given = Buffer.from(req.get(DESKTOP_TOKEN_HEADER) ?? '', 'utf8')
    if (given.length === expected.length && timingSafeEqual(given, expected)) return next()
    res.status(403).type('text/plain').send('Forbidden')
  }
}
