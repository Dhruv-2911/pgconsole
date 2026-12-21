// The real electron-builder config, one patch version higher, built into release/next/:
// the "next version" that the update test (update.mjs) offers to an installed app.
//
//   pnpm exec electron-builder --config tests/desktop-smoke/next-version.config.cjs --linux deb --x64 --publish never
//
// Run it after a normal pack, which builds dist/.
const base = require('../../electron-builder.config.cjs')
const { version } = require('../../package.json')

const [major, minor, patch] = version.split('.').map(Number)

module.exports = {
  ...base,
  extraMetadata: { ...base.extraMetadata, version: `${major}.${minor}.${patch + 1}` },
  directories: { ...base.directories, output: 'release/next' },
}
