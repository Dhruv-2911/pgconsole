import os from 'os'
import path from 'path'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'fs'
import { describe, it, expect } from 'vitest'
// @ts-expect-error -- plain CommonJS build script without type declarations
import { dependencyClosure, serverExternals } from '../scripts/runtime-packages.cjs'

const repoRoot = path.join(__dirname, '..')

// A package in pnpm's store, at node_modules/.pnpm/<name>@<version>/node_modules/<name>.
function storePackage(root: string, name: string, manifest: object): string {
  const dir = path.join(root, 'node_modules', '.pnpm', `${name.replace('/', '+')}@1.0.0`, 'node_modules', name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', ...manifest }))
  return dir
}

// pnpm links a dependency next to the package that needs it. Junctions with absolute
// targets work on Linux and, without admin rights, on Windows.
function link(target: string, at: string): void {
  mkdirSync(path.dirname(at), { recursive: true })
  symlinkSync(target, at, 'junction')
}

function fakePnpmProject() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pgc-runtime-packages-'))
  const server = storePackage(root, 'server-lib', { dependencies: { helper: '1' } })
  const helper = storePackage(root, 'helper', { optionalDependencies: { '@scope/native': '1', 'not-installed': '1' } })
  const native = storePackage(root, '@scope/native', {})
  const ui = storePackage(root, 'ui-lib', { dependencies: { helper: '1' } })
  link(server, path.join(root, 'node_modules', 'server-lib'))
  link(ui, path.join(root, 'node_modules', 'ui-lib'))
  link(helper, path.join(path.dirname(server), 'helper'))
  link(helper, path.join(path.dirname(ui), 'helper'))
  link(native, path.join(path.dirname(helper), '@scope', 'native'))
  return root
}

describe('dependencyClosure', () => {
  it("follows pnpm's links to dependencies and installed optional dependencies", () => {
    expect(dependencyClosure(fakePnpmProject(), ['server-lib'])).toEqual(['@scope/native', 'helper', 'server-lib'])
  })

  it('leaves out packages that only other roots need', () => {
    expect(dependencyClosure(fakePnpmProject(), ['server-lib'])).not.toContain('ui-lib')
  })

  it('fails on a missing required dependency', () => {
    const root = fakePnpmProject()
    storePackage(root, 'broken', { dependencies: { 'not-there': '1' } })
    link(path.join(root, 'node_modules', '.pnpm', 'broken@1.0.0', 'node_modules', 'broken'), path.join(root, 'node_modules', 'broken'))
    expect(() => dependencyClosure(root, ['broken'])).toThrow("Can't find not-there")
  })
})

describe('serverExternals', () => {
  it("reads the packages the server bundle leaves external from build-server.mjs, as upstream's Docker build does", () => {
    expect(serverExternals(repoRoot)).toEqual([
      'pg',
      'postgres',
      'express',
      '@libpg-query/parser',
      '@electric-sql/pglite',
      '@electric-sql/pglite-socket',
    ])
  })

  it("covers the real server's runtime needs without the frontend's packages", () => {
    const runtime: string[] = dependencyClosure(repoRoot, serverExternals(repoRoot))
    expect(runtime).toEqual(expect.arrayContaining(['pg', 'postgres', 'express', '@libpg-query/parser', 'body-parser']))
    for (const frontendOnly of ['react', 'react-dom', '@codemirror/view', 'shiki', 'tailwindcss', 'lightningcss']) {
      expect(runtime).not.toContain(frontendOnly)
    }
  })
})
