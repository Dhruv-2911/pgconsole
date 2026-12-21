import path from 'path'
import { spawnSync } from 'child_process'
import { describe, it, expect } from 'vitest'

const script = path.join(__dirname, '..', 'scripts', 'check-release-tag.mjs')

// Runs the check the way the release workflow does.
function checkTag(tag: string) {
  const run = spawnSync(process.execPath, [script, tag], { encoding: 'utf8' })
  return { status: run.status, output: run.stdout + run.stderr }
}

describe('check-release-tag', () => {
  it('accepts v + the package.json version', () => {
    expect(checkTag('v0.1.0')).toEqual({ status: 0, output: 'Tag v0.1.0 matches package.json\n' })
  })

  it.each(['0.1.0', 'v0.1.1', 'v0.1.0-rc.1', ''])('refuses %j', (tag) => {
    const { status, output } = checkTag(tag)
    expect(status).toBe(1)
    expect(output).toContain('package.json says version 0.1.0')
  })
})
