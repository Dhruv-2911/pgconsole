pgconsole is a desktop app for PostgreSQL: add your servers, browse and edit data, run SQL, import CSV, TSV, Excel and JSON files into new or existing tables, export whole tables and query results to CSV, Excel and other formats, and ask an AI provider of your choice for help. It runs on Windows 10 and 11, Ubuntu 22.04 and later, and Debian 12 and later (64-bit).

To check a download, compare its SHA-256 with the one above: in PowerShell, `Get-FileHash .\<file>`; on Linux, `sha256sum <file>`.

## Updates

From 0.3.0 on, pgconsole looks for a new version when it starts and asks before doing anything: **Install** downloads it and restarts pgconsole (on Ubuntu and Debian, after your password), and **Remind me later** asks again in 7 days. **Help → Check for Updates…** checks at any time, and **Help → Check for Updates at Startup** turns the check off. On 0.2.0 or earlier, install this version by hand once, as below.

## Windows

1. Download `pgconsole-Setup-<version>.exe` below.
2. Windows may show "Windows protected your PC", because the installer isn't signed yet. Select **More info**, then **Run anyway**.
3. Choose **Only for me** (no administrator rights needed) or **Anyone who uses this computer**, pick a folder if you want another one, and finish. pgconsole opens at the end and adds Start-menu and desktop shortcuts.

Servers, settings and editor tabs are kept in `%APPDATA%\pgconsole`. Passwords and API keys are encrypted with your Windows account.

To uninstall, open **Settings → Apps → Installed apps**, find pgconsole and select **Uninstall**. Your servers and settings stay in `%APPDATA%\pgconsole`, so a reinstall brings them back. Delete that folder to remove them too.

## Ubuntu and Debian

1. Download `pgconsole_<version>_amd64.deb` below.
2. In a terminal, in the download folder, run `sudo apt install ./pgconsole_<version>_amd64.deb`. apt also installs any system libraries pgconsole needs.
3. Open pgconsole from the app menu, or run `pgconsole`.

A newer `.deb` also installs over the old one the same way.

Servers, settings and editor tabs are kept in `~/.config/pgconsole`. Passwords and API keys are encrypted with your desktop keyring (GNOME Keyring or KWallet). Without a keyring, the encryption key is kept in a file in that folder that only your user can read.

To uninstall, run `sudo apt remove pgconsole`. Your servers and settings stay in `~/.config/pgconsole`, so a reinstall brings them back. Delete that folder to remove them too.
