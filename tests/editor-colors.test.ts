import { describe, expect, it } from 'vitest'
import { jsonHighlightStyle } from '../src/components/sql-editor/cm-theme'

describe('the JSON viewers’ highlight style', () => {
  it('takes its string, number and boolean colours from the theme', () => {
    const colors = jsonHighlightStyle.specs.map((spec) => spec.color).filter(Boolean)
    expect(colors).toEqual(expect.arrayContaining(['var(--syntax-string)', 'var(--syntax-number)', 'var(--syntax-keyword)']))
    // CodeMirror's light-only colours for them are gone (a new default would fail here).
    expect(colors).not.toEqual(expect.arrayContaining(['#a11']))
    expect(colors).not.toEqual(expect.arrayContaining(['#164']))
    expect(colors).not.toEqual(expect.arrayContaining(['#219']))
  })
})
