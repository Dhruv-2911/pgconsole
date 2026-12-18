import http from 'http'
import net from 'net'
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { testModel, describeAIError, type ModelTarget } from '../server/ai/vendors'

const KEY = 'nvapi-test-fake-key-12345'

let server: http.Server
let base: string
let requests: Array<{ path: string; authorization?: string; body: { model?: string } }>
let reply: (res: http.ServerResponse) => void

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => {
      requests.push({ path: req.url ?? '', authorization: req.headers.authorization, body: JSON.parse(raw || '{}') })
      reply(res)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/v1`
})

afterAll(async () => {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
})

beforeEach(() => {
  requests = []
})

function json(res: http.ServerResponse, body: unknown, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
}

const completion = {
  id: 'chatcmpl-1',
  object: 'chat.completion',
  created: 1,
  model: 'qwen/qwen4-35b-a3b',
  choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
}

const target = (overrides: Partial<ModelTarget> = {}): ModelTarget => ({
  vendor: 'openai-compatible',
  apiKey: KEY,
  model: 'qwen/qwen4-35b-a3b',
  baseUrl: base,
  ...overrides,
})

async function failure(t: ModelTarget, timeoutMs?: number): Promise<string> {
  try {
    await testModel(t, timeoutMs)
  } catch (err) {
    return describeAIError(err, t)
  }
  throw new Error('expected testModel to fail')
}

describe('testModel', () => {
  it('sends one small chat request with the key and model, and reports the latency', async () => {
    reply = (res) => json(res, completion)

    const result = await testModel(target())

    expect(result.latencyMs).toBeGreaterThanOrEqual(0)
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({ path: '/v1/chat/completions', authorization: `Bearer ${KEY}`, body: { model: 'qwen/qwen4-35b-a3b' } })
  })

  it('succeeds even when a reasoning model returns no text', async () => {
    reply = (res) => json(res, { ...completion, choices: [{ index: 0, message: { role: 'assistant', content: null }, finish_reason: 'length' }] })

    await expect(testModel(target())).resolves.toMatchObject({ latencyMs: expect.any(Number) })
  })
})

describe('describeAIError', () => {
  it('says the key was rejected on 403, after exactly one request', async () => {
    reply = (res) => json(res, { status: 403, title: 'Forbidden', detail: 'Authorization failed' }, 403)

    expect(await failure(target())).toBe('The API key was rejected (HTTP 403). Check the key.')
    expect(requests).toHaveLength(1)
  })

  it('says the key was rejected on a 400 whose reason is API_KEY_INVALID (Google)', async () => {
    reply = (res) => json(res, { error: { code: 400, message: 'API key not valid.', status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] } }, 400)

    expect(await failure(target())).toBe('The API key was rejected (HTTP 400). Check the key.')
  })

  it('says a keyless endpoint needs a key on 401', async () => {
    reply = (res) => json(res, { error: { message: 'Unauthorized' } }, 401)

    expect(await failure(target({ apiKey: undefined }))).toBe('This endpoint needs an API key (HTTP 401).')
  })

  it('names the model on 404', async () => {
    reply = (res) => json(res, { error: { message: 'model not found' } }, 404)

    expect(await failure(target({ model: 'no/such-model' }))).toBe(
      'Model "no/such-model" wasn\'t found, or the endpoint address is wrong (HTTP 404).'
    )
  })

  it('says the provider is rate limiting on 429, without retrying', async () => {
    reply = (res) => json(res, { error: { message: 'Too many requests' } }, 429)

    expect(await failure(target())).toBe('The provider is rate limiting requests (HTTP 429). Try again shortly.')
    expect(requests).toHaveLength(1)  // the AI SDK retries 429 by default
  })

  it('never includes the key, even when the provider echoes it', async () => {
    reply = (res) => json(res, { error: { message: `bad key ${KEY}` } }, 500)

    const message = await failure(target())

    expect(message).toMatch(/^The provider answered HTTP 500/)
    expect(message).not.toContain(KEY)
  })

  it("says it can't reach a host that refuses the connection", async () => {
    const s = net.createServer()
    await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve))
    const { port } = s.address() as net.AddressInfo
    await new Promise((resolve) => s.close(resolve))

    expect(await failure(target({ baseUrl: `http://127.0.0.1:${port}/v1` }))).toBe(
      `Can't reach 127.0.0.1:${port}. Check the address and your network connection.`
    )
  })

  it('says it timed out when the provider is too slow', async () => {
    reply = (res) => setTimeout(() => json(res, completion), 1000)

    expect(await failure(target(), 100)).toBe('Timed out waiting for the provider.')
  })
})
