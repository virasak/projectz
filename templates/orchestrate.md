# <Project> agent rules (projectz)

Copy this template to `.agent/orchestrate.md` in your target repository and fill in the placeholders. Normal agent runs read the repo copy, not this template.

## Control plane and repo

- Projectz URL: `<https://projectz.example.com>`
- Projectz project key: `<KEY>`
- Projectz project ID: `<PROJECT_ID>`
- Remote: `<origin URL>`
- Default branch: `<main>`
- Delivery: `<GitHub PR | GitLab MR | Gitea/Forgejo PR | commit and push>`
- Draft first: `<yes | no>`
- Package tool and lockfile: `<npm | bun | pnpm>`

## Lanes and work areas

- `<path>`: lane `<product | platform | ...>`, labels `<area>`

## Worktree settings

- Keep the primary checkout clean. Workers run inside isolated git worktrees.
- Branch naming: `feat/<slug>`, `fix/<slug>`, or `chore/<slug>`.
- PR/MR body linking: always include `Work-Item: <ITEM_KEY>` in every PR or MR description so `projectz` links it and reconciles CI and merge webhooks.

## Read before work

Read these files in order from `origin/<default>`:

1. `README.md` or `AGENTS.md`
2. `<product docs>`
3. `<architecture decision records>`

## Agents and actor separation

- Configure three separate MCP server entries pointing to the same `<PM_BASE_URL>/mcp` URL with distinct role tokens (for example via `projectz-onboard configure-mcp --harness all --slug <slug>` when installed from GitHub Releases, or `onboard-helper.sh configure-mcp --harness all --slug <slug>` from a local checkout), then `projectz-onboard smoke-mcp --harness all`:
  - `<prefix>-triage` (default `projectz-triage`, `triage_agent` role) -> `projectz-pm` skill / `projectz-triage` daemon (`get_boot_report`, `search_work_items`, `create_work_item`, `update_work_item`, `poll_lane_events`, `send_role_message`).
  - `<prefix>-builder` (default `projectz-builder`, `builder_agent` role) -> `projectz-builder` skill / `projectz-builder` daemon (`claim_task`, `get_task_context`, `save_checkpoint`, `pause_for_external`, `submit_for_review`).
  - `<prefix>-reviewer` (default `projectz-reviewer`, `reviewer_agent` role) -> `projectz-review-gate` skill / `projectz-reviewer` daemon (`list_review_tasks`, `submit_review_verdict`). Never share the builder token with the reviewer.
- Pair the triage daemon separately with `projectz-triage setup` when you want a websocket triage worker (or run `projectz-worker` to supervise multiple roles in one process). The Get Started badge stays five steps (`0/5`–`5/5`) and does not prove `smoke-mcp`.
- Default PM roleId: `<pm-product>` (use lane-specific IDs such as `pm-platform` only when running concurrent PM sessions).
- At most `<N>` concurrent workers per lane.

## Checks

Run these commands for changed paths before review:

```sh
<type check command>
<lint command>
<test command>
<build command>
```

## Review

- Checklist: `<.agent/review-checklist.md>`
- Mechanical scan: `<scripts/review-grep.sh | checklist table>`
- Required focuses: `<code, security>`
- Advisory focuses: `<docs, style | none>`
- Blocking findings: `<error, critical, checklist violations>`

## Artifacts and PRs

- UI changes require synthetic screenshots uploaded with `projectz-upload-screenshot` (`upload-screenshot.sh <workItemId> ...`).
- Keep PRs scoped to one work item with `Work-Item: <ITEM_KEY>` and `Resolves ...` or summary notes in the body.
