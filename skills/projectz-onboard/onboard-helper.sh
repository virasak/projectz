#!/usr/bin/env bash
set -euo pipefail

TMP_DIR=""
STAGE_FILE=""

cleanup() {
  if [[ -n "$STAGE_FILE" && -f "$STAGE_FILE" ]]; then
    rm -f "$STAGE_FILE"
  fi
  if [[ -n "$TMP_DIR" && -d "$TMP_DIR" ]]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT

usage() {
  cat <<'EOF'
Usage:
  onboard-helper.sh check --url <base-url>
  onboard-helper.sh provision-actors --url <base-url> --slug <slug> --project-id <project-id> [options]
  onboard-helper.sh wire-tokens --url <base-url> --slug <slug> --project-id <project-id> [options]
  onboard-helper.sh link-skills --harness <antigravity|claude|codex|all> [--skills-src <dir>] [--force]
  onboard-helper.sh configure-mcp --harness <antigravity|claude|codex|all> [options]
  onboard-helper.sh smoke-mcp [options]

Subcommands:
  check
    --url <base-url>             Control plane base URL

  provision-actors
    --url <base-url>             Control plane base URL
    --slug <slug>                Actor/config slug ([a-zA-Z0-9._-]+)
    --project-id <project-id>    Target project ID
    --repo-id <repo-id>          Optional repository ID
    --admin-token-env <VAR>      Admin token env var (default: PM_ADMIN_TOKEN)
    --admin-token-file <path>    Read admin token from file
    --force                      Retry provisioning locally cached IDs (only succeeds if absent on server) / overwrite upload env
    --no-upload-env              Skip writing upload-screenshot.env

  wire-tokens
    --url <base-url>             Control plane base URL
    --slug <slug>                Config slug ([a-zA-Z0-9._-]+)
    --project-id <project-id>    Target project ID
    --repo-id <repo-id>          Optional repository ID
    --triage-actor <id>          Override triage actor ID (default: <slug>-triage)
    --builder-actor <id>         Override builder actor ID (default: <slug>-builder)
    --reviewer-actor <id>        Override reviewer actor ID (default: <slug>-reviewer)
    --force                      Overwrite existing actor entries / upload env
    --no-upload-env              Skip writing upload-screenshot.env

  link-skills
    --harness <name>             antigravity | claude | codex | all
    --skills-src <dir>           Source skills directory (default: script parent dir)
    --force                      Replace non-symlink targets at destination

  configure-mcp
    --harness <name>             antigravity | claude | codex | all
    --slug <slug>                Config slug for <config-dir>/<slug>-tokens.json
    --token-file <path>          Explicit token JSON file path
    --url <base-url>             Control plane base URL (overrides token file)
    --server-prefix <prefix>     MCP server name prefix (default: projectz -> projectz-{triage,builder,reviewer})
    --triage-actor <id>          Override triage actor ID from token file
    --builder-actor <id>         Override builder actor ID from token file
    --reviewer-actor <id>        Override reviewer actor ID from token file
    --roles <csv>                Comma-separated roles: triage,builder,reviewer (default: triage,builder,reviewer)
    --keep-legacy                Keep any existing legacy 'projectz' entry with the same /mcp URL
    --codex-env-file <path>      Override Codex env file path (default: <config-dir>/<slug>-mcp.env)
    --no-codex-env               Skip writing the 0600 Codex env file

  smoke-mcp
    --url <base-url>             Control plane base URL (overrides token file / harness config)
    --slug <slug>                Config slug for <config-dir>/<slug>-tokens.json
    --actor <actor-id>           Verify a single actor ID from token file
    --project-id <project-id>    Project ID (overrides token file)
    --token-file <path>          Explicit token JSON file path
    --harness <name>             Verify configured harness MCP servers (antigravity | claude | codex | all)
    --server-prefix <prefix>     MCP server name prefix to verify (default: projectz)
    --roles <csv>                Comma-separated roles to verify (default: triage,builder,reviewer)
    --codex-env-file <path>      Env file to read unset Codex bearer_token_env_var values from
    --dev-bypass                 Omit Bearer auth for local DEV_BYPASS_AUTH=true

Options:
  -v, --version                  Show CLI version
  -h, --help                     Show this help message and exit

Environment:
  PROJECTZ_CONFIG_DIR            Config directory (default: ~/.config/projectz)
  PM_ADMIN_TOKEN                 Default admin token env var for provision-actors
  PROJECTZ_TRIAGE_TOKEN          Triage token for wire-tokens
  PROJECTZ_BUILDER_TOKEN         Builder token for wire-tokens
  PROJECTZ_REVIEWER_TOKEN        Reviewer token for wire-tokens
EOF
}

require_cmd() {
  local cmd="$1"
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Error: required command not found: $cmd" >&2
    exit 1
  fi
}

get_config_dir() {
  printf '%s\n' "${PROJECTZ_CONFIG_DIR:-${HOME}/.config/projectz}"
}

ensure_tmp_dir() {
  umask 077
  if [[ -z "$TMP_DIR" ]]; then
    TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/projectz-onboard.XXXXXX")
    chmod 700 "$TMP_DIR"
  fi
}

ensure_config_dir() {
  local config_dir
  config_dir=$(get_config_dir)
  umask 077
  mkdir -p "$config_dir"
  chmod 700 "$config_dir"
}

validate_slug() {
  local slug="$1"
  if [[ -z "$slug" || "$slug" == "." || "$slug" == ".." || ! "$slug" =~ ^[a-zA-Z0-9._-]+$ ]]; then
    echo "Error: invalid --slug '$slug' (must match ^[a-zA-Z0-9._-]+$ and not be '.' or '..')" >&2
    exit 1
  fi
}

normalize_url() {
  local url="$1"
  url="${url%/}"
  if [[ -z "$url" || ! "$url" =~ ^https?://[^[:space:]]+$ ]]; then
    echo "Error: invalid --url '$1' (expected http:// or https:// URL without whitespace)" >&2
    exit 1
  fi
  printf '%s\n' "$url"
}

validate_env_name() {
  local name="$1"
  if [[ ! "$name" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
    echo "Error: invalid environment variable name '$name'" >&2
    exit 1
  fi
}

atomic_move_secret_stage() {
  local stage="$1"
  local dest="$2"
  chmod 600 "$stage"
  mv -f "$stage" "$dest"
  STAGE_FILE=""
}

emit_curl_auth_from_env() {
  local env_name="$1"
  PZ_TOKEN_ENV="$env_name" node -e '
    const envName = process.env.PZ_TOKEN_ENV;
    const token = process.env[envName] || "";
    if (!token) process.exit(1);
    if (/[\r\n\0"\\]/.test(token)) {
      console.error("Error: bearer token contains invalid control, quote, or backslash characters");
      process.exit(1);
    }
    process.stdout.write(`header = "Authorization: Bearer ${token}"\n`);
  '
}

emit_curl_auth_from_file() {
  local token_file="$1"
  PZ_TOKEN_FILE="$token_file" node -e '
    const fs = require("fs");
    const raw = fs.readFileSync(process.env.PZ_TOKEN_FILE, "utf8").replace(/\r?\n$/, "");
    if (!raw) {
      console.error("Error: admin token file is empty");
      process.exit(1);
    }
    if (/[\r\n\0"\\]/.test(raw)) {
      console.error("Error: bearer token contains invalid control, quote, or backslash characters");
      process.exit(1);
    }
    process.stdout.write(`header = "Authorization: Bearer ${raw}"\n`);
  '
}

emit_curl_auth_from_tokens_json() {
  local tokens_json="$1"
  local actor_id="$2"
  PZ_TOKENS_JSON="$tokens_json" PZ_ACTOR_ID="$actor_id" node -e '
    const fs = require("fs");
    const data = JSON.parse(fs.readFileSync(process.env.PZ_TOKENS_JSON, "utf8"));
    const actor = data && data.actors && data.actors[process.env.PZ_ACTOR_ID];
    const token = actor && actor.token;
    if (typeof token !== "string" || !token) {
      console.error(`Error: missing token for actor "${process.env.PZ_ACTOR_ID}"`);
      process.exit(1);
    }
    if (/[\r\n\0"\\]/.test(token)) {
      console.error("Error: bearer token contains invalid control, quote, or backslash characters");
      process.exit(1);
    }
    process.stdout.write(`header = "Authorization: Bearer ${token}"\n`);
  '
}

http_request() {
  local method="$1"
  local url="$2"
  local out_body="$3"
  local out_headers="$4"
  local body_file="${5:-}"
  local auth_mode="${6:-none}"
  local auth_ref="${7:-}"
  local auth_actor="${8:-}"
  shift 8 || true

  local -a curl_args=(
    -sS
    -X "$method"
    -D "$out_headers"
    -o "$out_body"
    -w '%{http_code}'
  )

  while [[ $# -gt 0 ]]; do
    curl_args+=(-H "$1")
    shift
  done

  if [[ -n "$body_file" ]]; then
    curl_args+=(--data-binary "@${body_file}")
  fi

  local http_code
  case "$auth_mode" in
    none)
      http_code=$(curl "${curl_args[@]}" "$url" </dev/null)
      ;;
    env)
      http_code=$(emit_curl_auth_from_env "$auth_ref" | curl "${curl_args[@]}" -K - "$url")
      ;;
    file)
      http_code=$(emit_curl_auth_from_file "$auth_ref" | curl "${curl_args[@]}" -K - "$url")
      ;;
    tokens-json)
      http_code=$(emit_curl_auth_from_tokens_json "$auth_ref" "$auth_actor" | curl "${curl_args[@]}" -K - "$url")
      ;;
    *)
      echo "Error: internal unknown auth mode: $auth_mode" >&2
      exit 1
      ;;
  esac

  printf '%s\n' "$http_code"
}

extract_safe_error_detail() {
  local body_file="$1"
  PZ_BODY_FILE="$body_file" node -e '
    const fs = require("fs");
    try {
      const raw = fs.readFileSync(process.env.PZ_BODY_FILE, "utf8");
      const data = JSON.parse(raw);
      const err = data && data.error;
      if (err && typeof err === "object") {
        const parts = [];
        if (typeof err.code === "string" && err.code) parts.push(err.code);
        if (typeof err.message === "string" && err.message) parts.push(err.message);
        if (parts.length > 0) process.stdout.write(parts.join(": "));
      }
    } catch {}
  ' 2>/dev/null || true
}

fetch_config_dev_mode() {
  local base_url="$1"
  ensure_tmp_dir

  local body_file="${TMP_DIR}/config_body.json"
  local headers_file="${TMP_DIR}/config_headers.txt"
  local status
  status=$(http_request "GET" "${base_url}/api/v1/config" "$body_file" "$headers_file" "" "none")

  if [[ "$status" != "200" ]]; then
    local detail
    detail=$(extract_safe_error_detail "$body_file")
    if [[ -n "$detail" ]]; then
      echo "Error: GET ${base_url}/api/v1/config failed (HTTP ${status}: ${detail})" >&2
    else
      echo "Error: GET ${base_url}/api/v1/config failed (HTTP ${status})" >&2
    fi
    return 1
  fi

  PZ_BODY_FILE="$body_file" node -e '
    const fs = require("fs");
    let data;
    try {
      data = JSON.parse(fs.readFileSync(process.env.PZ_BODY_FILE, "utf8"));
    } catch {
      console.error("Error: /api/v1/config did not return valid JSON");
      process.exit(1);
    }
    if (!data || typeof data.devMode !== "boolean") {
      console.error("Error: /api/v1/config missing boolean devMode");
      process.exit(1);
    }
    process.stdout.write(data.devMode ? "true\n" : "false\n");
  '
}

write_upload_env_if_needed() {
  local tokens_file="$1"
  local builder_actor="$2"
  local force="$3"
  local no_upload_env="$4"

  if [[ "$no_upload_env" == "true" ]]; then
    printf 'skipped\n'
    return 0
  fi

  local config_dir
  config_dir=$(get_config_dir)
  local env_file="${config_dir}/upload-screenshot.env"

  if [[ -f "$env_file" && "$force" != "true" ]]; then
    printf 'preserved\n'
    return 0
  fi

  local has_builder_token
  has_builder_token=$(PZ_TOKENS_JSON="$tokens_file" PZ_BUILDER_ACTOR="$builder_actor" node -e '
    const fs = require("fs");
    const data = JSON.parse(fs.readFileSync(process.env.PZ_TOKENS_JSON, "utf8"));
    const actor = data && data.actors && data.actors[process.env.PZ_BUILDER_ACTOR];
    const token = actor && actor.token;
    process.stdout.write(typeof token === "string" && token.length > 0 ? "true\n" : "false\n");
  ')

  if [[ "$has_builder_token" != "true" ]]; then
    printf 'skipped-no-builder-token\n'
    return 0
  fi

  ensure_config_dir
  local stage
  stage=$(mktemp "${env_file}.XXXXXX")
  STAGE_FILE="$stage"

  PZ_TOKENS_JSON="$tokens_file" PZ_BUILDER_ACTOR="$builder_actor" PZ_STAGE="$stage" node -e '
    const fs = require("fs");
    const data = JSON.parse(fs.readFileSync(process.env.PZ_TOKENS_JSON, "utf8"));
    const baseUrl = data.baseUrl;
    const token = data.actors[process.env.PZ_BUILDER_ACTOR].token;
    if (typeof baseUrl !== "string" || /[\r\n\0]/.test(baseUrl)) {
      console.error("Error: invalid baseUrl for upload-screenshot.env");
      process.exit(1);
    }
    if (typeof token !== "string" || /[\r\n\0"\\]/.test(token)) {
      console.error("Error: invalid token for upload-screenshot.env");
      process.exit(1);
    }
    const shellSingleQuote = (val) => "\x27" + val.replace(/\x27/g, "\x27\\\x27\x27") + "\x27";
    const content = `PROJECTZ_URL=${shellSingleQuote(baseUrl)}\nPROJECTZ_TOKEN=${shellSingleQuote(token)}\n`;
    fs.writeFileSync(process.env.PZ_STAGE, content, { mode: 0o600 });
  '

  atomic_move_secret_stage "$stage" "$env_file"
  printf 'written\n'
}

cmd_check() {
  local base_url=""

  while [[ $# -gt 0 ]]; do
    case "$1" in
      -h|--help)
        usage
        exit 0
        ;;
      --url)
        [[ $# -ge 2 ]] || { echo "Error: --url requires a value" >&2; exit 1; }
        base_url="$2"
        shift 2
        ;;
      *)
        echo "Error: unknown option for check: $1" >&2
        usage >&2
        exit 1
        ;;
    esac
  done

  if [[ -z "$base_url" ]]; then
    echo "Error: check requires --url <base-url>" >&2
    exit 1
  fi
  base_url=$(normalize_url "$base_url")
  ensure_tmp_dir

  local health_body="${TMP_DIR}/health_body.json"
  local health_headers="${TMP_DIR}/health_headers.txt"
  local health_status
  health_status=$(http_request "GET" "${base_url}/api/v1/health" "$health_body" "$health_headers" "" "none")

  if [[ "$health_status" != "200" ]]; then
    local detail
    detail=$(extract_safe_error_detail "$health_body")
    if [[ -n "$detail" ]]; then
      echo "Error: GET ${base_url}/api/v1/health failed (HTTP ${health_status}: ${detail})" >&2
    else
      echo "Error: GET ${base_url}/api/v1/health failed (HTTP ${health_status})" >&2
    fi
    exit 1
  fi

  local service
  service=$(PZ_BODY_FILE="$health_body" node -e '
    const fs = require("fs");
    let data;
    try {
      data = JSON.parse(fs.readFileSync(process.env.PZ_BODY_FILE, "utf8"));
    } catch {
      console.error("Error: /api/v1/health did not return valid JSON");
      process.exit(1);
    }
    if (!data || data.ok !== true) {
      console.error("Error: /api/v1/health returned ok !== true");
      process.exit(1);
    }
    const service = typeof data.service === "string" && data.service ? data.service : "unknown";
    process.stdout.write(service + "\n");
  ')

  local dev_mode
  dev_mode=$(fetch_config_dev_mode "$base_url")

  printf 'health=ok service=%s devMode=%s\n' "$service" "$dev_mode"
}

persist_tokens_file() {
  local tokens_file="$1"
  local base_url="$2"
  local project_id="$3"
  local repo_id="$4"
  local actor_resp_file="${5:-}"

  local stage
  stage=$(mktemp "${tokens_file}.XXXXXX")
  STAGE_FILE="$stage"

  PZ_TOKENS_JSON="$tokens_file" \
  PZ_ACTOR_RESP_FILE="$actor_resp_file" \
  PZ_STAGE="$stage" \
  PZ_BASE_URL="$base_url" \
  PZ_PROJECT_ID="$project_id" \
  PZ_REPO_ID="$repo_id" \
  node -e '
    const fs = require("fs");
    let existing = {};
    if (fs.existsSync(process.env.PZ_TOKENS_JSON)) {
      existing = JSON.parse(fs.readFileSync(process.env.PZ_TOKENS_JSON, "utf8"));
    }
    const actors = (existing.actors && typeof existing.actors === "object" && !Array.isArray(existing.actors))
      ? { ...existing.actors }
      : {};

    const respFile = process.env.PZ_ACTOR_RESP_FILE;
    if (respFile) {
      const data = JSON.parse(fs.readFileSync(respFile, "utf8"));
      actors[data.actor.id] = {
        id: data.actor.id,
        displayName: data.actor.displayName,
        role: data.actor.role,
        scopes: data.actor.scopes,
        token: data.token,
      };
    }

    const baseUrl = process.env.PZ_BASE_URL;
    const out = {
      baseUrl,
      mcpEndpoint: `${baseUrl}/mcp`,
      projectId: process.env.PZ_PROJECT_ID,
    };
    const repoId = process.env.PZ_REPO_ID || (typeof existing.repoId === "string" ? existing.repoId : "");
    if (repoId) {
      out.repoId = repoId;
    }
    out.actors = actors;

    fs.writeFileSync(process.env.PZ_STAGE, JSON.stringify(out, null, 2) + "\n", { mode: 0o600 });
  '

  atomic_move_secret_stage "$stage" "$tokens_file"
}

cmd_provision_actors() {
  local base_url=""
  local slug=""
  local project_id=""
  local repo_id=""
  local admin_token_env="PM_ADMIN_TOKEN"
  local admin_token_file=""
  local force="false"
  local no_upload_env="false"

  while [[ $# -gt 0 ]]; do
    case "$1" in
      -h|--help)
        usage
        exit 0
        ;;
      --url)
        [[ $# -ge 2 ]] || { echo "Error: --url requires a value" >&2; exit 1; }
        base_url="$2"
        shift 2
        ;;
      --slug)
        [[ $# -ge 2 ]] || { echo "Error: --slug requires a value" >&2; exit 1; }
        slug="$2"
        shift 2
        ;;
      --project-id)
        [[ $# -ge 2 ]] || { echo "Error: --project-id requires a value" >&2; exit 1; }
        project_id="$2"
        shift 2
        ;;
      --repo-id)
        [[ $# -ge 2 ]] || { echo "Error: --repo-id requires a value" >&2; exit 1; }
        repo_id="$2"
        shift 2
        ;;
      --admin-token-env)
        [[ $# -ge 2 ]] || { echo "Error: --admin-token-env requires a value" >&2; exit 1; }
        admin_token_env="$2"
        shift 2
        ;;
      --admin-token-file)
        [[ $# -ge 2 ]] || { echo "Error: --admin-token-file requires a value" >&2; exit 1; }
        admin_token_file="$2"
        shift 2
        ;;
      --force)
        force="true"
        shift
        ;;
      --no-upload-env)
        no_upload_env="true"
        shift
        ;;
      *)
        echo "Error: unknown option for provision-actors: $1" >&2
        usage >&2
        exit 1
        ;;
    esac
  done

  if [[ -z "$base_url" || -z "$slug" || -z "$project_id" ]]; then
    echo "Error: provision-actors requires --url, --slug, and --project-id" >&2
    exit 1
  fi
  base_url=$(normalize_url "$base_url")
  validate_slug "$slug"
  validate_env_name "$admin_token_env"

  umask 077
  ensure_tmp_dir
  ensure_config_dir

  local dev_mode
  dev_mode=$(fetch_config_dev_mode "$base_url")

  local auth_mode="none"
  local auth_ref=""
  if [[ -n "$admin_token_file" ]]; then
    if [[ ! -f "$admin_token_file" || ! -r "$admin_token_file" ]]; then
      echo "Error: admin token file not found or not readable: $admin_token_file" >&2
      exit 1
    fi
    PZ_TOKEN_FILE="$admin_token_file" node -e '
      const fs = require("fs");
      const raw = fs.readFileSync(process.env.PZ_TOKEN_FILE, "utf8").replace(/\r?\n$/, "");
      if (!raw) {
        console.error("Error: admin token file is empty");
        process.exit(1);
      }
      if (/[\r\n\0"\\]/.test(raw)) {
        console.error("Error: admin token contains invalid control, quote, or backslash characters");
        process.exit(1);
      }
    '
    auth_mode="file"
    auth_ref="$admin_token_file"
  elif [[ -n "${!admin_token_env:-}" ]]; then
    PZ_TOKEN_ENV="$admin_token_env" node -e '
      const token = process.env[process.env.PZ_TOKEN_ENV] || "";
      if (/[\r\n\0"\\]/.test(token)) {
        console.error("Error: admin token contains invalid control, quote, or backslash characters");
        process.exit(1);
      }
    '
    auth_mode="env"
    auth_ref="$admin_token_env"
  elif [[ "$dev_mode" != "true" ]]; then
    echo "Error: admin token is required when devMode is false (set ${admin_token_env} or pass --admin-token-file)" >&2
    exit 1
  fi

  local config_dir
  config_dir=$(get_config_dir)
  local tokens_file="${config_dir}/${slug}-tokens.json"

  if [[ -f "$tokens_file" ]]; then
    PZ_TOKENS_JSON="$tokens_file" node -e '
      const fs = require("fs");
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(process.env.PZ_TOKENS_JSON, "utf8"));
      } catch {
        console.error("Error: existing token file is not valid JSON");
        process.exit(1);
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        console.error("Error: existing token file must be a JSON object");
        process.exit(1);
      }
    '
  fi

  local triage_id="${slug}-triage"
  local builder_id="${slug}-builder"
  local reviewer_id="${slug}-reviewer"

  local -a actor_ids=("$triage_id" "$builder_id" "$reviewer_id")
  local -a actor_roles=("triage_agent" "builder_agent" "reviewer_agent")
  local -a actor_names=("${slug} Triage Agent" "${slug} Builder Agent" "${slug} Reviewer Agent")
  local -a actor_scopes_json=(
    '["projects:read","tasks:read","tasks:create","tasks:write","artifacts:read"]'
    '["projects:read","tasks:read","tasks:create","tasks:claim","tasks:write","artifacts:read","approvals:request"]'
    '["projects:read","tasks:read","reviews:write","artifacts:read"]'
  )

  local -a actor_statuses=()
  local wrote_tokens_file="false"

  local i
  for i in 0 1 2; do
    local aid="${actor_ids[$i]}"
    local arole="${actor_roles[$i]}"
    local aname="${actor_names[$i]}"
    local ascopes="${actor_scopes_json[$i]}"

    local exists_in_file="false"
    if [[ -f "$tokens_file" ]]; then
      exists_in_file=$(PZ_TOKENS_JSON="$tokens_file" PZ_ACTOR_ID="$aid" node -e '
        const fs = require("fs");
        const data = JSON.parse(fs.readFileSync(process.env.PZ_TOKENS_JSON, "utf8"));
        const entry = data && data.actors && data.actors[process.env.PZ_ACTOR_ID];
        const ok = entry && typeof entry.token === "string" && entry.token.length > 0;
        process.stdout.write(ok ? "true\n" : "false\n");
      ')
    fi

    if [[ "$exists_in_file" == "true" && "$force" != "true" ]]; then
      actor_statuses+=("preserved")
      continue
    fi

    local req_file="${TMP_DIR}/req_${i}.json"
    PZ_ID="$aid" PZ_NAME="$aname" PZ_ROLE="$arole" PZ_SCOPES="$ascopes" PZ_REQ_FILE="$req_file" node -e '
      const fs = require("fs");
      const payload = {
        id: process.env.PZ_ID,
        displayName: process.env.PZ_NAME,
        role: process.env.PZ_ROLE,
        scopes: JSON.parse(process.env.PZ_SCOPES),
      };
      fs.writeFileSync(process.env.PZ_REQ_FILE, JSON.stringify(payload), { mode: 0o600 });
    '

    local resp_body="${TMP_DIR}/resp_body_${i}.json"
    local resp_headers="${TMP_DIR}/resp_headers_${i}.txt"
    local status
    status=$(http_request "POST" "${base_url}/api/v1/actors" "$resp_body" "$resp_headers" "$req_file" "$auth_mode" "$auth_ref" "" "Content-Type: application/json")

    if [[ "$status" == "409" ]]; then
      rm -f "$resp_body"
      echo "Error: actor '${aid}' already exists on the server (HTTP 409). Use 'wire-tokens' with existing tokens or choose a different --slug." >&2
      exit 1
    fi

    if [[ "$status" != "201" && "$status" != "200" ]]; then
      local detail
      detail=$(extract_safe_error_detail "$resp_body")
      rm -f "$resp_body"
      if [[ -n "$detail" ]]; then
        echo "Error: failed to provision actor '${aid}' (HTTP ${status}: ${detail})" >&2
      else
        echo "Error: failed to provision actor '${aid}' (HTTP ${status})" >&2
      fi
      exit 1
    fi

    PZ_RESP_FILE="$resp_body" node -e '
      const fs = require("fs");
      let data;
      try {
        data = JSON.parse(fs.readFileSync(process.env.PZ_RESP_FILE, "utf8"));
      } catch {
        console.error("Error: POST /api/v1/actors did not return valid JSON");
        process.exit(1);
      }
      if (!data || !data.actor || typeof data.actor.id !== "string" || typeof data.token !== "string" || !data.token) {
        console.error("Error: POST /api/v1/actors response missing actor or token");
        process.exit(1);
      }
      if (/[\r\n\0"\\]/.test(data.token)) {
        console.error("Error: minted actor token contains invalid control, quote, or backslash characters");
        process.exit(1);
      }
    '

    persist_tokens_file "$tokens_file" "$base_url" "$project_id" "$repo_id" "$resp_body"
    rm -f "$resp_body"
    wrote_tokens_file="true"
    actor_statuses+=("created")
  done

  if [[ "$wrote_tokens_file" != "true" ]]; then
    persist_tokens_file "$tokens_file" "$base_url" "$project_id" "$repo_id"
  fi

  local upload_status
  upload_status=$(write_upload_env_if_needed "$tokens_file" "$builder_id" "$force" "$no_upload_env")

  printf 'tokens_file=%s mode=0600\n' "$tokens_file"
  if [[ -n "$repo_id" ]]; then
    printf 'base_url=%s mcp_endpoint=%s/mcp project_id=%s repo_id=%s\n' "$base_url" "$base_url" "$project_id" "$repo_id"
  else
    printf 'base_url=%s mcp_endpoint=%s/mcp project_id=%s\n' "$base_url" "$base_url" "$project_id"
  fi
  for i in 0 1 2; do
    printf 'actor=%s role=%s status=%s\n' "${actor_ids[$i]}" "${actor_roles[$i]}" "${actor_statuses[$i]}"
  done
  if [[ "$no_upload_env" == "true" ]]; then
    printf 'upload_env=skipped\n'
  else
    printf 'upload_env=%s/upload-screenshot.env mode=0600 status=%s\n' "$config_dir" "$upload_status"
  fi
}

cmd_wire_tokens() {
  local base_url=""
  local slug=""
  local project_id=""
  local repo_id=""
  local triage_actor=""
  local builder_actor=""
  local reviewer_actor=""
  local force="false"
  local no_upload_env="false"

  while [[ $# -gt 0 ]]; do
    case "$1" in
      -h|--help)
        usage
        exit 0
        ;;
      --url)
        [[ $# -ge 2 ]] || { echo "Error: --url requires a value" >&2; exit 1; }
        base_url="$2"
        shift 2
        ;;
      --slug)
        [[ $# -ge 2 ]] || { echo "Error: --slug requires a value" >&2; exit 1; }
        slug="$2"
        shift 2
        ;;
      --project-id)
        [[ $# -ge 2 ]] || { echo "Error: --project-id requires a value" >&2; exit 1; }
        project_id="$2"
        shift 2
        ;;
      --repo-id)
        [[ $# -ge 2 ]] || { echo "Error: --repo-id requires a value" >&2; exit 1; }
        repo_id="$2"
        shift 2
        ;;
      --triage-actor)
        [[ $# -ge 2 ]] || { echo "Error: --triage-actor requires a value" >&2; exit 1; }
        triage_actor="$2"
        shift 2
        ;;
      --builder-actor)
        [[ $# -ge 2 ]] || { echo "Error: --builder-actor requires a value" >&2; exit 1; }
        builder_actor="$2"
        shift 2
        ;;
      --reviewer-actor)
        [[ $# -ge 2 ]] || { echo "Error: --reviewer-actor requires a value" >&2; exit 1; }
        reviewer_actor="$2"
        shift 2
        ;;
      --force)
        force="true"
        shift
        ;;
      --no-upload-env)
        no_upload_env="true"
        shift
        ;;
      *)
        echo "Error: unknown option for wire-tokens: $1" >&2
        usage >&2
        exit 1
        ;;
    esac
  done

  if [[ -z "$base_url" || -z "$slug" || -z "$project_id" ]]; then
    echo "Error: wire-tokens requires --url, --slug, and --project-id" >&2
    exit 1
  fi
  base_url=$(normalize_url "$base_url")
  validate_slug "$slug"

  triage_actor="${triage_actor:-${slug}-triage}"
  builder_actor="${builder_actor:-${slug}-builder}"
  reviewer_actor="${reviewer_actor:-${slug}-reviewer}"

  if [[ -z "${PROJECTZ_TRIAGE_TOKEN:-}" && -z "${PROJECTZ_BUILDER_TOKEN:-}" && -z "${PROJECTZ_REVIEWER_TOKEN:-}" ]]; then
    echo "Error: set at least one of PROJECTZ_TRIAGE_TOKEN, PROJECTZ_BUILDER_TOKEN, or PROJECTZ_REVIEWER_TOKEN" >&2
    exit 1
  fi

  umask 077
  ensure_tmp_dir
  ensure_config_dir

  local config_dir
  config_dir=$(get_config_dir)
  local tokens_file="${config_dir}/${slug}-tokens.json"

  local stage
  stage=$(mktemp "${tokens_file}.XXXXXX")
  STAGE_FILE="$stage"

  local status_report
  status_report=$(
    PZ_TOKENS_JSON="$tokens_file" \
    PZ_STAGE="$stage" \
    PZ_BASE_URL="$base_url" \
    PZ_SLUG="$slug" \
    PZ_PROJECT_ID="$project_id" \
    PZ_REPO_ID="$repo_id" \
    PZ_TRIAGE_ACTOR="$triage_actor" \
    PZ_BUILDER_ACTOR="$builder_actor" \
    PZ_REVIEWER_ACTOR="$reviewer_actor" \
    PZ_FORCE="$force" \
    node -e '
      const fs = require("fs");

      const defs = [
        {
          id: process.env.PZ_TRIAGE_ACTOR,
          role: "triage_agent",
          displayName: `${process.env.PZ_SLUG} Triage Agent`,
          scopes: ["projects:read", "tasks:read", "tasks:create", "tasks:write", "artifacts:read"],
          envVar: "PROJECTZ_TRIAGE_TOKEN",
        },
        {
          id: process.env.PZ_BUILDER_ACTOR,
          role: "builder_agent",
          displayName: `${process.env.PZ_SLUG} Builder Agent`,
          scopes: ["projects:read", "tasks:read", "tasks:create", "tasks:claim", "tasks:write", "artifacts:read", "approvals:request"],
          envVar: "PROJECTZ_BUILDER_TOKEN",
        },
        {
          id: process.env.PZ_REVIEWER_ACTOR,
          role: "reviewer_agent",
          displayName: `${process.env.PZ_SLUG} Reviewer Agent`,
          scopes: ["projects:read", "tasks:read", "reviews:write", "artifacts:read"],
          envVar: "PROJECTZ_REVIEWER_TOKEN",
        },
      ];

      for (const def of defs) {
        const val = process.env[def.envVar] || "";
        if (val && /[\r\n\0"\\]/.test(val)) {
          console.error(`Error: ${def.envVar} contains invalid control, quote, or backslash characters`);
          process.exit(1);
        }
      }

      let existing = {};
      if (fs.existsSync(process.env.PZ_TOKENS_JSON)) {
        try {
          existing = JSON.parse(fs.readFileSync(process.env.PZ_TOKENS_JSON, "utf8"));
        } catch {
          console.error("Error: existing token file is not valid JSON");
          process.exit(1);
        }
        if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
          console.error("Error: existing token file must be a JSON object");
          process.exit(1);
        }
      }

      const actors = (existing.actors && typeof existing.actors === "object" && !Array.isArray(existing.actors))
        ? { ...existing.actors }
        : {};
      const force = process.env.PZ_FORCE === "true";
      const lines = [];

      for (const def of defs) {
        const token = process.env[def.envVar] || "";
        const prev = actors[def.id];
        const hasPrev = prev && typeof prev.token === "string" && prev.token.length > 0;
        if (!token) {
          if (hasPrev) {
            lines.push(`actor=${def.id} role=${def.role} status=preserved`);
          }
          continue;
        }
        if (hasPrev && !force) {
          lines.push(`actor=${def.id} role=${def.role} status=preserved`);
          continue;
        }
        actors[def.id] = {
          id: def.id,
          displayName: def.displayName,
          role: def.role,
          scopes: def.scopes,
          token,
        };
        lines.push(`actor=${def.id} role=${def.role} status=${hasPrev ? "updated" : "wired"}`);
      }

      const baseUrl = process.env.PZ_BASE_URL;
      const out = {
        baseUrl,
        mcpEndpoint: `${baseUrl}/mcp`,
        projectId: process.env.PZ_PROJECT_ID,
      };
      const repoId = process.env.PZ_REPO_ID || (typeof existing.repoId === "string" ? existing.repoId : "");
      if (repoId) {
        out.repoId = repoId;
      }
      out.actors = actors;

      fs.writeFileSync(process.env.PZ_STAGE, JSON.stringify(out, null, 2) + "\n", { mode: 0o600 });
      process.stdout.write(lines.join("\n") + (lines.length ? "\n" : ""));
    '
  )

  atomic_move_secret_stage "$stage" "$tokens_file"

  local upload_status
  upload_status=$(write_upload_env_if_needed "$tokens_file" "$builder_actor" "$force" "$no_upload_env")

  printf 'tokens_file=%s mode=0600\n' "$tokens_file"
  if [[ -n "$repo_id" ]]; then
    printf 'base_url=%s mcp_endpoint=%s/mcp project_id=%s repo_id=%s\n' "$base_url" "$base_url" "$project_id" "$repo_id"
  else
    printf 'base_url=%s mcp_endpoint=%s/mcp project_id=%s\n' "$base_url" "$base_url" "$project_id"
  fi
  if [[ -n "$status_report" ]]; then
    printf '%s\n' "$status_report"
  fi
  if [[ "$no_upload_env" == "true" ]]; then
    printf 'upload_env=skipped\n'
  else
    printf 'upload_env=%s/upload-screenshot.env mode=0600 status=%s\n' "$config_dir" "$upload_status"
  fi
}

resolve_default_skills_src() {
  PZ_SCRIPT_PATH="${BASH_SOURCE[0]}" node -e '
    const fs = require("fs");
    const path = require("path");
    const real = fs.realpathSync(process.env.PZ_SCRIPT_PATH);
    process.stdout.write(path.dirname(path.dirname(real)) + "\n");
  '
}

resolve_dir_realpath() {
  local dir="$1"
  if [[ ! -d "$dir" ]]; then
    echo "Error: skills source directory not found: $dir" >&2
    exit 1
  fi
  PZ_DIR="$dir" node -e '
    const fs = require("fs");
    process.stdout.write(fs.realpathSync(process.env.PZ_DIR) + "\n");
  '
}

cmd_link_skills() {
  local harness=""
  local skills_src=""
  local force="false"

  while [[ $# -gt 0 ]]; do
    case "$1" in
      -h|--help)
        usage
        exit 0
        ;;
      --harness)
        [[ $# -ge 2 ]] || { echo "Error: --harness requires a value" >&2; exit 1; }
        harness="$2"
        shift 2
        ;;
      --skills-src)
        [[ $# -ge 2 ]] || { echo "Error: --skills-src requires a value" >&2; exit 1; }
        skills_src="$2"
        shift 2
        ;;
      --force)
        force="true"
        shift
        ;;
      *)
        echo "Error: unknown option for link-skills: $1" >&2
        usage >&2
        exit 1
        ;;
    esac
  done

  if [[ -z "$harness" ]]; then
    echo "Error: link-skills requires --harness <antigravity|claude|codex|all>" >&2
    exit 1
  fi

  local -a target_names=()
  local -a target_dirs=()
  case "$harness" in
    antigravity)
      target_names=("antigravity")
      target_dirs=("${HOME}/.gemini/config/skills")
      ;;
    claude)
      target_names=("claude")
      target_dirs=("${HOME}/.claude/skills")
      ;;
    codex)
      target_names=("codex")
      target_dirs=("${HOME}/.codex/skills")
      ;;
    all)
      target_names=("antigravity" "claude" "codex")
      target_dirs=("${HOME}/.gemini/config/skills" "${HOME}/.claude/skills" "${HOME}/.codex/skills")
      ;;
    *)
      echo "Error: invalid --harness '$harness' (expected antigravity, claude, codex, or all)" >&2
      exit 1
      ;;
  esac

  if [[ -z "$skills_src" ]]; then
    skills_src=$(resolve_default_skills_src)
  else
    skills_src=$(resolve_dir_realpath "$skills_src")
  fi

  local -a skill_names=()
  local candidate
  shopt -s nullglob
  for candidate in "${skills_src}"/projectz-*; do
    if [[ -d "$candidate" && -f "${candidate}/SKILL.md" ]]; then
      skill_names+=("$(basename "$candidate")")
    fi
  done
  shopt -u nullglob

  if [[ ${#skill_names[@]} -eq 0 ]]; then
    echo "Error: no projectz-* skill directories containing SKILL.md found under $skills_src" >&2
    exit 1
  fi

  local idx
  for idx in "${!target_names[@]}"; do
    local tname="${target_names[$idx]}"
    local tdir="${target_dirs[$idx]}"
    mkdir -p "$tdir"

    local skill
    for skill in "${skill_names[@]}"; do
      local src="${skills_src}/${skill}"
      local dest="${tdir}/${skill}"
      local status

      if [[ -L "$dest" ]]; then
        local current_target
        current_target=$(readlink "$dest")
        if [[ "$current_target" == "$src" ]]; then
          status="unchanged"
        else
          rm -f "$dest"
          ln -s "$src" "$dest"
          status="updated"
        fi
      elif [[ -e "$dest" ]]; then
        if [[ "$force" == "true" ]]; then
          rm -rf "$dest"
          ln -s "$src" "$dest"
          status="replaced"
        else
          echo "Error: non-symlink path exists at $dest (pass --force to replace)" >&2
          exit 1
        fi
      else
        ln -s "$src" "$dest"
        status="created"
      fi

      printf 'harness=%s skill=%s dest=%s src=%s status=%s\n' "$tname" "$skill" "$dest" "$src" "$status"
    done
  done
}

extract_header_value() {
  local headers_file="$1"
  local header_name="$2"
  PZ_HEADERS_FILE="$headers_file" PZ_HEADER_NAME="$header_name" node -e '
    const fs = require("fs");
    const target = process.env.PZ_HEADER_NAME.toLowerCase();
    const lines = fs.readFileSync(process.env.PZ_HEADERS_FILE, "utf8").split(/\r?\n/);
    let value = "";
    for (const line of lines) {
      const idx = line.indexOf(":");
      if (idx <= 0) continue;
      const name = line.slice(0, idx).trim().toLowerCase();
      if (name === target) {
        value = line.slice(idx + 1).trim();
      }
    }
    if (value) process.stdout.write(value + "\n");
  '
}

validate_server_prefix() {
  local prefix="$1"
  if [[ -z "$prefix" || "$prefix" == "." || "$prefix" == ".." || ! "$prefix" =~ ^[a-zA-Z0-9._-]+$ ]]; then
    echo "Error: invalid --server-prefix '$prefix' (must match ^[a-zA-Z0-9._-]+$ and not be '.' or '..')" >&2
    exit 1
  fi
}

parse_roles_csv() {
  local raw="$1"
  PZ_ROLES_CSV="$raw" node -e '
    const raw = (process.env.PZ_ROLES_CSV || "").trim();
    if (!raw) {
      console.error("Error: --roles must not be empty");
      process.exit(1);
    }
    const allowed = new Set(["triage", "builder", "reviewer"]);
    const seen = new Set();
    for (const part of raw.split(",")) {
      const role = part.trim();
      if (!allowed.has(role)) {
        console.error(`Error: invalid role "${role}" in --roles (expected triage, builder, reviewer)`);
        process.exit(1);
      }
      seen.add(role);
    }
    const ordered = ["triage", "builder", "reviewer"].filter((r) => seen.has(r));
    if (ordered.length === 0) {
      console.error("Error: --roles must contain at least one role");
      process.exit(1);
    }
    process.stdout.write(ordered.join(",") + "\n");
  '
}

cmd_configure_mcp() {
  local harness=""
  local slug=""
  local token_file=""
  local base_url=""
  local server_prefix="projectz"
  local triage_actor=""
  local builder_actor=""
  local reviewer_actor=""
  local roles_csv="triage,builder,reviewer"
  local keep_legacy="false"
  local codex_env_file=""
  local no_codex_env="false"

  while [[ $# -gt 0 ]]; do
    case "$1" in
      -h|--help)
        usage
        exit 0
        ;;
      --harness)
        [[ $# -ge 2 ]] || { echo "Error: --harness requires a value" >&2; exit 1; }
        harness="$2"
        shift 2
        ;;
      --slug)
        [[ $# -ge 2 ]] || { echo "Error: --slug requires a value" >&2; exit 1; }
        slug="$2"
        shift 2
        ;;
      --token-file)
        [[ $# -ge 2 ]] || { echo "Error: --token-file requires a value" >&2; exit 1; }
        token_file="$2"
        shift 2
        ;;
      --url)
        [[ $# -ge 2 ]] || { echo "Error: --url requires a value" >&2; exit 1; }
        base_url="$2"
        shift 2
        ;;
      --server-prefix)
        [[ $# -ge 2 ]] || { echo "Error: --server-prefix requires a value" >&2; exit 1; }
        server_prefix="$2"
        shift 2
        ;;
      --triage-actor)
        [[ $# -ge 2 ]] || { echo "Error: --triage-actor requires a value" >&2; exit 1; }
        triage_actor="$2"
        shift 2
        ;;
      --builder-actor)
        [[ $# -ge 2 ]] || { echo "Error: --builder-actor requires a value" >&2; exit 1; }
        builder_actor="$2"
        shift 2
        ;;
      --reviewer-actor)
        [[ $# -ge 2 ]] || { echo "Error: --reviewer-actor requires a value" >&2; exit 1; }
        reviewer_actor="$2"
        shift 2
        ;;
      --roles)
        [[ $# -ge 2 ]] || { echo "Error: --roles requires a value" >&2; exit 1; }
        roles_csv="$2"
        shift 2
        ;;
      --keep-legacy)
        keep_legacy="true"
        shift
        ;;
      --codex-env-file)
        [[ $# -ge 2 ]] || { echo "Error: --codex-env-file requires a value" >&2; exit 1; }
        codex_env_file="$2"
        shift 2
        ;;
      --no-codex-env)
        no_codex_env="true"
        shift
        ;;
      *)
        echo "Error: unknown option for configure-mcp: $1" >&2
        usage >&2
        exit 1
        ;;
    esac
  done

  if [[ -z "$harness" ]]; then
    echo "Error: configure-mcp requires --harness <antigravity|claude|codex|all>" >&2
    exit 1
  fi
  case "$harness" in
    antigravity|claude|codex|all)
      ;;
    *)
      echo "Error: invalid --harness '$harness' (expected antigravity, claude, codex, or all)" >&2
      exit 1
      ;;
  esac

  validate_server_prefix "$server_prefix"
  roles_csv=$(parse_roles_csv "$roles_csv")

  if [[ -n "$slug" ]]; then
    validate_slug "$slug"
  fi

  local config_dir
  config_dir=$(get_config_dir)

  if [[ -z "$token_file" ]]; then
    if [[ -n "$slug" ]]; then
      token_file="${config_dir}/${slug}-tokens.json"
    else
      echo "Error: configure-mcp requires --slug or --token-file" >&2
      exit 1
    fi
  fi

  if [[ ! -f "$token_file" || ! -r "$token_file" ]]; then
    echo "Error: token file not found or not readable: $token_file" >&2
    exit 1
  fi

  if [[ -n "$base_url" ]]; then
    base_url=$(normalize_url "$base_url")
  fi

  if [[ -z "$codex_env_file" ]]; then
    if [[ -n "$slug" ]]; then
      codex_env_file="${config_dir}/${slug}-mcp.env"
    else
      codex_env_file="${config_dir}/${server_prefix}-mcp.env"
    fi
  fi

  umask 077
  ensure_tmp_dir

  local resolved_meta
  resolved_meta=$(
    PZ_TOKENS_JSON="$token_file" \
    PZ_BASE_URL="$base_url" \
    PZ_SLUG="$slug" \
    PZ_PREFIX="$server_prefix" \
    PZ_ROLES="$roles_csv" \
    PZ_TRIAGE_ACTOR="$triage_actor" \
    PZ_BUILDER_ACTOR="$builder_actor" \
    PZ_REVIEWER_ACTOR="$reviewer_actor" \
    node -e '
      const fs = require("fs");
      let data;
      try {
        data = JSON.parse(fs.readFileSync(process.env.PZ_TOKENS_JSON, "utf8"));
      } catch {
        console.error("Error: token file is not valid JSON");
        process.exit(1);
      }
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        console.error("Error: token file must be a JSON object");
        process.exit(1);
      }
      const baseUrlRaw = (process.env.PZ_BASE_URL || (typeof data.baseUrl === "string" ? data.baseUrl : "")).replace(/\/+$/, "");
      if (!baseUrlRaw || !/^https?:\/\/\S+$/.test(baseUrlRaw)) {
        console.error("Error: missing or invalid baseUrl in token file or --url");
        process.exit(1);
      }
      const actors = (data.actors && typeof data.actors === "object" && !Array.isArray(data.actors))
        ? data.actors
        : {};
      const slug = process.env.PZ_SLUG || "";
      const prefix = process.env.PZ_PREFIX;
      const roles = process.env.PZ_ROLES.split(",").filter(Boolean);

      const roleDefs = {
        triage: {
          actorRole: "triage_agent",
          overrideId: process.env.PZ_TRIAGE_ACTOR || "",
          envSuffix: "TRIAGE_TOKEN",
        },
        builder: {
          actorRole: "builder_agent",
          overrideId: process.env.PZ_BUILDER_ACTOR || "",
          envSuffix: "BUILDER_TOKEN",
        },
        reviewer: {
          actorRole: "reviewer_agent",
          overrideId: process.env.PZ_REVIEWER_ACTOR || "",
          envSuffix: "REVIEWER_TOKEN",
        },
      };

      function buildEnvPrefix(pfx) {
        if (pfx === "projectz") return "PROJECTZ";
        let norm = pfx.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
        if (!norm || /^[0-9]/.test(norm)) {
          norm = norm ? `PROJECTZ_${norm}` : "PROJECTZ";
        }
        return norm;
      }

      const envPrefix = buildEnvPrefix(prefix);
      const seenTokens = new Map();
      const seenActors = new Map();
      const entries = [];

      for (const shortRole of roles) {
        const def = roleDefs[shortRole];
        let actorId = def.overrideId;
        if (!actorId) {
          if (slug && actors[`${slug}-${shortRole}`]) {
            actorId = `${slug}-${shortRole}`;
          } else {
            const match = Object.keys(actors).find(
              (k) => actors[k] && actors[k].role === def.actorRole && typeof actors[k].token === "string" && actors[k].token.length > 0
            );
            actorId = match || "";
          }
        }
        const entry = actorId ? actors[actorId] : null;
        const token = entry && typeof entry.token === "string" ? entry.token : "";
        if (!actorId || !entry || !token) {
          console.error(`Error: missing valid token for ${shortRole} (${def.actorRole}) in ${process.env.PZ_TOKENS_JSON}`);
          process.exit(1);
        }
        if (/[\r\n\0"\\]/.test(token)) {
          console.error(`Error: token for actor "${actorId}" contains invalid control, quote, or backslash characters`);
          process.exit(1);
        }
        if (entry.role && entry.role !== def.actorRole) {
          console.error(`Error: actor "${actorId}" has role "${entry.role}", expected "${def.actorRole}"`);
          process.exit(1);
        }
        if (seenActors.has(actorId)) {
          console.error(`Error: actor "${actorId}" cannot be assigned to multiple roles (${seenActors.get(actorId)} and ${shortRole})`);
          process.exit(1);
        }
        if (seenTokens.has(token)) {
          console.error(`Error: roles "${seenTokens.get(token)}" and "${shortRole}" share the same Bearer token (each role must use a distinct actor token)`);
          process.exit(1);
        }
        seenActors.set(actorId, shortRole);
        seenTokens.set(token, shortRole);
        entries.push({
          shortRole,
          actorRole: def.actorRole,
          actorId,
          serverName: `${prefix}-${shortRole}`,
          envVar: `${envPrefix}_${def.envSuffix}`,
        });
      }

      process.stdout.write(JSON.stringify({ baseUrl: baseUrlRaw, mcpUrl: `${baseUrlRaw}/mcp`, entries }) + "\n");
    '
  )

  local meta_file="${TMP_DIR}/configure_mcp_meta.json"
  printf '%s\n' "$resolved_meta" > "$meta_file"
  chmod 600 "$meta_file"

  local -a targets=()
  case "$harness" in
    antigravity) targets=("antigravity") ;;
    claude) targets=("claude") ;;
    codex) targets=("codex") ;;
    all) targets=("antigravity" "claude" "codex") ;;
  esac

  local t
  for t in "${targets[@]}"; do
    case "$t" in
      antigravity)
        local agy_dir="${HOME}/.gemini/config"
        local agy_file="${agy_dir}/mcp_config.json"
        mkdir -p "$agy_dir"
        local stage
        stage=$(mktemp "${agy_file}.XXXXXX")
        STAGE_FILE="$stage"

        local summary
        summary=$(
          PZ_META_FILE="$meta_file" \
          PZ_TOKENS_JSON="$token_file" \
          PZ_TARGET_FILE="$agy_file" \
          PZ_STAGE="$stage" \
          PZ_PREFIX="$server_prefix" \
          PZ_KEEP_LEGACY="$keep_legacy" \
          node -e '
            const fs = require("fs");
            const meta = JSON.parse(fs.readFileSync(process.env.PZ_META_FILE, "utf8"));
            const tokensData = JSON.parse(fs.readFileSync(process.env.PZ_TOKENS_JSON, "utf8"));
            let cfg = {};
            if (fs.existsSync(process.env.PZ_TARGET_FILE)) {
              try {
                cfg = JSON.parse(fs.readFileSync(process.env.PZ_TARGET_FILE, "utf8"));
              } catch {
                console.error(`Error: existing ${process.env.PZ_TARGET_FILE} is not valid JSON`);
                process.exit(1);
              }
              if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
                console.error(`Error: existing ${process.env.PZ_TARGET_FILE} must be a JSON object`);
                process.exit(1);
              }
            }
            if (cfg.mcpServers !== undefined && (!cfg.mcpServers || typeof cfg.mcpServers !== "object" || Array.isArray(cfg.mcpServers))) {
              console.error(`Error: mcpServers in ${process.env.PZ_TARGET_FILE} must be a JSON object`);
              process.exit(1);
            }
            const mcpServers = { ...(cfg.mcpServers || {}) };
            const lines = [];
            let legacyRemoved = false;

            if (process.env.PZ_PREFIX === "projectz" && process.env.PZ_KEEP_LEGACY !== "true" && mcpServers.projectz && typeof mcpServers.projectz === "object") {
              const legacyUrl = (mcpServers.projectz.url || mcpServers.projectz.serverUrl || "").replace(/\/+$/, "");
              if (legacyUrl === meta.mcpUrl) {
                delete mcpServers.projectz;
                legacyRemoved = true;
              }
            }

            for (const entry of meta.entries) {
              const token = tokensData.actors[entry.actorId].token;
              mcpServers[entry.serverName] = {
                url: meta.mcpUrl,
                headers: {
                  Authorization: `Bearer ${token}`,
                },
              };
              const suffix = legacyRemoved ? " legacy_removed=projectz" : "";
              lines.push(`harness=antigravity config=${process.env.PZ_TARGET_FILE} server=${entry.serverName} actor=${entry.actorId} role=${entry.actorRole} url=${meta.mcpUrl}${suffix}`);
            }

            const out = { ...cfg, mcpServers };
            fs.writeFileSync(process.env.PZ_STAGE, JSON.stringify(out, null, 2) + "\n", { mode: 0o600 });
            process.stdout.write(lines.join("\n") + "\n");
          '
        )
        atomic_move_secret_stage "$stage" "$agy_file"
        printf '%s\n' "$summary"
        ;;

      claude)
        local claude_file="${HOME}/.claude.json"
        local stage
        stage=$(mktemp "${claude_file}.XXXXXX")
        STAGE_FILE="$stage"

        local summary
        summary=$(
          PZ_META_FILE="$meta_file" \
          PZ_TOKENS_JSON="$token_file" \
          PZ_TARGET_FILE="$claude_file" \
          PZ_STAGE="$stage" \
          PZ_PREFIX="$server_prefix" \
          PZ_KEEP_LEGACY="$keep_legacy" \
          node -e '
            const fs = require("fs");
            const meta = JSON.parse(fs.readFileSync(process.env.PZ_META_FILE, "utf8"));
            const tokensData = JSON.parse(fs.readFileSync(process.env.PZ_TOKENS_JSON, "utf8"));
            let cfg = {};
            if (fs.existsSync(process.env.PZ_TARGET_FILE)) {
              try {
                cfg = JSON.parse(fs.readFileSync(process.env.PZ_TARGET_FILE, "utf8"));
              } catch {
                console.error(`Error: existing ${process.env.PZ_TARGET_FILE} is not valid JSON`);
                process.exit(1);
              }
              if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
                console.error(`Error: existing ${process.env.PZ_TARGET_FILE} must be a JSON object`);
                process.exit(1);
              }
            }
            if (cfg.mcpServers !== undefined && (!cfg.mcpServers || typeof cfg.mcpServers !== "object" || Array.isArray(cfg.mcpServers))) {
              console.error(`Error: mcpServers in ${process.env.PZ_TARGET_FILE} must be a JSON object`);
              process.exit(1);
            }
            const mcpServers = { ...(cfg.mcpServers || {}) };
            const lines = [];
            let legacyRemoved = false;

            if (process.env.PZ_PREFIX === "projectz" && process.env.PZ_KEEP_LEGACY !== "true" && mcpServers.projectz && typeof mcpServers.projectz === "object") {
              const legacyUrl = (mcpServers.projectz.url || mcpServers.projectz.serverUrl || "").replace(/\/+$/, "");
              if (legacyUrl === meta.mcpUrl) {
                delete mcpServers.projectz;
                legacyRemoved = true;
              }
            }

            for (const entry of meta.entries) {
              const token = tokensData.actors[entry.actorId].token;
              mcpServers[entry.serverName] = {
                type: "http",
                url: meta.mcpUrl,
                headers: {
                  Authorization: `Bearer ${token}`,
                },
              };
              const suffix = legacyRemoved ? " legacy_removed=projectz" : "";
              lines.push(`harness=claude config=${process.env.PZ_TARGET_FILE} server=${entry.serverName} actor=${entry.actorId} role=${entry.actorRole} url=${meta.mcpUrl}${suffix}`);
            }

            const out = { ...cfg, mcpServers };
            fs.writeFileSync(process.env.PZ_STAGE, JSON.stringify(out, null, 2) + "\n", { mode: 0o600 });
            process.stdout.write(lines.join("\n") + "\n");
          '
        )
        atomic_move_secret_stage "$stage" "$claude_file"
        printf '%s\n' "$summary"
        ;;

      codex)
        local codex_dir="${HOME}/.codex"
        local codex_file="${codex_dir}/config.toml"
        mkdir -p "$codex_dir"
        local stage
        stage=$(mktemp "${codex_file}.XXXXXX")
        STAGE_FILE="$stage"

        local summary
        summary=$(
          PZ_META_FILE="$meta_file" \
          PZ_TARGET_FILE="$codex_file" \
          PZ_STAGE="$stage" \
          PZ_PREFIX="$server_prefix" \
          PZ_KEEP_LEGACY="$keep_legacy" \
          node -e '
            const fs = require("fs");
            const meta = JSON.parse(fs.readFileSync(process.env.PZ_META_FILE, "utf8"));
            const existingRaw = fs.existsSync(process.env.PZ_TARGET_FILE)
              ? fs.readFileSync(process.env.PZ_TARGET_FILE, "utf8")
              : "";

            function formatTomlKey(key) {
              return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
            }

            function parseSectionServerName(headerText) {
              const m = /^mcp_servers\.(.+)$/.exec(headerText.trim());
              if (!m) return null;
              const rawKey = m[1].trim();
              if (/^[A-Za-z0-9_-]+$/.test(rawKey)) return rawKey;
              if (rawKey.startsWith("\"") && rawKey.endsWith("\"")) {
                try {
                  return JSON.parse(rawKey);
                } catch {
                  return null;
                }
              }
              if (rawKey.startsWith("\x27") && rawKey.endsWith("\x27")) {
                return rawKey.slice(1, -1);
              }
              return null;
            }

            function parseTomlStringValue(rawLine) {
              const m = /^\s*[A-Za-z0-9_-]+\s*=\s*("([^"\\]|\\.)*"|\x27[^\x27]*\x27)/.exec(rawLine);
              if (!m) return null;
              const lit = m[1];
              if (lit.startsWith("\"")) {
                try {
                  return JSON.parse(lit);
                } catch {
                  return null;
                }
              }
              return lit.slice(1, -1);
            }

            const lines = existingRaw ? existingRaw.replace(/\r\n/g, "\n").split("\n") : [];
            if (lines.length > 0 && lines[lines.length - 1] === "") {
              lines.pop();
            }

            const sections = [];
            let current = { serverName: null, lines: [] };
            for (const line of lines) {
              const arrayHdr = /^\s*\[\[([^\]]+)\]\]\s*(?:#.*)?$/.exec(line);
              const tableHdr = arrayHdr ? null : /^\s*\[([^\]]+)\]\s*(?:#.*)?$/.exec(line);
              if (arrayHdr) {
                sections.push(current);
                current = {
                  serverName: null,
                  lines: [line],
                };
              } else if (tableHdr) {
                sections.push(current);
                current = {
                  serverName: parseSectionServerName(tableHdr[1]),
                  lines: [line],
                };
              } else {
                current.lines.push(line);
              }
            }
            sections.push(current);

            let legacyRemoved = false;
            const filteredSections = sections.filter((sec) => {
              if (
                process.env.PZ_PREFIX === "projectz" &&
                process.env.PZ_KEEP_LEGACY !== "true" &&
                sec.serverName === "projectz"
              ) {
                const urlLine = sec.lines.find((l) => /^\s*url\s*=/.test(l));
                const urlVal = urlLine ? parseTomlStringValue(urlLine) : null;
                if (urlVal && urlVal.replace(/\/+$/, "") === meta.mcpUrl) {
                  legacyRemoved = true;
                  return false;
                }
              }
              return true;
            });

            function upsertSectionLines(sectionLines, serverName, mcpUrl, envVar) {
              const out = [...sectionLines];
              out[0] = `[mcp_servers.${formatTomlKey(serverName)}]`;
              let hasUrl = false;
              let hasEnv = false;
              for (let i = 1; i < out.length; i += 1) {
                if (/^\s*url\s*=/.test(out[i])) {
                  out[i] = `url = ${JSON.stringify(mcpUrl)}`;
                  hasUrl = true;
                } else if (/^\s*bearer_token_env_var\s*=/.test(out[i])) {
                  out[i] = `bearer_token_env_var = ${JSON.stringify(envVar)}`;
                  hasEnv = true;
                }
              }
              const insertAt = (() => {
                let idx = out.length;
                while (idx > 1 && out[idx - 1].trim() === "") idx -= 1;
                return idx;
              })();
              const additions = [];
              if (!hasUrl) additions.push(`url = ${JSON.stringify(mcpUrl)}`);
              if (!hasEnv) additions.push(`bearer_token_env_var = ${JSON.stringify(envVar)}`);
              if (additions.length > 0) {
                out.splice(insertAt, 0, ...additions);
              }
              return out;
            }

            const summaryLines = [];
            for (const entry of meta.entries) {
              const existingIdx = filteredSections.findIndex((sec) => sec.serverName === entry.serverName);
              if (existingIdx >= 0) {
                filteredSections[existingIdx].lines = upsertSectionLines(
                  filteredSections[existingIdx].lines,
                  entry.serverName,
                  meta.mcpUrl,
                  entry.envVar
                );
              } else {
                const prev = filteredSections[filteredSections.length - 1];
                if (prev && prev.lines.length > 0 && prev.lines[prev.lines.length - 1].trim() !== "") {
                  prev.lines.push("");
                }
                filteredSections.push({
                  serverName: entry.serverName,
                  lines: [
                    `[mcp_servers.${formatTomlKey(entry.serverName)}]`,
                    `url = ${JSON.stringify(meta.mcpUrl)}`,
                    `bearer_token_env_var = ${JSON.stringify(entry.envVar)}`,
                  ],
                });
              }
              const suffix = legacyRemoved ? " legacy_removed=projectz" : "";
              summaryLines.push(`harness=codex config=${process.env.PZ_TARGET_FILE} server=${entry.serverName} actor=${entry.actorId} role=${entry.actorRole} url=${meta.mcpUrl} env_var=${entry.envVar}${suffix}`);
            }

            const outLines = [];
            for (const sec of filteredSections) {
              outLines.push(...sec.lines);
            }
            const outText = outLines.join("\n").replace(/\n+$/, "") + "\n";
            fs.writeFileSync(process.env.PZ_STAGE, outText, { mode: 0o600 });
            process.stdout.write(summaryLines.join("\n") + "\n");
          '
        )
        atomic_move_secret_stage "$stage" "$codex_file"
        printf '%s\n' "$summary"

        if [[ "$no_codex_env" != "true" ]]; then
          ensure_config_dir
          mkdir -p "$(dirname "$codex_env_file")"
          local env_stage
          env_stage=$(mktemp "${codex_env_file}.XXXXXX")
          STAGE_FILE="$env_stage"
          PZ_META_FILE="$meta_file" \
          PZ_TOKENS_JSON="$token_file" \
          PZ_STAGE="$env_stage" \
          node -e '
            const fs = require("fs");
            const meta = JSON.parse(fs.readFileSync(process.env.PZ_META_FILE, "utf8"));
            const tokensData = JSON.parse(fs.readFileSync(process.env.PZ_TOKENS_JSON, "utf8"));
            const shellSingleQuote = (val) => "\x27" + val.replace(/\x27/g, "\x27\\\x27\x27") + "\x27";
            const lines = meta.entries.map((entry) => {
              const token = tokensData.actors[entry.actorId].token;
              return `export ${entry.envVar}=${shellSingleQuote(token)}`;
            });
            fs.writeFileSync(process.env.PZ_STAGE, lines.join("\n") + "\n", { mode: 0o600 });
          '
          atomic_move_secret_stage "$env_stage" "$codex_env_file"
          printf 'codex_env_file=%s mode=0600\n' "$codex_env_file"
        else
          printf 'codex_env_file=skipped\n'
        fi
        ;;
    esac
  done
}

verify_single_mcp_actor() {
  local base_url="$1"
  local project_id="$2"
  local expected_short_role="$3"
  local label_prefix="$4"
  local label_actor="$5"
  local auth_mode="$6"
  local auth_ref="$7"
  local auth_actor="$8"

  local mcp_url="${base_url}/mcp"
  local me_actor_id="$label_actor"
  local me_actor_role=""
  local tool_name="list_ready_tasks"

  if [[ "$auth_mode" != "none" ]]; then
    local me_body="${TMP_DIR}/me_body.json"
    local me_headers="${TMP_DIR}/me_headers.txt"
    local me_status
    me_status=$(http_request "GET" "${base_url}/api/v1/me" "$me_body" "$me_headers" "" "$auth_mode" "$auth_ref" "$auth_actor")
    if [[ "$me_status" != "200" ]]; then
      local detail
      detail=$(extract_safe_error_detail "$me_body")
      if [[ -n "$detail" ]]; then
        echo "Error: ${label_prefix} GET ${base_url}/api/v1/me failed (HTTP ${me_status}: ${detail})" >&2
      else
        echo "Error: ${label_prefix} GET ${base_url}/api/v1/me failed (HTTP ${me_status})" >&2
      fi
      exit 1
    fi

    local me_meta
    me_meta=$(
      PZ_BODY_FILE="$me_body" \
      PZ_EXPECTED_SHORT_ROLE="$expected_short_role" \
      node -e '
        const fs = require("fs");
        let data;
        try {
          data = JSON.parse(fs.readFileSync(process.env.PZ_BODY_FILE, "utf8"));
        } catch {
          console.error("Error: /api/v1/me did not return valid JSON");
          process.exit(1);
        }
        const actor = data && data.actor;
        if (!actor || typeof actor.id !== "string" || typeof actor.role !== "string" || !Array.isArray(actor.scopes)) {
          console.error("Error: /api/v1/me response missing actor metadata");
          process.exit(1);
        }
        const scopes = new Set(actor.scopes);
        const hasScope = (s) => scopes.has("*") || scopes.has(s) || scopes.has(`${s.split(":")[0]}:*`);
        const expected = process.env.PZ_EXPECTED_SHORT_ROLE || "";
        const expectedRoleMap = {
          triage: "triage_agent",
          builder: "builder_agent",
          reviewer: "reviewer_agent",
        };
        if (expected && expectedRoleMap[expected] && actor.role !== expectedRoleMap[expected]) {
          console.error(`Error: actor "${actor.id}" has role "${actor.role}", expected "${expectedRoleMap[expected]}" for ${expected}`);
          process.exit(1);
        }
        if (actor.role === "triage_agent") {
          for (const req of ["tasks:read", "tasks:create", "tasks:write"]) {
            if (!hasScope(req)) {
              console.error(`Error: triage actor "${actor.id}" missing required scope "${req}"`);
              process.exit(1);
            }
          }
          if (hasScope("reviews:write")) {
            console.error(`Error: triage actor "${actor.id}" must not have "reviews:write" scope`);
            process.exit(1);
          }
        } else if (actor.role === "builder_agent") {
          for (const req of ["tasks:read", "tasks:claim", "tasks:write"]) {
            if (!hasScope(req)) {
              console.error(`Error: builder actor "${actor.id}" missing required scope "${req}"`);
              process.exit(1);
            }
          }
          if (hasScope("reviews:write")) {
            console.error(`Error: builder actor "${actor.id}" must not have "reviews:write" scope`);
            process.exit(1);
          }
        } else if (actor.role === "reviewer_agent") {
          for (const req of ["tasks:read", "reviews:write"]) {
            if (!hasScope(req)) {
              console.error(`Error: reviewer actor "${actor.id}" missing required scope "${req}"`);
              process.exit(1);
            }
          }
          if (hasScope("tasks:claim") || hasScope("tasks:write")) {
            console.error(`Error: reviewer actor "${actor.id}" must not have "tasks:claim" or "tasks:write" scope`);
            process.exit(1);
          }
        } else if (actor.role !== "human" && scopes.has("*")) {
          console.error(`Error: non-human actor "${actor.id}" must not hold wildcard "*" scope`);
          process.exit(1);
        }
        if (/[\x1f\r\n]/.test(actor.id) || /[\x1f\r\n]/.test(actor.role)) {
          console.error("Error: /api/v1/me actor metadata contains invalid control characters");
          process.exit(1);
        }
        const toolName = actor.role === "reviewer_agent" ? "list_review_tasks" : "list_ready_tasks";
        process.stdout.write(`${actor.id}\x1f${actor.role}\x1f${toolName}\x1fEND\n`);
      '
    )
    local _me_sentinel
    IFS=$'\x1f' read -r me_actor_id me_actor_role tool_name _me_sentinel <<< "$me_meta"
  fi

  local init_req="${TMP_DIR}/mcp_init_req.json"
  local init_body="${TMP_DIR}/mcp_init_body.txt"
  local init_headers="${TMP_DIR}/mcp_init_headers.txt"
  cat > "$init_req" <<'EOF'
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"projectz-onboard","version":"1.0.0"}}}
EOF

  local init_status
  init_status=$(http_request "POST" "$mcp_url" "$init_body" "$init_headers" "$init_req" "$auth_mode" "$auth_ref" "$auth_actor" \
    "Content-Type: application/json" \
    "Accept: application/json, text/event-stream")

  if [[ ! "$init_status" =~ ^2[0-9][0-9]$ ]]; then
    local detail
    detail=$(extract_safe_error_detail "$init_body")
    if [[ -n "$detail" ]]; then
      echo "Error: ${label_prefix} MCP initialize failed (HTTP ${init_status}: ${detail})" >&2
    else
      echo "Error: ${label_prefix} MCP initialize failed (HTTP ${init_status})" >&2
    fi
    exit 1
  fi

  local init_ct
  init_ct=$(extract_header_value "$init_headers" "content-type")
  PZ_BODY_FILE="$init_body" PZ_CONTENT_TYPE="$init_ct" node -e '
    const fs = require("fs");
    function parseMcpEnvelope(raw, contentType) {
      const trimmed = raw.trim();
      if (!trimmed) throw new Error("Empty MCP response body");
      const tryParseJson = (text) => JSON.parse(text);
      if (!contentType.toLowerCase().includes("text/event-stream") && (trimmed.startsWith("{") || trimmed.startsWith("["))) {
        const parsed = tryParseJson(trimmed);
        return Array.isArray(parsed) ? parsed[parsed.length - 1] : parsed;
      }
      const blocks = trimmed.split(/\r?\n\r?\n/);
      const messages = [];
      for (const block of blocks) {
        const dataLines = [];
        for (const line of block.split(/\r?\n/)) {
          if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).replace(/^ /, ""));
          }
        }
        if (dataLines.length > 0) {
          const payload = dataLines.join("\n").trim();
          if (payload && payload !== "[DONE]") {
            messages.push(tryParseJson(payload));
          }
        }
      }
      if (messages.length === 0) throw new Error("No JSON-RPC payload found in SSE stream");
      return messages.find((m) => m && m.id === 1) || messages[messages.length - 1];
    }
    const env = parseMcpEnvelope(fs.readFileSync(process.env.PZ_BODY_FILE, "utf8"), process.env.PZ_CONTENT_TYPE || "");
    if (!env || typeof env !== "object") {
      console.error("Error: invalid MCP initialize response");
      process.exit(1);
    }
    if (env.error) {
      const msg = env.error.message || JSON.stringify(env.error);
      console.error(`Error: MCP initialize returned JSON-RPC error: ${msg}`);
      process.exit(1);
    }
    if (!env.result) {
      console.error("Error: MCP initialize response missing result");
      process.exit(1);
    }
  '

  local session_id
  session_id=$(extract_header_value "$init_headers" "mcp-session-id")

  local call_req="${TMP_DIR}/mcp_call_req.json"
  local call_body="${TMP_DIR}/mcp_call_body.txt"
  local call_headers="${TMP_DIR}/mcp_call_headers.txt"
  PZ_PROJECT_ID="$project_id" PZ_TOOL_NAME="$tool_name" PZ_CALL_REQ="$call_req" node -e '
    const fs = require("fs");
    const payload = {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: process.env.PZ_TOOL_NAME,
        arguments: {
          projectId: process.env.PZ_PROJECT_ID,
        },
      },
    };
    fs.writeFileSync(process.env.PZ_CALL_REQ, JSON.stringify(payload), { mode: 0o600 });
  '

  local -a call_extra_headers=(
    "Content-Type: application/json"
    "Accept: application/json, text/event-stream"
    "MCP-Protocol-Version: 2025-03-26"
  )
  if [[ -n "$session_id" ]]; then
    call_extra_headers+=("Mcp-Session-Id: ${session_id}")
  fi

  local call_status
  call_status=$(http_request "POST" "$mcp_url" "$call_body" "$call_headers" "$call_req" "$auth_mode" "$auth_ref" "$auth_actor" "${call_extra_headers[@]}")

  if [[ ! "$call_status" =~ ^2[0-9][0-9]$ ]]; then
    local detail
    detail=$(extract_safe_error_detail "$call_body")
    if [[ -n "$detail" ]]; then
      echo "Error: ${label_prefix} MCP tools/call ${tool_name} failed (HTTP ${call_status}: ${detail})" >&2
    else
      echo "Error: ${label_prefix} MCP tools/call ${tool_name} failed (HTTP ${call_status})" >&2
    fi
    exit 1
  fi

  local call_ct
  call_ct=$(extract_header_value "$call_headers" "content-type")
  local item_count
  item_count=$(PZ_BODY_FILE="$call_body" PZ_CONTENT_TYPE="$call_ct" PZ_TOOL_NAME="$tool_name" node -e '
    const fs = require("fs");
    function parseMcpEnvelope(raw, contentType) {
      const trimmed = raw.trim();
      if (!trimmed) throw new Error("Empty MCP response body");
      const tryParseJson = (text) => JSON.parse(text);
      if (!contentType.toLowerCase().includes("text/event-stream") && (trimmed.startsWith("{") || trimmed.startsWith("["))) {
        const parsed = tryParseJson(trimmed);
        return Array.isArray(parsed) ? parsed[parsed.length - 1] : parsed;
      }
      const blocks = trimmed.split(/\r?\n\r?\n/);
      const messages = [];
      for (const block of blocks) {
        const dataLines = [];
        for (const line of block.split(/\r?\n/)) {
          if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).replace(/^ /, ""));
          }
        }
        if (dataLines.length > 0) {
          const payload = dataLines.join("\n").trim();
          if (payload && payload !== "[DONE]") {
            messages.push(tryParseJson(payload));
          }
        }
      }
      if (messages.length === 0) throw new Error("No JSON-RPC payload found in SSE stream");
      return messages.find((m) => m && m.id === 2) || messages[messages.length - 1];
    }
    const toolName = process.env.PZ_TOOL_NAME;
    const env = parseMcpEnvelope(fs.readFileSync(process.env.PZ_BODY_FILE, "utf8"), process.env.PZ_CONTENT_TYPE || "");
    if (!env || typeof env !== "object") {
      console.error("Error: invalid MCP tool response");
      process.exit(1);
    }
    if (env.error) {
      const msg = env.error.message || JSON.stringify(env.error);
      console.error(`Error: MCP ${toolName} returned JSON-RPC error: ${msg}`);
      process.exit(1);
    }
    const res = env.result;
    if (!res || typeof res !== "object") {
      console.error(`Error: MCP ${toolName} response missing result`);
      process.exit(1);
    }
    if (res.isError === true) {
      const textItem = Array.isArray(res.content) ? res.content.find((c) => c && typeof c.text === "string") : null;
      console.error(`Error: MCP ${toolName} failed${textItem ? `: ${textItem.text}` : ""}`);
      process.exit(1);
    }
    let items = res.structuredContent && Array.isArray(res.structuredContent.items) ? res.structuredContent.items : null;
    if (!items && Array.isArray(res.content)) {
      const textItem = res.content.find((c) => c && typeof c.text === "string");
      if (textItem) {
        try {
          const parsedText = JSON.parse(textItem.text);
          if (parsedText && Array.isArray(parsedText.items)) {
            items = parsedText.items;
          }
        } catch {}
      }
    }
    if (!items) {
      console.error(`Error: MCP ${toolName} result missing items array`);
      process.exit(1);
    }
    process.stdout.write(String(items.length) + "\n");
  ')

  if [[ -n "$label_prefix" ]]; then
    printf 'mcp=ok %s url=%s project_id=%s actor=%s role=%s tool=%s count=%s\n' \
      "$label_prefix" "$mcp_url" "$project_id" "$me_actor_id" "${me_actor_role:-dev_bypass}" "$tool_name" "$item_count"
  else
    printf 'mcp=ok url=%s project_id=%s actor=%s role=%s tool=%s count=%s\n' \
      "$mcp_url" "$project_id" "$me_actor_id" "${me_actor_role:-dev_bypass}" "$tool_name" "$item_count"
  fi
  VERIFIED_ACTOR_ID="$me_actor_id"
}

cmd_smoke_mcp() {
  local base_url=""
  local slug=""
  local actor_id=""
  local project_id=""
  local token_file=""
  local harness=""
  local server_prefix="projectz"
  local roles_csv="triage,builder,reviewer"
  local codex_env_file=""
  local dev_bypass="false"

  while [[ $# -gt 0 ]]; do
    case "$1" in
      -h|--help)
        usage
        exit 0
        ;;
      --url)
        [[ $# -ge 2 ]] || { echo "Error: --url requires a value" >&2; exit 1; }
        base_url="$2"
        shift 2
        ;;
      --slug)
        [[ $# -ge 2 ]] || { echo "Error: --slug requires a value" >&2; exit 1; }
        slug="$2"
        shift 2
        ;;
      --actor)
        [[ $# -ge 2 ]] || { echo "Error: --actor requires a value" >&2; exit 1; }
        actor_id="$2"
        shift 2
        ;;
      --project-id)
        [[ $# -ge 2 ]] || { echo "Error: --project-id requires a value" >&2; exit 1; }
        project_id="$2"
        shift 2
        ;;
      --token-file)
        [[ $# -ge 2 ]] || { echo "Error: --token-file requires a value" >&2; exit 1; }
        token_file="$2"
        shift 2
        ;;
      --harness)
        [[ $# -ge 2 ]] || { echo "Error: --harness requires a value" >&2; exit 1; }
        harness="$2"
        shift 2
        ;;
      --server-prefix)
        [[ $# -ge 2 ]] || { echo "Error: --server-prefix requires a value" >&2; exit 1; }
        server_prefix="$2"
        shift 2
        ;;
      --roles)
        [[ $# -ge 2 ]] || { echo "Error: --roles requires a value" >&2; exit 1; }
        roles_csv="$2"
        shift 2
        ;;
      --codex-env-file)
        [[ $# -ge 2 ]] || { echo "Error: --codex-env-file requires a value" >&2; exit 1; }
        codex_env_file="$2"
        shift 2
        ;;
      --dev-bypass)
        dev_bypass="true"
        shift
        ;;
      *)
        echo "Error: unknown option for smoke-mcp: $1" >&2
        usage >&2
        exit 1
        ;;
    esac
  done

  umask 077
  ensure_tmp_dir

  if [[ -n "$slug" ]]; then
    validate_slug "$slug"
  fi
  validate_server_prefix "$server_prefix"
  roles_csv=$(parse_roles_csv "$roles_csv")

  if [[ -n "$harness" ]]; then
    case "$harness" in
      antigravity|claude|codex|all) ;;
      *)
        echo "Error: invalid --harness '$harness' (expected antigravity, claude, codex, or all)" >&2
        exit 1
        ;;
    esac
    if [[ "$dev_bypass" == "true" ]]; then
      echo "Error: --harness cannot be combined with --dev-bypass" >&2
      exit 1
    fi
    if [[ -n "$actor_id" ]]; then
      echo "Error: --harness cannot be combined with --actor" >&2
      exit 1
    fi
  fi

  local config_dir
  config_dir=$(get_config_dir)
  local use_token_file="false"

  if [[ -n "$token_file" ]]; then
    if [[ ! -f "$token_file" || ! -r "$token_file" ]]; then
      echo "Error: token file not found or not readable: $token_file" >&2
      exit 1
    fi
    use_token_file="true"
  elif [[ -n "$slug" ]]; then
    token_file="${config_dir}/${slug}-tokens.json"
    if [[ -f "$token_file" ]]; then
      if [[ ! -r "$token_file" ]]; then
        echo "Error: token file is not readable: $token_file" >&2
        exit 1
      fi
      use_token_file="true"
    elif [[ "$dev_bypass" != "true" && -z "$harness" ]]; then
      echo "Error: token file not found for slug '${slug}': ${token_file}" >&2
      exit 1
    fi
  fi

  if [[ "$use_token_file" == "true" ]]; then
    local file_meta
    file_meta=$(
      PZ_TOKENS_JSON="$token_file" node -e '
        const fs = require("fs");
        let data;
        try {
          data = JSON.parse(fs.readFileSync(process.env.PZ_TOKENS_JSON, "utf8"));
        } catch {
          console.error("Error: token file is not valid JSON");
          process.exit(1);
        }
        const baseUrl = typeof data.baseUrl === "string" ? data.baseUrl : "";
        const projectId = typeof data.projectId === "string" ? data.projectId : "";
        if (/[\x1f\r\n]/.test(baseUrl) || /[\x1f\r\n]/.test(projectId)) {
          console.error("Error: token file metadata contains invalid control characters");
          process.exit(1);
        }
        process.stdout.write(`${baseUrl}\x1f${projectId}\x1fEND\n`);
      '
    )
    local file_base_url file_project_id _sentinel
    IFS=$'\x1f' read -r file_base_url file_project_id _sentinel <<< "$file_meta"
    base_url="${base_url:-$file_base_url}"
    project_id="${project_id:-$file_project_id}"
  fi

  if [[ -z "$project_id" ]]; then
    echo "Error: smoke-mcp requires --project-id (or a token file containing projectId)" >&2
    exit 1
  fi

  if [[ -n "$harness" ]]; then
    if [[ -n "$base_url" ]]; then
      base_url=$(normalize_url "$base_url")
    fi
    if [[ -z "$codex_env_file" && -n "$slug" && -f "${config_dir}/${slug}-mcp.env" ]]; then
      codex_env_file="${config_dir}/${slug}-mcp.env"
    elif [[ -z "$codex_env_file" && -f "${config_dir}/${server_prefix}-mcp.env" ]]; then
      codex_env_file="${config_dir}/${server_prefix}-mcp.env"
    fi

    local -a targets=()
    case "$harness" in
      antigravity) targets=("antigravity") ;;
      claude) targets=("claude") ;;
      codex) targets=("codex") ;;
      all) targets=("antigravity" "claude" "codex") ;;
    esac

    local t
    for t in "${targets[@]}"; do
      local harness_plan="${TMP_DIR}/harness_${t}.json"
      PZ_HARNESS="$t" \
      PZ_HOME="$HOME" \
      PZ_PREFIX="$server_prefix" \
      PZ_ROLES="$roles_csv" \
      PZ_EXPECTED_BASE_URL="$base_url" \
      PZ_CODEX_ENV_FILE="$codex_env_file" \
      PZ_OUT_FILE="$harness_plan" \
      node -e '
        const fs = require("fs");
        const path = require("path");

        const harness = process.env.PZ_HARNESS;
        const home = process.env.PZ_HOME;
        const prefix = process.env.PZ_PREFIX;
        const roles = process.env.PZ_ROLES.split(",").filter(Boolean);
        const expectedBase = (process.env.PZ_EXPECTED_BASE_URL || "").replace(/\/+$/, "");
        const expectedMcpUrl = expectedBase ? `${expectedBase}/mcp` : "";
        const codexEnvFile = process.env.PZ_CODEX_ENV_FILE || "";

        function loadShellEnvFile(filePath) {
          const map = {};
          if (!filePath || !fs.existsSync(filePath)) return map;
          const raw = fs.readFileSync(filePath, "utf8");
          for (const line of raw.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith("#")) continue;
            const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(trimmed);
            if (!m) continue;
            const key = m[1];
            let val = m[2].trim();
            if (val.startsWith("\x27") && val.endsWith("\x27")) {
              val = val.slice(1, -1).replace(/\x27\\\x27\x27/g, "\x27");
            } else if (val.startsWith("\"") && val.endsWith("\"")) {
              val = val.slice(1, -1);
            }
            map[key] = val;
          }
          return map;
        }

        function parseCodexTomlMcpServers(filePath) {
          const raw = fs.readFileSync(filePath, "utf8").replace(/\r\n/g, "\n");
          const servers = {};
          let currentServer = null;
          for (const line of raw.split("\n")) {
            const stripped = line.trim();
            if (!stripped || stripped.startsWith("#")) continue;
            const arrayHdr = /^\[\[([^\]]+)\]\]\s*(?:#.*)?$/.exec(stripped);
            if (arrayHdr) {
              currentServer = null;
              continue;
            }
            const hdr = /^\[([^\]]+)\]\s*(?:#.*)?$/.exec(stripped);
            if (hdr) {
              const sec = hdr[1].trim();
              const m = /^mcp_servers\.(.+)$/.exec(sec);
              if (!m) {
                currentServer = null;
                continue;
              }
              const rawKey = m[1].trim();
              let name = null;
              if (/^[A-Za-z0-9_-]+$/.test(rawKey)) name = rawKey;
              else if (rawKey.startsWith("\"") && rawKey.endsWith("\"")) name = JSON.parse(rawKey);
              else if (rawKey.startsWith("\x27") && rawKey.endsWith("\x27")) name = rawKey.slice(1, -1);
              currentServer = name;
              if (currentServer) servers[currentServer] = servers[currentServer] || {};
              continue;
            }
            if (!currentServer) continue;
            const kv = /^([A-Za-z0-9_-]+)\s*=\s*(.+?)\s*(?:#.*)?$/.exec(stripped);
            if (!kv) continue;
            let val = kv[2].trim();
            if (val.startsWith("\"") && val.endsWith("\"")) {
              val = JSON.parse(val);
            } else if (val.startsWith("\x27") && val.endsWith("\x27")) {
              val = val.slice(1, -1);
            }
            servers[currentServer][kv[1]] = val;
          }
          return servers;
        }

        const resolvedEntries = [];
        const seenTokens = new Map();
        const sharedUrls = new Set();

        if (harness === "antigravity" || harness === "claude") {
          const cfgPath = harness === "antigravity"
            ? path.join(home, ".gemini", "config", "mcp_config.json")
            : path.join(home, ".claude.json");
          if (!fs.existsSync(cfgPath)) {
            console.error(`Error: ${harness} MCP config not found at ${cfgPath}`);
            process.exit(1);
          }
          const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
          const servers = parsed && parsed.mcpServers && typeof parsed.mcpServers === "object" ? parsed.mcpServers : {};

          for (const shortRole of roles) {
            const serverName = `${prefix}-${shortRole}`;
            const entry = servers[serverName];
            if (!entry || typeof entry !== "object") {
              console.error(`Error: ${harness} config missing MCP server "${serverName}" in ${cfgPath}`);
              process.exit(1);
            }
            if (harness === "claude" && entry.type !== "http") {
              console.error(`Error: claude server "${serverName}" must have type "http"`);
              process.exit(1);
            }
            const rawUrl = (entry.url || entry.serverUrl || "").replace(/\/+$/, "");
            if (!rawUrl || !rawUrl.endsWith("/mcp")) {
              console.error(`Error: ${harness} server "${serverName}" has invalid MCP URL "${rawUrl}"`);
              process.exit(1);
            }
            if (expectedMcpUrl && rawUrl !== expectedMcpUrl) {
              console.error(`Error: ${harness} server "${serverName}" URL "${rawUrl}" does not match expected "${expectedMcpUrl}"`);
              process.exit(1);
            }
            sharedUrls.add(rawUrl);

            const headers = entry.headers && typeof entry.headers === "object" ? entry.headers : {};
            const authHeaderKey = Object.keys(headers).find((k) => k.toLowerCase() === "authorization");
            const authVal = authHeaderKey ? String(headers[authHeaderKey] || "") : "";
            const bearerMatch = /^Bearer\s+(.+)$/i.exec(authVal.trim());
            const token = bearerMatch ? bearerMatch[1].trim() : "";
            if (!token) {
              console.error(`Error: ${harness} server "${serverName}" missing Authorization Bearer token`);
              process.exit(1);
            }
            if (/[\r\n\0"\\]/.test(token)) {
              console.error(`Error: ${harness} server "${serverName}" token contains invalid control, quote, or backslash characters`);
              process.exit(1);
            }
            if (seenTokens.has(token)) {
              console.error(`Error: ${harness} servers "${seenTokens.get(token)}" and "${serverName}" share the same Bearer token`);
              process.exit(1);
            }
            seenTokens.set(token, serverName);
            resolvedEntries.push({
              shortRole,
              serverName,
              baseUrl: rawUrl.slice(0, -4),
              token,
            });
          }
        } else if (harness === "codex") {
          const cfgPath = path.join(home, ".codex", "config.toml");
          if (!fs.existsSync(cfgPath)) {
            console.error(`Error: codex config not found at ${cfgPath}`);
            process.exit(1);
          }
          const servers = parseCodexTomlMcpServers(cfgPath);
          const envFromFile = loadShellEnvFile(codexEnvFile);

          for (const shortRole of roles) {
            const serverName = `${prefix}-${shortRole}`;
            const entry = servers[serverName];
            if (!entry) {
              console.error(`Error: codex config missing [mcp_servers.${serverName}] in ${cfgPath}`);
              process.exit(1);
            }
            const rawUrl = String(entry.url || "").replace(/\/+$/, "");
            if (!rawUrl || !rawUrl.endsWith("/mcp")) {
              console.error(`Error: codex server "${serverName}" has invalid MCP URL "${rawUrl}"`);
              process.exit(1);
            }
            if (expectedMcpUrl && rawUrl !== expectedMcpUrl) {
              console.error(`Error: codex server "${serverName}" URL "${rawUrl}" does not match expected "${expectedMcpUrl}"`);
              process.exit(1);
            }
            sharedUrls.add(rawUrl);

            const envVar = typeof entry.bearer_token_env_var === "string" ? entry.bearer_token_env_var.trim() : "";
            if (!envVar) {
              console.error(`Error: codex server "${serverName}" missing bearer_token_env_var`);
              process.exit(1);
            }
            const token = (process.env[envVar] || envFromFile[envVar] || "").trim();
            if (!token) {
              console.error(`Error: codex server "${serverName}" env var "${envVar}" is unset (and not found in ${codexEnvFile || "codex env file"})`);
              process.exit(1);
            }
            if (/[\r\n\0"\\]/.test(token)) {
              console.error(`Error: codex token for "${serverName}" (${envVar}) contains invalid control, quote, or backslash characters`);
              process.exit(1);
            }
            if (seenTokens.has(token)) {
              console.error(`Error: codex servers "${seenTokens.get(token)}" and "${serverName}" share the same Bearer token`);
              process.exit(1);
            }
            seenTokens.set(token, serverName);
            resolvedEntries.push({
              shortRole,
              serverName,
              baseUrl: rawUrl.slice(0, -4),
              token,
            });
          }
        }

        if (sharedUrls.size !== 1) {
          console.error(`Error: ${harness} role servers do not share the same MCP URL`);
          process.exit(1);
        }

        const out = {
          actors: Object.fromEntries(
            resolvedEntries.map((e) => [
              e.serverName,
              { shortRole: e.shortRole, baseUrl: e.baseUrl, token: e.token },
            ])
          ),
          order: resolvedEntries.map((e) => e.serverName),
        };
        fs.writeFileSync(process.env.PZ_OUT_FILE, JSON.stringify(out), { mode: 0o600 });
      '

      local server_list
      server_list=$(PZ_PLAN="$harness_plan" node -e '
        const fs = require("fs");
        const p = JSON.parse(fs.readFileSync(process.env.PZ_PLAN, "utf8"));
        for (const srv of p.order) {
          const item = p.actors[srv];
          process.stdout.write(`${srv}\x1f${item.shortRole}\x1f${item.baseUrl}\x1fEND\n`);
        }
      ')

      local seen_actor_ids=""
      while IFS=$'\x1f' read -r srv_name short_role srv_base_url _end; do
        [[ -n "$srv_name" ]] || continue
        VERIFIED_ACTOR_ID=""
        verify_single_mcp_actor "$srv_base_url" "$project_id" "$short_role" "harness=${t} server=${srv_name}" "$srv_name" "tokens-json" "$harness_plan" "$srv_name"
        if [[ ",${seen_actor_ids}," == *",${VERIFIED_ACTOR_ID},"* ]]; then
          echo "Error: harness '${t}' servers resolve to the same actor '${VERIFIED_ACTOR_ID}' (each role must use a distinct actor token)" >&2
          exit 1
        fi
        seen_actor_ids="${seen_actor_ids:+${seen_actor_ids},}${VERIFIED_ACTOR_ID}"
      done <<< "$server_list"
    done
    return 0
  fi

  if [[ "$dev_bypass" == "true" ]]; then
    if [[ -z "$base_url" ]]; then
      echo "Error: smoke-mcp --dev-bypass requires --url <base-url>" >&2
      exit 1
    fi
    base_url=$(normalize_url "$base_url")
    verify_single_mcp_actor "$base_url" "$project_id" "" "" "dev-bypass" "none" "" ""
    return 0
  fi

  if [[ "$use_token_file" != "true" ]]; then
    if [[ -z "$base_url" ]]; then
      echo "Error: smoke-mcp requires --url and --project-id (or --slug / --token-file)" >&2
      exit 1
    fi
    base_url=$(normalize_url "$base_url")
    local dev_mode
    dev_mode=$(fetch_config_dev_mode "$base_url")
    if [[ "$dev_mode" != "true" ]]; then
      echo "Error: token file (--slug or --token-file) is required when devMode is false" >&2
      exit 1
    fi
    verify_single_mcp_actor "$base_url" "$project_id" "" "" "dev-bypass" "none" "" ""
    return 0
  fi

  base_url=$(normalize_url "$base_url")

  if [[ -n "$actor_id" ]]; then
    local short_role
    short_role=$(PZ_TOKENS_JSON="$token_file" PZ_ACTOR="$actor_id" node -e '
      const fs = require("fs");
      const data = JSON.parse(fs.readFileSync(process.env.PZ_TOKENS_JSON, "utf8"));
      const entry = data && data.actors && data.actors[process.env.PZ_ACTOR];
      if (!entry || typeof entry.token !== "string" || !entry.token) {
        console.error(`Error: no valid token found for actor "${process.env.PZ_ACTOR}" in token file`);
        process.exit(1);
      }
      const roleMap = { triage_agent: "triage", builder_agent: "builder", reviewer_agent: "reviewer" };
      process.stdout.write((roleMap[entry.role] || "") + "\n");
    ')
    verify_single_mcp_actor "$base_url" "$project_id" "$short_role" "" "$actor_id" "tokens-json" "$token_file" "$actor_id"
    return 0
  fi

  local actor_rows
  actor_rows=$(
    PZ_TOKENS_JSON="$token_file" node -e '
      const fs = require("fs");
      const data = JSON.parse(fs.readFileSync(process.env.PZ_TOKENS_JSON, "utf8"));
      const actors = (data.actors && typeof data.actors === "object" && !Array.isArray(data.actors))
        ? data.actors
        : {};
      const priority = { triage_agent: 0, builder_agent: 1, reviewer_agent: 2 };
      const roleMap = { triage_agent: "triage", builder_agent: "builder", reviewer_agent: "reviewer" };
      const keys = Object.keys(actors)
        .filter((k) => actors[k] && typeof actors[k].token === "string" && actors[k].token.length > 0)
        .sort((a, b) => (priority[actors[a].role] ?? 9) - (priority[actors[b].role] ?? 9));

      if (keys.length === 0) {
        console.error("Error: token file contains no actors with valid tokens");
        process.exit(1);
      }
      const seenTokens = new Map();
      for (const k of keys) {
        const tok = actors[k].token;
        if (seenTokens.has(tok)) {
          console.error(`Error: actors "${seenTokens.get(tok)}" and "${k}" share the same Bearer token`);
          process.exit(1);
        }
        seenTokens.set(tok, k);
        const shortRole = roleMap[actors[k].role] || "";
        process.stdout.write(`${k}\x1f${shortRole}\x1fEND\n`);
      }
    '
  )

  local seen_actor_ids=""
  while IFS=$'\x1f' read -r aid short_role _end; do
    [[ -n "$aid" ]] || continue
    VERIFIED_ACTOR_ID=""
    verify_single_mcp_actor "$base_url" "$project_id" "$short_role" "" "$aid" "tokens-json" "$token_file" "$aid"
    if [[ ",${seen_actor_ids}," == *",${VERIFIED_ACTOR_ID},"* ]]; then
      echo "Error: multiple entries in ${token_file} resolve to the same actor '${VERIFIED_ACTOR_ID}'" >&2
      exit 1
    fi
    seen_actor_ids="${seen_actor_ids:+${seen_actor_ids},}${VERIFIED_ACTOR_ID}"
  done <<< "$actor_rows"
}

print_version() {
  PZ_SCRIPT_PATH="${BASH_SOURCE[0]}" node -e '
    const fs = require("fs");
    const path = require("path");
    const real = fs.realpathSync(process.env.PZ_SCRIPT_PATH);
    const rootDir = path.dirname(path.dirname(path.dirname(real)));
    const versionFile = path.join(rootDir, "VERSION");
    if (fs.existsSync(versionFile)) {
      const raw = fs.readFileSync(versionFile, "utf8").trim();
      if (raw) {
        process.stdout.write(raw + "\n");
        process.exit(0);
      }
    }
    const pkgFile = path.join(rootDir, "package.json");
    if (fs.existsSync(pkgFile)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
        if (pkg && typeof pkg.version === "string" && pkg.version.trim()) {
          const v = pkg.version.trim();
          process.stdout.write((v.startsWith("v") ? v : `v${v}`) + "\n");
          process.exit(0);
        }
      } catch {}
    }
    process.stdout.write("unknown\n");
  '
}

main() {
  if [[ $# -eq 0 ]]; then
    usage
    exit 0
  fi

  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    -v|--version)
      require_cmd node
      print_version
      exit 0
      ;;
  esac

  require_cmd node
  require_cmd curl

  local subcommand="$1"
  shift

  case "$subcommand" in
    check)
      cmd_check "$@"
      ;;
    provision-actors)
      cmd_provision_actors "$@"
      ;;
    wire-tokens)
      cmd_wire_tokens "$@"
      ;;
    link-skills)
      cmd_link_skills "$@"
      ;;
    configure-mcp)
      cmd_configure_mcp "$@"
      ;;
    smoke-mcp)
      cmd_smoke_mcp "$@"
      ;;
    *)
      echo "Error: unknown subcommand: $subcommand" >&2
      usage >&2
      exit 1
      ;;
  esac
}

main "$@"
