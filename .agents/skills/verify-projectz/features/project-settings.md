# Project settings

The Project Settings view lets an operator select a per-project VCS provider (`none`, `github`, `gitlab`, `gitea`, or `forgejo`), generate webhook secrets, save encrypted credentials, test outbound API connectivity, and manage connected repositories.

## Sub-features

- `settings-provider-select` switches between `None (Disabled)`, `GitHub`, `GitLab`, `Gitea`, and `Forgejo` and updates the project webhook URL (`/webhooks/projects/:projectId/<provider>`) for active providers (hidden when `None (Disabled)` is selected).
- `settings-secret-generate` generates a random webhook secret via `Generate` and displays the one-time `Generated webhook secret (shown once)` banner on save.
- `settings-vcs-test` calls `POST /api/v1/projects/:projectId/vcs/test` via `Test Connection` and reports live connectivity status.
- `settings-vcs-sync` exposes the `VCS sync` panel (`Dry run`, `Reconcile now` -> `Confirm reconcile`, `Refresh deliveries`, and `Accepted webhook deliveries (N)` when non-empty, or an empty-state message) backed by `POST /api/v1/projects/:projectId/vcs/reconcile-prs` and `GET /api/v1/projects/:projectId/vcs/webhook-deliveries`.
- `settings-repo-crud` adds, toggles `Auto-merge`, and confirms removal of connected repositories (`github`, `gitlab` nested subgroups, `gitea`, `forgejo`).

## How to get to it (user POV)

- Click the `Settings` tab in `Control plane sections`.
- Open `$BASE_URL/?project=CORE&tab=settings` directly.

## Driving it with browser_subagent and curl

Preconditions:

- Isolated instance is running, `verify-env.sh doctor "$RUN_ID"` passed, and `CORE` demo data is seeded (`verify-env.sh seed "$RUN_ID"`).
- `SETTINGS_ENCRYPTION_KEY` is injected by `verify-env.sh start`.

- **Open Project Settings.** Click tab `Settings`. Confirm headings `Project Settings`, `VCS Provider Configuration`, `VCS sync`, and `Connected Repositories` render.
- **Configure provider and generate webhook secret.** Select radio card `GitLab` (or `GitHub`). Ensure `Enable GitLab integration` is checked (it starts pre-checked when switching providers; clicking blindly toggles it off). Click `Generate` next to `Webhook Secret`, and click `Save VCS Settings`. Confirm the `Generated webhook secret (shown once)` status banner and the project webhook URL ending in `/webhooks/projects/$PROJECT_ID/gitlab`.
- **Add and toggle a connected repository.** Under `Add Repository`, select `Provider` `GitLab`, fill `Owner / Group Path` with `acme/platform/team`, `Repository` with `edge-gateway`, `Default Branch` with `main`, and click `Add Repository`. Confirm `acme/platform/team/edge-gateway` appears in `Connected Repositories`, toggle `Auto-merge for acme/platform/team/edge-gateway` to `Enabled`, then click `Remove acme/platform/team/edge-gateway` and `Confirm Remove acme/platform/team/edge-gateway` to clean up.
- **Verify REST parity and secret redaction.** Save the screenshot to `$EVIDENCE_DIR/project-settings.png` and query the VCS and repository endpoints.
  ```bash
  PROJECT_ID=$(curl -fsS "$BASE_URL/api/v1/projects" | jq -r '.projects[] | select(.key == "CORE") | .id')
  curl -fsS "$BASE_URL/api/v1/projects/$PROJECT_ID/vcs" | tee "$EVIDENCE_DIR/vcs-after.json"
  curl -fsS "$BASE_URL/api/v1/projects/$PROJECT_ID/repositories" | tee "$EVIDENCE_DIR/repos-after.json"
  curl -fsS -X POST "$BASE_URL/api/v1/projects/$PROJECT_ID/vcs/reconcile-prs" -H 'Content-Type: application/json' -d '{"dryRun":true}' | tee "$EVIDENCE_DIR/reconcile-prs.json"
  curl -fsS "$BASE_URL/api/v1/projects/$PROJECT_ID/vcs/webhook-deliveries" | tee "$EVIDENCE_DIR/webhook-deliveries.json"
  ```
  Confirm `vcs-after.json` exposes `secretsStatus.hasWebhookSecret == true` without returning plaintext secrets.

## Gotchas

- Saving `None (Disabled)` clears stored VCS config and encrypted secrets in `project_vcs_integrations`.
- Clicking `Test Connection` (only shown when the selected provider matches the saved non-`none` provider) makes an outbound HTTP request to the configured `apiBaseUrl`; in offline runs without a reachable mock or provider endpoint, `Test Connection` returns an error banner (`testResult.ok == false`).
- Removing a repository requires a two-step confirmation (`Remove` followed by `Confirm Remove`).
