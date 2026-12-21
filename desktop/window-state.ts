import { readFile } from 'fs/promises'
import { writeFileSync } from 'fs'

export interface Bounds {
  x: number
  y: number
  width: number
  height: number
}

export interface WindowState {
  bounds: Bounds // the size when not maximized
  maximized: boolean
}

export const MIN_SIZE = { width: 960, height: 600 }
// How much of the window must be on a display to restore it there (room to grab it).
const MIN_VISIBLE = { width: 200, height: 100 }

// The saved state if it's valid and on a connected display; undefined means use the default.
export function restoreWindowState(saved: unknown, workAreas: Bounds[]): WindowState | undefined {
  if (typeof saved !== 'object' || saved === null) return undefined
  const { bounds, maximized } = saved as { bounds?: Partial<Record<keyof Bounds, unknown>>; maximized?: unknown }
  if (typeof bounds !== 'object' || bounds === null) return undefined
  const { x, y, width, height } = bounds
  if (![x, y, width, height].every((n) => typeof n === 'number' && Number.isFinite(n))) return undefined
  const restored: Bounds = {
    x: x as number,
    y: y as number,
    width: Math.max(width as number, MIN_SIZE.width),
    height: Math.max(height as number, MIN_SIZE.height),
  }
  if (!workAreas.some((area) => overlaps(restored, area))) return undefined
  return { bounds: restored, maximized: maximized === true }
}

function overlaps(a: Bounds, b: Bounds): boolean {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
  return width >= MIN_VISIBLE.width && height >= MIN_VISIBLE.height
}

export async function loadWindowState(file: string, workAreas: Bounds[]): Promise<WindowState | undefined> {
  try {
    return restoreWindowState(JSON.parse(await readFile(file, 'utf8')), workAreas)
  } catch {
    return undefined // missing or corrupt: use the default
  }
}

// Synchronous: it runs from the window's close event, which can't wait.
export function saveWindowState(file: string, state: WindowState): void {
  writeFileSync(file, JSON.stringify(state), { mode: 0o600 })
}
