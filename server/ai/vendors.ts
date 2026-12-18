import { APICallError, generateText, type ModelMessage, type LanguageModel } from 'ai'
import { createOpenAI } from '@ai-sdk/openai'
import { createAnthropic } from '@ai-sdk/anthropic'
import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'

export type Vendor = 'openai' | 'anthropic' | 'google' | 'openai-compatible'

const MAX_HISTORY_MESSAGES = 10  // Cap conversation tail to bound session blob size
const MAX_SESSION_ID_BYTES = 256 * 1024  // Skip decoding session blobs larger than this — fall back to a fresh history
const MAX_OUTPUT_TOKENS = 4096

export interface GenerateResult {
  sql: string
  sessionId: string
}

// Build a Vercel AI SDK language model for the given vendor. All vendors share the
// stateless messages interface; openai-compatible covers any OpenAI-wire provider
// (Groq, OpenRouter, Ollama, vLLM, LiteLLM, ...) via base_url.
function buildModel(
  vendor: Vendor,
  apiKey: string | undefined,  // optional for keyless openai-compatible providers (Ollama, vLLM)
  model: string,
  baseUrl?: string
): LanguageModel {
  switch (vendor) {
    case 'openai':
      return createOpenAI({ apiKey })(model)
    case 'anthropic':
      return createAnthropic({ apiKey })(model)
    case 'google':
      return createGoogleGenerativeAI({ apiKey })(model)
    case 'openai-compatible':
      if (!baseUrl) {
        throw new Error('base_url is required for openai-compatible providers')
      }
      // Use base_url as the provider name so error messages distinguish providers
      return createOpenAICompatible({ name: baseUrl, baseURL: baseUrl, apiKey })(model)
    default:
      throw new Error(`Unknown vendor: ${vendor}`)
  }
}

// Only system/user/assistant string messages are produced here; drop anything else
// in a decoded session so a corrupted or stale session ID yields a clean message
// array rather than malformed input to the SDK.
function isValidMessage(m: unknown): m is ModelMessage {
  if (!m || typeof m !== 'object') return false
  const { role, content } = m as { role?: unknown; content?: unknown }
  return (role === 'system' || role === 'user' || role === 'assistant') && typeof content === 'string'
}

// Keep at most one system message and cap the conversation tail, bounding the blob
// size on both decode (untrusted input) and encode (outgoing).
function trimHistory(messages: ModelMessage[]): ModelMessage[] {
  const system = messages.filter((m) => m.role === 'system').slice(0, 1)
  const rest = messages.filter((m) => m.role !== 'system')
  return [...system, ...rest.slice(-MAX_HISTORY_MESSAGES)]
}

// The conversation lives in the session ID as base64-encoded JSON, so the server
// stays stateless and the client round-trips context across turns.
function decodeHistory(sessionId: string, systemPrompt: string | null): ModelMessage[] {
  if (sessionId && Buffer.byteLength(sessionId, 'utf8') <= MAX_SESSION_ID_BYTES) {
    try {
      const decoded = JSON.parse(Buffer.from(sessionId, 'base64').toString('utf-8'))
      if (Array.isArray(decoded?.messages)) {
        const valid = decoded.messages.filter(isValidMessage)
        if (valid.length > 0) return trimHistory(valid)
      }
    } catch {
      // Invalid session ID — silently start fresh
    }
  }
  return systemPrompt ? [{ role: 'system', content: systemPrompt }] : []
}

function encodeHistory(messages: ModelMessage[]): string {
  const encoded = Buffer.from(JSON.stringify({ messages: trimHistory(messages) })).toString('base64')
  // Don't emit a blob the decode guard would reject; fall back to a fresh session instead.
  return Buffer.byteLength(encoded, 'utf8') <= MAX_SESSION_ID_BYTES ? encoded : ''
}

export async function generateWithVendor(
  vendor: Vendor,
  apiKey: string | undefined,
  model: string,
  systemPrompt: string | null,  // null on subsequent messages (system already in history)
  userPrompt: string,
  sessionId: string,            // empty on first message
  baseUrl?: string
): Promise<GenerateResult> {
  const languageModel = buildModel(vendor, apiKey, model, baseUrl)

  const messages = decodeHistory(sessionId, systemPrompt)
  messages.push({ role: 'user', content: userPrompt })

  const { text } = await generateText({
    model: languageModel,
    messages,
    temperature: 0,
    maxOutputTokens: MAX_OUTPUT_TOKENS,
  })

  messages.push({ role: 'assistant', content: text })
  return { sql: text, sessionId: encodeHistory(messages) }
}

export interface ModelTarget {
  vendor: Vendor
  apiKey?: string
  model: string
  baseUrl?: string
}

const TEST_TIMEOUT_MS = 20_000

// One tiny request through the same path the AI features use, to check that the key,
// model and endpoint work together. Success means the request succeeded; the text isn't
// checked, since a reasoning model may return none within 16 tokens.
export async function testModel(target: ModelTarget, timeoutMs = TEST_TIMEOUT_MS): Promise<{ latencyMs: number }> {
  const started = Date.now()
  await generateText({
    model: buildModel(target.vendor, target.apiKey || undefined, target.model, target.baseUrl),
    prompt: 'Reply with OK',
    maxOutputTokens: 16,
    maxRetries: 0,
    abortSignal: AbortSignal.timeout(timeoutMs),
  })
  return { latencyMs: Date.now() - started }
}

// A plain message for the settings dialog. Never contains the key.
export function describeAIError(err: unknown, target: ModelTarget): string {
  const key = target.apiKey
  const message = describeAIFailure(err, target)
  return key && key.length >= 4 ? message.split(key).join('***') : message
}

function describeAIFailure(err: unknown, target: ModelTarget): string {
  if (isTimeout(err)) return 'Timed out waiting for the provider.'
  if (APICallError.isInstance(err)) {
    const status = err.statusCode
    if (status === 401 || status === 403 || (status === 400 && isInvalidKeyResponse(err.responseBody))) {
      return target.vendor === 'openai-compatible' && !target.apiKey
        ? `This endpoint needs an API key (HTTP ${status}).`
        : `The API key was rejected (HTTP ${status}). Check the key.`
    }
    if (status === 404) return `Model "${target.model}" wasn't found, or the endpoint address is wrong (HTTP 404).`
    if (status === 429) return 'The provider is rate limiting requests (HTTP 429). Try again shortly.'
    if (status) return `The provider answered HTTP ${status}: ${err.message.slice(0, 200)}`
    return `Can't reach ${new URL(err.url).host}. Check the address and your network connection.`
  }
  return err instanceof Error ? err.message : String(err)
}

// Google answers an invalid key with HTTP 400 and the reason API_KEY_INVALID, not 401.
export function isInvalidKeyResponse(body: string | undefined): boolean {
  try {
    const details = JSON.parse(body ?? '')?.error?.details
    return Array.isArray(details) && details.some((d) => d?.reason === 'API_KEY_INVALID')
  } catch {
    return false
  }
}

function isTimeout(err: unknown): boolean {
  const names = [err, (err as { cause?: unknown })?.cause].map((e) => (e as { name?: string })?.name)
  return names.includes('TimeoutError') || names.includes('AbortError')
}
