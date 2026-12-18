import http from 'http'
import net from 'net'
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { listModels, describeModelsError, type ModelSource } from '../server/lib/settings/models'

const KEY = 'sk-test-fake-key-12345'

interface Seen {
  path: string
  headers: http.IncomingHttpHeaders
}

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void

let server: http.Server
let base: string
let seen: Seen[]
let handler: Handler

beforeAll(async () => {
  server = http.createServer((req, res) => {
    seen.push({ path: req.url ?? '', headers: req.headers })
    handler(req, res)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`
})

afterAll(async () => {
  server.closeAllConnections()  // fetch keeps connections alive, which would hold close() open
  await new Promise((resolve) => server.close(resolve))
})

beforeEach(() => {
  seen = []
  handler = (_req, res) => res.writeHead(500).end()
})

function json(res: http.ServerResponse, body: unknown, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
}

const roots = () => ({ openai: `${base}/v1`, anthropic: `${base}/v1`, google: `${base}/v1beta` })

async function failure(source: ModelSource, options = {}): Promise<string> {
  try {
    await listModels(source, { roots: roots(), ...options })
  } catch (err) {
    return describeModelsError(err, source)
  }
  throw new Error('expected listModels to fail')
}

async function unusedPort(): Promise<number> {
  const s = net.createServer()
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve))
  const { port } = s.address() as net.AddressInfo
  await new Promise((resolve) => s.close(resolve))
  return port
}

describe('OpenAI', () => {
  it('sends the key as a Bearer token, hides non-text models and lists the newest first', async () => {
    handler = (_req, res) => json(res, {
      object: 'list',
      data: [
        { id: 'gpt-4.1-mini', created: 100 },
        { id: 'gpt-4o', created: 300 },
        { id: 'o3', created: 500 },
        ...['text-embedding-3-small', 'whisper-1', 'tts-1-hd', 'gpt-4o-mini-tts', 'gpt-4o-transcribe', 'dall-e-3', 'gpt-image-1',
          'omni-moderation-latest', 'gpt-4o-realtime-preview', 'gpt-4o-audio-preview', 'babbage-002', 'davinci-002']
          .map((id) => ({ id, created: 400 })),
      ],
    })

    const models = await listModels({ vendor: 'openai', apiKey: KEY }, { roots: roots() })

    expect(models.map((m) => m.id)).toEqual(['o3', 'gpt-4o', 'gpt-4.1-mini'])
    expect(seen[0].path).toBe('/v1/models')
    expect(seen[0].headers.authorization).toBe(`Bearer ${KEY}`)
  })

  it('reports a 404 as an HTTP error, not as a missing model list', async () => {
    handler = (_req, res) => json(res, { error: { message: 'Not found' } }, 404)

    expect(await failure({ vendor: 'openai', apiKey: KEY })).toBe(`127.0.0.1:${new URL(base).port} answered HTTP 404: Not found`)
  })
})

describe('Anthropic', () => {
  it('sends x-api-key and anthropic-version, and follows has_more pages in order', async () => {
    handler = (req, res) => {
      const after = new URL(req.url ?? '', base).searchParams.get('after_id')
      if (!after) {
        json(res, { data: [{ id: 'claude-b', display_name: 'Claude B' }], has_more: true, last_id: 'claude-b' })
      } else {
        json(res, { data: [{ id: 'claude-a', display_name: 'Claude A' }], has_more: false, last_id: 'claude-a' })
      }
    }

    const models = await listModels({ vendor: 'anthropic', apiKey: KEY }, { roots: roots() })

    expect(models).toEqual([
      { id: 'claude-b', display_name: 'Claude B' },
      { id: 'claude-a', display_name: 'Claude A' },
    ])
    expect(seen.map((s) => s.path)).toEqual(['/v1/models?limit=1000', '/v1/models?limit=1000&after_id=claude-b'])
    expect(seen[0].headers['x-api-key']).toBe(KEY)
    expect(seen[0].headers['anthropic-version']).toBe('2023-06-01')
    expect(seen[0].headers.authorization).toBeUndefined()
  })

  it('stops after 10 pages', async () => {
    let page = 0
    handler = (_req, res) => {
      page++
      json(res, { data: [{ id: `m${page}`, display_name: `M${page}` }], has_more: true, last_id: `m${page}` })
    }

    const models = await listModels({ vendor: 'anthropic', apiKey: KEY }, { roots: roots() })

    expect(models).toHaveLength(10)
    expect(seen).toHaveLength(10)
  })
})

describe('Google Gemini', () => {
  it('sends x-goog-api-key, follows nextPageToken and keeps only text-generation models', async () => {
    handler = (req, res) => {
      const token = new URL(req.url ?? '', base).searchParams.get('pageToken')
      if (!token) {
        json(res, {
          models: [
            { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportedGenerationMethods: ['generateContent', 'countTokens'] },
            { name: 'models/text-embedding-004', displayName: 'Text Embedding 004', supportedGenerationMethods: ['embedContent'] },
          ],
          nextPageToken: 'page-2',
        })
      } else {
        json(res, { models: [{ name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', supportedGenerationMethods: ['generateContent'] }] })
      }
    }

    const models = await listModels({ vendor: 'google', apiKey: KEY }, { roots: roots() })

    expect(models).toEqual([
      { id: 'gemini-2.5-pro', display_name: 'Gemini 2.5 Pro' },
      { id: 'gemini-2.5-flash', display_name: 'Gemini 2.5 Flash' },
    ])
    expect(seen.map((s) => s.path)).toEqual(['/v1beta/models?pageSize=1000', '/v1beta/models?pageSize=1000&pageToken=page-2'])
    expect(seen[0].headers['x-goog-api-key']).toBe(KEY)
    expect(seen.some((s) => s.path.includes(KEY))).toBe(false)
  })
})

describe('OpenAI-compatible', () => {
  it('fetches <base_url>/models with no Authorization header when there is no key', async () => {
    handler = (_req, res) => json(res, { object: 'list', data: [{ id: 'llama3.2:3b' }, { id: 'qwen2.5-coder' }] })

    const models = await listModels({ vendor: 'openai-compatible', baseUrl: `${base}/v1/` })

    expect(models).toEqual([
      { id: 'llama3.2:3b', display_name: 'llama3.2:3b' },
      { id: 'qwen2.5-coder', display_name: 'qwen2.5-coder' },
    ])
    expect(seen[0].path).toBe('/v1/models')
    expect(seen[0].headers.authorization).toBeUndefined()
  })

  it('sends the key as a Bearer token when there is one', async () => {
    handler = (_req, res) => json(res, { data: [{ id: 'meta/llama-3.3-70b-instruct' }] })

    await listModels({ vendor: 'openai-compatible', baseUrl: `${base}/v1`, apiKey: KEY })

    expect(seen[0].headers.authorization).toBe(`Bearer ${KEY}`)
  })

  it.each([
    ['a 404', (res: http.ServerResponse) => res.writeHead(404).end('Not Found')],
    ['an HTML page', (res: http.ServerResponse) => res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>hi</html>')],
    ['JSON without a data array', (res: http.ServerResponse) => json(res, { models: 'n/a' })],
  ])('treats %s as "no model list", so the user types the model', async (_label, reply) => {
    handler = (_req, res) => reply(res)

    expect(await failure({ vendor: 'openai-compatible', baseUrl: `${base}/v1` })).toBe(
      'This endpoint has no model list. Type the model name.'
    )
  })
})

describe('errors', () => {
  it('says the key was rejected on 401 or 403, without the key, even when the vendor echoes it', async () => {
    handler = (_req, res) => json(res, { error: { message: `Incorrect API key provided: ${KEY}` } }, 401)
    const rejected = await failure({ vendor: 'openai', apiKey: KEY })

    handler = (_req, res) => json(res, { status: 403, title: 'Forbidden', detail: 'Authorization failed' }, 403)
    const forbidden = await failure({ vendor: 'openai-compatible', baseUrl: `${base}/v1`, apiKey: KEY })

    expect(rejected).toBe('The API key was rejected (HTTP 401). Check the key.')
    expect(forbidden).toBe('The API key was rejected (HTTP 403). Check the key.')
  })

  it("says the key was rejected when Google answers 400 with reason API_KEY_INVALID", async () => {
    handler = (_req, res) => json(res, {
      error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] },
    }, 400)

    expect(await failure({ vendor: 'google', apiKey: KEY })).toBe('The API key was rejected (HTTP 400). Check the key.')
  })

  it('says an OpenAI-compatible endpoint needs a key when none was given', async () => {
    handler = (_req, res) => json(res, { detail: 'Unauthorized' }, 401)

    expect(await failure({ vendor: 'openai-compatible', baseUrl: `${base}/v1` })).toBe(
      'This endpoint needs an API key (HTTP 401).'
    )
  })

  it("says it can't reach a host that refuses the connection", async () => {
    const port = await unusedPort()

    expect(await failure({ vendor: 'openai-compatible', baseUrl: `http://127.0.0.1:${port}/v1` })).toBe(
      `Can't reach 127.0.0.1:${port}. Check the address and your network connection.`
    )
  })

  it('does not follow a redirect', async () => {
    handler = (req, res) => {
      if (req.url === '/v1/models') res.writeHead(302, { Location: '/elsewhere/models' }).end()
      else json(res, { data: [{ id: 'should-not-be-fetched' }] })
    }

    const message = await failure({ vendor: 'openai-compatible', baseUrl: `${base}/v1`, apiKey: KEY })

    expect(message).toMatch(/redirect/i)
    expect(seen.map((s) => s.path)).toEqual(['/v1/models'])
  })

  it('times out a slow reply', async () => {
    handler = (_req, res) => setTimeout(() => json(res, { data: [] }), 1000)

    expect(await failure({ vendor: 'openai', apiKey: KEY }, { timeoutMs: 100 })).toBe(
      `Timed out waiting for 127.0.0.1:${new URL(base).port}.`
    )
  })

  it('refuses a reply that is too large', async () => {
    handler = (_req, res) => json(res, { data: Array.from({ length: 200 }, (_, i) => ({ id: `model-${i}` })) })

    expect(await failure({ vendor: 'openai', apiKey: KEY }, { maxBytes: 1000 })).toBe('The model list was too large to load.')
  })
})
