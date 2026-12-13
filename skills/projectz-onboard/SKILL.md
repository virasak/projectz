---
name: projectz-onboard
description: >
  Onboard any target git repository onto a live or local projectz control plane:
  inspect repo layout, link or create project and VCS config, provision or wire
  secret-safe scoped actor tokens, generate tailored .agent/ rules, configure
  Antigravity/Claude Code/Codex harnesses, and verify live /mcp. Trigger:
  "/projectz-onboard".
---

# Projectz Onboard

Onboard any target git repository onto a live or local `projectz` control plane with a repeatable, idempotent workflow. Use `projectz-onboard` (or [`onboard-helper.sh`](onboard-helper.sh)) for mechanical, secret-sensitive steps and keep repository judgment, proposal confirmation, and `.agent/` file generation inside this procedure.

### Install CLI and skills (if not already installed)

Install `projectz-worker`, `projectz-reviewer`, `projectz-onboard`, and all five portable `projectz-*` skills from GitHub Releases without cloning `projectz`:

```sh
curl -fsSL https://raw.githubusercontent.com/virasak/projectz/main/scripts/install.sh | bash
```

Once installed on `PATH`, you can run `projectz-onboard <subcommand>` directly in place of `bash "$skill_dir/onboard-helper.sh" <subcommand>`. When working from a local `projectz` checkout without the release installer, set `skill_dir` to the directory containing this skill before running helper commands:

```sh
skill_dir="$(cd "$(dirname "<path-to-this-skill>/SKILL.md")" && pwd)"
```

## Phase 1: Inspect the target repository

Before mutating any control-plane state or writing repository files, inspect the target repository root and summarize your findings:

1. **Git and remote metadata:** Read `git remote -v`, the default branch (`git symbolic-ref refs/remotes/origin/HEAD` or `git remote show origin`), and whether PRs/MRs are used.
2. **Tooling and checks:** Identify the package manager and lockfile (`package-lock.json`, `bun.lock`, `pnpm-lock.yaml`, `Cargo.lock`, `pyproject.toml`, etc.) plus exact lint, typecheck, test, and build commands.
3. **Directory layout:** Inspect top-level directories (`src/`, `web/`, `apps/`, `packages/`, `migrations/`, `docs/`, `skills/`, `.github/workflows/`, `infra/`, etc.).
4. **Propose configuration for user confirmation:**
   - Execution lanes and labels mapped to paths (for example `platform`, `product`, `docs-skills`).
   - `trustBoundaryGlobs` covering auth, migrations, deployment config, and CI workflows that should trigger a `trust_boundary` human approval gate.
   - Project `key` (`^[A-Z][A-Z0-9_]*$`, 2 to 16 chars), `slug` (`[a-zA-Z0-9._-]+`), delivery workflow, and max concurrent workers per lane.

Wait for the user to confirm the proposed project metadata, lanes, and `trustBoundaryGlobs` (or provide an existing `projectId`) before proceeding.

## Phase 2: Verify control plane, link project, and configure VCS

1. Confirm the target `projectz` deployment (`PM_BASE_URL`, e.g. `https://projectz.virasak.com` or `http://localhost:8787`) is healthy and check whether `devMode` is enabled:

   ```sh
   bash "$skill_dir/onboard-helper.sh" check --url "$PM_BASE_URL"
   ```

2. **Attach or create the project:**
   - When `devMode=false`, pass `Authorization: Bearer <admin-token>` (from `PM_ADMIN_TOKEN` or `~/.config/projectz/admin-token.json`, never printed to stdout/stderr) on `GET`/`POST`/`PATCH`/`PUT` setup calls below.
   - **Attach to an existing project:** List projects via `GET ${PM_BASE_URL}/api/v1/projects` and record `PROJECT_ID` and `PROJECT_KEY`.
   - **Create a new project:** Call `POST ${PM_BASE_URL}/api/v1/projects` with `key`, `name`, `description`, confirmed `trustBoundaryGlobs`, and `defaultBudget` (`maxAttempts: 3`, `maxFixRounds: 3`, `maxAgentTurns: 100`, `maxCostUsd: 5.0`), and record `project.id`.
   - If the instance is brand new with `devMode=false` and has no human admin token yet, follow Step 1 of `docs/onboarding-project.md` to bootstrap `human-admin` in D1 once.

3. **Link the repository:** Check `GET ${PM_BASE_URL}/api/v1/projects/${PROJECT_ID}/repositories` first for idempotency. If the repo is not linked yet, call `POST ${PM_BASE_URL}/api/v1/projects/${PROJECT_ID}/repositories` with:
   - `provider`: `github`, `gitlab`, `gitea`, or `forgejo`
   - `owner`: org or user (for GitLab nested subgroups, pass the full group path such as `"org/group/subgroup"`)
   - `repo`: repository name
   - `defaultBranch`: detected default branch (e.g. `main`)
   - `installationId`: `0` as a placeholder if a GitHub App is not installed yet
   - `autoMergeEnabled`: `false` until webhook reconciliation and branch protection are verified

