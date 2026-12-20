import { describe, it, expect } from 'vitest'
import { pickProvider } from '../src/lib/ai-provider-pick'

const providers = [{ id: 'default-one' }, { id: 'second' }]

describe('pickProvider', () => {
  it('keeps the chosen provider while it exists', () => {
    expect(pickProvider('second', providers)).toBe('second')
  })

  it('falls back to the first provider (the default) when the choice was deleted', () => {
    expect(pickProvider('deleted-id', providers)).toBe('default-one')
  })

  it('picks the first provider when nothing was chosen yet', () => {
    expect(pickProvider('', providers)).toBe('default-one')
  })

  it('returns no provider when none are configured', () => {
    expect(pickProvider('deleted-id', [])).toBe('')
  })
})
