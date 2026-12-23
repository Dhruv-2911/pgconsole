import { describe, it, expect, vi } from 'vitest'
import type { MenuItemConstructorOptions } from 'electron'
import { menuTemplate, type MenuActions } from '../desktop/menu'

const actions = (): MenuActions => ({
  openSettings: vi.fn(),
  openDocs: vi.fn(),
  openLogsFolder: vi.fn(),
  showAbout: vi.fn(),
  checkForUpdates: vi.fn(),
  setCheckAtStartup: vi.fn(),
  setTheme: vi.fn(),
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
      'reload', 'resetZoom', 'zoomIn', 'zoomOut', 'Theme', 'togglefullscreen', 'toggleDevTools',
    ])
    expect(visible(submenu(menuTemplate(actions(), true), '&View'))).toEqual([
      'reload', 'resetZoom', 'zoomIn', 'zoomOut', 'Theme', 'togglefullscreen',
    ])
  })

  it('also zooms in on Ctrl+=, the unshifted key, through a hidden item', () => {
    const hidden = submenu(menuTemplate(actions(), true), '&View').filter((item) => item.visible === false)
    expect(hidden).toEqual([{ role: 'zoomIn', accelerator: 'CmdOrCtrl+=', visible: false }])
  })

  it('offers System, Light and Dark under View → Theme, with the saved one checked', () => {
    const a = actions()
    const theme = submenu(menuTemplate(a, true, undefined, 'dark'), '&View').find((item) => item.label === 'Theme')!
    const items = theme.submenu as MenuItemConstructorOptions[]
    expect(items.map(({ label, type, checked }) => ({ label, type, checked }))).toEqual([
      { label: 'System', type: 'radio', checked: false },
      { label: 'Light', type: 'radio', checked: false },
      { label: 'Dark', type: 'radio', checked: true },
    ])
    items.forEach((item) => (item.click as () => void)())
    expect(vi.mocked(a.setTheme).mock.calls).toEqual([['system'], ['light'], ['dark']])
  })

  it('checks System when no theme is given', () => {
    const theme = submenu(menuTemplate(actions(), true), '&View').find((item) => item.label === 'Theme')!
    expect((theme.submenu as MenuItemConstructorOptions[]).filter((item) => item.checked).map((item) => item.label)).toEqual(['System'])
  })

  it('wires Help to the docs, the logs folder, updates and About', () => {
    const a = actions()
    const help = submenu(menuTemplate(a, false), '&Help').filter((item) => item.type !== 'separator')
    expect(help.map((item) => item.label)).toEqual([
      'Documentation', 'Open Logs Folder', 'Check for Updates…', 'Check for Updates at Startup', 'About pgconsole',
    ])
    help.forEach((item) => (item.click as (menuItem: { checked: boolean }) => void)({ checked: true }))
    expect(a.openDocs).toHaveBeenCalledOnce()
    expect(a.openLogsFolder).toHaveBeenCalledOnce()
    expect(a.checkForUpdates).toHaveBeenCalledOnce()
    expect(a.showAbout).toHaveBeenCalledOnce()
  })

  it('shows the startup check as a checkbox that saves its new state', () => {
    const a = actions()
    const item = submenu(menuTemplate(a, true, { canUpdate: true, checkAtStartup: true }), '&Help')
      .find((i) => i.label === 'Check for Updates at Startup')!
    expect(item).toMatchObject({ type: 'checkbox', checked: true, enabled: true })
    ;(item.click as (menuItem: { checked: boolean }) => void)({ checked: false })
    expect(a.setCheckAtStartup).toHaveBeenCalledWith(false)
  })

  it('greys out the startup check where this copy cannot update itself, but still offers Check for Updates…', () => {
    const help = submenu(menuTemplate(actions(), true, { canUpdate: false, checkAtStartup: true }), '&Help')
    expect(help.find((i) => i.label === 'Check for Updates at Startup')).toMatchObject({ enabled: false })
    expect(help.find((i) => i.label === 'Check for Updates…')!.enabled).not.toBe(false)
  })

  it("keeps clear of the editor's Ctrl+Enter, Ctrl+Space and Alt+Esc", () => {
    const accelerators = menuTemplate(actions(), false)
      .flatMap((menu) => menu.submenu as MenuItemConstructorOptions[])
      .map((item) => item.accelerator?.toString().toLowerCase())
      .filter(Boolean)
    expect(accelerators).toEqual(['cmdorctrl+,', 'cmdorctrl+='])
  })
})
