import type { Request, Response, NextFunction } from 'express'

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]'])

// True when a Host header names this machine. The port is ignored, because the Vite dev
// proxy forwards Host: localhost:5173.
export function isLoopbackHost(hostHeader: string | undefined): boolean {
  // Browsers never send userinfo, paths or queries in Host; reject anything that has them
  if (!hostHeader || /[@/\\?#\s]/.test(hostHeader)) return false
  try {
    return LOOPBACK_HOSTNAMES.has(new URL(`http://${hostHeader}`).hostname)
  } catch {
    return false
  }
}

// Settings mode has no login. A web page can still reach a loopback server through DNS
// rebinding, but the attacker's domain then shows up in the Host header, so reject those.
export function loopbackHostGuard(req: Request, res: Response, next: NextFunction): void {
  if (isLoopbackHost(req.headers.host)) {
    next()
    return
  }
  res.status(403).type('text/plain').send('Forbidden: in settings mode pgconsole only accepts requests addressed to localhost')
}
