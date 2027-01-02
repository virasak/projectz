---
name: projectz-onboard
description: >
  Onboard any target git repository onto a live or local projectz control plane:
  inspect repo layout, link or create project and VCS config, provision or wire
  secret-safe scoped actor tokens, generate tailored .agent/ rules, configure
  Antigravity/Claude Code/Codex/Grok harnesses, and verify live /mcp. Trigger:
  "/projectz-onboard".
---

# Projectz Onboard

Onboard any target git repository onto a live or local `projectz` control plane with a repeatable, idempotent workflow. Use `projectz-onboard` (or [`onboard-helper.sh`](onboard-helper.sh)) for mechanical, secret-sensitive steps and keep repository judgment, proposal confirmation, and `.agent/` file generation inside this procedure.

### Install CLI and skills (if not already installed)

Install `projectz-worker`, `projectz-builder`, `projectz-reviewer`, `projectz-triage`, `projectz-onboard`, and all five portable `projectz-*` skills from GitHub Releases without cloning `projectz`:

```sh
curl -fsSL https://raw.githubusercontent.com/virasak/projectz/main/scripts/install.sh | bash
```

Once installed on `PATH`, you can run `projectz-onboard <subcommand>` directly in place of `bash "$skill_dir/onboard-helper.sh" <subcommand>`. When working from a local `projectz` checkout without the release installer, set `skill_dir` to the directory containing this skill before running helper commands:

```sh
skill_dir="$(cd "$(dirname "<path-to-this-skill>/SKILL.md")" && pwd)"
```

### Automatic config resolution and `show-config`

All `projectz-onboard` subcommands resolve configuration automatically in precedence order: CLI flags, `PROJECTZ_*` environment variables, explicit `--slug` or `--token-file`, matching entries under `projects` in `~/.config/projectz/config.json`, repository `.projectz.json` or `.agent/projectz.json`, repository `.agent/orchestrate.md`, top-level defaults in `~/.config/projectz/config.json`, and auto-matched `*-tokens.json` files under `--config-dir` (`PROJECTZ_CONFIG_DIR` or `~/.config/projectz`).

Inspect resolved non-secret settings and discovered file paths at any time:

```sh
projectz-onboard show-config
projectz-onboard show-config --json
```

**Security rule:** Never put plaintext `token` keys in repository `.projectz.json` or `.agent/projectz.json` files (top-level or under `builder` / `reviewer` / `triage`). Helper commands and worker daemons reject repo configs that contain plaintext tokens. Keep all tokens under `~/.config/projectz/<slug>-tokens.json` or `~/.config/projectz/config.json`.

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

1. Confirm the target `projectz` deployment (`PM_BASE_URL`, e.g. `https://projectz.virasak.com` or `http://localhost:8787`) is healthy and check whether `devMode` is enabled (`--url` is optional when resolved from repo or global config):

   ```sh
   projectz-onboard check --url "$PM_BASE_URL"
   # Or zero-argument inside an already-configured repository:
   # projectz-onboard check
   ```

   `projectz-onboard check` prints the control-plane health `version` and warns on stderr when the installed CLI bundle is older than that release; the command still exits 0.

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

   **Already linked is not done:** If `GET ${PM_BASE_URL}/api/v1/projects/${PROJECT_ID}/repositories` already contains the target repository, skip the link `POST` and continue. The session is unfinished until Phase 5 `projectz-onboard smoke-mcp` exits 0. If the token file lacks three distinct role tokens, run Phase 3 first. If skills are missing, run `link-skills`. If harness entries are missing or smoke fails, run `projectz-onboard configure-mcp --harness all` and smoke again. A linked repository, tokens on disk, or a green Get Started daemon badge is not a substitute for that exit code. Do not print tokens or commit harness config.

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

