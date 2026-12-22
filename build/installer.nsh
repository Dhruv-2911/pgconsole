; Included in the Windows installer by electron-builder (nsis.include in electron-builder.config.cjs).

; Chromium's sandboxed processes read the app's files with a restricted token. When the
; install folder inherits an entry for an AppContainer package SID (some PCs have one on
; AppData\Local\Programs), Windows denies that token unless the folder also grants ALL
; APPLICATION PACKAGES, and Electron stops at startup before any window. Program Files
; grants it already; a per-user or chosen folder may not. This is the grant Electron's own
; startup message asks for. It runs on every install and update.
!macro customInstall
  nsExec::Exec '"$SYSDIR\icacls.exe" "$INSTDIR" /grant *S-1-15-2-1:(OI)(CI)(RX) /Q'
  Pop $0
!macroend
