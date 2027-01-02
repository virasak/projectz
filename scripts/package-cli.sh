#!/usr/bin/env bash
set -euo pipefail

STAGE_DIR=""

cleanup() {
  if [[ -n "$STAGE_DIR" && -d "$STAGE_DIR" ]]; then
    rm -rf "$STAGE_DIR"
  fi
}
trap cleanup EXIT

usage() {
  cat <<'EOF'
Usage:
  scripts/package-cli.sh [version] [--version <v>] [--out-dir <dir>]

Options:
  --version <v>     Release version/tag (default: v<package.json version>)
  --out-dir <dir>   Output directory for tarball and SHA256SUMS.txt (default: dist)
  -h, --help        Show this help message and exit
EOF
}

validate_version() {
  local version="$1"
  if [[ -z "$version" || "$version" == "." || "$version" == ".." || ! "$version" =~ ^[A-Za-z0-9][A-Za-z0-9._+-]*$ ]]; then
    echo "Error: invalid version '$version' (expected alphanumeric tag without whitespace or path separators)" >&2
    exit 1
  fi
}

compute_sha256_file() {
  local dir="$1"
  local filename="$2"
  local output_file="$3"

  if command -v sha256sum >/dev/null 2>&1; then
    (cd "$dir" && sha256sum "$filename" > "$output_file")
  elif command -v shasum >/dev/null 2>&1; then
    (cd "$dir" && shasum -a 256 "$filename" > "$output_file")
  else
    echo "Error: neither sha256sum nor shasum is available" >&2
    exit 1
  fi
}

main() {
  local script_dir repo_root caller_cwd
  caller_cwd="$(pwd)"
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  repo_root="$(cd "${script_dir}/.." && pwd)"

  local version=""
  local out_dir=""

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
      --out-dir)
        [[ $# -ge 2 ]] || { echo "Error: --out-dir requires a value" >&2; exit 1; }
        out_dir="$2"
        shift 2
        ;;
      --out-dir=*)
        out_dir="${1#*=}"
        shift
        ;;
      -*)
        echo "Error: unknown option '$1'" >&2
        usage >&2
        exit 1
        ;;
      *)
        if [[ -n "$version" ]]; then
          echo "Error: unexpected positional argument '$1'" >&2
          usage >&2
          exit 1
        fi
        version="$1"
        shift
        ;;
    esac
  done

  if [[ -z "$version" ]]; then
    local pkg_version
    pkg_version="$(PZ_PKG_JSON="${repo_root}/package.json" node -e '
      const fs = require("fs");
      const pkg = JSON.parse(fs.readFileSync(process.env.PZ_PKG_JSON, "utf8"));
      if (!pkg || typeof pkg.version !== "string" || !pkg.version.trim()) {
        console.error("Error: package.json missing version");
        process.exit(1);
      }
      process.stdout.write(pkg.version.trim());
    ')"
    if [[ "$pkg_version" == v* ]]; then
      version="$pkg_version"
    else
      version="v${pkg_version}"
    fi
  fi

  validate_version "$version"

  if [[ -z "$out_dir" ]]; then
    out_dir="${repo_root}/dist"
  elif [[ "$out_dir" != /* ]]; then
    out_dir="${caller_cwd}/${out_dir}"
  fi

  echo "Building worker CLI bundles..."
  (cd "$repo_root" && npm run build:worker)

  local cli_bundle="${repo_root}/worker-client/dist/cli.js"
  local reviewer_bundle="${repo_root}/worker-client/dist/reviewer-cli.js"
  local triage_bundle="${repo_root}/worker-client/dist/triage-cli.js"
  local worker_bundle="${repo_root}/worker-client/dist/worker-cli.js"
  if [[ ! -f "$cli_bundle" || ! -f "$reviewer_bundle" || ! -f "$triage_bundle" || ! -f "$worker_bundle" ]]; then
    echo "Error: expected built CLI bundles under worker-client/dist/" >&2
    exit 1
  fi

  STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/projectz-package.XXXXXX")"
  mkdir -p "${STAGE_DIR}/bin" "${STAGE_DIR}/skills"

  cp "$cli_bundle" "${STAGE_DIR}/bin/cli.js"
  cp "$reviewer_bundle" "${STAGE_DIR}/bin/reviewer-cli.js"
  cp "$triage_bundle" "${STAGE_DIR}/bin/triage-cli.js"
  cp "$worker_bundle" "${STAGE_DIR}/bin/worker-cli.js"
  chmod 0755 "${STAGE_DIR}/bin/cli.js" "${STAGE_DIR}/bin/reviewer-cli.js" "${STAGE_DIR}/bin/triage-cli.js" "${STAGE_DIR}/bin/worker-cli.js"

  local -a expected_skills=(
    "projectz-builder"
    "projectz-onboard"
    "projectz-pm"
    "projectz-review-gate"
    "projectz-upload-screenshot"
  )

  local skill
  for skill in "${expected_skills[@]}"; do
    local src_skill="${repo_root}/skills/${skill}"
    if [[ ! -d "$src_skill" || ! -f "${src_skill}/SKILL.md" ]]; then
      echo "Error: missing expected portable skill directory: ${src_skill}" >&2
      exit 1
    fi
    cp -pR "$src_skill" "${STAGE_DIR}/skills/${skill}"
  done

  chmod 0755 "${STAGE_DIR}/skills/projectz-onboard/onboard-helper.sh"
  chmod 0755 "${STAGE_DIR}/skills/projectz-upload-screenshot/upload-screenshot.sh"

  printf '%s\n' "$version" > "${STAGE_DIR}/VERSION"

  mkdir -p "$out_dir"
  local tarball_name="projectz-cli-${version}.tar.gz"
  local tarball_path="${out_dir}/${tarball_name}"
  local checksum_path="${out_dir}/SHA256SUMS.txt"

  COPYFILE_DISABLE=1 tar -czf "$tarball_path" -C "$STAGE_DIR" bin skills VERSION
  compute_sha256_file "$out_dir" "$tarball_name" "$checksum_path"

  echo "Packaged projectz CLI release ${version}:"
  echo "  tarball:   ${tarball_path}"
  echo "  checksums: ${checksum_path}"
}

main "$@"