- **Option A: Provision new scoped actors** (idempotent: existing actors in `~/.config/projectz/<slug>-tokens.json` are preserved; passing `--force` only re-provisions when those actor IDs do not already exist on the server, such as after a DB reset, or to overwrite `upload-screenshot.env`, because `POST /api/v1/actors` rejects existing actor IDs with HTTP `409` rather than rotating tokens). When `--url`, `--project-id`, `--repo-id`, or `--slug` are omitted, `provision-actors` resolves them from repo/global config (deriving the default slug from `projectKey` or the repository directory name). When `PM_ADMIN_TOKEN` and `--admin-token-file` are omitted, it falls back to `~/.config/projectz/admin-token.json` only if its `baseUrl` matches the target URL (or is omitted):

  ```sh
  # Zero-argument when repo config and ~/.config/projectz/admin-token.json are present:
  projectz-onboard provision-actors

  # Or pass explicit flags and PM_ADMIN_TOKEN:
  export PM_ADMIN_TOKEN="<admin-token>"
  projectz-onboard provision-actors \
    --url "$PM_BASE_URL" \
    --slug "$PROJECT_SLUG" \
    --project-id "$PROJECT_ID" \
    --repo-id "$REPO_ID"
  ```

- **Option B: Wire pre-existing actor tokens** (reads `PROJECTZ_TRIAGE_TOKEN`, `PROJECTZ_BUILDER_TOKEN`, and `PROJECTZ_REVIEWER_TOKEN` from environment variables; never pass tokens as CLI flags; resolves `--url`, `--slug`, `--project-id`, and `--repo-id` from config when omitted):

  ```sh
  # Zero-argument when repo/global config provides url, slug, and projectId:
  projectz-onboard wire-tokens

  # Or pass explicit overrides:
  projectz-onboard wire-tokens \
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
   - Actor separation summary (`triage_agent` with `projectz-pm` on MCP server `<prefix>-triage`, `builder_agent` with `projectz-builder` on `<prefix>-builder`, `reviewer_agent` with `projectz-review-gate` on `<prefix>-reviewer`, defaulting to `projectz-triage`, `projectz-builder`, `projectz-reviewer`), default PM `roleId` (e.g. `pm-product`), and max concurrent workers per lane.
   - Exact verification commands for the target repo (`lint`, `typecheck`, `test`, `build`, etc.).
   - Review config pointing to `.agent/review-checklist.md`, required/advisory focuses, and `projectz-upload-screenshot` instructions for UI work.

2. **`.agent/review-checklist.md`:** Tailor sections to the target repository covering architecture invariants, boundary validation and secret handling, actor separation, exact verification commands, documentation/skill sync rules, and UI screenshot requirements.

3. **Optional `.projectz.json` or `.agent/projectz.json` and `~/.config/projectz/config.json`:**
   - Optionally commit `.projectz.json` or `.agent/projectz.json` with non-secret project settings (`url`, `projectId`, `projectKey`, `repoId`, `slug`, `harness`, `serverPrefix`, `roles`, `actors`, and `builder` / `reviewer` / `triage` daemon options such as `runtime`, `lane`, `baseBranch`, `worktreeDir`, `maxConcurrency`, `reviewFocus`, and `isAdvisory`). Never place plaintext `token` keys in `.projectz.json` or `.agent/projectz.json`.
   - Optionally use `~/.config/projectz/config.json` for user-wide defaults (`url`, `runtime`, `harness`, `worktreeDir`) and per-repo overrides under `projects`.

## Phase 5: Configure agent harness and verify live `/mcp`

1. **Link portable `projectz-*` skills** into the chosen harness directory (`antigravity`, `claude`, `codex`, `grok`, or `all`; `--harness` defaults to config or `all`):

   ```sh
   projectz-onboard link-skills
   # Or target a specific harness:
   # projectz-onboard link-skills --harness all
   ```

2. **Configure per-role Streamable HTTP `/mcp` servers** so each role uses its own MCP server entry pointing to the same `${PM_BASE_URL}/mcp` URL with its distinct scoped Bearer token from `~/.config/projectz/<slug>-tokens.json` (never commit tokens into repo config, and never share one token across roles). `--harness` defaults to config or `all`, and `--slug` / `--token-file` are resolved from repo/global config when omitted:

   ```sh
   projectz-onboard configure-mcp
   # Or pass explicit flags:
   # projectz-onboard configure-mcp --harness all --slug "$PROJECT_SLUG"
   ```

   Pass `--harness antigravity`, `claude`, `codex`, or `grok` to target a single harness, and optionally `--server-prefix "$PROJECT_SLUG"` when onboarding multiple separate control-plane instances on one machine (defaults to `projectz-triage`, `projectz-builder`, and `projectz-reviewer`, and removes any stale single-token `projectz` entry pointing at the same URL unless `--keep-legacy` is set).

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
   - **Grok** (skills in `~/.grok/skills/`):
     `configure-mcp` writes three `[mcp_servers.projectz-*]` entries and their `[mcp_servers.projectz-*.headers]` tables in `~/.grok/config.toml` (`0600`):
     ```toml
     [mcp_servers.projectz-triage]
     url = "<PM_BASE_URL>/mcp"
     enabled = true

     [mcp_servers.projectz-triage.headers]
     Authorization = "Bearer <TRIAGE_TOKEN>"

     [mcp_servers.projectz-builder]
     url = "<PM_BASE_URL>/mcp"
     enabled = true

     [mcp_servers.projectz-builder.headers]
     Authorization = "Bearer <BUILDER_TOKEN>"

     [mcp_servers.projectz-reviewer]
     url = "<PM_BASE_URL>/mcp"
     enabled = true

     [mcp_servers.projectz-reviewer.headers]
     Authorization = "Bearer <REVIEWER_TOKEN>"
     ```
   - **Pi and other MCP clients:** Configure three separate MCP server entries (`projectz-triage`, `projectz-builder`, `projectz-reviewer`) pointing at `<PM_BASE_URL>/mcp` using Streamable HTTP transport (`Accept: application/json, text/event-stream`, `MCP-Protocol-Version: 2025-03-26`) with each role's distinct `Authorization: Bearer <TOKEN>` from `~/.config/projectz/<slug>-tokens.json`, and load the `skills/projectz-*` skill directories.

3. **Run the live multi-role `/mcp` smoke test** (verifies `/api/v1/me` role & scopes, distinct actor IDs, `initialize`, and role-appropriate `tools/call` across all configured role servers without printing secrets; `--slug` and `--project-id` auto-resolve inside a configured repo):

   ```sh
   projectz-onboard smoke-mcp --harness all
   # Or pass explicit overrides:
   # projectz-onboard smoke-mcp --slug "$PROJECT_SLUG" --project-id "$PROJECT_ID" --harness all
   ```

   Omit `--harness` to verify the tokens in `~/.config/projectz/<slug>-tokens.json` directly, or pass `--harness antigravity|claude|codex|grok` for a single harness. For local `DEV_BYPASS_AUTH=true` instances without token files, pass `--url "$PM_BASE_URL" --project-id "$PROJECT_ID" --dev-bypass`.

   Once `/mcp` is connected in the harness session, verify `list_ready_tasks` (via `projectz-builder` or `projectz-triage`), `get_boot_report` (via `projectz-triage` for PM sessions), and `list_review_tasks` (via `projectz-reviewer` for review sessions) respond cleanly before handing off to `projectz-pm`, `projectz-builder`, or `projectz-review-gate`.

   The session is complete only when `projectz-onboard smoke-mcp --harness all` (or the single harness the user confirmed) exits 0, including when the repository was already linked at the start. After that, triage daemon pairing is optional and separate: `projectz-triage setup --url "$PM_BASE_URL" --project "$PROJECT_KEY"` (approve at `/device`), or run `projectz-triage` (or `projectz-worker` to supervise multiple roles in one process) inside the onboarded repo. Smoke proves the `projectz-triage` MCP server; `projectz-triage setup` pairs the websocket triage daemon.
