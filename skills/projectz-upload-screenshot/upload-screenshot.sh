#!/usr/bin/env bash
set -euo pipefail

TMP_DIR=""
cleanup() {
  if [[ -n "$TMP_DIR" && -d "$TMP_DIR" ]]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT

usage() {
  cat <<'EOF'
Usage:
  upload-screenshot.sh <work-item-id> <image-file> [label]
  upload-screenshot.sh --pair <work-item-id> <before-image> <after-image> [label-prefix]

Options:
  -h, --help    Show this help message and exit

Environment:
  PROJECTZ_URL         Base URL (resolved from env > project/global config > <config-dir>/upload-screenshot.env)
  PROJECTZ_TOKEN       Bearer token with tasks:write scope (optional when DEV_BYPASS_AUTH=true)
  PROJECTZ_CONFIG_DIR  Config directory (default: ~/.config/projectz)
  PROJECTZ_REPO_DIR    Repository directory for project discovery (default: pwd)
  PROJECTZ_SLUG        Optional token profile slug (<config-dir>/<slug>-tokens.json)
  PROJECTZ_TOKEN_FILE  Optional explicit token JSON file path
  PROJECTZ_ACTOR       Optional builder actor ID override
EOF
}

resolve_from_project_and_global_config() {
  local default_config_dir="$1"
  local resolved_vals
  resolved_vals=$(
    node -e '
      const fs = require("fs");
      const os = require("os");
      const path = require("path");

      const env = process.env;
      const cwd = path.resolve(process.cwd());
      const homeDir = (env.HOME && env.HOME.trim()) || os.homedir() || "";

      function nonEmpty(value) {
        if (typeof value !== "string") return undefined;
        const trimmed = value.trim();
        return trimmed.length > 0 ? trimmed : undefined;
      }

      function isPlainObject(value) {
        return typeof value === "object" && value !== null && !Array.isArray(value);
      }

      function isExistingFile(filePath) {
        try {
          return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
        } catch {
          return false;
        }
      }

      function fail(message) {
        console.error(`Error: ${message}`);
        process.exit(1);
      }

      function readJsonFile(filePath, label) {
        let content;
        try {
          content = fs.readFileSync(filePath, "utf8");
        } catch (err) {
          fail(`Failed to read ${label} ${filePath}: ${err.message}`);
        }
        try {
          return JSON.parse(content);
        } catch (err) {
          fail(`Invalid JSON in ${filePath}: ${err.message}`);
        }
      }

      function expandHomePath(rawPath) {
        if (!homeDir) return rawPath;
        if (rawPath === "~") return homeDir;
        if (rawPath.startsWith("~/")) return path.join(homeDir, rawPath.slice(2));
        return rawPath;
      }

      function resolvePathFromBase(rawPath, baseDir) {
        return path.resolve(baseDir, expandHomePath(rawPath));
      }

      function tryRealpath(targetPath) {
        try {
          return fs.realpathSync(targetPath);
        } catch {
          return path.resolve(targetPath);
        }
      }

      function normalizeUrl(raw) {
        const cleaned = nonEmpty(raw);
        if (!cleaned) return undefined;
        const normalized = cleaned.replace(/\/+$/, "");
        return /^https?:\/\/\S+$/i.test(normalized) ? normalized : undefined;
      }

      function pickFirst(...values) {
        for (const v of values) {
          if (v !== undefined) return v;
        }
        return undefined;
      }

      function findProjectFiles(startDir) {
        let dir = path.resolve(startDir);
        while (true) {
          const dotProjectz = path.join(dir, ".projectz.json");
          const agentProjectz = path.join(dir, ".agent", "projectz.json");
          const orchestrate = path.join(dir, ".agent", "orchestrate.md");

          const hasDot = isExistingFile(dotProjectz);
          const hasAgent = isExistingFile(agentProjectz);
          const hasOrch = isExistingFile(orchestrate);

          if (hasDot || hasAgent || hasOrch) {
            return {
              projectRoot: dir,
              projectJsonPath: hasDot ? dotProjectz : hasAgent ? agentProjectz : undefined,
              orchestratePath: hasOrch ? orchestrate : undefined,
            };
          }
          if (fs.existsSync(path.join(dir, ".git"))) {
            return { gitRoot: dir };
          }
          const parent = path.dirname(dir);
          if (parent === dir) return {};
          dir = parent;
        }
      }

      function cleanMarkdownValue(raw) {
        let value = raw.trim();
        if (value.startsWith("`") && value.endsWith("`") && value.length >= 2) {
          value = value.slice(1, -1).trim();
        }
        if (!value || value.includes("<") || value.includes(">")) return undefined;
        return value;
      }

      function parseOrchestrateMarkdown(content) {
        const result = {};
        let inFence = false;
        for (const rawLine of content.split(/\r?\n/)) {
          const trimmed = rawLine.trim();
          if (trimmed.startsWith("```")) {
            inFence = !inFence;
            continue;
          }
          if (inFence || !trimmed.startsWith("-")) continue;
          let m;
          if ((m = /^-\s*Projectz\s+URL\s*:\s*(.+)$/i.exec(trimmed))) {
            const val = cleanMarkdownValue(m[1]);
            if (val && /^https?:\/\/\S+$/i.test(val)) result.url = val.replace(/\/+$/, "");
          } else if ((m = /^-\s*Projectz\s+project\s+ID\s*:\s*(.+)$/i.exec(trimmed))) {
            const val = cleanMarkdownValue(m[1]);
            if (val) result.projectId = val;
          } else if ((m = /^-\s*Projectz\s+project\s+key\s*:\s*(.+)$/i.exec(trimmed))) {
            const val = cleanMarkdownValue(m[1]);
            if (val) result.projectKey = val;
          } else if ((m = /^-\s*Projectz\s+slug\s*:\s*(.+)$/i.exec(trimmed))) {
            const val = cleanMarkdownValue(m[1]);
            if (val && val !== "." && val !== ".." && /^[a-zA-Z0-9._-]+$/.test(val)) result.slug = val;
          }
        }
        return result;
      }

      function assertNoRepoPlaintextToken(raw, filePath) {
        if (!isPlainObject(raw)) return;
        const hasTop = "token" in raw;
        const hasBuilder = isPlainObject(raw.builder) && "token" in raw.builder;
        const hasReviewer = isPlainObject(raw.reviewer) && "token" in raw.reviewer;
        if (hasTop || hasBuilder || hasReviewer) {
          fail(`Plaintext "token" is not allowed in repository config (${filePath}). Store tokens in ~/.config/projectz/<slug>-tokens.json or ~/.config/projectz/config.json instead.`);
        }
      }

      function loadProjectFileConfig(filePath) {
        const raw = readJsonFile(filePath, "repository config");
        assertNoRepoPlaintextToken(raw, filePath);
        if (!isPlainObject(raw)) fail(`Invalid repository config in ${filePath}: expected JSON object`);
        return raw;
      }

      function loadGlobalFileConfig(configDir) {
        const filePath = path.join(configDir, "config.json");
        if (!isExistingFile(filePath)) return undefined;
        const raw = readJsonFile(filePath, "global config");
        if (!isPlainObject(raw)) fail(`Invalid global config in ${filePath}: expected JSON object`);
        return raw;
      }

      function parseTokensObject(raw) {
        if (!isPlainObject(raw)) return undefined;
        const out = { actors: isPlainObject(raw.actors) ? raw.actors : {} };
        const baseUrl = normalizeUrl(raw.baseUrl);
        if (baseUrl) out.baseUrl = baseUrl;
        const projectId = nonEmpty(raw.projectId);
        if (projectId) out.projectId = projectId;
        return out;
      }

      function loadTokensFile(filePath, slug) {
        const raw = readJsonFile(filePath, "tokens file");
        const data = parseTokensObject(raw);
        if (!data) fail(`Invalid tokens file ${filePath}`);
        return { slug, filePath, data };
      }

      function listTokenProfiles(configDir) {
        if (!configDir || !fs.existsSync(configDir)) return [];
        let entries;
        try {
          entries = fs.readdirSync(configDir);
        } catch {
          return [];
        }
        const profiles = [];
        for (const fileName of entries.filter((n) => n.endsWith("-tokens.json")).sort()) {
          const slug = fileName.slice(0, -"-tokens.json".length);
          if (slug === "." || slug === ".." || !/^[a-zA-Z0-9._-]+$/.test(slug)) continue;
          const filePath = path.join(configDir, fileName);
          if (!isExistingFile(filePath)) continue;
          try {
            const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
            const data = parseTokensObject(raw);
            if (data) profiles.push({ slug, filePath, data });
          } catch {}
        }
        return profiles;
      }

      function looksLikePathKey(key) {
        return key === "~" || key.startsWith("~/") || key.startsWith("/") || key.startsWith("./") || key.startsWith("../") || key.includes(path.sep);
      }

      function matchGlobalProjectEntry(globalConfig, criteria, configDir) {
        const projects = globalConfig && isPlainObject(globalConfig.projects) ? globalConfig.projects : undefined;
        if (!projects || !configDir) return undefined;

        const normalizedRepoPaths = new Set();
        for (const repoPath of criteria.repoPaths) {
          normalizedRepoPaths.add(path.resolve(repoPath));
          normalizedRepoPaths.add(tryRealpath(repoPath));
        }

        const entries = Object.entries(projects).filter(([, e]) => isPlainObject(e));
        for (const [key, entry] of entries) {
          if (!looksLikePathKey(key)) continue;
          const resolvedKey = resolvePathFromBase(key, configDir);
          if (normalizedRepoPaths.has(resolvedKey) || normalizedRepoPaths.has(tryRealpath(resolvedKey))) {
            return { key, entry };
          }
        }

        const keyCandidates = [criteria.projectId, criteria.projectKey, criteria.project, criteria.slug].filter((v) => v !== undefined);
        for (const candidateKey of keyCandidates) {
          if (isPlainObject(projects[candidateKey])) return { key: candidateKey, entry: projects[candidateKey] };
        }

        for (const [key, entry] of entries) {
          if (criteria.projectId !== undefined && nonEmpty(entry.projectId) === criteria.projectId) return { key, entry };
        }
        for (const [key, entry] of entries) {
          if (criteria.projectKey !== undefined && nonEmpty(entry.projectKey) === criteria.projectKey) return { key, entry };
        }
        for (const [key, entry] of entries) {
          if (criteria.project !== undefined && nonEmpty(entry.project) === criteria.project) return { key, entry };
        }
        for (const [key, entry] of entries) {
          if (criteria.slug !== undefined && nonEmpty(entry.slug) === criteria.slug) return { key, entry };
        }
        return undefined;
      }

      function autoDiscoverTokenProfile(configDir, knownUrl, targetProjectId) {
        if (!configDir) return undefined;
        const candidates = listTokenProfiles(configDir);
        if (candidates.length === 0) return undefined;

        const compatible = candidates.filter(
          (c) => knownUrl === undefined || c.data.baseUrl === undefined || c.data.baseUrl === knownUrl
        );

        if (targetProjectId !== undefined) {
          const byProject = compatible.filter((c) => c.data.projectId === targetProjectId);
          if (byProject.length === 1) return byProject[0];
          if (byProject.length > 1) {
            fail(`Multiple token files in ${configDir} match projectId "${targetProjectId}". Set PROJECTZ_SLUG or configure slug.`);
          }
        }
        if (knownUrl !== undefined) {
          const byUrl = compatible.filter((c) => c.data.baseUrl === knownUrl);
          if (byUrl.length === 1) return byUrl[0];
          if (byUrl.length > 1) {
            fail(`Multiple token files in ${configDir} match URL "${knownUrl}". Set PROJECTZ_SLUG or configure slug.`);
          }
        }
        if (knownUrl === undefined && targetProjectId === undefined && compatible.length === 1) {
          return compatible[0];
        }
        return undefined;
      }

      function resolveTokenFileForSlug(slug, configDir, required) {
        if (!configDir) return undefined;
        const expectedPath = path.join(configDir, `${slug}-tokens.json`);
        if (!isExistingFile(expectedPath)) {
          if (required) fail(`Token file not found for slug "${slug}": ${expectedPath}`);
          return undefined;
        }
        return loadTokensFile(expectedPath, slug);
      }

      function resolveExplicitTokenFile(filePath) {
        if (!isExistingFile(filePath)) fail(`Token file not found: ${filePath}`);
        const baseName = path.basename(filePath);
        const slugCandidate = baseName.endsWith("-tokens.json") ? baseName.slice(0, -"-tokens.json".length) : undefined;
        const validSlug = slugCandidate && slugCandidate !== "." && slugCandidate !== ".." && /^[a-zA-Z0-9._-]+$/.test(slugCandidate)
          ? slugCandidate
          : undefined;
        return loadTokensFile(filePath, validSlug);
      }

      function selectBuilderToken(profile, preferredActorId) {
        const actors = profile.data.actors || {};
        if (preferredActorId !== undefined) {
          const entry = actors[preferredActorId];
          const tok = isPlainObject(entry) ? nonEmpty(entry.token) : undefined;
          if (!entry || !tok) {
            fail(`Actor "${preferredActorId}" with a valid token was not found in ${profile.filePath}`);
          }
          if (entry.role !== undefined && entry.role !== "builder_agent") {
            fail(`Actor "${preferredActorId}" in ${profile.filePath} has role "${entry.role}", expected "builder_agent"`);
          }
          return tok;
        }
        if (profile.slug !== undefined) {
          const conv = actors[`${profile.slug}-builder`];
          const convTok = isPlainObject(conv) ? nonEmpty(conv.token) : undefined;
          if (conv && convTok && (conv.role === undefined || conv.role === "builder_agent")) {
            return convTok;
          }
        }
        const matches = [];
        for (const [aid, entry] of Object.entries(actors)) {
          const tok = isPlainObject(entry) ? nonEmpty(entry.token) : undefined;
          if (isPlainObject(entry) && entry.role === "builder_agent" && tok !== undefined) {
            matches.push({ aid, tok });
          }
        }
        if (matches.length === 1) return matches[0].tok;
        if (matches.length > 1) {
          fail(`Multiple builder_agent actors found in ${profile.filePath} (${matches.map((m) => m.aid).join(", ")}). Set PROJECTZ_ACTOR or configure actors.builder.`);
        }
        return undefined;
      }

      const rawConfigDir = nonEmpty(env.PROJECTZ_CONFIG_DIR);
      const configDir = rawConfigDir
        ? resolvePathFromBase(rawConfigDir, cwd)
        : (homeDir ? path.join(homeDir, ".config", "projectz") : "");

      const explicitRepoDir = nonEmpty(env.PROJECTZ_REPO_DIR);
      const startDir = explicitRepoDir ? resolvePathFromBase(explicitRepoDir, cwd) : cwd;
      const projectFiles = findProjectFiles(startDir);
      const repoDir = explicitRepoDir ? startDir : (projectFiles.projectRoot || projectFiles.gitRoot || startDir);

      const projectConfig = projectFiles.projectJsonPath ? loadProjectFileConfig(projectFiles.projectJsonPath) : undefined;
      const orchestrate = projectFiles.orchestratePath ? parseOrchestrateMarkdown(fs.readFileSync(projectFiles.orchestratePath, "utf8")) : undefined;
      const globalConfig = configDir ? loadGlobalFileConfig(configDir) : undefined;

      const envUrl = normalizeUrl(env.PROJECTZ_URL);
      const envToken = nonEmpty(env.PROJECTZ_TOKEN);
      const envTokenFile = nonEmpty(env.PROJECTZ_TOKEN_FILE);
      const envSlug = nonEmpty(env.PROJECTZ_SLUG);
      const envProject = nonEmpty(env.PROJECTZ_PROJECT);

      let preliminaryTokenProfile;
      if (envTokenFile !== undefined) {
        preliminaryTokenProfile = resolveExplicitTokenFile(resolvePathFromBase(envTokenFile, cwd));
      } else {
        const prelimSlug = pickFirst(envSlug, projectConfig && nonEmpty(projectConfig.slug), orchestrate && orchestrate.slug);
        if (prelimSlug && configDir) {
          const cand = path.join(configDir, `${prelimSlug}-tokens.json`);
          if (isExistingFile(cand)) preliminaryTokenProfile = loadTokensFile(cand, prelimSlug);
        }
      }

      const matchedGlobal = matchGlobalProjectEntry(
        globalConfig,
        {
          repoPaths: [repoDir, projectFiles.projectRoot, projectFiles.gitRoot].filter((p) => p !== undefined),
          projectId: pickFirst(
            preliminaryTokenProfile && preliminaryTokenProfile.data.projectId,
            projectConfig && nonEmpty(projectConfig.projectId),
            orchestrate && orchestrate.projectId
          ),
          projectKey: pickFirst(projectConfig && nonEmpty(projectConfig.projectKey), orchestrate && orchestrate.projectKey),
          project: pickFirst(envProject, projectConfig && nonEmpty(projectConfig.project)),
          slug: pickFirst(envSlug, projectConfig && nonEmpty(projectConfig.slug), orchestrate && orchestrate.slug),
        },
        configDir
      );
      const globalProject = matchedGlobal ? matchedGlobal.entry : undefined;

      const knownUrlForDiscovery = pickFirst(
        envUrl,
        globalProject && normalizeUrl(globalProject.url),
        projectConfig && normalizeUrl(projectConfig.url),
        orchestrate && orchestrate.url,
        globalConfig && normalizeUrl(globalConfig.url)
      );

      const repoProjectIdCandidates = new Set([
        globalProject && nonEmpty(globalProject.projectId),
        globalProject && nonEmpty(globalProject.projectKey),
        globalProject && nonEmpty(globalProject.project),
        projectConfig && nonEmpty(projectConfig.projectId),
        projectConfig && nonEmpty(projectConfig.projectKey),
        projectConfig && nonEmpty(projectConfig.project),
        orchestrate && orchestrate.projectId,
        orchestrate && orchestrate.projectKey,
      ].filter((v) => v !== undefined));

      const targetProjectIdForDiscovery = pickFirst(
        envProject !== undefined && !repoProjectIdCandidates.has(envProject) ? envProject : undefined,
        globalProject && nonEmpty(globalProject.projectId),
        projectConfig && nonEmpty(projectConfig.projectId),
        orchestrate && orchestrate.projectId,
        globalConfig && nonEmpty(globalConfig.projectId),
        envProject
      );

      let tokenProfile;
      let tokenSourceLayer = "auto";
      if (envTokenFile !== undefined) {
        tokenProfile = resolveExplicitTokenFile(resolvePathFromBase(envTokenFile, cwd));
        tokenSourceLayer = "cli_env";
      } else if (envSlug !== undefined) {
        tokenProfile = resolveTokenFileForSlug(envSlug, configDir, envToken === undefined);
        tokenSourceLayer = "cli_env";
      } else if (globalProject && nonEmpty(globalProject.tokenFile) && configDir) {
        tokenProfile = resolveExplicitTokenFile(resolvePathFromBase(nonEmpty(globalProject.tokenFile), configDir));
        tokenSourceLayer = "global_project";
      } else if (globalProject && nonEmpty(globalProject.slug)) {
        tokenProfile = resolveTokenFileForSlug(nonEmpty(globalProject.slug), configDir, false);
        tokenSourceLayer = "global_project";
      } else if (projectConfig && nonEmpty(projectConfig.tokenFile) && projectFiles.projectRoot) {
        tokenProfile = resolveExplicitTokenFile(resolvePathFromBase(nonEmpty(projectConfig.tokenFile), projectFiles.projectRoot));
        tokenSourceLayer = "project_json";
      } else if (projectConfig && nonEmpty(projectConfig.slug)) {
        tokenProfile = resolveTokenFileForSlug(nonEmpty(projectConfig.slug), configDir, false);
        tokenSourceLayer = "project_json";
      } else if (orchestrate && orchestrate.slug) {
        tokenProfile = resolveTokenFileForSlug(orchestrate.slug, configDir, false);
        tokenSourceLayer = "orchestrate";
      } else if (globalConfig && nonEmpty(globalConfig.tokenFile) && configDir) {
        tokenProfile = resolveExplicitTokenFile(resolvePathFromBase(nonEmpty(globalConfig.tokenFile), configDir));
        tokenSourceLayer = "global_defaults";
      } else if (globalConfig && nonEmpty(globalConfig.slug)) {
        tokenProfile = resolveTokenFileForSlug(nonEmpty(globalConfig.slug), configDir, false);
        tokenSourceLayer = "global_defaults";
      } else {
        tokenProfile = autoDiscoverTokenProfile(configDir, knownUrlForDiscovery, targetProjectIdForDiscovery);
        tokenSourceLayer = "auto";
      }

      const envTokenUrl = tokenSourceLayer === "cli_env" && tokenProfile ? tokenProfile.data.baseUrl : undefined;
      const globalProjectTokenUrl = tokenSourceLayer === "global_project" && tokenProfile ? tokenProfile.data.baseUrl : undefined;
      const projectTokenUrl = (tokenSourceLayer === "project_json" || tokenSourceLayer === "orchestrate") && tokenProfile
        ? tokenProfile.data.baseUrl
        : undefined;
      const fallbackTokenUrl = (tokenSourceLayer === "global_defaults" || tokenSourceLayer === "auto") && tokenProfile
        ? tokenProfile.data.baseUrl
        : undefined;

      const resolvedUrl = pickFirst(
        envUrl,
        envTokenUrl,
        globalProject && normalizeUrl(globalProject.url),
        globalProjectTokenUrl,
        projectConfig && normalizeUrl(projectConfig.url),
        orchestrate && orchestrate.url,
        projectTokenUrl,
        globalConfig && normalizeUrl(globalConfig.url),
        fallbackTokenUrl
      );

      const tokenMatchesOrigin = tokenProfile !== undefined && (
        resolvedUrl === undefined ||
        tokenProfile.data.baseUrl === undefined ||
        tokenProfile.data.baseUrl === resolvedUrl
      );

      const preferredActor = pickFirst(
        nonEmpty(env.PROJECTZ_ACTOR),
        globalProject && isPlainObject(globalProject.actors) ? nonEmpty(globalProject.actors.builder) : undefined,
        globalProject && isPlainObject(globalProject.builder) ? nonEmpty(globalProject.builder.actor) : undefined,
        globalProject && nonEmpty(globalProject.actor),
        projectConfig && isPlainObject(projectConfig.actors) ? nonEmpty(projectConfig.actors.builder) : undefined,
        projectConfig && isPlainObject(projectConfig.builder) ? nonEmpty(projectConfig.builder.actor) : undefined,
        projectConfig && nonEmpty(projectConfig.actor),
        globalConfig && isPlainObject(globalConfig.actors) ? nonEmpty(globalConfig.actors.builder) : undefined,
        globalConfig && isPlainObject(globalConfig.builder) ? nonEmpty(globalConfig.builder.actor) : undefined,
        globalConfig && nonEmpty(globalConfig.actor)
      );

      let resolvedToken;
      if (envToken === undefined) {
        if (tokenMatchesOrigin && tokenProfile !== undefined) {
          resolvedToken = selectBuilderToken(tokenProfile, preferredActor);
        }
        if (resolvedToken === undefined && globalProject) {
          const gpUrl = normalizeUrl(globalProject.url);
          if (gpUrl === undefined || resolvedUrl === undefined || gpUrl === resolvedUrl) {
            resolvedToken = pickFirst(
              isPlainObject(globalProject.builder) ? nonEmpty(globalProject.builder.token) : undefined,
              nonEmpty(globalProject.token)
            );
          }
        }
        if (resolvedToken === undefined && globalConfig) {
          const gcUrl = normalizeUrl(globalConfig.url);
          if (gcUrl === undefined || resolvedUrl === undefined || gcUrl === resolvedUrl) {
            resolvedToken = pickFirst(
              isPlainObject(globalConfig.builder) ? nonEmpty(globalConfig.builder.token) : undefined,
              nonEmpty(globalConfig.token)
            );
          }
        }
      }

      const outConfigDir = configDir || "";
      const outUrl = resolvedUrl || "";
      const outToken = resolvedToken || "";
      if (/[\x1f\r\n]/.test(outConfigDir) || /[\x1f\r\n]/.test(outUrl) || /[\x1f\r\n]/.test(outToken)) {
        fail("Resolved upload config contains invalid control characters");
      }
      process.stdout.write(`${outConfigDir}\x1f${outUrl}\x1f${outToken}\x1fEND\n`);
    '
  )

  local res_config_dir="" res_url="" res_token="" _end=""
  IFS=$'\x1f' read -r res_config_dir res_url res_token _end <<< "$resolved_vals"

  if [[ -n "$res_config_dir" ]]; then
    RESOLVED_CONFIG_DIR="$res_config_dir"
  else
    RESOLVED_CONFIG_DIR="$default_config_dir"
  fi
  if [[ -z "${PROJECTZ_URL:-}" && -n "$res_url" ]]; then
    PROJECTZ_URL="$res_url"
  fi
  if [[ -z "${PROJECTZ_TOKEN:-}" && -n "$res_token" ]]; then
    PROJECTZ_TOKEN="$res_token"
  fi
}

get_file_mode() {
  local target="$1"
  local mode=""
  if mode=$(stat -Lc '%a' "$target" 2>/dev/null) && [[ "$mode" =~ ^[0-7]+$ ]]; then
    printf '%s\n' "$mode"
    return 0
  fi
  if mode=$(stat -Lf '%Lp' "$target" 2>/dev/null) && [[ "$mode" =~ ^[0-7]+$ ]]; then
    printf '%s\n' "$mode"
    return 0
  fi
  return 1
}

PARSED_ENV_VALUE=""
parse_env_value() {
  local LC_ALL=C
  local raw_val="$1"
  local env_file="$2"
  local lineno="$3"
  local key="$4"

  # Trim leading/trailing whitespace
  raw_val="${raw_val#"${raw_val%%[![:space:]]*}"}"
  raw_val="${raw_val%"${raw_val##*[![:space:]]}"}"

  local out=""
  local len=${#raw_val}
  local i=0 ch next closed=0

  if (( len > 0 )) && [[ "${raw_val:0:1}" == "'" ]]; then
    i=1
    while (( i < len )); do
      ch="${raw_val:i:1}"
      if [[ "$ch" == "'" ]]; then
        if [[ "${raw_val:i:4}" == "'\\''" ]]; then
          out+="'"
          i=$((i + 4))
        else
          closed=1
          i=$((i + 1))
          break
        fi
      else
        out+="$ch"
        i=$((i + 1))
      fi
    done
    if (( closed == 0 )); then
      echo "Error: unclosed single quote on line ${lineno} in ${env_file}" >&2
      return 1
    fi
    if (( i < len )); then
      echo "Error: unexpected trailing characters after closing quote on line ${lineno} in ${env_file}" >&2
      return 1
    fi
  elif (( len > 0 )) && [[ "${raw_val:0:1}" == '"' ]]; then
    i=1
    while (( i < len )); do
      ch="${raw_val:i:1}"
      if [[ "$ch" == '\' ]]; then
        if (( i + 1 >= len )); then
          echo "Error: unclosed double quote on line ${lineno} in ${env_file}" >&2
          return 1
        fi
        next="${raw_val:i+1:1}"
        case "$next" in
          '"'|'\'|'$'|'`')
            out+="$next"
            ;;
          *)
            out+="\\${next}"
            ;;
        esac
        i=$((i + 2))
      elif [[ "$ch" == '"' ]]; then
        closed=1
        i=$((i + 1))
        break
      elif [[ "$ch" == '`' ]]; then
        echo "Error: unescaped backtick is not allowed on line ${lineno} in ${env_file}" >&2
        return 1
      elif [[ "$ch" == '$' && "${raw_val:i+1:1}" == '(' ]]; then
        echo "Error: command substitution is not allowed on line ${lineno} in ${env_file}" >&2
        return 1
      else
        out+="$ch"
        i=$((i + 1))
      fi
    done
    if (( closed == 0 )); then
      echo "Error: unclosed double quote on line ${lineno} in ${env_file}" >&2
      return 1
    fi
    if (( i < len )); then
      echo "Error: unexpected trailing characters after closing quote on line ${lineno} in ${env_file}" >&2
      return 1
    fi
  else
    local forbidden_re='[[:space:][:cntrl:];|&<>()`'\''"]'
    if [[ "$raw_val" =~ $forbidden_re ]]; then
      echo "Error: invalid character in unquoted value on line ${lineno} in ${env_file}" >&2
      return 1
    fi
    out="$raw_val"
  fi

  if [[ "$out" =~ [[:cntrl:]] ]]; then
    echo "Error: control character in ${key} value on line ${lineno} in ${env_file}" >&2
    return 1
  fi

  PARSED_ENV_VALUE="$out"
}

load_env_file() {
  local LC_ALL=C
  local config_dir="$1"
  local env_file="${config_dir}/upload-screenshot.env"
  [[ -f "$env_file" ]] || return 0

  local perms=""
  if perms=$(get_file_mode "$env_file"); then
    if [[ "$perms" =~ ^[0-7]+$ ]] && (( (8#$perms & 8#077) != 0 )); then
      echo "Warning: insecure permissions (${perms}) on ${env_file}; expected 0600 (run: chmod 600 ${env_file})" >&2
    fi
  fi

  local saved_url="${PROJECTZ_URL-}"
  local saved_token="${PROJECTZ_TOKEN-}"
  local file_url=""
  local file_token=""

  local kv_re='^(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$'
  local lineno=0
  local line="" key="" raw_val=""

  while IFS= read -r line || [[ -n "$line" ]]; do
    lineno=$((lineno + 1))
    line="${line%$'\r'}"
    line="${line#"${line%%[![:space:]]*}"}"
    line="${line%"${line##*[![:space:]]}"}"

    if [[ -z "$line" || "$line" == \#* ]]; then
      continue
    fi

    if [[ ! "$line" =~ $kv_re ]]; then
      echo "Error: invalid line ${lineno} in ${env_file} (expected KEY=VALUE)" >&2
      exit 1
    fi

    key="${BASH_REMATCH[2]}"
    raw_val="${BASH_REMATCH[3]}"

    case "$key" in
      PROJECTZ_URL|PROJECTZ_TOKEN)
        parse_env_value "$raw_val" "$env_file" "$lineno" "$key" || exit 1
        if [[ "$key" == "PROJECTZ_URL" ]]; then
          file_url="$PARSED_ENV_VALUE"
        else
          file_token="$PARSED_ENV_VALUE"
        fi
        ;;
      *)
        # Ignore all non-allowlisted keys
        continue
        ;;
    esac
  done < "$env_file"

  if [[ -n "$saved_url" ]]; then
    PROJECTZ_URL="$saved_url"
    if [[ -z "$saved_token" && -n "$file_token" ]]; then
      if [[ -z "$file_url" || "${file_url%/}" == "${saved_url%/}" ]]; then
        PROJECTZ_TOKEN="$file_token"
      fi
    fi
  else
    if [[ -n "$file_url" ]]; then
      PROJECTZ_URL="$file_url"
    fi
    if [[ -z "$saved_token" && -n "$file_token" ]]; then
      PROJECTZ_TOKEN="$file_token"
    fi
  fi
}

emit_curl_auth_config() {
  local LC_ALL=C
  local token="$1"
  if [[ "$token" =~ [[:cntrl:]] ]]; then
    echo "Error: PROJECTZ_TOKEN contains invalid control characters" >&2
    return 1
  fi
  local escaped="$token"
  escaped="${escaped//\\/\\\\}"
  escaped="${escaped//\"/\\\"}"
  printf 'header = "Authorization: Bearer %s"\n' "$escaped"
}

percent_encode_path_segment() {
  local LC_ALL=C
  local raw="$1"
  local encoded=""
  local len=${#raw}
  local i ch hex

  for (( i = 0; i < len; i++ )); do
    ch="${raw:i:1}"
    case "$ch" in
      [a-zA-Z0-9.~_-])
        encoded+="$ch"
        ;;
      *)
        printf -v hex '%%%02X' "'$ch"
        encoded+="$hex"
        ;;
    esac
  done

  printf '%s' "$encoded"
}

validate_file() {
  local file="$1"
  if [[ ! -f "$file" ]]; then
    echo "Error: file not found: $file" >&2
    exit 1
  fi
  if [[ ! -r "$file" ]]; then
    echo "Error: file is not readable: $file" >&2
    exit 1
  fi
  if [[ ! -s "$file" ]]; then
    echo "Error: file is empty: $file" >&2
    exit 1
  fi
}

sha256_file() {
  local file="$1"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  else
    echo "Error: neither shasum nor sha256sum is available" >&2
    exit 1
  fi
}

detect_mime() {
  local file="$1"
  if command -v file >/dev/null 2>&1; then
    local detected
    detected=$(file --mime-type -b "$file" 2>/dev/null || true)
    case "$detected" in
      image/webp|image/png|image/jpeg)
        printf '%s\n' "$detected"
        return 0
        ;;
    esac
  fi

  local lower
  lower=$(printf '%s' "$file" | tr '[:upper:]' '[:lower:]')
  case "$lower" in
    *.webp) printf 'image/webp\n'; return 0 ;;
    *.png) printf 'image/png\n'; return 0 ;;
    *.jpg|*.jpeg) printf 'image/jpeg\n'; return 0 ;;
  esac

  return 1
}

UPLOAD_FILE=""
UPLOAD_MIME=""

prepare_upload_file() {
  local src="$1"
  local tag="$2"
  local mime

  if ! mime=$(detect_mime "$src"); then
    echo "Error: unsupported image format for '$src' (expected PNG, JPEG, or WebP)" >&2
    exit 1
  fi

  if [[ "$mime" != "image/webp" ]] && command -v cwebp >/dev/null 2>&1; then
    if [[ -z "$TMP_DIR" ]]; then
      TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/projectz-upload.XXXXXX")
    fi
    local out="${TMP_DIR}/${tag}.webp"
    if cwebp -quiet "$src" -o "$out" >/dev/null 2>&1 && [[ -s "$out" ]]; then
      UPLOAD_FILE="$out"
      UPLOAD_MIME="image/webp"
      return 0
    fi
  fi

  UPLOAD_FILE="$src"
  UPLOAD_MIME="$mime"
}

extract_media_url() {
  local json="$1"
  if command -v jq >/dev/null 2>&1; then
    printf '%s' "$json" | jq -er '.media.url | select(type == "string" and length > 0)'
  elif command -v node >/dev/null 2>&1; then
    printf '%s' "$json" | node -e '
      const fs = require("fs");
      const data = JSON.parse(fs.readFileSync(0, "utf8"));
      const url = data && data.media && data.media.url;
      if (typeof url !== "string" || !url) process.exit(1);
      process.stdout.write(url);
    '
  elif command -v python3 >/dev/null 2>&1; then
    printf '%s' "$json" | python3 -c '
      import json, sys
      data = json.load(sys.stdin)
      url = (data.get("media") or {}).get("url")
      if not isinstance(url, str) or not url:
        sys.exit(1)
      sys.stdout.write(url)
    '
  else
    echo "Error: jq, node, or python3 is required to parse response JSON" >&2
    return 1
  fi
}

upload_one() {
  local work_item_id="$1"
  local src_file="$2"
  local label="$3"
  local tag="$4"
  local pair_group="${5:-}"
  local pair_role="${6:-}"

  prepare_upload_file "$src_file" "$tag"

  local encoded_work_item_id
  encoded_work_item_id=$(percent_encode_path_segment "$work_item_id")
  local endpoint="${PROJECTZ_URL%/}/api/v1/work-items/${encoded_work_item_id}/media"
  local -a curl_args=(
    -fsS
    -X POST
    -F "file=@${UPLOAD_FILE};type=${UPLOAD_MIME}"
    --form-string "label=${label}"
  )

  if [[ -n "$pair_group" ]]; then
    curl_args+=(--form-string "pairGroup=${pair_group}" --form-string "pairRole=${pair_role}")
  fi

  local response
  if [[ -n "${PROJECTZ_TOKEN:-}" ]]; then
    local curl_auth_config
    curl_auth_config=$(emit_curl_auth_config "$PROJECTZ_TOKEN") || exit 1
    response=$(printf '%s\n' "$curl_auth_config" | curl "${curl_args[@]}" -K - "$endpoint")
  else
    response=$(curl "${curl_args[@]}" "$endpoint" </dev/null)
  fi

  local url
  if ! url=$(extract_media_url "$response"); then
    echo "Error: response JSON did not include media.url" >&2
    exit 1
  fi
  printf '![%s](%s)\n' "$label" "$url"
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
  esac

  local mode=""
  local work_item_id=""
  local image_file=""
  local label=""
  local before_file=""
  local after_file=""
  local label_prefix=""

  if [[ "$1" == "--pair" ]]; then
    if [[ $# -lt 4 || $# -gt 5 ]]; then
      echo "Error: --pair requires 3 or 4 arguments: <work-item-id> <before-image> <after-image> [label-prefix]" >&2
      usage >&2
      exit 1
    fi
    mode="pair"
    work_item_id="$2"
    before_file="$3"
    after_file="$4"
    label_prefix="${5:-UI}"
  elif [[ "$1" == -* ]]; then
    echo "Error: unknown option: $1" >&2
    usage >&2
    exit 1
  else
    if [[ $# -lt 2 || $# -gt 3 ]]; then
      echo "Error: expected 2 or 3 arguments: <work-item-id> <image-file> [label]" >&2
      usage >&2
      exit 1
    fi
    mode="single"
    work_item_id="$1"
    image_file="$2"
    label="${3:-screenshot}"
  fi

  if [[ -z "$work_item_id" ]]; then
    echo "Error: work-item-id must not be empty" >&2
    exit 1
  fi
  if [[ "$work_item_id" == "." || "$work_item_id" == ".." ]]; then
    echo "Error: work-item-id must not be '.' or '..'" >&2
    exit 1
  fi

  local config_dir="${PROJECTZ_CONFIG_DIR:-${HOME}/.config/projectz}"
  RESOLVED_CONFIG_DIR="$config_dir"

  if [[ -z "${PROJECTZ_URL:-}" || -z "${PROJECTZ_TOKEN:-}" ]] && command -v node >/dev/null 2>&1; then
    resolve_from_project_and_global_config "$config_dir"
    config_dir="$RESOLVED_CONFIG_DIR"
  fi

  if [[ -z "${PROJECTZ_URL:-}" || -z "${PROJECTZ_TOKEN:-}" ]]; then
    load_env_file "$config_dir"
  fi

  if [[ "$mode" == "single" ]]; then
    validate_file "$image_file"
    if [[ -z "${PROJECTZ_URL:-}" ]]; then
      echo "Error: PROJECTZ_URL is required (export PROJECTZ_URL, configure project/global config, or set it in ${config_dir}/upload-screenshot.env)" >&2
      exit 1
    fi
    upload_one "$work_item_id" "$image_file" "$label" "single"
  else
    validate_file "$before_file"
    validate_file "$after_file"

    local before_hash after_hash
    before_hash=$(sha256_file "$before_file")
    after_hash=$(sha256_file "$after_file")
    if [[ "$before_hash" == "$after_hash" ]]; then
      echo "Error: before and after images are byte-identical ($before_file, $after_file)" >&2
      exit 1
    fi

    if [[ -z "${PROJECTZ_URL:-}" ]]; then
      echo "Error: PROJECTZ_URL is required (export PROJECTZ_URL, configure project/global config, or set it in ${config_dir}/upload-screenshot.env)" >&2
      exit 1
    fi

    local pair_group="pair-$(date +%s)-$$"
    upload_one "$work_item_id" "$before_file" "${label_prefix} (before)" "before" "$pair_group" "before"
    upload_one "$work_item_id" "$after_file" "${label_prefix} (after)" "after" "$pair_group" "after"
  fi
}

main "$@"
