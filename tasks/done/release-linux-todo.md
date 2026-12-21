# Tasks: release-linux

Plan: [plan.md](plan.md). Spec: [SPEC-release-linux.md](../SPEC-release-linux.md).
Status: **Approved 2026-12-21.**

---

## Task 1: `.deb` settings and version 0.2.0

**Description:**
- **`electron-builder.config.cjs`:**
  - `deb`: file name `pgconsole_${version}_amd64.${ext}`, maintainer
    `Dhruv Patel <107118562+Dhruv-2911@users.noreply.github.com>` (spec decision 3);
    electron-builder's default dependencies for now (Task 2 adds the missing ones).
  - `extraMetadata.homepage`: `https://github.com/Dhruv-2911/pgconsole`.
- **`package.json`:** `version` `0.2.0`;
  `"desktop:pack:deb": "pnpm build:desktop && electron-builder --config electron-builder.config.cjs --linux deb --x64 --publish never"`.
- **`tests/release-tag.test.ts`:** read the version from `package.json` instead of
  hardcoding `0.1.0`.

**Acceptance criteria:**
- [x] `pnpm desktop:pack:deb` builds `release/pgconsole_0.2.0_amd64.deb` (111.7 MB; electron-builder downloads `fpm` 1.17.0 itself)
- [x] `dpkg-deb --info`: Package `pgconsole`, Version `0.2.0`, Architecture `amd64`, the maintainer, Homepage the fork
- [x] `dpkg-deb --contents`: `/opt/pgconsole/pgconsole`, `/opt/pgconsole/resources/apparmor-profile`, `/usr/share/applications/pgconsole.desktop`, hicolor icons (512×512 only, from `build/icon.png`)
- [x] The `.desktop` entry: Name pgconsole, `Exec=/opt/pgconsole/pgconsole %U`, Icon `pgconsole`, `StartupWMClass=pgconsole`, Category Development
- [x] The release-tag test passes with `v0.2.0` and still refuses wrong tags (red first); `pnpm desktop:pack` still makes the unpacked app (Checkpoint A: smoke 17/17)

