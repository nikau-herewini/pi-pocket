# Upstream integration

- `upstream` tracks the source tree of `TannerMidd/pi-pocket:main` without `.github`. Do not add fork changes there.
- `main` is this fork's default branch and contains our changes.
- Custom pull requests must target `main`.
- This fork is rolling: no fork version bumps, Git tags, release branches, GitHub releases, or npm publishing.
- Keep upstream version metadata when integrating source. Identify fork builds by commit SHA or container digest ([policy](../docs/releases.md)).

## Skill-driven sync

Upstream mirroring and integration are handled by the repo-local skill [`.agents/skills/sync-upstream/SKILL.md`](../.agents/skills/sync-upstream/SKILL.md) and its bundled script [`.agents/skills/sync-upstream/scripts/sync-upstream.sh`](../.agents/skills/sync-upstream/scripts/sync-upstream.sh) rather than GitHub Actions workflows.

1. Run `.agents/skills/sync-upstream/scripts/sync-upstream.sh --dry-run` to fetch `TannerMidd/pi-pocket:main` without tags, verify ancestry against the previous `Upstream-Source` trailer, and preview the upstream commit range and diff without `.github`.
2. Run `.agents/skills/sync-upstream/scripts/sync-upstream.sh --push` to push the filtered snapshot commit to `origin/upstream` (never force-pushes or pushes original upstream commits; an upstream history rewrite fails the run).
3. Create an `integrate/upstream-<n>` branch from `origin/main` and merge `origin/upstream` with `git merge --no-ff`.
4. Resolve fork conflicts while keeping `.github/` untouched (`git diff --exit-code origin/main HEAD -- .github`), then run `npm run check`, `npm run lint`, and `npm test`.
5. Push the `integrate/` branch and open a PR targeting `main`.

## Reviewing the sync PR

1. Confirm all PR checks (source checks and Docker smoke test) pass and `.github/` was not overwritten by upstream.
2. Do not put conflict-resolution commits on the filtered `upstream` branch.
3. Use **Create a merge commit**, never squash or rebase. Preserve the snapshot ancestry so later syncs do not propose already-integrated commits again.

Tags are not synced. Local automatic tag fetching is also disabled in this checkout; new clones must configure that separately if desired.
