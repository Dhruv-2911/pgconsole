import { EditorView } from '@codemirror/view'
import { HighlightStyle, defaultHighlightStyle } from '@codemirror/language'

// CodeMirror's own light and dark colours switch on its darkTheme facet, not on
// <html class="dark">. These take the app's CSS variables instead, so every editor follows
// the theme as it changes, with nothing to reconfigure.
export const editorColors = EditorView.theme({
  '&': { color: 'var(--foreground)' },
  '.cm-content': { caretColor: 'var(--foreground)' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--foreground)' },
  '.cm-selectionBackground': { background: 'color-mix(in oklch, var(--foreground) 12%, var(--background))' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': {
    background: 'color-mix(in oklch, var(--primary) 25%, var(--background))',
  },
  '.cm-gutters': {
    backgroundColor: 'color-mix(in oklch, var(--foreground) 4%, var(--background))',
    color: 'var(--muted-foreground)',
    borderRight: '1px solid var(--border)',
  },
  '.cm-tooltip': { backgroundColor: 'var(--popover)', color: 'var(--popover-foreground)', border: '1px solid var(--border)' },
})

// The JSON viewers' colours. defaultHighlightStyle's suit only a light background, and the tags
// to write a new style come from @lezer/highlight, which isn't a dependency here; so its specs
// are reused with the colours JSON shows swapped for the syntax variables in index.css.
const JSON_COLORS: Record<string, string> = {
  '#a11': 'var(--syntax-string)', // strings
  '#164': 'var(--syntax-number)', // numbers, null
  '#219': 'var(--syntax-keyword)', // true, false
}

export const jsonHighlightStyle = HighlightStyle.define(
  defaultHighlightStyle.specs.map((spec) => (JSON_COLORS[spec.color] ? { ...spec, color: JSON_COLORS[spec.color] } : spec)),
)
