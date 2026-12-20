---
name: sync-upstream
description: Mirror upstream TannerMidd/pi-pocket into the filtered upstream branch (without .github) and integrate it into main via an integrate/ PR, resolving fork conflicts and verifying checks.
---

# Sync Upstream

Use this skill to sync `TannerMidd/pi-pocket:main` into this fork without importing `.github`, tags, or release bumps.

## Rules

- Never push directly to `main` or add conflict-resolution commits to `upstream`.
- Never import upstream `.github` changes. Confirm with `git diff --exit-code origin/main HEAD -- .github`.
- Always integrate on a separate `integrate/upstream-<n>` branch and open a PR targeting `main`.
- Merge with a **merge commit** (never squash or rebase) so filtered `upstream` ancestry is preserved.
- This fork is rolling: keep upstream version metadata; do not bump fork versions or create tags/releases.

## Procedure

### 1. Preflight

1. Confirm the working tree is clean (`git status -sb`).
2. Fetch `origin` (`git fetch --no-tags origin`).
3. Check for existing open `integrate/` or `upstream` PRs on `nikau-herewini/pi-pocket` before starting a duplicate sync.

### 2. Mirror upstream (when refreshing the `upstream` branch)

Run the bundled script in dry-run mode first to see the upstream commit range and diff stat without pushing:

```bash
.agents/skills/sync-upstream/scripts/sync-upstream.sh --dry-run
```

- If there are no source changes outside `.github`, stop and report that `upstream` is already up to date.
- If there are changes, push the filtered snapshot commit to `origin/upstream`:

```bash
.agents/skills/sync-upstream/scripts/sync-upstream.sh --push
```

### 3. Integrate on a new branch

1. Create a branch from `origin/main`, e.g. `git checkout -b integrate/upstream-<n> origin/main`.
2. Merge `origin/upstream` without fast-forwarding:

```bash
git merge --no-ff origin/upstream
```

3. Use the commit list printed by `sync-upstream.sh` (or `git log --oneline <prev>..<target>` from the `Upstream-Source` trailers) to understand upstream intent while resolving conflicts.

### 4. Resolve conflicts

- **`.github/`**: always keep this fork's version untouched.
- **Deleted non-Docker files** (e.g. `nix/`, `packaging/`, `updates.ts`, `npm-*.ts`, `docs/macos.md`, `docs/windows.md`, `docs/desktop-app.md`, `docs/running.md`): keep deleted unless a new upstream change requires reconsidering it.
- **Superseded fork overrides**: if upstream now provides the feature/fix natively, prefer upstream and drop the fork override.
- **Core & doc files**: preserve the fork's Docker-only behavior and minimal hooks; avoid importing unrelated fork prose changes.

### 5. Verify

Run all checks after resolving conflicts:

```bash
git diff --exit-code origin/main HEAD -- .github
npm run check
npm run lint
npm test
```

### 6. Deliver

1. Push the `integrate/upstream-<n>` branch to `origin`.
2. Open (or update) a PR against `main` summarizing:
   - The `Upstream-Source` commit range and upstream version (if changed)
   - Conflicts resolved and any non-obvious decisions
   - Check results (`check`, `lint`, `test`)
3. Remind the reviewer to **Create a merge commit** (not squash or rebase).

## Maintenance

When a sync reveals a new recurring conflict pattern or a fork override is retired, update this file in a follow-up or the same PR so future runs stay fast and consistent.
