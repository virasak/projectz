---
name: projectz-release
description: >-
  Prepares and publishes a semantic-version release of Agent PM Control Plane
  (projectz) with documentation synced to main. Use when asked to cut a patch,
  minor, or major release, prepare release notes/changelog, sync docs for a
  release, or tag and verify a v* GitHub Release and production Worker deploy.
---

# Projectz Release

Run this workflow to ship a `v*` release of `projectz` with accurate documentation, green CI, published CLI assets, and a verified production deployment.

## 1. Resolve version and release scope

1. Inspect tags, `package.json`, and commits since the latest tag:

   ```bash
   git fetch origin
   git status
   git tag --sort=-v:refname | head -n 10
   git log --oneline <latest-tag>..origin/main
   git diff --stat <latest-tag>..origin/main
   node -p 'JSON.parse(require("fs").readFileSync("package.json", "utf8")).version'
   ```

2. Pick the SemVer target (`patch`, `minor`, or `major`) from the latest `v*` git tag on `origin`. This repo's project releases are `v0.x.y`; the branch or worktree name (for example `projectz_release_v2_bump`) is never a version signal, so ignore any `v2`/`v1` text in it and do not ask about it.
   - Example: after `v0.17.0`, a minor release is `v0.18.0`, a patch is `v0.17.1`, and a major is `v1.0.0`.
   - Only an explicit version in the user's request (for example "release v1.0.0") overrides the computed target. Invoking `/projectz-release <patch|minor|major>` counts as authorization to release and deploy, so do not ask for confirmation.
   - Fast-forward the worktree to `origin/main` first (`git merge --ff-only origin/main`); the worktree's local `main` is often stale.
   - If `package.json` version does not match the target (without leading `v`), update `"version"` in `package.json` and `package-lock.json` (`npm version X.Y.Z --no-git-tag-version`).
   - Pause only if the working tree has unrelated uncommitted changes, the bump kind is not given, or the computed tag already exists.

## 2. Audit live facts from source

Measure counts and features directly from code instead of trusting existing docs:

- **MCP tools:** `grep -nA 1 'server.registerTool(' src/mcp/server.ts`
- **REST routes:** `grep -nE 'app\.(get|post|put|patch|delete|all)\(' src/api/routes.ts`
- **Lifecycle states:** `ALL_WORK_ITEM_STATUSES` in `src/domain/state-machine.ts`
- **Kanban columns:** `KANBAN_COLUMNS` in `web/src/lib/boardDnd.ts`
- **D1 migrations and final tables:** `ls -1 migrations/*.sql` and `grep -n 'CREATE TABLE' migrations/*.sql` (exclude temporary or renamed migration tables such as `0004`)
- **DO SQLite tables:** `grep -n 'CREATE TABLE' src/do/schema.ts`
- **CLI flags and subcommands:** `formatUsage()` in `worker-client/src/config.ts`
- **Test counts:** run the three suites and record exact `passed/total` and suite counts.

## 3. Update all documentation surfaces

Update every affected doc in one consistent sweep:

- `CHANGELOG.md`: add the new `## vX.Y.Z (YYYY-MM-DD)` section covering commits/PRs since the previous tag, plus upgrade notes (for example new D1 migrations or `npm run prepare`).
- `README.md`: architecture table, CLI flags, REST routes, MCP table (`test/guardrails.test.ts` enforces exact parity with `src/mcp/server.ts`), docs links, and repo tree.
- `docs/getting-started.md`, `docs/glossary.md`, and `docs/onboarding-project.md`: new UI views, lifecycle states, CLI flows, endpoints, and error codes.
- `docs/manual/chapters/*.html`, `docs/manual/template.html`, `docs/manual/manual.js`, and `docs/manual/seed-manual-demo.mjs`: counts, chapter text, SVG diagrams, MCP tool table, and `STATECHART_DATA`. Keep Figure 1.2 `.sc-node[data-state]` SVG nodes in `docs/manual/chapters/01-overview.html` 1-to-1 with `STATECHART_DATA` keys in `docs/manual/manual.js` and `ALL_WORK_ITEM_STATUSES` in `src/domain/state-machine.ts`.
- `docs/slides/index.html`: counts (including exact `workerd`, `worker-client`, and `web` test totals), architecture diagram labels, and new feature bullets.
- `.agents/skills/verify-projectz/SKILL.md` and `features/*.md`: UI labels, column counts, status counts, and MCP tool counts.
- Optional UI screenshot refresh: capture updated Light/Dark PNGs under `docs/manual/assets/` and `docs/slides/assets/` when UI layout changed significantly; otherwise explicitly record that PNGs were not recaptured.

