import { describe, it, expect, vi } from 'vitest'
import type { MenuItemConstructorOptions } from 'electron'
import { menuTemplate, type MenuActions } from '../desktop/menu'

const actions = (): MenuActions => ({
  openSettings: vi.fn(),
  openDocs: vi.fn(),
  openLogsFolder: vi.fn(),
  showAbout: vi.fn(),
})

const submenu = (template: MenuItemConstructorOptions[], label: string) =>
  template.find((menu) => menu.label === label)!.submenu as MenuItemConstructorOptions[]

const names = (items: MenuItemConstructorOptions[]) =>
  items.filter((item) => item.type !== 'separator').map((item) => item.label ?? item.role)

describe('menuTemplate', () => {
  it('has File, Edit, View and Help, with Alt mnemonics', () => {
    expect(menuTemplate(actions(), false).map((menu) => menu.label)).toEqual(['&File', '&Edit', '&View', '&Help'])
  })

  it('opens Settings from File → Settings… on Ctrl+,', () => {
    const a = actions()
    const settings = submenu(menuTemplate(a, false), '&File')[0]
    expect(settings.label).toBe('Settings…')
    expect(settings.accelerator).toBe('CmdOrCtrl+,')
    ;(settings.click as () => void)()
    expect(a.openSettings).toHaveBeenCalledOnce()
  })

  it('ends File with Quit and gives Edit the standard editing roles', () => {
    const template = menuTemplate(actions(), false)
    expect(names(submenu(template, '&File'))).toEqual(['Settings…', 'quit'])
    expect(names(submenu(template, '&Edit'))).toEqual(['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll'])
  })

  it('offers Toggle Developer Tools only when running from source', () => {
    const visible = (items: MenuItemConstructorOptions[]) => names(items.filter((item) => item.visible !== false))
    expect(visible(submenu(menuTemplate(actions(), false), '&View'))).toEqual([
      'reload', 'resetZoom', 'zoomIn', 'zoomOut', 'togglefullscreen', 'toggleDevTools',
    ])
    expect(visible(submenu(menuTemplate(actions(), true), '&View'))).toEqual([
      'reload', 'resetZoom', 'zoomIn', 'zoomOut', 'togglefullscreen',
    ])
  })

  it('also zooms in on Ctrl+=, the unshifted key, through a hidden item', () => {
    const hidden = submenu(menuTemplate(actions(), true), '&View').filter((item) => item.visible === false)
    expect(hidden).toEqual([{ role: 'zoomIn', accelerator: 'CmdOrCtrl+=', visible: false }])
  })

  it('wires Help to the docs, the logs folder and About', () => {
    const a = actions()
    const help = submenu(menuTemplate(a, false), '&Help').filter((item) => item.type !== 'separator')
    expect(help.map((item) => item.label)).toEqual(['Documentation', 'Open Logs Folder', 'About pgconsole'])
    help.forEach((item) => (item.click as () => void)())
    expect(a.openDocs).toHaveBeenCalledOnce()
    expect(a.openLogsFolder).toHaveBeenCalledOnce()
    expect(a.showAbout).toHaveBeenCalledOnce()
  })

  it("keeps clear of the editor's Ctrl+Enter, Ctrl+Space and Alt+Esc", () => {
    const accelerators = menuTemplate(actions(), false)
      .flatMap((menu) => menu.submenu as MenuItemConstructorOptions[])
      .map((item) => item.accelerator?.toString().toLowerCase())
      .filter(Boolean)
    expect(accelerators).toEqual(['cmdorctrl+,', 'cmdorctrl+='])
  })
})
