// Desktop packages: an unpacked Linux app in release/linux-unpacked/ (pnpm desktop:pack)
// and the Windows installer release/pgconsole-Setup-<version>.exe (pnpm desktop:pack:win,
// built by .github/workflows/release-windows.yml). Not signed yet.
const { dependencyClosure, serverExternals } = require('./scripts/runtime-packages.cjs')
const { dependencies } = require('./package.json')

// electron-builder packs every production dependency, but the backend loads only the
// packages the server bundle leaves external, and their dependencies; Vite has already
// bundled the frontend's into dist/client. So every other package is left out by name.
// A package both sides use stays.
const runtime = new Set(dependencyClosure(__dirname, serverExternals(__dirname)))
const frontendOnly = dependencyClosure(__dirname, Object.keys(dependencies)).filter((name) => !runtime.has(name))

module.exports = {
  appId: 'io.github.dhruv2911.pgconsole',
  productName: 'pgconsole',
  directories: { output: 'release', buildResources: 'build' },
  // The backend, the frontend it serves, and the Electron main process and preload.
  files: ['dist/**', '!dist/**/*.map', 'package.json', ...frontendOnly.map((name) => `!node_modules/${name}{,/**}`)],
  asar: true,
  // No auto-update yet (release-autoupdate). Without this, electron-builder writes an
  // app-update.yml pointing at the upstream repository named in package.json.
  publish: null,
  linux: {
    target: 'dir',
    executableName: 'pgconsole',
    icon: 'build/icon.png',
    category: 'Development',
  },
  win: {
    target: [{ target: 'nsis', arch: ['x64'] }],
    icon: 'build/icon.png',
    artifactName: 'pgconsole-Setup-${version}.${ext}',
  },
  // An assisted installer, as Beekeeper Studio ships: "Only for me" (no admin prompt,
  // %LOCALAPPDATA%\Programs\pgconsole) is the default, and the folder can be changed.
  // Uninstalling keeps the servers and settings in %APPDATA%\pgconsole.
  nsis: {
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    runAfterFinish: true,
    deleteAppDataOnUninstall: false,
  },
}