## 4. Verify locally before opening the PR

1. Run the verification gate (or split gates if the local sandbox restricts loopback HTTP or `~/.config/.wrangler`):
   - `npm run lint`
   - `npm run typecheck`
   - `npm test` (`workerd`)
   - `npm run test:worker` (may require `BypassSandbox: true` when loopback HTTP is blocked)
   - `npm run test:web`
   - `npm run build:worker`
   - `npm run dry-run` (pass `XDG_CONFIG_HOME=/tmp` if `~/.config/.wrangler` is not writable)
2. Run doc integrity checks:
   - `npx vitest run test/guardrails.test.ts`
   - `npm run build:docs && npm run check:docs` (builds `docs/dist/` and verifies all links, anchors, image assets, and 1-to-1 statechart parity across `01-overview.html`, `manual.js`, and `ALL_WORK_ITEM_STATUSES`)
   - `node --check docs/manual/manual.js && node --check docs/manual/seed-manual-demo.mjs` (`biome.json` intentionally ignores `docs/manual/`, so `biome lint` on those files exits `1` with 0 processed files)
   - Grep `README.md`, `CHANGELOG.md`, `docs/`, and `.agents/skills/verify-projectz/` (excluding `assets/`) for stale counts from the prior release.
3. Dry-run CLI packaging to a temp directory so the worktree stays clean:

   ```bash
   bash scripts/package-cli.sh --version vX.Y.Z --out-dir /tmp/projectz-release-check
   tar -tzf /tmp/projectz-release-check/projectz-cli-vX.Y.Z.tar.gz
   cat /tmp/projectz-release-check/SHA256SUMS.txt
   ```

## 5. Ship via PR, tag `origin/main`, and verify live release

1. Commit doc and version changes on your release branch, push to `origin`, and open a PR against `main`:

   ```bash
   git push -u origin <branch>
   gh pr create --base main --head <branch> --title "docs: update documentation and changelog for vX.Y.Z release" --body "..."
   ```

2. Wait for PR checks (`gh pr checks <PR> --watch --interval 15`), then squash-merge to match repository history:

   ```bash
   gh pr merge <PR> --squash
   git fetch origin
   ```

3. Tag the exact fetched `origin/main` SHA (avoids colliding if `main` is checked out in another git worktree) and push the tag:

   ```bash
   TARGET_SHA=$(git rev-parse origin/main)
   git tag -a vX.Y.Z "$TARGET_SHA" -m "Release vX.Y.Z"
   git push origin vX.Y.Z
   ```

4. Watch both tag workflows until both complete with `success`:
   - `gh run list --limit 6 --json databaseId,workflowName,headBranch,status,conclusion,url`
   - `gh run watch <release-cli-run-id> --exit-status --interval 15` (runs full unsplit `npm run check`, packages CLI assets, publishes GitHub Release)
   - `gh run watch <ci-run-id> --exit-status --interval 15` (applies remote D1 migrations and deploys production Worker)

5. Verify the published GitHub Release (do not request `isLatest`; it is not a supported field on `gh release view --json`) and live health endpoint:

   ```bash
   gh release view vX.Y.Z --json tagName,name,url,isDraft,isPrerelease,assets,publishedAt
   curl -fsS https://projectz.virasak.com/api/v1/health
   ```

   Confirm `isDraft: false`, `isPrerelease: false`, all three assets (`install.sh`, `projectz-cli-vX.Y.Z.tar.gz`, `SHA256SUMS.txt`), and `{"ok":true,...}` from `/api/v1/health`.
