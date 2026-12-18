import { describe, it, expect } from 'vitest'
import { parseArgs, selectStartupMode } from '../server/lib/settings/startup'

const defaultDir = () => '/home/me/.config/pgconsole'

describe('parseArgs', () => {
  it('reads --config, --port, --data-dir and --demo', () => {
    expect(parseArgs(['--config', 'a.toml', '--port', '1234'])).toEqual({ config: 'a.toml', port: '1234', demo: false })
    expect(parseArgs(['--data-dir', '/tmp/x'])).toEqual({ dataDir: '/tmp/x', demo: false })
    expect(parseArgs(['--demo'])).toEqual({ demo: true })
  })

  it('rejects --data-dir without a path', () => {
    expect(() => parseArgs(['--data-dir'])).toThrow('--data-dir requires a path')
  })
})

describe('selectStartupMode', () => {
  it('starts in settings mode with the default data dir when no flags are given', () => {
    expect(selectStartupMode({ demo: false }, {}, defaultDir)).toEqual({ mode: 'settings', dataDir: '/home/me/.config/pgconsole' })
  })

  it('uses --data-dir for settings mode', () => {
    expect(selectStartupMode({ demo: false, dataDir: '/tmp/x' }, {}, defaultDir)).toEqual({ mode: 'settings', dataDir: '/tmp/x' })
  })

  it('uses TOML mode for --config', () => {
    expect(selectStartupMode({ demo: false, config: 'a.toml' }, {}, defaultDir)).toEqual({ mode: 'toml', source: { kind: 'file', path: 'a.toml' } })
  })

  it('uses TOML mode for the PGCONSOLE_CONFIG environment variable', () => {
    expect(selectStartupMode({ demo: false }, { PGCONSOLE_CONFIG: '[general]' }, defaultDir)).toEqual({ mode: 'toml', source: { kind: 'env' } })
  })

  it('prefers --config over PGCONSOLE_CONFIG, as before', () => {
    expect(selectStartupMode({ demo: false, config: 'a.toml' }, { PGCONSOLE_CONFIG: '[general]' }, defaultDir)).toEqual({ mode: 'toml', source: { kind: 'file', path: 'a.toml' } })
  })

  it('lets an explicit --data-dir win over PGCONSOLE_CONFIG', () => {
    expect(selectStartupMode({ demo: false, dataDir: '/tmp/x' }, { PGCONSOLE_CONFIG: '[general]' }, defaultDir)).toEqual({ mode: 'settings', dataDir: '/tmp/x' })
  })

  it('starts the demo for --demo', () => {
    expect(selectStartupMode({ demo: true }, {}, defaultDir)).toEqual({ mode: 'demo' })
  })

  it('rejects --config together with --data-dir', () => {
    expect(() => selectStartupMode({ demo: false, config: 'a.toml', dataDir: '/tmp/x' }, {}, defaultDir)).toThrow('not both')
  })

  it('rejects --demo together with --config or --data-dir', () => {
    expect(() => selectStartupMode({ demo: true, config: 'a.toml' }, {}, defaultDir)).toThrow('--demo')
    expect(() => selectStartupMode({ demo: true, dataDir: '/tmp/x' }, {}, defaultDir)).toThrow('--demo')
  })
})
