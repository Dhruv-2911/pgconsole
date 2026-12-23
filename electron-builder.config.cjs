// Desktop packages: an unpacked Linux app in release/linux-unpacked/ (pnpm desktop:pack),
// the Debian/Ubuntu package release/pgconsole_<version>_amd64.deb (pnpm desktop:pack:deb)
// and the Windows installer release/pgconsole-Setup-<version>.exe (pnpm desktop:pack:win).
// The release workflow builds the last two. Not signed yet.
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
  // The .deb's Homepage (and the Windows uninstall entry's link) is the fork, and its
  // License is the repository's; package.json keeps upstream's fields for npm.
  extraMetadata: { homepage: 'https://github.com/Dhruv-2911/pgconsole', license: 'Apache-2.0' },
  // Where the app looks for updates (release-autoupdate): the fork's published releases.
  // Builds still run with --publish never; this only writes resources/app-update.yml (and
  // package-type in the .deb) into the app, and latest*.yml next to the packages.
  publish: { provider: 'github', owner: 'Dhruv-2911', repo: 'pgconsole' },
  linux: {
    target: 'dir',
    executableName: 'pgconsole',
    icon: 'build/icon.png',
    category: 'Development',
  },
  // Installs to /opt/pgconsole with /usr/bin/pgconsole, a menu entry, and electron-builder's
  // AppArmor profile, which lets the sandbox start on Ubuntu 24.04.
  deb: {
    artifactName: 'pgconsole_${version}_amd64.${ext}',
    maintainer: 'Dhruv Patel <107118562+Dhruv-2911@users.noreply.github.com>',
    synopsis: 'Desktop app for PostgreSQL',
    packageCategory: 'database',
    // electron-builder's default list, plus the two libraries the Electron binary links that
    // it leaves out (found by tests/desktop-smoke/check-deb.sh). Ubuntu 24.04 renamed
    // libasound2 to libasound2t64.
    depends: [
      'libgtk-3-0', 'libnotify4', 'libnss3', 'libxss1', 'libxtst6', 'xdg-utils', 'libatspi2.0-0', 'libuuid1', 'libsecret-1-0',
      'libgbm1', 'libasound2t64 | libasound2',
    ],
    // Dumps run the installed PostgreSQL client's pg_dump (SPEC-sql-files.md); apt installs
    // recommended packages by default. This replaces electron-builder's default
    // recommendation, libappindicator3-1, which only a tray icon would use.
    recommends: ['postgresql-client'],
  },
  win: {
    target: [{ target: 'nsis', arch: ['x64'] }],
    icon: 'build/icon.png',
    artifactName: 'pgconsole-Setup-${version}.${ext}',
    // pg_dump 19, its DLLs and their licences, as resources\pg (SPEC-sql-files.md). The
    // release workflow fetches them into build/pg-win (scripts/fetch-pg-windows.mjs).
    extraResources: [{ from: 'build/pg-win', to: 'pg' }],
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
    // Grants Chromium's sandboxed processes read access to the install folder.
    include: 'build/installer.nsh',
  },
}
