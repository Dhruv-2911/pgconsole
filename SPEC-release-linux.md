# Spec: release-linux

Module of [CAPABILITY-MAP.md](CAPABILITY-MAP.md). Depends on `release-windows`
(implemented; `v0.1.0` is a draft release). Status: **Approved 2026-12-21.**

## Objective

Ubuntu and Debian users download one `.deb` from the same GitHub release as the Windows
installer and install pgconsole like any Linux program: an entry in the app menu, a
`pgconsole` command, and removal with `apt`. The same release workflow builds the `.deb`,
installs it on an Ubuntu 24.04 runner and tests the installed app before any release
exists.

### User stories

1. I download `pgconsole_<version>_amd64.deb` from the fork's Releases page and run
   `sudo apt install ./pgconsole_<version>_amd64.deb`. apt pulls in any missing system
   libraries.
2. pgconsole appears in the app menu with its icon, and `pgconsole` starts it from a
   terminal. Its window groups under that icon in the dock.
3. On Ubuntu 24.04 it starts with Chromium's sandbox on, with no `--no-sandbox` and no
   AppArmor change on my part.
4. pgconsole works as on Windows: first-run screen, add a server, query, AI chat.
   Passwords and API keys are protected by the desktop keyring (GNOME Keyring or KWallet).
   Without a keyring, pgconsole falls back to a key file and says so, as today.
5. `sudo apt remove pgconsole` removes the program but keeps my servers and settings in
   `~/.config/pgconsole`, so a reinstall brings them back.
6. **Maintainer:** I push the tag `v<version>`. The draft release has the Windows
   installer and the `.deb`, each with its SHA-256, and install notes for both. If any
   Windows or Linux test fails, no release is created.

## Scope

**In:**
- The release workflow builds, installs and tests a `.deb` next to the Windows installer,
  and the draft release carries both.
- electron-builder settings for the `.deb`: package metadata, dependencies, file name.
- A clean-system install check: the `.deb` installs in fresh Ubuntu 22.04, Ubuntu 24.04
  and Debian 12 containers, and every library the app links is then present.
- The existing smoke test, run on the installed `.deb` under `xvfb-run`.
- Release notes with a Linux section.
- A `.gitattributes` that keeps the specs, the capability map, `tasks/` and `plans/` out of
  GitHub's "Source code" archives (decision 5). They stay in the repository.

**Out:**
- AppImage, rpm, snap, Flatpak, arm64.
- An apt repository, so no updates through `apt upgrade`. A newer `.deb` installs over the
  old one. Updates come with `release-autoupdate`.
- Signing the `.deb`.
- The Ubuntu 24.04 desktop checks that need a real session (keyring storage, dock
  grouping): those are a manual check on your machine (Testing Strategy).

## Assumptions

1. **Runner:** `ubuntu-24.04`, x64. Its image has PostgreSQL 16 installed with the
   service disabled, and Docker (runner image docs, checked). The job starts PostgreSQL.
2. **Supported systems:** Ubuntu 22.04 and later, Debian 12 and later, x64. The package
   has no native Node modules (Task 1 of `release-windows` found no `app.asar.unpacked`),
   so the build host's glibc doesn't matter.
3. **Install layout** (electron-builder's `.deb`):
   - the app in `/opt/pgconsole/`, and `/usr/bin/pgconsole` through
     `update-alternatives`;
   - `/usr/share/applications/pgconsole.desktop` and icons in
     `/usr/share/icons/hicolor/` made from `build/icon.png`;
   - package name `pgconsole`, Category Development.
4. **Sandbox on Ubuntu 24.04:** Ubuntu restricts unprivileged user namespaces, which
   Chromium's sandbox uses. electron-builder 26.18's `.deb` ships an AppArmor profile
   (`/etc/apparmor.d/pgconsole`, `userns` for `/opt/pgconsole/pgconsole`) and loads it on
   install; removal unloads and deletes it. Ubuntu 22.04 and Debian 12 don't restrict
   user namespaces, so the profile is skipped there. Your dev profile `pgconsole-dev`
   covers other paths, so both can be installed.
5. **Dependencies:** electron-builder's default list (`libgtk-3-0`, `libnss3`,
   `libsecret-1-0`, …). The Electron binary also links `libasound.so.2`, `libgbm.so.1`
   and `libcups.so.2`, which that list doesn't name. Any library the clean-system check
   finds missing is added, with the Ubuntu 24.04 `t64` package name as an alternative
   where it was renamed (`libasound2t64 | libasound2`).
