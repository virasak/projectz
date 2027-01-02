# Onboarding a project

This runbook shows how to register a repository (GitHub, GitLab, Gitea, or Forgejo) on a live Agent PM Control Plane deployment (for example `https://projectz.virasak.com`), provision isolated actor tokens for coding and review agents, seed initial work items through `ProjectCoordinatorDO`, and verify both REST API and Remote MCP (`/mcp`) access.

> **Quick install & automated onboarding skill:** Install `projectz-onboard`, `projectz-builder`, `projectz-reviewer`, and all five portable `projectz-*` skills without cloning this repo:
>
> ```bash
> curl -fsSL https://raw.githubusercontent.com/virasak/projectz/main/scripts/install.sh | bash
> ```
>
> Then invoke `/projectz-onboard` ([skills/projectz-onboard/SKILL.md](../skills/projectz-onboard/SKILL.md)) backed by `projectz-onboard` (or [`skills/projectz-onboard/onboard-helper.sh`](../skills/projectz-onboard/onboard-helper.sh) in a local checkout) for an interactive, idempotent workflow covering repo inspection, secret-safe actor/token wiring (`~/.config/projectz/<slug>-tokens.json` at `0600`), tailored `.agent/` rules generation, harness setup, and `/mcp` verification. The steps below remain the manual REST/curl reference.

