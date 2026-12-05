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
  PROJECTZ_URL     Base URL (required; loaded from ~/.config/projectz/upload-screenshot.env if unset)
  PROJECTZ_TOKEN   Bearer token with tasks:write scope (optional when DEV_BYPASS_AUTH=true)
EOF
}

load_env_file() {
  local env_file="${HOME}/.config/projectz/upload-screenshot.env"
  [[ -f "$env_file" ]] || return 0

  local url_was_set="${PROJECTZ_URL+x}"
  local saved_url="${PROJECTZ_URL-}"
  local token_was_set="${PROJECTZ_TOKEN+x}"
  local saved_token="${PROJECTZ_TOKEN-}"

  set -a
  # shellcheck disable=SC1090
  source "$env_file"
  set +a

  if [[ -n "$url_was_set" ]]; then
    PROJECTZ_URL="$saved_url"
  fi
  if [[ -n "$token_was_set" ]]; then
    PROJECTZ_TOKEN="$saved_token"
  fi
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

  local endpoint="${PROJECTZ_URL%/}/api/v1/work-items/${work_item_id}/media"
  local -a curl_args=(
    -fsS
    -X POST
    -F "file=@${UPLOAD_FILE};type=${UPLOAD_MIME}"
    --form-string "label=${label}"
  )

  if [[ -n "${PROJECTZ_TOKEN:-}" ]]; then
    curl_args+=(-H "Authorization: Bearer ${PROJECTZ_TOKEN}")
  fi

  if [[ -n "$pair_group" ]]; then
    curl_args+=(--form-string "pairGroup=${pair_group}" --form-string "pairRole=${pair_role}")
  fi

  local response
  response=$(curl "${curl_args[@]}" "$endpoint")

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

  load_env_file

  if [[ "$mode" == "single" ]]; then
    validate_file "$image_file"
    if [[ -z "${PROJECTZ_URL:-}" ]]; then
      echo "Error: PROJECTZ_URL is required (export PROJECTZ_URL or set it in ~/.config/projectz/upload-screenshot.env)" >&2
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
      echo "Error: PROJECTZ_URL is required (export PROJECTZ_URL or set it in ~/.config/projectz/upload-screenshot.env)" >&2
      exit 1
    fi

    local pair_group="pair-$(date +%s)-$$"
    upload_one "$work_item_id" "$before_file" "${label_prefix} (before)" "before" "$pair_group" "before"
    upload_one "$work_item_id" "$after_file" "${label_prefix} (after)" "after" "$pair_group" "after"
  fi
}

main "$@"
