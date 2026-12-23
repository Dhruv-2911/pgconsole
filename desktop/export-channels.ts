// The IPC channels for exports to a file (see export-file.ts), imports from one (see
// import-file.ts) and editor files (see sql-files.ts). The sandboxed preload imports this
// file, so it must import nothing.
export const EXPORT_CHOOSE_CHANNEL = 'pgconsole:export-choose'
export const EXPORT_SHOW_CHANNEL = 'pgconsole:export-show'
export const IMPORT_CHOOSE_CHANNEL = 'pgconsole:import-choose'
export const SQL_FILE_OPEN_CHANNEL = 'pgconsole:sql-file-open'
export const SQL_FILE_SAVE_CHANNEL = 'pgconsole:sql-file-save'
export const SQL_FILE_SAVE_AS_CHANNEL = 'pgconsole:sql-file-save-as'
export const SQL_FILE_CHOOSE_CHANNEL = 'pgconsole:sql-file-choose'
