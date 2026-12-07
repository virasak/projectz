---
name: projectz-worker
description: >
  Worker execution procedure backed by projectz: claim a leased work item, read
  context, build in an isolated git worktree, save checkpoints, pause cleanly on
  external waits, run fresh review via projectz-review-gate, and submit for
  review. Trigger: "/projectz-worker".
---

# Projectz Worker

You own one `projectz` work item from claim through checks, fresh independent review, push, and PR submission. Run inside an isolated git worktree and connect to `projectz` `/mcp` using a `builder_agent` token.

## Claim and load context

1. Pick an unblocked item via `list_ready_tasks` (`projectId`, optional `lane`), or inspect the assigned `workItemId`.
2. Call `get_task_context` (`workItemId`) to read `specMarkdown`, `acceptanceCriteria`, `recentCheckpoints`, `pullRequests`, `lastReviewedSha`, `openBlockers`, `media`, `artifactUris`, and `<untrusted_github_data>` comments.
3. If spawned by the Projectz Worker Client with `PROJECTZ_FENCING_TOKEN` already set in the environment (or a pre-claimed `fencingToken` provided in the prompt), the ticket is already leased—skip `claim_task` and pass the provided `fencingToken` to `save_checkpoint`, `renew_lease`, `pause_for_external`, and `submit_for_review`. Otherwise, call `claim_task` (`workItemId`, optional `ttlSeconds`) to acquire an atomic lease and monotonic `fencingToken`. Record the base SHA (`git merge-base HEAD origin/<default>`).
4. Read `.agent/orchestrate.md` and the repo docs it names before making your first edit.

## Implement and checkpoint

- Work on a dedicated branch (`feat/<slug>`, `fix/<slug>`, `chore/<slug>`, or `recommendedBranch` from `claim_task`).
- Work only in your assigned worktree and the paths required by `specMarkdown` and `acceptanceCriteria`.
- If `openBlockers` exist from a prior `BLOCK` verdict, address each listed defect directly.
- Call `save_checkpoint` regularly with `workItemId`, `fencingToken`, `summary`, `filesTouched`, `gitBranch`, `gitHeadSha`, `nextStep`, `turnsUsedDelta`, and `costUsdDelta`.
- Before `expiresAt`, call `renew_lease` with the same `fencingToken` so another worker cannot steal the item.

## External waits (`awaiting_external`)

When your work must wait on an external system (CI workflow, deploy, or remote queue) rather than local execution:

1. Run local checks for work completed so far, commit, and push your branch.
2. Call `pause_for_external` with `workItemId`, `fencingToken`, `externalRef` (such as `run:12345` or PR URL), `checkCommand` (exact command to verify completion), `remainingWork`, and `gitHeadSha`.
3. Stop editing and return. `pause_for_external` releases the lease without consuming `attempts_used`. Linked GitHub check webhooks automatically return the item to `ready` and emit `worker:<KEY> waiting-done` once checks finish.

## PR, screenshots, and fresh review

1. Fetch `origin/<default>`; if new commits touch the same files, merge and rerun checks.
2. Commit cleanly on your branch and push.
3. If rendered UI changed, capture synthetic screenshots and upload them with `projectz-upload-screenshot` (`upload-screenshot.sh <workItemId> ...`), then include the printed Markdown in the PR body.
4. Open a GitHub PR whose body contains `Work-Item: <ITEM_KEY>` (required for `feat/`, `fix/`, and `chore/` branches so `projectz` links the PR to the work item).
5. Trigger an independent `reviewer_agent` running `projectz-review-gate` on the clean committed tip (`HEAD`, `base_sha`, `frozen_default_sha`). Never review your own changes with the builder actor token (`403 ACTOR_SEPARATION_VIOLATION`).
6. If the review verdict is `BLOCK`, fix the named defects, rerun checks, commit, push, and request a delta review against the new `HEAD` (`lastReviewedSha` is tracked in `projectz`). On `ERROR`, retry with another reviewer (uses 0 fix rounds).

## Submit for review

Once checks pass and the independent review panel returns `PASS`, call `submit_for_review` with `workItemId`, `fencingToken`, `summary`, `filesChanged`, `verificationPacket` (`summary`, `testsRun`, `filesChanged`, `diffSummary`, `artifacts`), and `pullRequest` metadata.

If any file in `filesChanged` matches the project's `trustBoundaryGlobs`, `projectz` automatically creates a `trust_boundary` approval gate and moves the item to `awaiting_human_approval`. Otherwise it moves to `in_review`.
