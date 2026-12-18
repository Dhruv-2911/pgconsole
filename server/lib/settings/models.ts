import { isInvalidKeyResponse, type Vendor } from '../../ai/vendors'

export interface ModelInfo {
  id: string
  display_name: string
}

export interface ModelSource {
  vendor: Vendor
  apiKey?: string
  baseUrl?: string  // OpenAI-compatible only
}

type BuiltInVendor = Exclude<Vendor, 'openai-compatible'>

export interface ListModelsOptions {
  roots?: Record<BuiltInVendor, string>  // tests point these at a local fake server
  timeoutMs?: number
  maxBytes?: number
}

// Checked against each vendor's API reference and the AI SDK's own requests (2026-12-18).
const VENDOR_API_ROOTS: Record<BuiltInVendor, string> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com/v1',
  google: 'https://generativelanguage.googleapis.com/v1beta',
}

const TIMEOUT_MS = 10_000
const MAX_BYTES = 5 * 1024 * 1024
const MAX_PAGES = 10

// OpenAI's list has no capability field, so its known non-text families are hidden by
// name. Anything else is shown, so a new chat model is never hidden.
const OPENAI_NON_TEXT = /embedding|tts|whisper|transcribe|dall-e|gpt-image|moderation|realtime|audio|^babbage-002$|^davinci-002$/

type FailureKind = 'rejected' | 'no_list' | 'unreachable' | 'timeout' | 'too_large' | 'redirect' | 'http'

export class ModelsError extends Error {
  constructor(
    readonly kind: FailureKind,
    readonly host: string,
    readonly status?: number,
    readonly detail?: string,
  ) {
    super(`${kind}${status ? ` ${status}` : ''} from ${host}${detail ? `: ${detail}` : ''}`)
    this.name = 'ModelsError'
  }
}

// The vendor's model list, for the settings dialog's suggestions. Throws ModelsError.
export async function listModels(source: ModelSource, options: ListModelsOptions = {}): Promise<ModelInfo[]> {
  const roots = options.roots ?? VENDOR_API_ROOTS
  const fetcher = new Fetcher(options.timeoutMs ?? TIMEOUT_MS, options.maxBytes ?? MAX_BYTES)
  const key = source.apiKey || undefined
  switch (source.vendor) {
    case 'openai':
      return listOpenAI(fetcher, roots.openai, key)
    case 'anthropic':
      return listAnthropic(fetcher, roots.anthropic, key)
    case 'google':
      return listGoogle(fetcher, roots.google, key)
    case 'openai-compatible':
      if (!source.baseUrl) throw new Error('base_url is required for openai-compatible providers')
      return listCompatible(fetcher, source.baseUrl, key)
  }
}

// A plain message for the settings dialog. Never contains the key.
export function describeModelsError(err: unknown, source: ModelSource): string {
  const message = err instanceof ModelsError ? describe(err, source) : err instanceof Error ? err.message : String(err)
  const key = source.apiKey
  return key && key.length >= 4 ? message.split(key).join('***') : message
}

function describe(err: ModelsError, source: ModelSource): string {
  switch (err.kind) {
    case 'rejected':
      return source.vendor === 'openai-compatible' && !source.apiKey
        ? `This endpoint needs an API key (HTTP ${err.status}).`
        : `The API key was rejected (HTTP ${err.status}). Check the key.`
    case 'no_list':
      return 'This endpoint has no model list. Type the model name.'
    case 'unreachable':
      return `Can't reach ${err.host}. Check the address and your network connection.`
    case 'timeout':
      return `Timed out waiting for ${err.host}.`
    case 'too_large':
      return 'The model list was too large to load.'
    case 'redirect':
      return `${err.host} redirected the request (HTTP ${err.status}). Redirects aren't followed, so check the address.`
    case 'http':
      return `${err.host} answered HTTP ${err.status}${err.detail ? `: ${err.detail}` : ''}`
  }
}

async function listOpenAI(fetcher: Fetcher, root: string, key: string | undefined): Promise<ModelInfo[]> {
  const body = await fetcher.json(`${root}/models`, bearer(key), false)
  return dataArray(body, false)
    .filter((m) => !OPENAI_NON_TEXT.test(m.id))
    .sort((a, b) => (Number(b.created) || 0) - (Number(a.created) || 0))
    .map((m) => ({ id: m.id, display_name: m.id }))
}

async function listAnthropic(fetcher: Fetcher, root: string, key: string | undefined): Promise<ModelInfo[]> {
  const headers = { 'x-api-key': key ?? '', 'anthropic-version': '2023-06-01' }
  const models: ModelInfo[] = []
  let after: string | undefined
  for (let page = 0; page < MAX_PAGES; page++) {
    const query = new URLSearchParams({ limit: '1000', ...(after ? { after_id: after } : {}) })
    const body = await fetcher.json(`${root}/models?${query}`, headers, false) as { has_more?: unknown; last_id?: unknown }
    for (const m of dataArray(body, false)) {
      models.push({ id: m.id, display_name: typeof m.display_name === 'string' ? m.display_name : m.id })
    }
    if (body.has_more !== true || typeof body.last_id !== 'string') break
    after = body.last_id
  }
  return models
}

