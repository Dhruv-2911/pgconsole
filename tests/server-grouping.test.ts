import { describe, it, expect } from 'vitest'
import { connectionsToPing, groupConnectionsByServer, shouldAutoRefresh } from '../src/lib/server-grouping'

function conn(id: string, database: string, serverId = '', serverName = '') {
  return { id, database, serverId, serverName }
}

describe('groupConnectionsByServer', () => {
  it('groups databases under their server, servers and databases in name order', () => {
    const result = groupConnectionsByServer([
      conn('s2/zeta', 'zeta', 's2', 'staging'),
      conn('s1/sales', 'sales', 's1', 'Prod'),
      conn('s2/app', 'app', 's2', 'staging'),
      conn('s1/app', 'app', 's1', 'Prod'),
    ])

    expect(result.ungrouped).toEqual([])
    expect(result.groups.map((g) => [g.serverId, g.serverName, g.connections.map((c) => c.database)])).toEqual([
      ['s1', 'Prod', ['app', 'sales']],
      ['s2', 'staging', ['app', 'zeta']],
    ])
  })

  it('keeps servers with the same name apart', () => {
    const result = groupConnectionsByServer([
      conn('b/app', 'app', 'b', 'Prod'),
      conn('a/app', 'app', 'a', 'Prod'),
    ])

    expect(result.groups.map((g) => g.serverId)).toEqual(['a', 'b'])
  })

  it('leaves TOML connections ungrouped, in their original order', () => {
    const toml = [conn('prod', 'postgres'), conn('analytics', 'warehouse')]

    const result = groupConnectionsByServer(toml)

    expect(result.groups).toEqual([])
    expect(result.ungrouped).toEqual(toml)
  })

  it('separates mixed input into ungrouped connections and server groups', () => {
    const result = groupConnectionsByServer([
      conn('s1/app', 'app', 's1', 'Prod'),
      conn('legacy', 'postgres'),
    ])

    expect(result.ungrouped.map((c) => c.id)).toEqual(['legacy'])
    expect(result.groups.map((g) => g.connections.map((c) => c.id))).toEqual([['s1/app']])
  })

  it('returns nothing for no connections', () => {
    expect(groupConnectionsByServer([])).toEqual({ groups: [], ungrouped: [] })
  })
})

describe('shouldAutoRefresh', () => {
  const fresh = { lastRefreshedAt: '', lastError: '' }

  it('refreshes a saved server not yet refreshed or requested this session', () => {
    expect(shouldAutoRefresh('s1', fresh, new Set())).toBe(true)
  })

  it('does not refresh a TOML connection, which has no server', () => {
    expect(shouldAutoRefresh('', fresh, new Set())).toBe(false)
  })

  it('does not refresh a server it has no status for', () => {
    expect(shouldAutoRefresh('s1', undefined, new Set())).toBe(false)
  })

  it('does not refresh a server already requested this session', () => {
    expect(shouldAutoRefresh('s1', fresh, new Set(['s1']))).toBe(false)
  })

  it('does not refresh a server the backend already refreshed since it started', () => {
    expect(shouldAutoRefresh('s1', { lastRefreshedAt: '2026-12-18T10:00:00Z', lastError: '' }, new Set())).toBe(false)
  })

  it('does not retry a server whose discovery already failed since the backend started', () => {
    expect(shouldAutoRefresh('s1', { lastRefreshedAt: '', lastError: "Can't reach 10.0.0.5:5432." }, new Set())).toBe(false)
  })
})

describe('connectionsToPing', () => {
  const settings = [
    conn('s1/app', 'app', 's1', 'Prod'),
    conn('s2/app', 'app', 's2', 'Staging'),
    conn('s1/sales', 'sales', 's1', 'Prod'),
  ]

  it("pings only the databases on the open database's server", () => {
    expect(connectionsToPing(settings, 's1/sales').map((c) => c.id)).toEqual(['s1/app', 's1/sales'])
  })

  it('pings nothing in settings mode when no database is open', () => {
    expect(connectionsToPing(settings, '')).toEqual([])
  })

  it('pings every TOML connection, as before', () => {
    const toml = [conn('prod', 'postgres'), conn('analytics', 'warehouse')]

    expect(connectionsToPing(toml, 'prod')).toEqual(toml)
    expect(connectionsToPing(toml, '')).toEqual(toml)
  })
})