6. **Data** stays in `~/.config/pgconsole`. Removing or purging the package never touches
   home folders.
7. **Version:** the `.deb` ships in the next release, `v0.2.0` (decision 1).

## Design

**Workflow:** `.github/workflows/release-windows.yml` becomes `release.yml` ("Release"),
with the same triggers (tags `v*`, `feat/**` pushes on the same paths, manual).

| Job | Runner | Permissions | What it does |
|---|---|---|---|
| `windows` | `windows-2025` | `contents: read` | Today's `build-and-test`, unchanged |
| `linux` | `ubuntu-24.04` | `contents: read` | Below |
| `release` | `ubuntu-latest` | `contents: write` | Tags only; needs both. A draft with both packages |

**Job `linux`:**
1. Check out; pnpm 10.34.5; Node 22.24.0 with the pnpm cache; `pnpm install
   --frozen-lockfile`; `pnpm gen`.
2. On a tag: stop unless the tag is `v` + the `package.json` version.
3. `pnpm test --run`.
4. `pnpm desktop:pack:deb` → `release/pgconsole_<version>_amd64.deb`, and its SHA-256.
5. Package check: `dpkg-deb --info` shows package `pgconsole`, the version, `amd64`, the
   maintainer and the dependencies; `dpkg-deb --contents` has the app, the `.desktop`
   file, the icons and the AppArmor profile.
6. Clean-system check: in `ubuntu:22.04`, `ubuntu:24.04` and `debian:12` containers,
   `apt-get install ./<deb>` succeeds and `ldd /opt/pgconsole/pgconsole` reports no
   missing library.
7. Set `kernel.apparmor_restrict_unprivileged_userns=1`, as on a stock Ubuntu 24.04
   desktop, so the sandbox depends on the package's AppArmor profile.
8. Start PostgreSQL and load `tests/desktop-smoke/seed.sql`.
9. `sudo apt-get install ./<deb>`; check `/usr/bin/pgconsole`, the `.desktop` file and
   that the `pgconsole` AppArmor profile is loaded.
10. The smoke test against `/opt/pgconsole/pgconsole` under `xvfb-run`. Electron stops
    at startup if the sandbox can't start, so its first check also proves the sandbox.
11. `sudo apt-get remove pgconsole`; check that `/opt/pgconsole`, `/usr/bin/pgconsole` and
    `/etc/apparmor.d/pgconsole` are gone and a marker file in `~/.config/pgconsole` is
    kept.
12. Upload the `.deb`, its SHA-256, screenshots and logs (14 days, whatever the outcome).

**Job `release`:** as today, but it needs `windows` and `linux`, downloads both packages,
checks both checksums, attaches all four files, and puts both SHA-256s and
`build/release-notes.md` at the top of the notes.

**Package settings** (`electron-builder.config.cjs`):
- `deb`: file name `pgconsole_${version}_amd64.deb`; maintainer (decision 3); the
  dependencies from assumption 5.
- Homepage `https://github.com/Dhruv-2911/pgconsole`. `package.json` points at upstream,
  and its `repository` stays as is for npm, so the fork's URL is set only in the
  package.
- `package.json` script: `"desktop:pack:deb": "pnpm build:desktop && electron-builder
  --config electron-builder.config.cjs --linux deb --x64 --publish never"`.

