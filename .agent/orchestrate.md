# ProjectZ agent rules (projectz)

This repository dogfoods `projectz` on itself.

## Control plane and repo

- Projectz URL: `https://projectz.virasak.com`
- Projectz project key: `PROJZ`
- Projectz project ID: `01M98QBSESQPNKF2XVP5A3RWE5`
- Projectz repo ID: `01M98QDC8HW2TW6XB74NFH3B8V`
- Remote: `https://github.com/virasak/projectz.git`
- Default branch: `main`
- Delivery: `GitHub PR`
- Draft first: `no`
- Package tool and lockfile: `npm` (`package-lock.json`)
- Repo config: `.projectz.json` (non-secret project metadata and daemon defaults; never commit plaintext `token` keys; inspect resolved settings with `projectz-onboard show-config` or `projectz-worker|projectz-builder|projectz-reviewer|projectz-triage config`)

## Lanes and work areas

- `src/`, `migrations/`, `wrangler.jsonc`, `.github/workflows/`, `scripts/`: lane `platform`, labels `worker,api,do,mcp,vcs,db,ci`
- `web/`: lane `product`, labels `web,ui`
- `worker-client/`: lane `worker-client`, labels `worker-client,cli`
- `skills/`, `templates/`, `.agent/`, `.agents/`, `docs/`, `README.md`, `CHANGELOG.md`: lane `docs-skills`, labels `docs,skills`

## Worktree settings

- Keep the primary checkout clean. Workers run inside isolated git worktrees.
- Fresh-worktree setup: run `npm ci` if `node_modules/` is missing, or `npm run prepare` if `node_modules/` is installed, so gitignored skills under `.agents/skills/` and `.claude/skills/` exist.
- Branch naming: `feat/<slug>`, `fix/<slug>`, or `chore/<slug>`.
- PR/MR body linking: always include `Work-Item: <ITEM_KEY>` in every PR description so `projectz` links it and reconciles CI and merge webhooks.

## Read before work

Read these files in order from `origin/main`:

1. `AGENTS.md`
2. `README.md`
3. `docs/glossary.md`

## Agents and actor separation

- Configure three separate MCP server entries pointing to `https://projectz.virasak.com/mcp` with distinct role tokens (`projectz-onboard configure-mcp --harness all`; verify with `projectz-onboard smoke-mcp --harness all`):
  - `projectz-triage` (`triage_agent` role) -> `projectz-pm` skill / `projectz-triage` daemon (`get_boot_report`, `search_work_items`, `create_work_item`, `update_work_item`, `poll_lane_events`, `send_role_message`).
  - `projectz-builder` (`builder_agent` role) -> `projectz-builder` skill / `projectz-builder` daemon (`claim_task`, `get_task_context`, `save_checkpoint`, `pause_for_external`, `submit_for_review`).
  - `projectz-reviewer` (`reviewer_agent` role) -> `projectz-review-gate` skill / `projectz-reviewer` daemon (`list_review_tasks`, `claim_review`, `renew_review`, `release_review`, `record_review_finding`, `submit_review_verdict`). Never share the builder token with the reviewer.
- Default PM roleId: `pm-product` (use lane-specific IDs such as `pm-platform` only when running concurrent PM sessions).
- At most `2` concurrent workers per lane.

## Checks

Run the full verification gate before review:

```sh
npm run check
```

`npm run check` runs `npm run lint`, `npm run typecheck`, `npm test`, `npm run test:worker`, `npm run test:web`, `npm run build:worker`, and `npm run dry-run` in sequence.

To verify Vitest V8 coverage thresholds (`src/domain/**`, `src/services/**`), run `npm run test:coverage` sequentially per `AGENTS.md`.

For live Worker, Solid SPA, REST API, or Streamable HTTP MCP behavior changes, also follow `.agents/skills/verify-projectz/SKILL.md` using isolated local Wrangler state.

## Review

- Checklist: `.agent/review-checklist.md`
- Mechanical scan: `npm run check`
- Required focuses: `code`, `security`
- Advisory focuses: `docs`
- Blocking findings: `error`, `critical`, `AGENTS.md` architecture invariant violations, or `.agent/review-checklist.md` violations

## Artifacts and PRs

- UI changes require synthetic screenshots uploaded with `projectz-upload-screenshot` (`bash skills/projectz-upload-screenshot/upload-screenshot.sh <workItemId> ...`).
- Keep PRs scoped to one work item with `Work-Item: <ITEM_KEY>` and a concise summary in the body.