**Found while checking (2026-12-21):**
- The first build had an empty short description, `License: unknown` and `Section: default`; now `Desktop app for PostgreSQL`, `Apache-2.0` (the repository's `LICENSE`) and `database`.
- electron-builder warns that `desktopName` isn't set. Not needed: under Xvfb the running window's `WM_CLASS` is `"pgconsole", "pgconsole"`, matching `StartupWMClass`.
- SIGTERM to a fully started app quits cleanly (exit 0 in about 1 s, backend "Shutting down...", no process left), so logout works. SIGTERM in the first second, while `app://pgconsole/` is loading, leaves a blocking "pgconsole couldn't start: ERR_FAILED (-2)" box: `start().catch(fail)` treats the aborted load as a failed start. A `desktop-shell` fix, raised with the user, not done here.

**Verification:** `pnpm desktop:pack:deb`; `dpkg-deb --info/--contents`; the `.desktop` file extracted with `dpkg-deb -x` into the scratchpad; vitest for the tag test

**Dependencies:** None

**Files:** `electron-builder.config.cjs`, `package.json`, `tests/release-tag.test.ts`

**Scope:** S

---

## Task 2: Clean-system check

**Description:**
- **`tests/desktop-smoke/check-deb.sh <deb>`:** for `ubuntu:22.04`, `ubuntu:24.04` and
  `debian:12`, run a container that does `apt-get install ./<deb>` and then `ldd` on
  `/opt/pgconsole/pgconsole` and the shared libraries next to it. It prints PASS or FAIL
  per system with the missing libraries, and exits 1 if any system fails.
- Run it first with the default dependencies (expected to fail on the libraries
  electron-builder's list doesn't name), then add those to `deb.depends`, with the
  `t64` name as an alternative where Ubuntu 24.04 renamed the package.

**Acceptance criteria:**
- [x] With the default dependencies the script fails and names the missing libraries: `libasound.so.2` and `libgbm.so.1` on all three (`libcups.so.2` comes with GTK)
- [x] With the final list it passes on all three systems (8 min here, mostly apt downloads)
- [x] `dpkg-deb --info` shows the final `Depends` line: the default list plus `libgbm1, libasound2t64 | libasound2`

The script pulls an image only when it isn't already local; a Docker Hub timeout had failed a run on images pulled minutes before.

**Verification:** the script, run locally with Docker (red, then green)

**Dependencies:** Task 1

**Files:** `tests/desktop-smoke/check-deb.sh`, `electron-builder.config.cjs`

**Scope:** S

---

## Task 3: Linux release notes and source-archive exclusion

**Description:**
- **`build/release-notes.md`:** a Windows section (today's text) and a Linux section:
  `sudo apt install ./pgconsole_<version>_amd64.deb` (Ubuntu 22.04+, Debian 12+, x64),
  starting it from the app menu or `pgconsole`, data in `~/.config/pgconsole`, the
  keyring note, removal with `sudo apt remove pgconsole`, and that a newer `.deb` installs
  over the old one. The SHA-256 lines stay at the top (the release job writes them).
- **`.gitattributes`:** `SPEC-*.md`, `CAPABILITY-MAP.md`, `tasks/` and `plans/` marked
  `export-ignore` (spec decision 5).

**Acceptance criteria:**
- [x] The notes read correctly with `<version>` filled in (the release job's `sed`); the no-keyring line says what happens (a key file only your user can read), since the warning goes only to the log
- [x] `git archive HEAD | tar -t` lists none of the excluded files, and still lists `src/`, `server/`, `README.md`: 716 files = 736 tracked − 20 excluded. Patterns are root-anchored names (`/tasks`), since a trailing `/` doesn't match in `.gitattributes`

**Verification:** the notes rendered with `sed`; `git archive` after committing

**Dependencies:** None

**Files:** `build/release-notes.md`, `.gitattributes`

**Scope:** XS

---

## Checkpoint A: Linux, local
- [x] All Checkpoint A items in `plan.md`

---

## Task 4: `release.yml` with a Linux job; dry runs

**Description:**
- `git mv .github/workflows/release-windows.yml .github/workflows/release.yml`; name
  "Release"; the path filter lists `release.yml`.
- Job `build-and-test` becomes `windows`, with its steps unchanged; its artifacts are
  named `windows-installer` and `windows-smoke`.
- **Job `linux`** (`ubuntu-24.04`, `contents: read`), as in the spec: install, `pnpm gen`,
  tag check (tags only), `pnpm test --run`, `pnpm desktop:pack:deb` and its SHA-256,
  `dpkg-deb --info`, `check-deb.sh`, the userns restriction on, PostgreSQL 16 started and
  `seed.sql` loaded, `sudo apt-get install`, checks that `/usr/bin/pgconsole`, the
  `.desktop` file and the loaded `pgconsole` AppArmor profile are there, the smoke test
  under `xvfb-run`, `sudo apt-get remove` and the leftover check, and uploads
  `linux-deb` and `linux-smoke` (always, 14 days).
- **Job `release`:** needs `windows` and `linux`; downloads both packages, checks both
  checksums, attaches the four files, and writes both SHA-256 lines above the notes.
- Fixes found by the runs, each as its own commit.

**Acceptance criteria:**
- [x] A dry run on the pushed branch is green in both jobs, and `release` is skipped (run 50776698007, first try)
- [x] The Linux job shows the restriction on, the profile loaded, 17/17 smoke checks, and removal that keeps `~/.config/pgconsole`
- [x] Artifacts: the `.deb` and its SHA-256, Linux screenshots and logs; the Windows artifacts as before
- [x] Upstream's workflows don't run on these pushes: only Release ran

**Verification:** the Actions run (`gh run view`), downloaded artifacts, screenshots looked at

**Dependencies:** Tasks 1–3

**Files:** `.github/workflows/release.yml` (renamed), plus small fixes the runs need

**Scope:** M

---

## Before the tag: quit during startup (user's call, 2026-12-21)

The `desktop-shell` bug found in Task 1: a quit while `app://pgconsole` is loading showed a
blocking "pgconsole couldn't start" box, so the app never exited.

- [x] Smoke check "quitting during startup exits without an error box": it quits from inside the app while the page is still loading (and fails if the page had already loaded). Red on the unfixed app: "did not exit within 10 s"
- [x] Fix in `desktop/main.ts`: `before-quit` sets `quitting`, and `fail()` shows no box once quitting. Smoke 18/18; SIGTERM 0.5, 1 and 2 s after launch exits 0 in about 1 s with no process left; a real startup failure (a file where `logs/` goes) still shows the box
- [x] Green in both CI jobs: run 50779637902 (`886c74e`), Linux and Windows smoke 18/18 with the new check passing on both

---

## Checkpoint B: Both systems
- [x] All Checkpoint B items in `plan.md` (except your desktop check: not reported)
- [x] **Human review before the release tag** (2026-12-21)

---

## Checkpoint C: Complete
- [x] All Checkpoint C items in `plan.md` (publishing the draft is yours)
