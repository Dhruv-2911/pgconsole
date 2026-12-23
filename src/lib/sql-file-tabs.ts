import type { EditorTab } from '@/components/sql-editor/hooks/useEditorTabs'

// A 53-bit hash of a tab's text (cyrb53, public domain): a file tab keeps the hash of the text
// it last opened or saved, not a second copy of the text, to show ● while they differ.
export function textHash(text: string): number {
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507)
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507)
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return 4294967296 * (2097151 & h2) + (h1 >>> 0)
}

// Tabs change by replacement, so a tab whose text didn't change isn't hashed again.
const dirty = new WeakMap<EditorTab, boolean>()

// Whether a file tab's text differs from its file's, as last opened or saved.
export function isDirty(tab: EditorTab): boolean {
  if (tab.type !== 'query' || !tab.file) return false
  let result = dirty.get(tab)
  if (result === undefined) {
    result = textHash(tab.content) !== tab.file.savedHash
    dirty.set(tab, result)
  }
  return result
}
