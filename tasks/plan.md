# Implementation Plan: release-linux

Active module: `release-linux` ([SPEC-release-linux.md](../SPEC-release-linux.md),
approved 2026-12-21). Index: [CAPABILITY-MAP.md](../CAPABILITY-MAP.md). Previous module:
[done/release-windows-plan.md](done/release-windows-plan.md).
Detailed tasks: [todo.md](todo.md). Archive both files to `tasks/done/` when the module is done.

Status: **Approved 2026-12-21.** One commit per task on
`feat/desktop-settings`. The branch is pushed for dry runs from Task 4 on (spec decision
5); the release tag is pushed only after your approval at Checkpoint C.

## Overview

1. **The `.deb`, locally:** package settings and version `0.2.0`, built and inspected
   here with `dpkg-deb`. This fails fast if electron-builder can't build a `.deb` at all.
2. **Clean-system check, locally:** a script installs the `.deb` in fresh Ubuntu 22.04,
   Ubuntu 24.04 and Debian 12 containers and checks that every library the app links is
   there. It first fails with electron-builder's default dependencies; the missing ones
   are added until it passes.
3. **Release text:** a Linux section in the release notes, and the `.gitattributes` that
   keeps the specs out of source archives.
4. **Workflow:** `release-windows.yml` becomes `release.yml` with a `linux` job. Dry runs
   until both jobs are green; each fix is its own commit.
5. **Release:** after your desktop check and approval, the tag `v0.2.0`.

The app itself, the Windows job's steps, and upstream's workflows stay unchanged.

## Architecture Decisions

- **One clean-system script for local and CI.** `tests/desktop-smoke/check-deb.sh <deb>`
  runs the three containers with Docker. The same script runs here (no `sudo` needed)
  and in the `linux` job, so a dependency problem shows up before any push.
- **Dependencies are found, not guessed.** The script's `ldd` check decides which
  libraries join electron-builder's default list. A renamed Ubuntu 24.04 package gets its
  old name as an alternative (`libasound2t64 | libasound2`), so one `.deb` installs on
  all three systems.
- **The fork's homepage comes from `extraMetadata`.** electron-builder reads `homepage`
  after applying `extraMetadata`, so the `.deb` (and the Windows uninstall entry) points
  at the fork while `package.json` keeps upstream's `repository` for npm.
- **The installed-app smoke test runs only in CI.** Installing needs `sudo`, and on this
  machine the sandbox needs the package's AppArmor profile, so the installed run happens
  on the runner with the userns restriction turned on. The app's behavior is already
  covered here by the smoke test on `release/linux-unpacked`.
- **The release-tag test reads the version from `package.json`.** Today it hardcodes
  `0.1.0`, so the bump to `0.2.0` would break it; reading the version keeps it working
  for later releases.

## Task List

### Phase 1: The package, locally
- [x] Task 1: `.deb` settings, version `0.2.0`, `desktop:pack:deb`; inspected with `dpkg-deb`
- [x] Task 2: Clean-system check script; dependencies added until it passes on all three systems
- [x] Task 3: Linux release notes; `.gitattributes` export-ignore