For initial local setup and production deployment, see [Getting started](getting-started.md). For annotated Web UI walkthroughs and error recovery tables, open the multi-page [Visual user manual](https://virasak.github.io/projectz/manual/) (built from `docs/manual/chapters/` with `npm run build:docs`, also served at `/manual/` on the Worker). For shared terminology and error recovery rules, see [Glossary of terms](glossary.md).

## Prerequisites

- **Deployed Worker origin** (`PM_BASE_URL`) returning HTTP `200` on `GET ${PM_BASE_URL}/api/v1/health`.
- **CLI tools** `curl`, `jq`, and `node` installed locally.
- **Authenticated `wrangler` CLI** only when bootstrapping the first `human` admin actor on a brand-new production database.

Set your target deployment URL and repository slug in your current shell before starting.

```bash
export PM_BASE_URL="https://projectz.virasak.com"
export PROJECT_SLUG="my-app"
```

Confirm the deployment is reachable and running in production auth mode (`devMode` should be `false`).

```bash
curl -fsS "${PM_BASE_URL}/api/v1/health"
curl -fsS "${PM_BASE_URL}/api/v1/config"
```

`projectz-onboard check` prints that health `version` and warns on stderr when the installed CLI bundle is older than the control plane; the command still exits 0.

## Step 1. Bootstrap the first human admin actor (fresh instance only)

A newly deployed production Worker leaves `DEV_BYPASS_AUTH` unset and starts with an empty `actors` table. If you already have an admin Bearer token (`PM_ADMIN_TOKEN`), export it and skip directly to Step 2.

```bash
export PM_ADMIN_TOKEN="<ADMIN_TOKEN>"
```

Otherwise, generate an `apm_` Bearer token locally, insert only its lowercase hex SHA-256 digest (`token_hash`) into remote D1 `agent-pm-db`, save the plaintext token outside any git repository with `0600` permissions, and verify it against `GET /api/v1/me`.

```bash
mkdir -p ~/.config/projectz && chmod 700 ~/.config/projectz

PM_ADMIN_TOKEN=$(node -e 'process.stdout.write("apm_" + require("crypto").randomBytes(32).toString("base64url"))')
ADMIN_HASH=$(node -e 'process.stdout.write(require("crypto").createHash("sha256").update(process.argv[1], "utf8").digest("hex"))' "${PM_ADMIN_TOKEN}")
NOW_ISO=$(date -u +"%Y-%m-%dT%H:%M:%SZ")

cat <<EOF > ~/.config/projectz/admin-token.json
{
  "baseUrl": "${PM_BASE_URL}",
  "actorId": "human-admin",
  "role": "human",
  "token": "${PM_ADMIN_TOKEN}"
}
EOF
chmod 600 ~/.config/projectz/admin-token.json

CI=true npx wrangler d1 execute agent-pm-db --remote \
  --command "INSERT INTO actors (id, display_name, role, token_hash, scopes_json, is_active, created_at) VALUES ('human-admin', 'Admin Operator', 'human', '${ADMIN_HASH}', '[\"*\"]', 1, '${NOW_ISO}');"

curl -fsS -H "Authorization: Bearer ${PM_ADMIN_TOKEN}" "${PM_BASE_URL}/api/v1/me" | jq .
```

## Step 2. Create the project

Admins with `projects:write` scope can click **+ New Project** in the Web UI header (`Create Project` dialog) or call `POST /api/v1/projects`. Creating a project in the Web UI automatically opens its guided **Get Started** checklist (`/?project=<KEY>&tab=get-started`), which tracks all 5 setup steps live (`0/5`–`5/5`) and provides copyable webhook URLs, `projectz-builder setup` / `projectz-reviewer setup` / `projectz-triage setup` commands, `/projectz-onboard`, `projectz-onboard configure-mcp --harness all`, `projectz-onboard smoke-mcp --harness all`, and a collapsible Remote MCP config snippet with placeholder tokens. The checklist stays `0/5`–`5/5`. Only the agent-connected step completes when `connectedCount > 0`, including when no triage daemon is connected. Harness MCP stays unfinished until `projectz-onboard smoke-mcp --harness all` exits 0. Choose a short uppercase `key` matching `^[A-Z][A-Z0-9_]*$` (`2` to `16` characters, such as `PAYMENTS` or `WEBAPP`), define `trustBoundaryGlobs` for sensitive files that must trigger a `trust_boundary` approval gate before review passes, and set default execution budgets.

```bash
PROJECT_JSON=$(curl -fsS -X POST "${PM_BASE_URL}/api/v1/projects" \
  -H "Authorization: Bearer ${PM_ADMIN_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "key": "MYAPP",
    "name": "My App",
    "description": "Control-plane workspace for org/my-app.",
    "trustBoundaryGlobs": [
      "src/auth/**",
      "migrations/**",
      "wrangler.jsonc",
      ".github/workflows/**"
    ],
    "defaultBudget": {
      "maxAttempts": 3,
      "maxFixRounds": 3,
      "maxAgentTurns": 100,
      "maxCostUsd": 5.0
    }
  }')

echo "$PROJECT_JSON" | jq .
export PROJECT_ID=$(echo "$PROJECT_JSON" | jq -er '.project.id')
```

## Step 3. Link the repository and configure VCS

Register the target repository under `PROJECT_ID` with `provider` set to `github`, `gitlab`, `gitea`, or `forgejo`. For GitLab repositories inside nested subgroups, set `owner` to the full group path (for example `"org/group/subgroup"`). If using a GitHub App that is not installed on that repository yet, pass `0` as a placeholder `installationId` and leave `autoMergeEnabled` set to `false` until webhook reconciliation and branch protection checks are active.

```bash
REPO_JSON=$(curl -fsS -X POST "${PM_BASE_URL}/api/v1/projects/${PROJECT_ID}/repositories" \
  -H "Authorization: Bearer ${PM_ADMIN_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "provider": "github",
    "owner": "your-org",
    "repo": "my-app",
    "defaultBranch": "main",
    "installationId": 0,
    "autoMergeEnabled": false
  }')

echo "$REPO_JSON" | jq .
export REPO_ID=$(echo "$REPO_JSON" | jq -er '.repository.id')
```

If using a GitHub App, update `installationId` after installation (and optionally `defaultBranch` or `autoMergeEnabled`) via `PATCH /api/v1/projects/${PROJECT_ID}/repositories/${REPO_ID}` or in the **Settings** tab.

```bash
curl -fsS -X PATCH "${PM_BASE_URL}/api/v1/projects/${PROJECT_ID}/repositories/${REPO_ID}" \
  -H "Authorization: Bearer ${PM_ADMIN_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "installationId": <GITHUB_INSTALLATION_ID>
  }' | jq .
```

To enable webhook verification and PR/MR tracking comments for the project, select `github`, `gitlab`, `gitea`, or `forgejo` in the **Settings** tab or via `PUT /api/v1/projects/${PROJECT_ID}/vcs` (requires `SETTINGS_ENCRYPTION_KEY` in production Worker secrets), and point the provider's webhook URL to `${PM_BASE_URL}/webhooks/projects/${PROJECT_ID}/<provider>`:

- **GitHub (`github`).** Authenticate with either a GitHub App (`appId`, `defaultInstallationId`, `privateKeyPem`) or a Personal Access Token (`accessToken`), and subscribe to `pull_request`, `check_suite`, `check_run`, `pull_request_review`, and `issue_comment`.
- **GitLab (`gitlab`).** Supports GitLab Cloud and self-hosted `apiBaseUrl`, nested subgroup paths (`owner: "org/group/subgroup"`), API token (`accessToken`), and Merge Request webhooks (`Merge request events`, `Pipeline events`, `Comments`).
- **Gitea / Forgejo (`gitea`, `forgejo`).** Configure `apiBaseUrl` and an API token (`accessToken`), and subscribe to `Pull request`, `Pull request review`, `Issue comment`, and `Commit status` / `Status`.

After saving credentials, click **Test Connection** in the **Settings** tab (or call `POST /api/v1/projects/${PROJECT_ID}/vcs/test`) to verify outbound API credentials.

## Step 4. Provision scoped agent actors

Actor separation requires distinct actor IDs for implementation and review. Any non-human actor that attempts `claim-review`, `submit_review_verdict`, or `record_review_finding` on a work item it previously built or leased fails with `403 ACTOR_SEPARATION_VIOLATION`.

Provision `builder_agent`, `reviewer_agent`, and `triage_agent` identities (via the global `/admin` Web UI or `POST /api/v1/actors`, plus `PATCH /api/v1/actors/:actorId`, `rotate-token`, and `revoke-token` for lifecycle management) and save their one-time plaintext tokens into `~/.config/projectz/${PROJECT_SLUG}-tokens.json` with `0600` permissions (never inside a git repository).

```bash
BUILDER_RES=$(curl -fsS -X POST "${PM_BASE_URL}/api/v1/actors" \
  -H "Authorization: Bearer ${PM_ADMIN_TOKEN}" \
  -H "Content-Type: application/json" \
  -d "{
    \"id\": \"${PROJECT_SLUG}-builder\",
    \"displayName\": \"${PROJECT_SLUG} Builder Agent\",
    \"role\": \"builder_agent\",
    \"scopes\": [
      \"projects:read\",
      \"tasks:read\",
      \"tasks:create\",
      \"tasks:claim\",
      \"tasks:write\",
      \"artifacts:read\",
      \"approvals:request\"
    ]
  }")

REVIEWER_RES=$(curl -fsS -X POST "${PM_BASE_URL}/api/v1/actors" \
  -H "Authorization: Bearer ${PM_ADMIN_TOKEN}" \
  -H "Content-Type: application/json" \
  -d "{
    \"id\": \"${PROJECT_SLUG}-reviewer\",
    \"displayName\": \"${PROJECT_SLUG} Reviewer Agent\",
    \"role\": \"reviewer_agent\",
    \"scopes\": [
      \"projects:read\",
      \"tasks:read\",
      \"reviews:write\",
      \"artifacts:read\"
    ]
  }")

TRIAGE_RES=$(curl -fsS -X POST "${PM_BASE_URL}/api/v1/actors" \
  -H "Authorization: Bearer ${PM_ADMIN_TOKEN}" \
  -H "Content-Type: application/json" \
  -d "{
    \"id\": \"${PROJECT_SLUG}-triage\",
    \"displayName\": \"${PROJECT_SLUG} Triage Agent\",
    \"role\": \"triage_agent\",
    \"scopes\": [
      \"projects:read\",
      \"tasks:read\",
      \"tasks:create\",
      \"tasks:write\",
      \"artifacts:read\"
    ]
  }")

mkdir -p ~/.config/projectz && chmod 700 ~/.config/projectz
jq -n \
  --arg baseUrl "$PM_BASE_URL" \
  --arg projectId "$PROJECT_ID" \
  --arg repoId "$REPO_ID" \
  --argjson builder "$BUILDER_RES" \
  --argjson reviewer "$REVIEWER_RES" \
  --argjson triage "$TRIAGE_RES" \
  '{
    baseUrl: $baseUrl,
    mcpEndpoint: ($baseUrl + "/mcp"),
    projectId: $projectId,
    repoId: $repoId,
    actors: {
      ($builder.actor.id): { role: $builder.actor.role, scopes: $builder.actor.scopes, token: $builder.token },
      ($reviewer.actor.id): { role: $reviewer.actor.role, scopes: $reviewer.actor.scopes, token: $reviewer.token },
      ($triage.actor.id): { role: $triage.actor.role, scopes: $triage.actor.scopes, token: $triage.token }
    }
  }' > ~/.config/projectz/${PROJECT_SLUG}-tokens.json
chmod 600 ~/.config/projectz/${PROJECT_SLUG}-tokens.json

export BUILDER_TOKEN=$(jq -er ".actors[\"${PROJECT_SLUG}-builder\"].token" ~/.config/projectz/${PROJECT_SLUG}-tokens.json)
export REVIEWER_TOKEN=$(jq -er ".actors[\"${PROJECT_SLUG}-reviewer\"].token" ~/.config/projectz/${PROJECT_SLUG}-tokens.json)
export TRIAGE_TOKEN=$(jq -er ".actors[\"${PROJECT_SLUG}-triage\"].token" ~/.config/projectz/${PROJECT_SLUG}-tokens.json)
```

## Step 5. Seed initial work items via the REST API

Always create work items through `POST /api/v1/projects/${PROJECT_ID}/work-items` rather than raw D1 `INSERT` statements. The endpoint routes through `ProjectCoordinatorDO`, which allocates sequential `<KEY>-<N>` item keys, detects DAG cycles, and sets initial `specifying`, `ready`, or `blocked` status automatically. Creating an item as `ready` (or moving `specifying` to `ready`) requires non-empty `specMarkdown` and `acceptanceCriteria`.

1. Create an unblocked `ready` task.

   ```bash
   TASK1_JSON=$(curl -fsS -X POST "${PM_BASE_URL}/api/v1/projects/${PROJECT_ID}/work-items" \
     -H "Authorization: Bearer ${PM_ADMIN_TOKEN}" \
     -H "Content-Type: application/json" \
     -d "{
       \"type\": \"chore\",
       \"priority\": 1,
       \"status\": \"ready\",
       \"targetRepoId\": \"${REPO_ID}\",
       \"labels\": [\"setup\", \"ci\"],
       \"title\": \"Add PR template referencing Work-Item key\",
       \"specMarkdown\": \"Add a pull request template prompting contributors and agents to include Work-Item: <KEY>-<N>.\",
       \"acceptanceCriteria\": [
         \"Pull request template exists in default branch\",
         \"Includes Work-Item key instruction\"
       ]
     }")

   export TASK1_ID=$(echo "$TASK1_JSON" | jq -er '.workItem.id')
   ```

2. Create a downstream task blocked by the first one using `blockerIds`. Because it has an unfinished blocker, `ProjectCoordinatorDO` places it in `blocked` until `TASK1_ID` merges on your VCS provider and reaches `done`.

   ```bash
   curl -fsS -X POST "${PM_BASE_URL}/api/v1/projects/${PROJECT_ID}/work-items" \
     -H "Authorization: Bearer ${PM_ADMIN_TOKEN}" \
     -H "Content-Type: application/json" \
     -d "{
       \"type\": \"feature\",
       \"priority\": 2,
       \"status\": \"ready\",
       \"blockerIds\": [\"${TASK1_ID}\"],
       \"targetRepoId\": \"${REPO_ID}\",
       \"labels\": [\"e2e\"],
       \"title\": \"Run end-to-end MCP build and PR verification\",
       \"specMarkdown\": \"Claim this task over /mcp once unlocked, open a PR with Work-Item trailer, and verify webhook reconciliation.\",
       \"acceptanceCriteria\": [
         \"Builder claims task via Remote MCP\",
         \"Merged PR marks item done cleanly\"
       ]
     }" | jq '{id: .workItem.id, itemKey: .workItem.itemKey, status: .workItem.status}'
   ```

## Step 6. Connect coding agents over Remote MCP or worker daemons

Configure three separate MCP server entries (`projectz-triage`, `projectz-builder`, and `projectz-reviewer`) pointing to the same `${PM_BASE_URL}/mcp` URL, each with its own role Bearer token stored in `~/.config/projectz/${PROJECT_SLUG}-tokens.json`, and link the five `skills/projectz-*` skills.

Inside an onboarded repository (`.projectz.json`, `.agent/projectz.json`, or `.agent/orchestrate.md`), `projectz-onboard` resolves `--url`, `--project-id`, and `--slug` automatically (`provision-actors` also falls back to `~/.config/projectz/admin-token.json` for matching `baseUrl` origins when `PM_ADMIN_TOKEN` is unset, and `link-skills` / `configure-mcp` default `--harness` to `all`):

```bash
# Inspect auto-resolved config (never prints tokens)
projectz-onboard show-config

# Zero-argument usage inside an onboarded repository
projectz-onboard link-skills
projectz-onboard configure-mcp

# Or pass explicit flags to override config or target a specific slug/harness
projectz-onboard link-skills --harness all
projectz-onboard configure-mcp --harness all --slug "${PROJECT_SLUG}"

# Contributor fallback from a local projectz repo checkout:
# bash skills/projectz-onboard/onboard-helper.sh show-config
# bash skills/projectz-onboard/onboard-helper.sh link-skills --harness all
# bash skills/projectz-onboard/onboard-helper.sh configure-mcp --harness all --slug "${PROJECT_SLUG}"
```

`configure-mcp` writes three per-role entries into `~/.gemini/config/mcp_config.json`, `~/.claude.json`, `~/.codex/config.toml` (plus a `0600` `~/.config/projectz/${PROJECT_SLUG}-mcp.env` file for Codex `bearer_token_env_var` values), and `~/.grok/config.toml` (`0600`). Pass `--harness antigravity|claude|codex|grok` to target one harness. `show-config --json` reports the configured `runtime`, `builderRuntime`, `reviewerRuntime`, and `triageRuntime`. See [skills/projectz-onboard/SKILL.md](../skills/projectz-onboard/SKILL.md) for `--server-prefix` and per-harness options.

```json
{
  "mcpServers": {
    "projectz-triage": {
      "type": "http",
      "url": "https://projectz.virasak.com/mcp",
      "headers": {
        "Authorization": "Bearer <TRIAGE_TOKEN>"
      }
    },
    "projectz-builder": {
      "type": "http",
      "url": "https://projectz.virasak.com/mcp",
      "headers": {
        "Authorization": "Bearer <BUILDER_TOKEN>"
      }
    },
    "projectz-reviewer": {
      "type": "http",
      "url": "https://projectz.virasak.com/mcp",
      "headers": {
        "Authorization": "Bearer <REVIEWER_TOKEN>"
      }
    }
  }
}
```

When opening pull requests or merge requests against the onboarded repository, agents should use the `recommendedBranch` returned by `claim_task` (`feat/<item-key>` or `fix/<item-key>`, or a branch matching `work/<ITEM_KEY>-*`) and include `Work-Item: <ITEM_KEY>` in the PR/MR description so webhook events reconcile back to the work item.

To run automated builder and reviewer daemons instead of manual MCP sessions, pair the machine with Ed25519 device authorization (`setup`) or reuse the token file resolved inside an onboarded repository, then run `projectz-builder` and `projectz-reviewer` over `/ws/projects/:projectId/worker`:

```bash
# Option A: Pair with Ed25519 device key + QR approval at /device
projectz-builder setup --url "${PM_BASE_URL}" --project "${PROJECT_ID}"
projectz-reviewer setup --url "${PM_BASE_URL}" --project "${PROJECT_ID}"
projectz-triage setup --url "${PM_BASE_URL}" --project "${PROJECT_ID}"

# Option B: Zero-argument inside an onboarded repository (auto-resolves URL, project, and role token)
projectz-worker --roles triage,builder,reviewer
projectz-builder
projectz-reviewer
projectz-triage

# Or pass explicit flags to override config
projectz-builder --url "${PM_BASE_URL}" --project "${PROJECT_ID}" --token "${BUILDER_TOKEN}" --worktree-dir ../worktrees
projectz-reviewer --url "${PM_BASE_URL}" --project "${PROJECT_ID}" --token "${REVIEWER_TOKEN}" --focus code
```

From a local `projectz` repository checkout, build first with `npm run build:worker` and run `npx projectz-worker` / `npx projectz-builder` / `npx projectz-reviewer` / `npx projectz-triage` (or `npm run worker` / `npm run builder` / `npm run reviewer` / `npm run triage`). Use `--runtime <agy|claude|codex|grok|acp|custom>` or a per-role `runtime` in `.projectz.json` to choose the coding agent. For `grok`, run `projectz-onboard link-skills --harness grok` and `projectz-onboard configure-mcp --harness grok` first. Upgrade the CLIs together with the control plane so each run records used tokens, `model`, and effective `effort` (`migrations/0012_usage_effort.sql`). The Web UI shows those facts on desktop Board and List rows, in the shared 5-tab inspector and `/tickets/:itemKey` views, and on Telemetry. The Telemetry roster defaults to online workers, and worker logs open in a right-hand drawer. Below 640px, Board cards and List rows keep key, priority, status, and title.

> **Breaking changes:** In `v0.7.2`, the builder CLI was renamed from `projectz-worker` to `projectz-builder` with `builder` config and `bld-` `clientId` prefix (leftover `"worker"` keys remain rejected as unrecognized). In `PROJZ-129`, the former PM CLI binary was renamed to `projectz-triage` (`triage-cli.js`, `npm run triage`, `PROJECTZ_ROLE=triage`), the `"pm"` config block was renamed to `"triage"` with no legacy alias (keep `"skill": "projectz-pm"`), and a new `projectz-worker` (`worker-cli.js`, `npm run worker`) multi-role supervisor CLI was added. Remove stale `~/.local/bin/projectz-pm` symlinks and re-run the installer.

## Step 7. Verify board, DAG, and live Remote MCP

Confirm the REST board columns, DAG edges, Remote MCP per-role connections (`projectz-triage`, `projectz-builder`, `projectz-reviewer`), and worker/review endpoints return matching state (with blocked items excluded from the ready queue). Run the automated multi-role `/mcp` smoke test (from an onboarded repo, `projectz-onboard smoke-mcp` resolves `--slug` and `--project-id` automatically). An already-linked repository still requires this smoke before onboarding is finished:

```bash
# Auto-resolved inside an onboarded repository (tests token file directly, or pass --harness all)
projectz-onboard smoke-mcp
projectz-onboard smoke-mcp --harness all

# Or pass explicit overrides
projectz-onboard smoke-mcp \
  --slug "${PROJECT_SLUG}" \
  --project-id "${PROJECT_ID}" \
  --harness all
```

(Or `bash skills/projectz-onboard/onboard-helper.sh smoke-mcp ...` from a local checkout.) Since `v0.8.0`, `smoke-mcp --harness all` also checks `~/.grok/config.toml`, so re-run `configure-mcp --harness all` on setups created with an earlier release.

Or check each role and REST endpoint manually:

```bash
curl -fsS -H "Authorization: Bearer ${PM_ADMIN_TOKEN}" \
  "${PM_BASE_URL}/api/v1/projects/${PROJECT_ID}/board" \
  | jq '.columns | with_entries(.value |= length)'

curl -fsS -H "Authorization: Bearer ${PM_ADMIN_TOKEN}" \
  "${PM_BASE_URL}/api/v1/projects/${PROJECT_ID}/dag" \
  | jq '{nodeCount: (.nodes | length), edgeCount: (.edges | length), edges: .edges}'

curl -fsS -H "Authorization: Bearer ${PM_ADMIN_TOKEN}" \
  "${PM_BASE_URL}/api/v1/projects/${PROJECT_ID}/workers" \
  | jq '{counts: .counts, workerCount: (.workers | length)}'

curl -fsS -H "Authorization: Bearer ${PM_ADMIN_TOKEN}" \
  "${PM_BASE_URL}/api/v1/projects/${PROJECT_ID}/worker-logs?limit=10" \
  | jq '{latestId: .latestId, entryCount: (.entries | length)}'

curl -fsS -X POST "${PM_BASE_URL}/mcp" \
  -H "Authorization: Bearer ${TRIAGE_TOKEN}" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"onboard-verify","version":"0.1.0"}}}' \
  > /dev/null

curl -fsS -X POST "${PM_BASE_URL}/mcp" \
  -H "Authorization: Bearer ${TRIAGE_TOKEN}" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "MCP-Protocol-Version: 2025-03-26" \
  -d "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{\"name\":\"get_boot_report\",\"arguments\":{\"projectId\":\"${PROJECT_ID}\",\"roleId\":\"pm-product\"}}}" \
  | sed -n 's/^data: //p' \
  | jq '.result.structuredContent.countsByStatus'

curl -fsS -X POST "${PM_BASE_URL}/mcp" \
  -H "Authorization: Bearer ${BUILDER_TOKEN}" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "MCP-Protocol-Version: 2025-03-26" \
  -d "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"tools/call\",\"params\":{\"name\":\"list_ready_tasks\",\"arguments\":{\"projectId\":\"${PROJECT_ID}\"}}}" \
  | sed -n 's/^data: //p' \
  | jq '.result.structuredContent.items | map({id, itemKey, status, priority})'

curl -fsS -X POST "${PM_BASE_URL}/mcp" \
  -H "Authorization: Bearer ${REVIEWER_TOKEN}" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "MCP-Protocol-Version: 2025-03-26" \
  -d "{\"jsonrpc\":\"2.0\",\"id\":4,\"method\":\"tools/call\",\"params\":{\"name\":\"list_review_tasks\",\"arguments\":{\"projectId\":\"${PROJECT_ID}\"}}}" \
  | sed -n 's/^data: //p' \
  | jq '.result.structuredContent.items | length'
```

## Step 8. Post-onboarding checklist

- **Human Web UI access.** Protect `/` (Web UI) with Cloudflare Access on your Worker hostname and upload `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD` via `wrangler secret put` so engineers sign in to the board without Bearer tokens. Add Cloudflare Access **Bypass** policies for `/api/v1/*`, `/ws/*`, `/mcp`, `/webhooks/*`, and `/media/*` so Bearer-token daemons (`projectz-builder`, `projectz-reviewer`), CLI scripts (`upload-screenshot.sh`, `curl`), Remote MCP clients, VCS webhooks, and public `/media/*` assets reach the Worker directly while browser Web UI sessions authenticate on `/api/v1/*` and `/ws/*` via the verified `CF_Authorization` cookie.
- **Per-project VCS & webhooks.** Ensure `SETTINGS_ENCRYPTION_KEY` is uploaded via `wrangler secret put SETTINGS_ENCRYPTION_KEY`. Select `github`, `gitlab`, `gitea`, or `forgejo` in the **Settings** tab (or `PUT /api/v1/projects/${PROJECT_ID}/vcs`), point the provider webhook at `${PM_BASE_URL}/webhooks/projects/${PROJECT_ID}/<provider>`, and click **Test Connection** (or call `POST /api/v1/projects/${PROJECT_ID}/vcs/test`) to verify outbound API access. For a GitHub App (`Contents` read, `Pull requests` read/write, `Checks` and `Commit statuses` read, `Metadata` read, zero access to GitHub Issues/Projects), update placeholder `installationId: 0` via `PATCH /api/v1/projects/${PROJECT_ID}/repositories/${REPO_ID}` (or the **Settings** tab).
- **Safe auto-merge.** Enable `autoMergeEnabled` on the repository only after verifying branch protection rules and pending `approval_gates` behavior in a test PR/MR.