4. **Configure VCS credentials and webhooks:**
   - In the Web UI **Settings** tab or via `PUT ${PM_BASE_URL}/api/v1/projects/${PROJECT_ID}/vcs` (requires `SETTINGS_ENCRYPTION_KEY` in Worker secrets), configure the provider credentials (`github` App or PAT, `gitlab` token + optional self-hosted `apiBaseUrl`, or `gitea`/`forgejo` `apiBaseUrl` + token) and webhook secret.
   - Point the provider's webhook URL at:
     ```text
     ${PM_BASE_URL}/webhooks/projects/${PROJECT_ID}/<provider>
     ```
   - Verify outbound connectivity via **Test Connection** in Settings or `POST ${PM_BASE_URL}/api/v1/projects/${PROJECT_ID}/vcs/test`.

## Phase 3: Provision or wire scoped actor tokens (secret-safe)

`projectz` enforces strict actor separation: a `builder_agent` cannot claim or submit reviews on work items it built (`403 ACTOR_SEPARATION_VIOLATION`). Always configure three distinct actors (`<slug>-triage`, `<slug>-builder`, `<slug>-reviewer`).

**Security rule:** Never write plaintext tokens, `upload-screenshot.env`, or `mcp_config.json` secrets inside any git repository, and never print tokens to stdout/stderr. All secrets live under `~/.config/projectz/` (`0700` dir, `0600` files).

- **Option A: Provision new scoped actors** (idempotent: existing actors in `~/.config/projectz/<slug>-tokens.json` are preserved; passing `--force` only re-provisions when those actor IDs do not already exist on the server, such as after a DB reset, or to overwrite `upload-screenshot.env`, because `POST /api/v1/actors` rejects existing actor IDs with HTTP `409` rather than rotating tokens):

  ```sh
  export PM_ADMIN_TOKEN="<admin-token>"
  bash "$skill_dir/onboard-helper.sh" provision-actors \
    --url "$PM_BASE_URL" \
    --slug "$PROJECT_SLUG" \
    --project-id "$PROJECT_ID" \
    --repo-id "$REPO_ID"
  ```

- **Option B: Wire pre-existing actor tokens** (reads `PROJECTZ_TRIAGE_TOKEN`, `PROJECTZ_BUILDER_TOKEN`, and `PROJECTZ_REVIEWER_TOKEN` from environment variables; never pass tokens as CLI flags):

  ```sh
  bash "$skill_dir/onboard-helper.sh" wire-tokens \
    --url "$PM_BASE_URL" \
    --slug "$PROJECT_SLUG" \
    --project-id "$PROJECT_ID" \
    --repo-id "$REPO_ID"
  ```

Both commands write `~/.config/projectz/<slug>-tokens.json` (`0600`) and create `~/.config/projectz/upload-screenshot.env` (`0600`) if it does not already exist (pass `--force` to overwrite or `--no-upload-env` to leave it untouched).

## Phase 4: Generate tailored `.agent/` rules

Create or update both files in the target repository based on the confirmed Phase 1 inspection (use `templates/orchestrate.md` as the baseline schema):

1. **`.agent/orchestrate.md`:** Include:
   - Control plane URL, `Projectz project key`, `Projectz project ID`, remote URL, default branch, delivery mode, draft preference, and package tool/lockfile.
   - Confirmed lanes, directory mappings, and labels.
   - Worktree isolation rules, branch naming (`feat/<slug>`, `fix/<slug>`, `chore/<slug>`), and PR/MR body linking (`Work-Item: <ITEM_KEY>`).
   - Ordered `Read before work` docs from `origin/<default>`.
   - Actor separation summary (`triage_agent` with `projectz-pm` on MCP server `<prefix>-triage`, `builder_agent` with `projectz-worker` on `<prefix>-builder`, `reviewer_agent` with `projectz-review-gate` on `<prefix>-reviewer`, defaulting to `projectz-triage`, `projectz-builder`, `projectz-reviewer`), default PM `roleId` (e.g. `pm-product`), and max concurrent workers per lane.
   - Exact verification commands for the target repo (`lint`, `typecheck`, `test`, `build`, etc.).
   - Review config pointing to `.agent/review-checklist.md`, required/advisory focuses, and `projectz-upload-screenshot` instructions for UI work.

2. **`.agent/review-checklist.md`:** Tailor sections to the target repository covering architecture invariants, boundary validation and secret handling, actor separation, exact verification commands, documentation/skill sync rules, and UI screenshot requirements.

## Phase 5: Configure agent harness and verify live `/mcp`

1. **Link portable `projectz-*` skills** into the chosen harness directory (`antigravity`, `claude`, `codex`, or `all`):

   ```sh
   bash "$skill_dir/onboard-helper.sh" link-skills --harness all
   ```

