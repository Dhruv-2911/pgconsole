import path from 'path'
import { readFileSync } from 'fs'
import { spawnSync } from 'child_process'
import { describe, it, expect } from 'vitest'

const script = path.join(__dirname, '..', 'scripts', 'check-release-tag.mjs')
// Read, not hardcoded, so the test survives each version bump.
const { version } = JSON.parse(readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')) as { version: string }
const nextPatch = version.replace(/\d+$/, (n) => String(Number(n) + 1))

// Runs the check the way the release workflow does.
function checkTag(tag: string) {
  const run = spawnSync(process.execPath, [script, tag], { encoding: 'utf8' })
  return { status: run.status, output: run.stdout + run.stderr }
}

describe('check-release-tag', () => {
  it('accepts v + the package.json version', () => {
    expect(checkTag(`v${version}`)).toEqual({ status: 0, output: `Tag v${version} matches package.json\n` })
  })

  it.each([version, `v${nextPatch}`, `v${version}-rc.1`, ''])('refuses %j', (tag) => {
    const { status, output } = checkTag(tag)
    expect(status).toBe(1)
    expect(output).toContain(`package.json says version ${version}`)
  })
})
