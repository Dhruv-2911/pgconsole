export interface StartupArgs {
  config?: string
  port?: string
  dataDir?: string
  demo: boolean
  desktop?: boolean // started by the pgconsole desktop app
}

export type StartupPlan =
  | { mode: 'toml'; source: { kind: 'file'; path: string } | { kind: 'env' } }
  | { mode: 'demo' }
  | { mode: 'settings'; dataDir: string; desktop?: true }

export function parseArgs(argv: string[]): StartupArgs {
  const result: StartupArgs = { demo: false }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--config' && argv[i + 1]) {
      result.config = argv[++i]
    } else if (argv[i] === '--port' && argv[i + 1]) {
      result.port = argv[++i]
    } else if (argv[i] === '--data-dir') {
      if (!argv[i + 1]) throw new Error('--data-dir requires a path')
      result.dataDir = argv[++i]
    } else if (argv[i] === '--demo') {
      result.demo = true
    } else if (argv[i] === '--desktop') {
      result.desktop = true
    }
  }
  return result
}

// Explicit flags win over PGCONSOLE_CONFIG; with neither, start in settings mode.
export function selectStartupMode(args: StartupArgs, env: NodeJS.ProcessEnv, defaultDataDir: () => string): StartupPlan {
  if (args.desktop) {
    if (args.config || args.demo) throw new Error('--desktop cannot be combined with --config or --demo')
    if (!args.dataDir) throw new Error('--desktop requires --data-dir')
    return { mode: 'settings', dataDir: args.dataDir, desktop: true }
  }
  if (args.demo && (args.config || args.dataDir)) {
    throw new Error('--demo cannot be combined with --config or --data-dir')
  }
  if (args.config && args.dataDir) {
    throw new Error('Use either --config (TOML mode) or --data-dir (settings mode), not both')
  }
  if (args.demo) return { mode: 'demo' }
  if (args.config) return { mode: 'toml', source: { kind: 'file', path: args.config } }
  if (args.dataDir) return { mode: 'settings', dataDir: args.dataDir }
  if (env.PGCONSOLE_CONFIG) return { mode: 'toml', source: { kind: 'env' } }
  return { mode: 'settings', dataDir: defaultDataDir() }
}
