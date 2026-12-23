import path from 'path'
import type { AddressInfo } from 'net'
import express, { type RequestHandler } from 'express'
import cookieParser from 'cookie-parser'
import { authRouter } from './auth-routes'
import { connectRouter } from './connect'
import { mcpRouter, MCP_PATH } from './mcp'
import { loadConfig, loadConfigFromString, loadDemoConfig, isDemoMode, getBanner, getBranding, getExternalUrl, getAgents, isAuthEnabled, getIAMRules, getConfigMode } from './lib/config'
import { startDemoDatabase, stopDemoDatabase } from './lib/demo'
import { testAllConnections } from './lib/test-connections'
import { parseArgs, selectStartupMode, type StartupArgs, type StartupPlan } from './lib/settings/startup'
import { defaultDataDir, ensureDataDir } from './lib/settings/data-dir'
import { initSettingsStore } from './lib/settings/store'
import { loopbackHostGuard } from './lib/settings/host-guard'
import { createKeyfileCipher, setSecretCipher } from './lib/settings/secrets'
import { waitForInit, postReady, acceptChosenFiles, type ParentPort } from './lib/settings/desktop'
import { createExportFileRegistry, setExportFileRegistry, setImportFileRegistry, setSqlFileRegistry, IMPORT_TOKEN_TTL_MS } from './lib/export-file'
import { setBundledPgDump } from './lib/pg-tools'
import { desktopTokenGate } from './lib/settings/token-gate'

// __dirname is provided by esbuild banner
declare const __dirname: string
// Injected by esbuild define
declare const __APP_VERSION__: string
declare const __DEV__: boolean
const app = express()

// Desktop app only: every request must carry the per-launch token. Set before listening.
let desktopGate: RequestHandler | undefined
app.use((req, res, next) => (desktopGate ? desktopGate(req, res, next) : next()))

// Settings mode has no login: only serve requests addressed to this machine (DNS rebinding guard)
app.use((req, res, next) => (getConfigMode() === 'settings' ? loopbackHostGuard(req, res, next) : next()))
app.use(express.json())
app.use(cookieParser())

app.use('/api/auth', authRouter)
app.use(mcpRouter)
app.use(connectRouter)

// Public settings endpoint (no auth required)
app.get('/api/setting', (_req, res) => {
  res.json({
    banner: getBanner(),
    branding: getBranding(),
    demo: isDemoMode(),
    mode: getConfigMode(),
  })
})

// Serve frontend static files in production
const clientDir = path.join(__dirname, 'client')
app.use(express.static(clientDir, {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.wasm')) {
      res.setHeader('Content-Type', 'application/wasm')
    }
  }
}))

// SPA fallback - serve index.html for non-API routes
app.use((req, res, next) => {
  // Skip API routes and non-GET requests
  if (req.method !== 'GET' ||
      req.path.startsWith('/api/') ||
      req.path.startsWith('/connection.v1.') ||
      req.path.startsWith('/query.v1.') ||
      req.path.startsWith('/ai.v1.') ||
      req.path.startsWith('/settings.v1.')) {
    return next()
  }
  res.sendFile(path.join(clientDir, 'index.html'))
})

