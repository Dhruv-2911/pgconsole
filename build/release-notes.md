pgconsole is a desktop app for PostgreSQL: add your servers, browse and edit data, run SQL, and ask an AI provider of your choice for help. It runs on Windows 10 and 11 (64-bit).

### Install

1. Download `pgconsole-Setup-<version>.exe` below.
2. Windows may show "Windows protected your PC", because the installer isn't signed yet. Select **More info**, then **Run anyway**.
3. Choose **Only for me** (no administrator rights needed) or **Anyone who uses this computer**, pick a folder if you want another one, and finish. pgconsole opens at the end and adds Start-menu and desktop shortcuts.

To check the download, compare its SHA-256 with the one above: in PowerShell, run `Get-FileHash .\pgconsole-Setup-<version>.exe`.

### Your data

Servers, settings and editor tabs are kept in `%APPDATA%\pgconsole`. Passwords and API keys are encrypted with your Windows account.

### Uninstall

Open **Settings → Apps → Installed apps**, find pgconsole and select **Uninstall**. Your servers and settings stay in `%APPDATA%\pgconsole`, so a reinstall brings them back. Delete that folder to remove them too.
