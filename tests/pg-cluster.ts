// Scratch PostgreSQL clusters for tests that need a real server (its catalogs, pg_dump), from
// the server packages under /usr/lib/postgresql/<major>/bin. Where none is installed (Windows,
// most machines), installedMajors() is empty and such tests skip: describe.skipIf(...).
// Each cluster is a new data folder with trust auth for "postgres", on a free port on
// 127.0.0.1; stop() shuts it down and removes the folder.
import { execFile } from 'child_process'
import { existsSync } from 'fs'
import { mkdtemp, rm } from 'fs/promises'
import { createServer } from 'net'
import os from 'os'
import path from 'path'
import { promisify } from 'util'

const run = promisify(execFile)

export function pgBinDir(major: number): string | undefined {
  const dir = `/usr/lib/postgresql/${major}/bin`
  return process.platform === 'linux' && existsSync(path.join(dir, 'initdb')) ? dir : undefined
}

// The majors from 16 up whose server binaries are installed, oldest first.
export function installedMajors(): number[] {
  return [16, 17, 18, 19, 20].filter((major) => pgBinDir(major) !== undefined)
}

export interface ScratchCluster {
  major: number
  binDir: string
  dir: string // its data folder, log and socket; removed by stop()
  host: string
  port: number
  user: string
  stop(): Promise<void>
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number }
      server.close(() => resolve(port))
    })
  })
}

export async function startCluster(major: number): Promise<ScratchCluster> {
  const binDir = pgBinDir(major)
  if (!binDir) throw new Error(`PostgreSQL ${major} isn't installed`)
  const dir = await mkdtemp(path.join(os.tmpdir(), `pgc-pg${major}-`))
  const data = path.join(dir, 'data')
  await run(path.join(binDir, 'initdb'), ['-D', data, '-U', 'postgres', '--auth=trust', '-E', 'UTF8', '--no-locale'])
  const port = await freePort()
  await run(path.join(binDir, 'pg_ctl'), ['-D', data, '-l', path.join(dir, 'server.log'), '-w', '-o',
    `-p ${port} -k ${dir} -c listen_addresses=127.0.0.1 -c fsync=off`, 'start'])
  return {
    major,
    binDir,
    dir,
    host: '127.0.0.1',
    port,
    user: 'postgres',
    async stop() {
      await run(path.join(binDir, 'pg_ctl'), ['-D', data, '-m', 'immediate', '-w', 'stop']).catch(() => {})
      await rm(dir, { recursive: true, force: true })
    },
  }
}