async function start() {
  let args: StartupArgs
  let plan: StartupPlan
  try {
    args = parseArgs(process.argv.slice(2))
    plan = selectStartupMode(args, process.env, () => defaultDataDir())
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : error}`)
    process.exit(1)
  }
  const port = args.port || process.env.PORT || 9876
  // Electron's utility-process port; present only when the desktop app started us.
  const parentPort = (process as { parentPort?: ParentPort }).parentPort
  if (plan.mode === 'toml') {
    try {
      if (plan.source.kind === 'file') {
        await loadConfig(plan.source.path)
        console.log(`✓ Loaded config from: ${path.resolve(plan.source.path)}`)
      } else {
        await loadConfigFromString(process.env.PGCONSOLE_CONFIG!)
        console.log('✓ Loaded config from PGCONSOLE_CONFIG environment variable')
      }
    } catch (error) {
      console.error('Failed to load config:', error instanceof Error ? error.message : error)
      process.exit(1)
    }
  } else if (plan.mode === 'demo') {
    console.log('Starting in demo mode...')
    const demoPort = await startDemoDatabase()
    loadDemoConfig(demoPort)
    console.log(`✓ Demo database started on port ${demoPort}`)
  } else {
    if (plan.desktop) {
      if (!parentPort) {
        console.error('Error: --desktop is only for the pgconsole desktop app')
        process.exit(1)
      }
      try {
        const init = await waitForInit(parentPort)
        setSecretCipher(createKeyfileCipher(init.dataKey))
        desktopGate = desktopTokenGate(init.token)
        // Exports write only files the app's Save dialog chose (SPEC-data-export.md), and
        // imports read only files its Open dialog chose (SPEC-data-import.md).
        const exportFiles = createExportFileRegistry()
        setExportFileRegistry(exportFiles)
        acceptChosenFiles(parentPort, 'export-file', exportFiles)
        const importFiles = createExportFileRegistry(Date.now, IMPORT_TOKEN_TTL_MS)
        setImportFileRegistry(importFiles)
        acceptChosenFiles(parentPort, 'import-file', importFiles)
        // Run SQL File reads only files its Open dialog chose, and dumps use the app's own
        // pg_dump when it ships one (SPEC-sql-files.md).
        const sqlFiles = createExportFileRegistry(Date.now, IMPORT_TOKEN_TTL_MS)
        setSqlFileRegistry(sqlFiles)
        acceptChosenFiles(parentPort, 'sql-file', sqlFiles)
        setBundledPgDump(init.pgDump)
      } catch (error) {
        console.error(`Error: ${error instanceof Error ? error.message : error}`)
        process.exit(1)
      }
    }
    try {
      await ensureDataDir(plan.dataDir)
      await initSettingsStore(plan.dataDir)
      console.log(`✓ Settings mode: using ${path.resolve(plan.dataDir)}`)
      console.log('  Run with --config <file> for TOML mode, or --demo for the demo database.')
    } catch (error) {
      console.error('Failed to load settings:', error instanceof Error ? error.message : error)
      process.exit(1)
    }
  }

  // IAM is opt-in: with no [[iam]] rules, every authenticated principal gets full
  // access. Warn so an empty IAM section with auth enabled isn't a silent misconfig.
  if (isAuthEnabled() && getIAMRules().length === 0) {
    console.warn(
      '⚠ Auth is enabled but no [[iam]] rules are configured — every authenticated user and agent has full access to all connections. Add [[iam]] rules to restrict access.',
    )
  }

  // Test all connections to populate cache
  try {
    await testAllConnections()
  } catch (error) {
    console.error('\nConnection test failed:', error instanceof Error ? error.message : error)
    process.exit(1)
  }

  // Settings mode has no login, so it only accepts connections from this machine
  const listenHost = plan.mode === 'settings' ? '127.0.0.1' : undefined
  // The desktop app takes any free port; the OS picks it and we report it back.
  const isDesktop = plan.mode === 'settings' && plan.desktop === true
  const listenPort = isDesktop ? 0 : port
  const onListening = () => {
    console.log(`
                                                      ___
                                                     /\\_ \\
 _____      __     ___    ___     ___     ____    ___\\//\\ \\      __
/\\ '__\`\\  /'_ \`\\  /'___\\ / __\`\\ /' _ \`\\  /',__\\  / __\`\\\\ \\ \\   /'__\`\\
\\ \\ \\L\\ \\/\\ \\L\\ \\/\\ \\__//\\ \\L\\ \\/\\ \\/\\ \\/\\__, \`\\/\\ \\L\\ \\\\_\\ \\_/\\  __/
 \\ \\ ,__/\\ \\____ \\ \\____\\ \\____/\\ \\_\\ \\_\\/\\____/\\ \\____//\\____\\ \\____\\
  \\ \\ \\/  \\/___L\\ \\/____/\\/___/  \\/_/\\/_/\\/___/  \\/___/ \\/____/\\/____/
   \\ \\_\\    /\\____/
    \\/_/    \\_/__/

    Version ${__APP_VERSION__}
`)
    if (isDesktop) {
      const actualPort = (server.address() as AddressInfo).port
      console.log(`Desktop backend listening on http://${listenHost}:${actualPort}`)
      postReady(parentPort!, actualPort)
      return
    }
    console.log(`Server running on http://${listenHost ?? 'localhost'}:${port}`)
    const browserUrl = __DEV__ ? `http://localhost:5173` : getExternalUrl() || `http://${listenHost ?? 'localhost'}:${port}`
    console.log(`Open in browser: ${browserUrl}`)
    // MCP endpoint is always mounted, but rejects every request without a bearer
    // token matching a configured agent — so it's only usable once [[agents]] exist.
    const agentCount = getAgents().length
    const mcpStatus = agentCount > 0
      ? `${agentCount} agent${agentCount === 1 ? '' : 's'}`
      : 'no agents — add [[agents]] to connect'
    const mcpBaseUrl = getExternalUrl() || `http://localhost:${port}`
    console.log(`MCP server on ${mcpBaseUrl}${MCP_PATH} (${mcpStatus})`)
  }
  const server = listenHost ? app.listen(Number(listenPort), listenHost, onListening) : app.listen(port, onListening)
  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`Error: Port ${port} is already in use.`)
    } else {
      console.error(`Error starting server: ${err.message}`)
    }
    process.exit(1)
  })

  const shutdown = async () => {
    console.log('\nShutting down...')
    try {
      if (isDemoMode()) await stopDemoDatabase()
    } catch { /* best-effort cleanup */ }
    server.close(() => {
      process.exit(0)
    })
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}

start()
