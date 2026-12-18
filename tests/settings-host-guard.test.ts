import http from 'http'
import type { AddressInfo } from 'net'
import express from 'express'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { isLoopbackHost, loopbackHostGuard } from '../server/lib/settings/host-guard'

describe('isLoopbackHost', () => {
  it.each(['localhost', 'localhost:5173', '127.0.0.1', '127.0.0.1:9876', '[::1]', '[::1]:9876', 'LOCALHOST:9876'])(
    'accepts %s',
    (host) => {
      expect(isLoopbackHost(host)).toBe(true)
    }
  )

  it.each([
    ['a foreign domain', 'evil.example:9876'],
    ['a domain that starts with a loopback address', '127.0.0.1.evil.example'],
    ['a domain that starts with localhost', 'localhost.evil.example'],
    ['a LAN address', '192.168.1.10:9876'],
    ['the unspecified address', '0.0.0.0:9876'],
    ['a value with userinfo', 'evil.example@localhost'],
    ['an empty value', ''],
    ['a missing header', undefined],
  ])('rejects %s', (_label, host) => {
    expect(isLoopbackHost(host)).toBe(false)
  })
})

describe('loopbackHostGuard over HTTP', () => {
  let server: http.Server
  let port: number

  beforeAll(async () => {
    const app = express()
    app.use(loopbackHostGuard)
    app.get('/ping', (_req, res) => { res.send('pong') })
    server = app.listen(0, '127.0.0.1')
    await new Promise((resolve) => server.once('listening', resolve))
    port = (server.address() as AddressInfo).port
  })

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve))
  })

  function get(host: string): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/ping', headers: { Host: host } }, (res) => {
        let body = ''
        res.on('data', (chunk) => { body += chunk })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
      })
      req.on('error', reject)
      req.end()
    })
  }

  it('lets requests addressed to localhost through, on any port', async () => {
    expect(await get(`localhost:${port}`)).toEqual({ status: 200, body: 'pong' })
    expect(await get('localhost:5173')).toEqual({ status: 200, body: 'pong' })
  })

  it('returns 403 for a request whose Host is a foreign domain (DNS rebinding)', async () => {
    const res = await get(`evil.example:${port}`)

    expect(res.status).toBe(403)
    expect(res.body).not.toBe('pong')
  })
})
