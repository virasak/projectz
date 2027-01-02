#!/usr/bin/env bash
set -euo pipefail

TMP_DIR=""
STAGE_DIR=""

cleanup() {
  if [[ -n "$STAGE_DIR" && -d "$STAGE_DIR" ]]; then
    rm -rf "$STAGE_DIR"
  fi
  if [[ -n "$TMP_DIR" && -d "$TMP_DIR" ]]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT

usage() {
  cat <<'EOF'
Usage:
  curl -fsSL https://raw.githubusercontent.com/virasak/projectz/main/scripts/install.sh | bash
  curl -fsSL https://raw.githubusercontent.com/virasak/projectz/main/scripts/install.sh | bash -s -- [options]

Options:
  --version <vX.Y.Z|latest>   Release tag to install (default: latest)
  --repo <owner/repo>         GitHub repository (default: virasak/projectz, env: PROJECTZ_RELEASE_REPO)
  --bin-dir <dir>             Directory for executable symlinks (default: ~/.local/bin, env: PROJECTZ_BIN_DIR)
  --install-dir <dir>         Installation directory (default: ~/.local/share/projectz, env: PROJECTZ_INSTALL_DIR)
  --harness <name>            Link portable skills for harness: antigravity|claude|codex|grok|all|none (default: all)
  --base-url <url>            Override release download base URL (for mirrors or local testing)
  --uninstall                 Remove installed binaries, managed skill symlinks, and install directory
  -h, --help                  Show this help message and exit
EOF
}

normalize_path() {
  local p="$1"
  if [[ -n "$p" && "$p" != /* ]]; then
    p="$(pwd)/${p}"
  fi
  while [[ "$p" != "/" && "$p" == */ ]]; do
    p="${p%/}"
  done
  printf '%s\n' "$p"
}

resolve_existing_dir() {
  local dir="$1"
  if [[ -d "$dir" ]]; then
    (cd -P "$dir" 2>/dev/null && pwd -P)
  else
    normalize_path "$dir"
  fi
}

validate_no_control_chars() {
  local label="$1"
  local value="$2"
  if [[ -z "$value" || "$value" =~ [[:cntrl:]] ]]; then
    echo "Error: invalid ${label} (empty or contains control characters)" >&2
    exit 1
  fi
}

validate_version() {
  local version="$1"
  if [[ "$version" == "latest" ]]; then
    return 0
  fi
  if [[ -z "$version" || "$version" == "." || "$version" == ".." || ! "$version" =~ ^[A-Za-z0-9][A-Za-z0-9._+-]*$ ]]; then
    echo "Error: invalid --version '$version' (expected 'latest' or release tag without whitespace or path traversal)" >&2
    exit 1
  fi
}

validate_repo() {
  local repo="$1"
  if [[ ! "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
    echo "Error: invalid --repo '$repo' (expected owner/repo)" >&2
    exit 1
  fi
  local owner="${repo%%/*}"
  local name="${repo#*/}"
  if [[ "$owner" == "." || "$owner" == ".." || "$name" == "." || "$name" == ".." ]]; then
    echo "Error: invalid --repo '$repo' (path traversal segments are not allowed)" >&2
    exit 1
  fi
}

validate_harness() {
  local harness="$1"
  case "$harness" in
    antigravity|claude|codex|grok|all|none)
      return 0
      ;;
    *)
      echo "Error: invalid --harness '$harness' (expected antigravity, claude, codex, grok, all, or none)" >&2
      exit 1
      ;;
  esac
}

validate_base_url() {
  local url="$1"
  if [[ -z "$url" || "$url" =~ [[:space:][:cntrl:]] || ! "$url" =~ ^https?://[^/[:space:]]+(/.*)?$ ]]; then
    echo "Error: invalid --base-url '$url' (expected http:// or https:// URL without whitespace)" >&2
    exit 1
  fi
}

assert_safe_install_dir() {
  local raw="$1"
  validate_no_control_chars "--install-dir" "$raw"
  if [[ "$raw" == "/" || "$raw" == "." || "$raw" == ".." || "$raw" == "../"* || "$raw" == *"/.." || "$raw" == *"/../"* ]]; then
    echo "Error: unsafe --install-dir '$raw'" >&2
    exit 1
  fi
  local norm
  norm="$(normalize_path "$raw")"
  local norm_home=""
  if [[ -n "${HOME:-}" ]]; then
    norm_home="$(normalize_path "$HOME")"
  fi

  if [[ -z "$norm" || "$norm" == "/" || "$norm" == "." || "$norm" == ".." ]]; then
    echo "Error: unsafe --install-dir '$raw'" >&2
    exit 1
  fi
  if [[ -n "$norm_home" && ( "$norm" == "$norm_home" || "$norm_home" == "${norm}/"* ) ]]; then
    echo "Error: unsafe --install-dir '$raw' (cannot be HOME or a parent of HOME)" >&2
    exit 1
  fi
  if [[ -d "$norm" ]]; then
    local real_dir real_home=""
    real_dir="$(resolve_existing_dir "$norm")"
    if [[ -n "$norm_home" ]]; then
      real_home="$(resolve_existing_dir "$norm_home")"
    fi
    if [[ -z "$real_dir" || "$real_dir" == "/" ]]; then
      echo "Error: unsafe --install-dir '$raw' (resolves to '$real_dir')" >&2
      exit 1
    fi
    if [[ -n "$real_home" && ( "$real_dir" == "$real_home" || "$real_home" == "${real_dir}/"* ) ]]; then
      echo "Error: unsafe --install-dir '$raw' (resolves to HOME or a parent of HOME)" >&2
      exit 1
    fi
  fi
}

check_install_prerequisites() {
  local missing=0
  local cmd
  for cmd in node curl tar; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
      echo "Error: required prerequisite not found: $cmd" >&2
      missing=1
    fi
  done
  if ! command -v sha256sum >/dev/null 2>&1 && ! command -v shasum >/dev/null 2>&1; then
    echo "Error: required prerequisite not found: sha256sum or shasum" >&2
    missing=1
  fi
  if [[ "$missing" -ne 0 ]]; then
    exit 1
  fi

  local node_version node_major
  node_version="$(node -p 'process.versions.node' 2>/dev/null || true)"
  node_major="${node_version%%.*}"
  if [[ -z "$node_major" || ! "$node_major" =~ ^[0-9]+$ || "$node_major" -lt 22 ]]; then
    echo "Error: Node.js >= 22 is required (found '${node_version:-unknown}')" >&2
    exit 1
  fi
}

compute_sha256() {
  local file_path="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file_path" | awk '{print tolower($1)}'
  else
    shasum -a 256 "$file_path" | awk '{print tolower($1)}'
  fi
}

resolve_latest_version() {
  local repo="$1"
  local api_url="https://api.github.com/repos/${repo}/releases/latest"
  local resp_file="${TMP_DIR}/release-latest.json"

  if ! curl -fsSL \
    --connect-timeout 15 --max-time 60 \
    -H "Accept: application/vnd.github+json" \
    -H "User-Agent: projectz-installer" \
    "$api_url" -o "$resp_file" </dev/null; then
    echo "Error: failed to resolve latest release from ${api_url}" >&2
    exit 1
  fi

  local tag
  tag="$(PZ_RELEASE_JSON="$resp_file" node -e '
    const fs = require("fs");
    let data;
    try {
      data = JSON.parse(fs.readFileSync(process.env.PZ_RELEASE_JSON, "utf8"));
    } catch {
      console.error("Error: GitHub Releases API did not return valid JSON");
      process.exit(1);
    }
    const tag = data && typeof data.tag_name === "string" ? data.tag_name.trim() : "";
    if (!tag) {
      console.error("Error: GitHub Releases API response missing tag_name");
      process.exit(1);
    }
    process.stdout.write(tag);
  ')"

  if [[ "$tag" == "latest" ]]; then
    echo "Error: resolved release tag cannot be 'latest'" >&2
    exit 1
  fi
  validate_version "$tag"
  printf '%s\n' "$tag"
}

verify_tarball_checksum() {
  local sums_file="$1"
  local tarball_name="$2"
  local tarball_path="$3"

  local expected_hash
  expected_hash="$(PZ_SUMS_FILE="$sums_file" PZ_TARBALL_NAME="$tarball_name" node -e '
    const fs = require("fs");
    const target = process.env.PZ_TARBALL_NAME;
    const raw = fs.readFileSync(process.env.PZ_SUMS_FILE, "utf8");
    const matches = new Set();
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const m = /^([A-Fa-f0-9]{64})[ \t]+\*?(.+)$/.exec(trimmed);
      if (!m) continue;
      const hash = m[1].toLowerCase();
      const name = m[2].trim();
      if (name === target) {
        matches.add(hash);
      }
    }
    if (matches.size === 0) {
      console.error(`Error: checksum entry for ${target} not found in SHA256SUMS.txt`);
      process.exit(1);
    }
    if (matches.size > 1) {
      console.error(`Error: conflicting checksum entries for ${target} in SHA256SUMS.txt`);
      process.exit(1);
    }
    process.stdout.write(Array.from(matches)[0]);
  ')"

  local actual_hash
  actual_hash="$(compute_sha256 "$tarball_path")"
  if [[ "$actual_hash" != "$expected_hash" ]]; then
    echo "Error: SHA-256 checksum mismatch for ${tarball_name}" >&2
    echo "  expected: ${expected_hash}" >&2
    echo "  actual:   ${actual_hash}" >&2
    exit 1
  fi
}

is_dir_on_path() {
  local target="$1"
  local norm_target real_target
  norm_target="$(normalize_path "$target")"
  real_target="$(resolve_existing_dir "$norm_target")"

  local IFS=':'
  local entry
  for entry in ${PATH:-}; do
    [[ -n "$entry" ]] || continue
    local norm_entry
    norm_entry="$(normalize_path "$entry")"
    if [[ "$norm_entry" == "$norm_target" || "$norm_entry" == "$real_target" ]]; then
      return 0
    fi
    if [[ -d "$norm_entry" ]]; then
      local real_entry
      real_entry="$(resolve_existing_dir "$norm_entry")"
      if [[ "$real_entry" == "$real_target" ]]; then
        return 0
      fi
    fi
  done
  return 1
}

run_uninstall() {
  local bin_dir="$1"
  local install_dir="$2"

  assert_safe_install_dir "$install_dir"
  validate_no_control_chars "--bin-dir" "$bin_dir"

  local norm_install real_install
  norm_install="$(normalize_path "$install_dir")"
  real_install="$(resolve_existing_dir "$norm_install")"
  local norm_bin
  norm_bin="$(normalize_path "$bin_dir")"

  local removed_bins=0
  local bin_name
  for bin_name in projectz-worker projectz-builder projectz-reviewer projectz-triage projectz-onboard; do
    local link_path="${norm_bin}/${bin_name}"
    if [[ -L "$link_path" ]]; then
      local target
      target="$(readlink "$link_path")"
      if [[ "$target" == "${norm_install}/"* || "$target" == "${real_install}/"* ]]; then
        rm -f "$link_path"
        removed_bins=$((removed_bins + 1))
      fi
    fi
  done

  local removed_skills=0
  local -a harness_dirs=(
    "${HOME}/.gemini/config/skills"
    "${HOME}/.claude/skills"
    "${HOME}/.codex/skills"
    "${HOME}/.grok/skills"
  )
  local hdir
  for hdir in "${harness_dirs[@]}"; do
    [[ -d "$hdir" ]] || continue
    local entry
    shopt -s nullglob
    for entry in "${hdir}"/*; do
      if [[ -L "$entry" ]]; then
        local starget
        starget="$(readlink "$entry")"
        if [[ "$starget" == "${norm_install}/skills/"* || "$starget" == "${real_install}/skills/"* ]]; then
          rm -f "$entry"
          removed_skills=$((removed_skills + 1))
        fi
      fi
    done
    shopt -u nullglob
  done

  local removed_install="no"
  if [[ -e "$norm_install" || -L "$norm_install" ]]; then
    rm -rf "$norm_install"
    removed_install="yes"
  fi

  echo "Uninstalled projectz CLI:"
  echo "  bin links removed:   ${removed_bins} (from ${norm_bin})"
  echo "  skill links removed: ${removed_skills}"
  echo "  install dir removed: ${removed_install} (${norm_install})"
  echo "  preserved config:    ${PROJECTZ_CONFIG_DIR:-${HOME}/.config/projectz}"
}

main() {
  local version="latest"
  local repo="${PROJECTZ_RELEASE_REPO:-virasak/projectz}"
  local bin_dir="${PROJECTZ_BIN_DIR:-${HOME}/.local/bin}"
  local install_dir="${PROJECTZ_INSTALL_DIR:-${HOME}/.local/share/projectz}"
  local harness="all"
  local base_url=""
  local uninstall="false"

  while [[ $# -gt 0 ]]; do
    case "$1" in
      -h|--help)
        usage
        exit 0
        ;;
      --version)
        [[ $# -ge 2 ]] || { echo "Error: --version requires a value" >&2; exit 1; }
        version="$2"
        shift 2
        ;;
      --version=*)
        version="${1#*=}"
        shift
        ;;
      --repo)
        [[ $# -ge 2 ]] || { echo "Error: --repo requires a value" >&2; exit 1; }
        repo="$2"
        shift 2
        ;;
      --repo=*)
        repo="${1#*=}"
        shift
        ;;
      --bin-dir)
        [[ $# -ge 2 ]] || { echo "Error: --bin-dir requires a value" >&2; exit 1; }
        bin_dir="$2"
        shift 2
        ;;
      --bin-dir=*)
        bin_dir="${1#*=}"
        shift
        ;;
      --install-dir)
        [[ $# -ge 2 ]] || { echo "Error: --install-dir requires a value" >&2; exit 1; }
        install_dir="$2"
        shift 2
        ;;
      --install-dir=*)
        install_dir="${1#*=}"
        shift
        ;;
      --harness)
        [[ $# -ge 2 ]] || { echo "Error: --harness requires a value" >&2; exit 1; }
        harness="$2"
        shift 2
        ;;
      --harness=*)
        harness="${1#*=}"
        shift
        ;;
      --base-url)
        [[ $# -ge 2 ]] || { echo "Error: --base-url requires a value" >&2; exit 1; }
        base_url="$2"
        shift 2
        ;;
      --base-url=*)
        base_url="${1#*=}"
        shift
        ;;
      --uninstall)
        uninstall="true"
        shift
        ;;
      *)
        echo "Error: unknown option '$1'" >&2
        usage >&2
        exit 1
        ;;
    esac
  done

  if [[ "$uninstall" == "true" ]]; then
    run_uninstall "$bin_dir" "$install_dir"
    exit 0
  fi

  validate_version "$version"
  validate_repo "$repo"
  validate_harness "$harness"
  validate_no_control_chars "--bin-dir" "$bin_dir"
  assert_safe_install_dir "$install_dir"
  if [[ -n "$base_url" ]]; then
    validate_base_url "$base_url"
    base_url="${base_url%/}"
  fi

  check_install_prerequisites

  TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/projectz-install.XXXXXX")"

  if [[ "$version" == "latest" ]]; then
    if [[ -n "$base_url" ]]; then
      echo "Error: --version <tag> must be specified when using --base-url" >&2
      exit 1
    fi
    version="$(resolve_latest_version "$repo")"
  fi

  local tarball_name="projectz-cli-${version}.tar.gz"
  local download_base
  if [[ -n "$base_url" ]]; then
    download_base="$base_url"
  else
    download_base="https://github.com/${repo}/releases/download/${version}"
  fi

  local tarball_url="${download_base}/${tarball_name}"
  local sums_url="${download_base}/SHA256SUMS.txt"
  local tarball_tmp="${TMP_DIR}/${tarball_name}"
  local sums_tmp="${TMP_DIR}/SHA256SUMS.txt"

  echo "Downloading projectz CLI ${version}..."
  if ! curl -fsSL --connect-timeout 15 --max-time 300 "$tarball_url" -o "$tarball_tmp" </dev/null; then
    echo "Error: failed to download ${tarball_url}" >&2
    exit 1
  fi
  if ! curl -fsSL --connect-timeout 15 --max-time 60 "$sums_url" -o "$sums_tmp" </dev/null; then
    echo "Error: failed to download ${sums_url}" >&2
    exit 1
  fi

  verify_tarball_checksum "$sums_tmp" "$tarball_name" "$tarball_tmp"

  local norm_install install_parent
  norm_install="$(normalize_path "$install_dir")"
  install_parent="$(dirname "$norm_install")"
  mkdir -p "$install_parent"

  STAGE_DIR="$(mktemp -d "${install_parent}/.projectz-stage.XXXXXX")"
  tar -xzf "$tarball_tmp" -C "$STAGE_DIR"

  if [[ ! -f "${STAGE_DIR}/bin/cli.js" || ! -f "${STAGE_DIR}/bin/reviewer-cli.js" || ! -f "${STAGE_DIR}/bin/triage-cli.js" || ! -f "${STAGE_DIR}/bin/worker-cli.js" || ! -f "${STAGE_DIR}/skills/projectz-onboard/onboard-helper.sh" || ! -f "${STAGE_DIR}/VERSION" ]]; then
    echo "Error: release archive ${tarball_name} is missing required files" >&2
    exit 1
  fi

  chmod 0755 "${STAGE_DIR}/bin/cli.js" "${STAGE_DIR}/bin/reviewer-cli.js" "${STAGE_DIR}/bin/triage-cli.js" "${STAGE_DIR}/bin/worker-cli.js" "${STAGE_DIR}/skills/projectz-onboard/onboard-helper.sh"
  if [[ -f "${STAGE_DIR}/skills/projectz-upload-screenshot/upload-screenshot.sh" ]]; then
    chmod 0755 "${STAGE_DIR}/skills/projectz-upload-screenshot/upload-screenshot.sh"
  fi

  local backup_dir=""
  if [[ -e "$norm_install" || -L "$norm_install" ]]; then
    backup_dir="${install_parent}/.projectz-backup.$$.${RANDOM}"
    mv "$norm_install" "$backup_dir"
  fi
  if ! mv "$STAGE_DIR" "$norm_install"; then
    if [[ -n "$backup_dir" && ( -e "$backup_dir" || -L "$backup_dir" ) ]]; then
      mv "$backup_dir" "$norm_install" || true
    fi
    echo "Error: failed to install into ${norm_install}" >&2
    exit 1
  fi
  STAGE_DIR=""
  if [[ -n "$backup_dir" && ( -e "$backup_dir" || -L "$backup_dir" ) ]]; then
    rm -rf "$backup_dir"
  fi

  local norm_bin
  norm_bin="$(normalize_path "$bin_dir")"
  mkdir -p "$norm_bin"
  ln -sfn "${norm_install}/bin/cli.js" "${norm_bin}/projectz-builder"
  ln -sfn "${norm_install}/bin/reviewer-cli.js" "${norm_bin}/projectz-reviewer"
  ln -sfn "${norm_install}/bin/triage-cli.js" "${norm_bin}/projectz-triage"
  ln -sfn "${norm_install}/bin/worker-cli.js" "${norm_bin}/projectz-worker"
  ln -sfn "${norm_install}/skills/projectz-onboard/onboard-helper.sh" "${norm_bin}/projectz-onboard"

  local skills_status="skipped (--harness none)"
  if [[ "$harness" != "none" ]]; then
    "${norm_install}/skills/projectz-onboard/onboard-helper.sh" link-skills \
      --harness "$harness" \
      --skills-src "${norm_install}/skills"
    skills_status="linked (${harness})"
  fi

  local installed_version
  installed_version="$(tr -d '\r\n' < "${norm_install}/VERSION")"

  echo "Installed projectz CLI ${installed_version}:"
  echo "  install dir: ${norm_install}"
  echo "  binaries:"
  echo "    ${norm_bin}/projectz-worker"
  echo "    ${norm_bin}/projectz-builder"
  echo "    ${norm_bin}/projectz-reviewer"
  echo "    ${norm_bin}/projectz-triage"
  echo "    ${norm_bin}/projectz-onboard"
  echo "  skills:      ${skills_status}"

  if ! is_dir_on_path "$norm_bin"; then
    echo ""
    echo "Warning: ${norm_bin} is not on your PATH."
    echo "Add it to your shell profile:"
    echo "  export PATH=\"${norm_bin}:\$PATH\""
  fi
}

main "$@"
