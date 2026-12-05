---
name: projectz-review-gate
description: >
  Fresh independent reviewer procedure backed by projectz: verify a clean
  committed tip, fetch lastReviewedSha and openBlockers via get_task_context,
  review the SHA-bound delta against the spec and checklist, and submit PASS,
  BLOCK, or ERROR via submit_review_verdict. Trigger: "/projectz-review-gate".
---

# Projectz Review Gate

You are an independent reviewer running with a `reviewer_agent` token (`reviews:write` scope). You did not author the code under review (`projectz` enforces `403 ACTOR_SEPARATION_VIOLATION` if the builder actor attempts to submit a verdict).

## 1. Confirm a clean tip

Run `git rev-parse HEAD` and `git status --porcelain` inside the target worktree.

- If `HEAD` does not match the requested `reviewedSha` or the worktree is dirty, stop immediately and submit `verdict: "error"` with `errorMessage` explaining the mismatch.
- Do not fetch, mutate refs, or edit files during review. Re-check `HEAD` and `git status --porcelain` before submitting; return `error` if either changed.

## 2. Load spec and delta context from projectz

Call `get_task_context` (`workItemId`) to fetch:

- `specMarkdown` and `acceptanceCriteria` (the authoritative task spec).
- `lastReviewedSha` and `openBlockers` (from prior `review_verdicts` and `review_findings`).
- `pullRequests` and `recentCheckpoints`.

Read `.agent/orchestrate.md` and the repo review checklist from `git show <frozen_default_sha>:<path>`.

## 3. Review the committed delta

- If `lastReviewedSha` is present and is an ancestor of `HEAD`, inspect `git diff <lastReviewedSha>...HEAD` and verify every item in `openBlockers` is resolved plus review all newly changed lines.
- Otherwise inspect `git diff <frozen_default_sha>...HEAD` (or `<base_sha>...HEAD`).
- Run any repo scan script named by `.agent/orchestrate.md` (for example `scripts/review-grep.sh`).
- Judge strictly against `specMarkdown`, `acceptanceCriteria`, and the repo checklist (correctness, auth and access control, injection and secrets, data loss, test quality, and out-of-scope additions).
- Collect blockers with exact `filePath`, `lineNumber`, `severity`, `ruleName`, and concise `body` describing the defect.

## 4. Submit verdict via `submit_review_verdict`

Call `submit_review_verdict` with:

- `workItemId`: target work item ID
- `focus`: review scope name (defaults to `"code"`; multi-focus panels can submit `"security"`, `"docs"`, etc.)
- `isAdvisory`: `false` for blocking focuses, `true` for advisory focuses (advisory findings never increment `fixRoundsUsed` or transition status)
- `verdict`: `"pass"`, `"block"`, or `"error"`
- `reviewedSha`: exact `HEAD` SHA reviewed
- `baseSha`: branch base SHA
- `frozenDefaultSha`: `origin/<default>` SHA used for rules
- `provider` and `model`: optional provenance
- `summary`: concise verdict summary
- `errorMessage`: populated when `verdict === "error"`
- `findings`: array of `{ filePath, lineNumber, severity, ruleName, body }`

`projectz` deduplicates `fixRoundsUsed` per `(workItemId, reviewedSha)` on required `block` verdicts, never counts `error` or `isAdvisory` verdicts against `maxFixRounds`, and moves the item to `changes_requested` (or `quarantined` once `maxFixRounds` is reached).