### Checkpoint A: Linux, local
- [x] The `.deb` builds; its metadata, files, `.desktop` entry and AppArmor profile are right
- [x] `check-deb.sh` passes on Ubuntu 22.04, Ubuntu 24.04 and Debian 12
- [x] `git archive HEAD` has no `SPEC-*.md`, `CAPABILITY-MAP.md`, `tasks/` or `plans/`
- [x] Full checks: vitest, `pnpm build`, `pnpm test:api`, `tsc -b`, the strict check, touched-file lint
  - 2026-12-21: `.deb` 111.7 MB; `check-deb.sh` PASS ×3; `git archive HEAD` 0 planning files. `pnpm desktop:pack` (so `pnpm build`) ok, and the smoke test on the rebuilt `release/linux-unpacked` 17/17 at 0.2.0 (the packaged `package.json` has the fork's homepage and Apache-2.0). `pnpm test:api` ok; vitest 37 files / 805 tests; `tsc -b`, the strict check, and eslint on the touched files clean.

### Phase 2: Workflow
- [x] Task 4: `release.yml` with `windows`, `linux` and `release` jobs; dry runs until green

### Checkpoint B: Both systems
- [x] A dry run is green: both jobs, with the release job skipped
- [x] Linux screenshots reviewed; `.deb` size recorded
  - 2026-12-21, run 50776698007 (`87b4d45`), green on the first try. Linux: vitest 805; `pgconsole_0.2.0_amd64.deb` 107 MB, SHA-256 `57b1b52d…316184` (checked after download); clean-system check PASS on Ubuntu 22.04, Ubuntu 24.04, Debian 12; `kernel.apparmor_restrict_unprivileged_userns = 1`; apt installed it and the `pgconsole` profile was loaded; smoke 17/17 on `/opt/pgconsole/pgconsole` (so the sandbox started through the profile); `apt remove` left nothing and kept `~/.config/pgconsole`. Windows unchanged: vitest 803 + 2 skipped, installer 125.8 MB, smoke 17/17, uninstall check. Screenshots right; the CI first-run shot is 1280×800 with a repeated header strip because it was taken before the menu bar sized the page (others 1280×773), a capture timing artifact.
- [ ] **Your desktop check:** (not reported; you approved the tag without it, so it stays open) install the dry run's `.deb` with `sudo apt install`, start it from the app menu, see the window under its icon, the key kept as `secret.key.os`, and `sudo apt remove pgconsole` keeping `~/.config/pgconsole`
- [x] **Human review before the release tag** (2026-12-21: "yes, push the v0.2.0 tag", after the startup-quit fix you asked for)

### Checkpoint C: Complete
- [x] With your approval, tag `v0.2.0` pushed; the draft has both packages, both SHA-256s and notes for both systems; you publish it
  - Annotated tag on `a9c24ea`. Run 50780757832: tag check passed in both jobs; vitest (Linux 805, Windows 803 + 2 skipped); clean-system check ×3; smoke 18/18 on both installed apps; uninstall and removal checks; both checksums OK; draft "pgconsole 0.2.0" with `pgconsole-Setup-0.2.0.exe` (`d277a5f2…0b0585`), `pgconsole_0.2.0_amd64.deb` (`287c53dd…501b3f`), both `.sha256` files, and the notes. GitHub's asset digests equal the SHA-256s in the notes. Publishing is yours.
- [x] The `v0.2.0` "Source code" zip has no specs, map, `tasks/` or `plans/` (downloaded: 873 entries, 0 planning files; `README.md`, `LICENSE`, `desktop/`, `.gitattributes` present)
- [x] All 6 spec success criteria checked, with evidence; `CAPABILITY-MAP.md` and `.claude/CLAUDE.md` updated; branch pushed
  - 1 Linux dry run (Task 4); 2 Windows unchanged and green; 3 the draft above; 4 your desktop check: **not reported**; 5 source zip above; 6 on Linux after the fix: `pnpm build`, `pnpm test:api`, vitest 805, `tsc -b`, the strict check and touched-file lint pass, and compared with `main` only `release.yml` is added under `.github/workflows/`.

## Parallelization

Done in order in one session. Task 2 needs Task 1's `.deb`. Task 3 is independent but
small. Task 4 needs all three.

## Risks and Mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| electron-builder can't build a `.deb` here (it downloads its own `fpm`) | High | Task 1 builds it first; if `fpm` fails locally, build in the CI job only and inspect the artifact |
| A `t64` alternative doesn't resolve on one system | Med | The clean-system script runs all three systems locally before any push |
| The runner's AppArmor doesn't load the profile, so the sandbox fails | High | The job checks that the profile is loaded before the smoke test, and prints the reason if not; no `--no-sandbox` fallback |
| `sysctl` can't set the userns restriction on the runner | Low | The job fails loudly rather than testing without it |
| The version bump breaks `tests/release-tag.test.ts` | Low | Task 1 makes that test read the version from `package.json` |
| Your installed `.deb` shares `~/.config/pgconsole` with `pnpm desktop` | Low | Expected (same app, same data); said in the desktop check |
