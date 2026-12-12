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

- PM sessions use `triage_agent` credentials and the `projectz-pm` skill (`get_boot_report`, `search_work_items`, `create_work_item`, `update_work_item`, `poll_lane_events`, `send_role_message`).
- Default PM roleId: `<pm-product>` (use lane-specific IDs such as `pm-platform` only when running concurrent PM sessions).
- Workers use `builder_agent` credentials (`projectz-worker` daemon or manual MCP) and the `projectz-worker` skill (`claim_task`, `get_task_context`, `save_checkpoint`, `pause_for_external`, `submit_for_review`).
- Reviewers use a separate `reviewer_agent` credential (`projectz-reviewer` daemon or manual MCP) and the `projectz-review-gate` skill (`list_review_tasks`, `submit_review_verdict`). Never share the builder token with the reviewer.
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
