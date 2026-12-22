// The IPC channels for exports to a file (see export-file.ts) and imports from one (see
// import-file.ts). The sandboxed preload imports this file, so it must import nothing.
export const EXPORT_CHOOSE_CHANNEL = 'pgconsole:export-choose'
export const EXPORT_SHOW_CHANNEL = 'pgconsole:export-show'
export const IMPORT_CHOOSE_CHANNEL = 'pgconsole:import-choose'
