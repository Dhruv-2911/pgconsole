# Spec: release-autoupdate

Module of [CAPABILITY-MAP.md](CAPABILITY-MAP.md). Depends on `release-windows` and
`release-linux` (both implemented; `v0.2.0` is published). Built before `data-export` at
your request. Status: **Approved 2026-12-21.**

## Objective

When a newer pgconsole is published on the fork's Releases page, the installed app offers
it at startup in a small prompt with **Install** and **Remind me later**. Nothing is
downloaded or installed until the user clicks **Install**; then pgconsole downloads the
update, installs it (on Linux after the system's password prompt) and restarts as the new
version, with servers, settings and editor tabs kept.

`v0.3.0` is the first version with the updater. Anyone on `v0.2.0` or `v0.1.0` installs
`v0.3.0` by hand once; from then on, updates come through the app.

### User stories

1. I start pgconsole. If a newer version is published, a prompt says
   "pgconsole 0.3.1 is available. You have 0.3.0." with **Install** and
   **Remind me later**. If there is no newer version, or I'm offline, I see nothing.
2. **Install** on Windows: the update downloads (progress on the taskbar icon), installs
   without the installer's pages, and pgconsole reopens as the new version.
3. **Install** on Ubuntu or Debian: the update downloads, then the system asks for my
   password; pgconsole installs the new `.deb` and reopens as the new version. If I cancel
   the password prompt, nothing is installed, the current version keeps running, and a
   message says the update wasn't installed, with **Try Again** (decision 9).
4. **Remind me later**: pgconsole doesn't ask again at startups during the next 7 days.
5. **Help → Check for Updates…** checks right away, whatever the reminder, and says
   "pgconsole 0.3.0 is the latest version" when there is nothing newer.
6. **Help → Check for Updates at Startup** (a checkbox, on by default) turns the startup
   check off and on.
7. **Maintainer:** the release workflow attaches the files the updater reads to the draft
   release. Users are offered an update only after I publish the draft.

## Scope

**In:** the startup check, the prompt, download and install on Windows (NSIS) and
Linux (`.deb`), the two Help menu items, the files the updater reads in each release, unit
tests, and a CI test of a real update from one version to the next on both systems.

**Out:** periodic checks while the app runs (decision 1); a beta or pre-release channel;
code signing (see Assumptions); release notes inside the prompt; macOS; AppImage, snap or
an apt repository; downgrades.

## Assumptions

1. **Feed: the fork's GitHub Releases.** electron-updater's GitHub provider reads only
   published releases, so a draft is never offered and publishing stays your step.
2. **Unsigned packages, as today (map decision 5).** The updater checks each download
   against the SHA-512 in that release's `latest.yml` / `latest-linux.yml`, but no
   signature: whoever can publish a release on the fork can ship an update. So the guard
   is your GitHub account (two-factor sign-in). Code signing comes later (decision 7).
3. **Download after Install, not before.** The packages are 107–126 MB, so nothing is
   fetched until you click **Install** (as Beekeeper does: its updater has
   `autoDownload = false`).
4. **Install restarts at once.** Clicking **Install** is consent to the restart; there is
   no second "Restart now?" step. Editor tabs are saved as you type, so they come back; a
   query that is running is stopped.
5. **The prompt is a native message box** (decision 6), like the About and crash boxes.
   It works before the page has loaded and needs no new page code. (Beekeeper uses an
   in-page notice in the corner instead.)
6. **The Linux password prompt is the system's own** (`pkexec`, the same box Software
   Updater uses). Its wording is polkit's generic "Authentication is needed to run
   `/bin/bash` as the super user", which pgconsole can't change without installing a
   polkit policy file (out of scope). Without `pkexec` (no desktop), the install fails
   and says so.