**Release notes:** `build/release-notes.md` gets a Windows section (today's text) and a
Linux section: `sudo apt install ./pgconsole_<version>_amd64.deb`, where data lives, the
keyring note, removal, and that a newer `.deb` installs over the old one.

## Tech Stack

No new dependencies. electron-builder 26.18.0 (`deb` target; it downloads its own `fpm`),
Electron 45.8.2, pnpm 10, Node 22, `playwright-core` 1.66.1. Actions as in
`release-windows`, pinned by commit; `ubuntu:22.04`, `ubuntu:24.04` and `debian:12`
images for the clean-system check.

## Commands

```
pnpm desktop:pack:deb              # release/pgconsole_<version>_amd64.deb
dpkg-deb --info release/pgconsole_<version>_amd64.deb      # metadata and dependencies
pnpm desktop:smoke --exe /opt/pgconsole/pgconsole --out <dir>   # after installing; under xvfb-run -a
git tag v<version> && git push origin v<version>          # release (after approval)
```

## Project Structure

```
.github/workflows/release.yml   renamed from release-windows.yml; jobs windows, linux, release
electron-builder.config.cjs     + deb settings
build/release-notes.md          + Linux section
package.json                    + desktop:pack:deb; version 0.2.0
.gitattributes                  export-ignore for SPEC-*.md, CAPABILITY-MAP.md, tasks/, plans/
```

## Testing Strategy

- **Locally:** `pnpm desktop:pack:deb`, `dpkg-deb --info/--contents`, and the
  clean-system check in Docker. No `sudo` on your machine is needed for these.
- **CI:** the `linux` job above, in dry runs on the feature branch (as decision 4 of
  `release-windows`), then with the release tag.
- **Manual, on your Ubuntu 24.04 desktop (Checkpoint B):** install the `.deb` from the dry
  run with `sudo apt install`, start pgconsole from the app menu, check that its window
  groups under the menu icon, that the key is kept as `secret.key.os` (keyring), and that
  `sudo apt remove pgconsole` keeps `~/.config/pgconsole`. It uses the same data folder as
  `pnpm desktop`.

## Boundaries

- **Always:** build and test both packages before any release; drafts only; fewest
  permissions per job; pin action versions; upload screenshots and logs from every run.
- **Ask first:** pushing a release tag or publishing a release; any new dependency;
  changing upstream's workflows; any `sudo` command on your machine.
- **Never:** `--no-sandbox` or a SUID `chrome-sandbox` where user namespaces work;
  secrets in the repository or logs; committing built packages; letting a tag trigger
  npm, Docker or Cloudflare publishing.

## Success Criteria

1. **Linux dry run passes on `ubuntu-24.04`:** vitest, the `.deb` build, the package
   check, the clean-system check on all three systems, install with the userns
   restriction on, every smoke-test check on the installed app, and removal that keeps
   `~/.config/pgconsole`. The `.deb`, its SHA-256, screenshots and logs are uploaded.
2. **Windows unchanged:** the `windows` job still passes.
3. **Release:** a matching tag gives one draft release titled `pgconsole <version>` with
   the installer, the `.deb`, both SHA-256s, notes for both systems and generated notes.
   A failure in either job means no release.
4. **Your desktop:** the manual check above passes.
5. **Source archives:** `git archive` of the release commit, and the `v0.2.0` "Source code"
   zip, hold no `SPEC-*.md`, `CAPABILITY-MAP.md`, `tasks/` or `plans/`.
6. **No regressions:** `pnpm build`, `pnpm test:api`, full vitest, the strict type check
   and touched-file lint pass on Linux; upstream's workflows are unchanged.

## Decisions (2026-12-21)

1. **Version:** the `.deb` ships in `v0.2.0`, with the Windows installer. The `v0.1.0` draft
   is published as Windows-only.
2. **One workflow:** `release-windows.yml` becomes `release.yml`, so one tag makes one
   release with both packages.
3. **Maintainer field:** `Dhruv Patel <107118562+Dhruv-2911@users.noreply.github.com>`,
   the GitHub noreply address already on the commits.
4. **Supported systems:** Ubuntu 22.04+ and Debian 12+ on x64, checked in clean
   containers; the full smoke test on Ubuntu 24.04 only.
5. **Source archives:** a `.gitattributes` marks `SPEC-*.md`, `CAPABILITY-MAP.md`,
   `tasks/` and `plans/` `export-ignore`, so release "Source code" zips leave them out
   from `v0.2.0` on. They stay in the repository and on GitHub. Dry runs on the feature
   branch are allowed as in `release-windows` (build and test only).