async function listGoogle(fetcher: Fetcher, root: string, key: string | undefined): Promise<ModelInfo[]> {
  const headers = { 'x-goog-api-key': key ?? '' }
  const models: ModelInfo[] = []
  let token: string | undefined
  for (let page = 0; page < MAX_PAGES; page++) {
    const query = new URLSearchParams({ pageSize: '1000', ...(token ? { pageToken: token } : {}) })
    const body = await fetcher.json(`${root}/models?${query}`, headers, false) as { models?: unknown; nextPageToken?: unknown }
    for (const m of Array.isArray(body.models) ? body.models : []) {
      if (typeof m?.name !== 'string' || !m.supportedGenerationMethods?.includes?.('generateContent')) continue
      const id = m.name.replace(/^models\//, '')
      models.push({ id, display_name: typeof m.displayName === 'string' ? m.displayName : id })
    }
    if (typeof body.nextPageToken !== 'string' || !body.nextPageToken) break
    token = body.nextPageToken
  }
  return models
}

async function listCompatible(fetcher: Fetcher, baseUrl: string, key: string | undefined): Promise<ModelInfo[]> {
  const body = await fetcher.json(`${baseUrl.replace(/\/+$/, '')}/models`, bearer(key), true)
  return dataArray(body, true).map((m) => ({ id: m.id, display_name: m.id }))
}

function bearer(key: string | undefined): Record<string, string> {
  return key ? { Authorization: `Bearer ${key}` } : {}
}

// The OpenAI-style `data` array, keeping entries with a string id. For an OpenAI-compatible
// endpoint a missing array means it has no model list.
function dataArray(body: unknown, compatible: boolean): Array<{ id: string; [field: string]: unknown }> {
  const data = (body as { data?: unknown } | null)?.data
  if (!Array.isArray(data)) {
    if (compatible) throw new ModelsError('no_list', '')
    return []
  }
  return data.filter((m) => typeof m?.id === 'string')
}

// GET requests that share one deadline, never follow redirects, and cap the reply size.
class Fetcher {
  private readonly signal: AbortSignal

  constructor(timeoutMs: number, private readonly maxBytes: number) {
    this.signal = AbortSignal.timeout(timeoutMs)
  }

  async json(url: string, headers: Record<string, string>, compatible: boolean): Promise<unknown> {
    const host = new URL(url).host
    let res: Response
    try {
      res = await fetch(url, { headers: { Accept: 'application/json', ...headers }, redirect: 'manual', signal: this.signal })
    } catch (err) {
      throw this.networkError(err, host)
    }
    if (res.status >= 300 && res.status < 400) throw new ModelsError('redirect', host, res.status)
    const text = await this.read(res, host)
    if (res.status === 401 || res.status === 403 || (res.status === 400 && isInvalidKeyResponse(text))) {
      throw new ModelsError('rejected', host, res.status)
    }
    if (!res.ok) {
      if (compatible && res.status === 404) throw new ModelsError('no_list', host, 404)
      throw new ModelsError('http', host, res.status, shortMessage(text))
    }
    try {
      return JSON.parse(text)
    } catch {
      if (compatible) throw new ModelsError('no_list', host)
      throw new ModelsError('http', host, res.status, 'the reply was not JSON')
    }
  }

  private async read(res: Response, host: string): Promise<string> {
    if (Number(res.headers.get('content-length')) > this.maxBytes) {
      await res.body?.cancel()
      throw new ModelsError('too_large', host)
    }
    const reader = res.body?.getReader()
    if (!reader) return ''
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > this.maxBytes) {
          await reader.cancel()
          throw new ModelsError('too_large', host)
        }
        chunks.push(value)
      }
    } catch (err) {
      throw err instanceof ModelsError ? err : this.networkError(err, host)
    }
    return Buffer.concat(chunks).toString('utf8')
  }

  private networkError(err: unknown, host: string): ModelsError {
    const name = (err as { name?: string })?.name
    return new ModelsError(name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'unreachable', host)
  }
}

// The vendor's own error text, if any: OpenAI, Anthropic and Google use error.message,
// NVIDIA NIM uses detail.
function shortMessage(text: string): string | undefined {
  let body: { error?: { message?: unknown } | unknown; detail?: unknown; message?: unknown }
  try {
    body = JSON.parse(text)
  } catch {
    return undefined
  }
  const error = body?.error as { message?: unknown } | undefined
  const message = [error?.message, body?.error, body?.detail, body?.message].find((m) => typeof m === 'string') as string | undefined
  return message?.slice(0, 200)
}
