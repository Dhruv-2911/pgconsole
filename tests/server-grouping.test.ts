import { describe, it, expect } from 'vitest'
import { groupConnectionsByServer } from '../src/lib/server-grouping'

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