7. **"All users" Windows installs** (the installer's non-default choice) get Windows'
   admin prompt when installing an update; "Only for me" installs (the default) don't.

## Design

### Release files (electron-builder and `release.yml`)

- `electron-builder.config.cjs` gets
  `publish: { provider: 'github', owner: 'Dhruv-2911', repo: 'pgconsole' }`. Builds keep
  `--publish never`: electron-builder then writes `resources/app-update.yml` (where to
  look) and, for the `.deb`, `resources/package-type` (how to install) into the app, and
  `latest.yml` / `latest-linux.yml` next to the packages.
- Each job uploads its `latest*.yml` (and the Windows `.blockmap`, so an update downloads
  only the changed parts) with its package; the release job attaches them to the draft.

### The updater (`desktop/`, main process)

- **electron-updater** (new dependency), bundled into `dist/desktop/main.cjs` with the
  rest of the main process. `autoDownload = false`, `autoInstallOnAppQuit = false`.
- **At startup:** a few seconds after the window has loaded, if the app is packaged, the
  startup check is on, and no reminder is pending, check once. No newer version, offline
  or an error: log it, show nothing.
- **Prompt:** "pgconsole {new} is available" / "You have {current}. Install downloads it
  ({size} MB) and restarts pgconsole." On Linux it adds "Your password is asked for to
  install it." Buttons **Install** (default) and **Remind me later**.
- **Install:** download with progress on the taskbar icon; then `quitAndInstall` (silent,
  run after). A failed download or install shows what went wrong, and pgconsole keeps
  running.
- **Remind me later:** stores "not before {now + 7 days}". Startup checks before then are
  skipped.
- **State:** `updates.json` in the data folder (`checkAtStartup`, `remindAfter`), like
  `window-state.json`; a missing or broken file means the defaults.
- **Help menu:** **Check for Updates…** (checks now, ignores the reminder, reports "latest
  version" or an error) and **Check for Updates at Startup** (checkbox).
- **Logs:** update events go to the app's log folder: versions and errors only.

## Tech Stack

electron-updater 6.x (latest `6.8.12`, from the electron-builder project we already use);
Electron 45.8.2, electron-builder 26.18.0, vitest, playwright-core 1.66.1.

## Commands

```
pnpm test --run                     # unit tests, including the update logic
pnpm desktop:pack                   # unpacked Linux app
pnpm desktop:pack:deb               # .deb, with latest-linux.yml
pnpm desktop:pack:win               # Windows installer, with latest.yml (CI)
xvfb-run -a node tests/desktop-smoke/smoke.mjs --exe release/linux-unpacked/pgconsole --out <dir> …
```

## Project Structure

```
desktop/update-policy.ts         when to check, the reminder, the prompt's text (no Electron)
desktop/updater.ts               electron-updater wiring, prompt, download, install
desktop/main.ts, desktop/menu.ts the startup check; the two Help items
electron-builder.config.cjs      publish: github (files for the updater)
.github/workflows/release.yml    upload and attach latest*.yml and the blockmap; the update test
tests/desktop-update-policy.test.ts
tests/desktop-smoke/             the update check against a local feed
build/release-notes.md           "0.3.0 is the last version you install by hand"
```

## Testing Strategy

- **Unit (`desktop/update-policy.ts`):** startup check on/off, reminder before and after
  7 days, a broken `updates.json`, the prompt's text on Windows and Linux.
- **Packaged app, both systems in CI:** the workflow also packs the same build as the
  next patch version and serves its `latest*.yml` and package from a local web server;
  the installed app's `app-update.yml` is pointed at it (test machines only). The test
  answers the prompt the way the crash-dialog check does, and checks:
  - the prompt appears at startup, and nothing downloads before **Install**;
  - **Remind me later**, then a relaunch shows no prompt;
  - **Check for Updates…** offers it again; **Install** downloads, installs and
    relaunches as the next version, with the servers kept.
  - On the Linux runner the password step is allowed without a password by a rule on
    the runner only.
- **Here:** the real Linux install step is not run on your computer without asking first,
  since its password prompt would appear on your screen and install system-wide.
  Screenshots of the real prompt come from Xvfb.

## Boundaries

- **Always:** download only after **Install**; keep the data folders; check the
  download's SHA-512; log versions and errors only; keep `--publish never` in the builds.
- **Ask first:** any other new dependency; checks while the app runs; a beta channel; code signing; any other feed.
- **Never:** install or download without the user's click; allow downgrades; turn off the
  updater's checksum check; pass `--no-sandbox`; send anything to GitHub but the update
  check and download; offer a draft.

## Success Criteria

1. An installed app with a newer published release shows the prompt at startup with
   **Install** and **Remind me later**, and downloads nothing before **Install**.
2. **Install** on Windows installs silently and restarts as the new version; on Linux it
   asks for the password, installs the `.deb` and restarts as the new version. Servers and
   settings are kept on both. A cancelled password prompt leaves the old version running
   and says so.
3. **Remind me later** suppresses startup prompts for 7 days; **Check for Updates…**
   always checks; with **Check for Updates at Startup** off, no update request is made at
   startup.
4. Offline, or with GitHub unreachable, startup shows nothing and the app works as before.
5. Each release has `latest.yml`, `latest-linux.yml` and the Windows `.blockmap` next to
   the packages, and a draft is never offered.
6. The CI update test passes on both systems; no regressions (vitest, `pnpm build`,
   `pnpm test:api`, `tsc -b`, the strict check, touched-file lint, smoke on both systems).

## Decisions (2026-12-21)

1. **Check only at startup** (and when asked from the Help menu).
2. **Install in the app**, on Linux through the system's password prompt, only after the
   user clicks **Install** in the prompt; **Remind me later** so it doesn't nag.
3. **A setting and a menu item:** Check for Updates at Startup, and Help → Check for
   Updates….
4. **`v0.3.0`** ships the updater and `connection-transfer` (after your review).
5. **Remind me later lasts 7 days.**
6. **A native message box** for the prompt.
7. **Unsigned updates for now;** code signing later.
8. **`electron-updater`** is approved as a new dependency.
9. **Try Again on Linux** (2026-12-22, after the first update on your desktop): GNOME on
   Xorg dismissed the password request without showing a prompt (`polkitAuthenticationAgent:
   Failed to show modal dialog`, which happens when another program holds the keyboard and
   mouse). When the request fails in under a second, the message says the prompt couldn't be
   shown and to close any open menus; otherwise it says the prompt was cancelled or
   installing failed. Both offer **Try Again**, which asks for the password again with the
   package already downloaded, and **Later**. Ships with `data-import`.

## Open Questions

None.
