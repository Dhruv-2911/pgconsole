/**
 * Frontend AI prompt templates
 *
 * Mirrored from server/ai/prompts.ts following the same PromptConfig pattern.
 * Keep in sync with server-side documentation.
 */

interface PromptConfig {
  system: string
  user: (params: Record<string, string>) => string
}

/**
 * The object the chat names with each message (`focus`; FOCUS in server/ai/prompts.ts), written
 * as the schema description names objects: "shop.orders (TABLE)", "public.f(integer) (FUNCTION)"
 */
export function describeFocus(obj: { schema: string; name: string; type: string; arguments?: string } | null): string {
  if (!obj) return ''
  const args = obj.arguments !== undefined ? `(${obj.arguments})` : ''
  return `${obj.schema}.${obj.name}${args} (${obj.type.replace('_', ' ').toUpperCase()})`
}

/**
 * SYNTAX_CORRECTION: Auto-correction for syntax errors
 *
 * Mirrored from: server/ai/prompts.ts
 * Used in: Chat.tsx auto-validation loop
 * Context: Follow-up message in TEXT_TO_SQL session with sessionId
 */
export const SYNTAX_CORRECTION: PromptConfig = {
  system: '', // Not used - follow-up in existing session

  user: ({ errorMessage }) =>
    `The SQL you generated has a syntax error: ${errorMessage}. Please fix it.`,
}
