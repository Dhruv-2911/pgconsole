// What the backend needs from node_modules at runtime, for the desktop package.
// The server bundle (scripts/build-server.mjs) leaves a few packages external; the app
// needs those and their dependencies, and none of the frontend's packages, which Vite
// has already bundled into dist/client.
const fs = require('fs')
const path = require('path')

// The external packages, read from build-server.mjs exactly as upstream's Docker build
// does (scripts/gen-runtime-package.mjs), so that file stays the one list.
function serverExternals(rootDir) {
  const buildScript = fs.readFileSync(path.join(rootDir, 'scripts/build-server.mjs'), 'utf8')
  const match = buildScript.match(/external:\s*\[([\s\S]*?)\]/)
  if (!match) throw new Error('Could not find the external array in scripts/build-server.mjs')
  return match[1]
    .split('\n')
    .map((line) => line.match(/'([^']+)'/)?.[1])
    .filter(Boolean)
}

// Every package reachable from `roots` through dependencies and installed optional
// dependencies, sorted by name. Each one is found the way Node finds it: from the real
// folder of the package that needs it, which follows pnpm's symlinked layout.
function dependencyClosure(rootDir, roots) {
  const names = new Set()
  const visited = new Set()
  const queue = roots.map((name) => ({ name, from: rootDir, optional: false }))
  while (queue.length > 0) {
    const { name, from, optional } = queue.shift()
    const dir = findPackage(name, from)
    if (!dir) {
      if (optional) continue
      throw new Error(`Can't find ${name}, a dependency of ${from}`)
    }
    names.add(name)
    if (visited.has(dir)) continue
    visited.add(dir)
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
    for (const dep of Object.keys(manifest.dependencies ?? {})) queue.push({ name: dep, from: dir, optional: false })
    for (const dep of Object.keys(manifest.optionalDependencies ?? {})) queue.push({ name: dep, from: dir, optional: true })
  }
  return [...names].sort()
}

function findPackage(name, from) {
  for (let dir = from; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'node_modules', name)
    if (fs.existsSync(path.join(candidate, 'package.json'))) return fs.realpathSync(candidate)
    if (path.dirname(dir) === dir) return undefined
  }
}

module.exports = { serverExternals, dependencyClosure }
