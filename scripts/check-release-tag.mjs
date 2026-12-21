// Usage: node scripts/check-release-tag.mjs <tag>
// The release workflow runs this on the tag that started it, so a release is never
// built from a tag that names another version than the one the app reports.
import { readFileSync } from 'node:fs'

const tag = process.argv[2] ?? ''
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

if (tag !== `v${version}`) {
  console.error(`Tag ${JSON.stringify(tag)} doesn't match: package.json says version ${version}, so the tag must be v${version}`)
  process.exit(1)
}
console.log(`Tag ${tag} matches package.json`)