2. **Configure per-role Streamable HTTP `/mcp` servers** so each role uses its own MCP server entry pointing to the same `${PM_BASE_URL}/mcp` URL with its distinct scoped Bearer token from `~/.config/projectz/<slug>-tokens.json` (never commit tokens into repo config, and never share one token across roles):

   ```sh
   bash "$skill_dir/onboard-helper.sh" configure-mcp --harness all --slug "$PROJECT_SLUG"
   ```

   Pass `--harness antigravity`, `claude`, or `codex` to target a single harness, and optionally `--server-prefix "$PROJECT_SLUG"` when onboarding multiple separate control-plane instances on one machine (defaults to `projectz-triage`, `projectz-builder`, and `projectz-reviewer`, and removes any stale single-token `projectz` entry pointing at the same URL unless `--keep-legacy` is set).

   Manual reference layout per harness:

   - **Antigravity** (skills in `~/.gemini/config/skills/` or workspace `.agents/skills.json`):
     Three entries in `~/.gemini/config/mcp_config.json` (`0600`):
     ```json
     {
       "mcpServers": {
         "projectz-triage": {
           "url": "<PM_BASE_URL>/mcp",
           "headers": {
             "Authorization": "Bearer <TRIAGE_TOKEN>"
           }
         },
         "projectz-builder": {
           "url": "<PM_BASE_URL>/mcp",
           "headers": {
             "Authorization": "Bearer <BUILDER_TOKEN>"
           }
         },
         "projectz-reviewer": {
           "url": "<PM_BASE_URL>/mcp",
           "headers": {
             "Authorization": "Bearer <REVIEWER_TOKEN>"
           }
         }
       }
     }
     ```
   - **Claude Code** (skills in `~/.claude/skills/`):
     Register all three role servers in `~/.claude.json` (`"type": "http"`) or via CLI:
     ```sh
     claude mcp add --transport http projectz-triage "<PM_BASE_URL>/mcp" --header "Authorization: Bearer <TRIAGE_TOKEN>"
     claude mcp add --transport http projectz-builder "<PM_BASE_URL>/mcp" --header "Authorization: Bearer <BUILDER_TOKEN>"
     claude mcp add --transport http projectz-reviewer "<PM_BASE_URL>/mcp" --header "Authorization: Bearer <REVIEWER_TOKEN>"
     ```
   - **Codex** (skills in `~/.codex/skills/`):
     `configure-mcp` writes three `[mcp_servers.projectz-*]` sections in `~/.codex/config.toml` and exports `PROJECTZ_TRIAGE_TOKEN`, `PROJECTZ_BUILDER_TOKEN`, and `PROJECTZ_REVIEWER_TOKEN` into `~/.config/projectz/<slug>-mcp.env` (`0600`). Source that file in your shell before running Codex:
     ```sh
     source ~/.config/projectz/<slug>-mcp.env
     ```
     ```toml
     [mcp_servers.projectz-triage]
     url = "<PM_BASE_URL>/mcp"
     bearer_token_env_var = "PROJECTZ_TRIAGE_TOKEN"

     [mcp_servers.projectz-builder]
     url = "<PM_BASE_URL>/mcp"
     bearer_token_env_var = "PROJECTZ_BUILDER_TOKEN"

     [mcp_servers.projectz-reviewer]
     url = "<PM_BASE_URL>/mcp"
     bearer_token_env_var = "PROJECTZ_REVIEWER_TOKEN"
     ```
   - **Pi and other MCP clients:** Configure three separate MCP server entries (`projectz-triage`, `projectz-builder`, `projectz-reviewer`) pointing at `<PM_BASE_URL>/mcp` using Streamable HTTP transport (`Accept: application/json, text/event-stream`, `MCP-Protocol-Version: 2025-03-26`) with each role's distinct `Authorization: Bearer <TOKEN>` from `~/.config/projectz/<slug>-tokens.json`, and load the `skills/projectz-*` skill directories.

3. **Run the live multi-role `/mcp` smoke test** (verifies `/api/v1/me` role & scopes, distinct actor IDs, `initialize`, and role-appropriate `tools/call` across all configured role servers without printing secrets):

   ```sh
   bash "$skill_dir/onboard-helper.sh" smoke-mcp --slug "$PROJECT_SLUG" --project-id "$PROJECT_ID" --harness all
   ```

   Omit `--harness` to verify the tokens in `~/.config/projectz/<slug>-tokens.json` directly, or pass `--harness antigravity|claude|codex` for a single harness. For local `DEV_BYPASS_AUTH=true` instances without token files, pass `--url "$PM_BASE_URL" --project-id "$PROJECT_ID" --dev-bypass`.

   Once `/mcp` is connected in the harness session, verify `list_ready_tasks` (via `projectz-builder` or `projectz-triage`), `get_boot_report` (via `projectz-triage` for PM sessions), and `list_review_tasks` (via `projectz-reviewer` for review sessions) respond cleanly before handing off to `projectz-pm`, `projectz-worker`, or `projectz-review-gate`.
