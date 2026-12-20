export const AI_VENDORS = ['openai', 'anthropic', 'google', 'openai-compatible'] as const

export const AI_VENDOR_LABELS: Record<string, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google Gemini',
  'openai-compatible': 'OpenAI-compatible',
}
