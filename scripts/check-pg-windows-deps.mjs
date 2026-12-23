// Usage: node scripts/check-pg-windows-deps.mjs build/pg-win/bin
// On Windows, in the release workflow, after fetch-pg-windows.mjs: every DLL that
// pg_dump.exe and the bundled DLLs import (dumpbin /dependents, delay-loaded ones too) must be
// in that folder or be part of Windows. The runner's System32 can't be the reference: it has
// the Visual C++ runtime, which a user's PC may not. Fails listing every DLL that is neither.
import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

// DLLs every Windows 10 and 11 has, lower case. api-ms-win-* are the API sets, the universal
// C runtime's (api-ms-win-crt-*) among them.
const WINDOWS_DLLS = new Set([
  'advapi32.dll', 'bcrypt.dll', 'comdlg32.dll', 'crypt32.dll', 'dnsapi.dll', 'gdi32.dll', 'iphlpapi.dll',
  'kernel32.dll', 'msvcrt.dll', 'mswsock.dll', 'ncrypt.dll', 'netapi32.dll', 'normaliz.dll', 'ntdll.dll',
  'ole32.dll', 'oleaut32.dll', 'rpcrt4.dll', 'secur32.dll', 'shell32.dll', 'shlwapi.dll', 'ucrtbase.dll',
  'user32.dll', 'userenv.dll', 'version.dll', 'wldap32.dll', 'ws2_32.dll',
])

const isWindowsDll = (name) => WINDOWS_DLLS.has(name.toLowerCase()) || name.toLowerCase().startsWith('api-ms-win-')

// The names under "Image has the following dependencies:" and "... delay load dependencies:".
export function parseDependents(output) {
  const names = []
  let inList = false
  for (const line of output.split(/\r?\n/)) {
    const text = line.trim()
    if (text.startsWith('Image has the following') && text.endsWith('dependencies:')) inList = true
    else if (text === 'Summary') inList = false
    else if (inList && text) names.push(text)
  }
  return names
}

// importsByFile: each bundled file's imports. Returns each import that is neither bundled
// nor part of Windows, with the file that imports it.
export function missingImports(importsByFile) {
  const bundled = new Set(Object.keys(importsByFile).map((name) => name.toLowerCase()))
  return Object.entries(importsByFile).flatMap(([file, dlls]) =>
    dlls.filter((dll) => !bundled.has(dll.toLowerCase()) && !isWindowsDll(dll)).map((dll) => ({ file, dll })))
}

function findDumpbin() {
  const vswhere = path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe')
  const found = execFileSync(vswhere, [
    '-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
    '-find', 'VC\\Tools\\MSVC\\**\\bin\\Hostx64\\x64\\dumpbin.exe',
  ], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean)
  if (found.length === 0) throw new Error("vswhere found no dumpbin.exe (Visual Studio's C++ tools)")
  return found[0]
}

function main(dir) {
  const dumpbin = findDumpbin()
  const importsByFile = {}
  for (const file of readdirSync(dir).filter((name) => /\.(exe|dll)$/i.test(name))) {
    importsByFile[file] = parseDependents(execFileSync(dumpbin, ['/nologo', '/dependents', path.join(dir, file)], { encoding: 'utf8' }))
    console.log(`${file}: ${importsByFile[file].join(', ')}`)
  }
  const missing = missingImports(importsByFile)
  if (missing.length > 0) {
    for (const { file, dll } of missing) console.error(`${file} imports ${dll}, which isn't bundled or part of Windows`)
    process.exit(1)
  }
  console.log(`Every DLL that the ${Object.keys(importsByFile).length} files import is bundled or part of Windows`)
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  if (!process.argv[2]) {
    console.error('Usage: node scripts/check-pg-windows-deps.mjs <folder with pg_dump.exe>')
    process.exit(2)
  }
  main(process.argv[2])
}
