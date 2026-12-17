---
name: projectz-upload-screenshot
description: >
  Upload synthetic UI screenshots (single or before/after pairs) to projectz R2
  media storage and print permanent public Markdown image links for PR bodies
  and work item inspection. Trigger: "/projectz-upload-screenshot".
---

# Projectz Upload Screenshot

Include a screenshot in every PR or MR that changes rendered UI. Upload only synthetic or demo data because `/media/*` URLs are publicly readable so PR and MR bodies render them.

## Configuration

When run inside an onboarded checkout, [`upload-screenshot.sh`](upload-screenshot.sh) resolves `PROJECTZ_URL` and a `builder_agent` token automatically without extra environment setup. It reads repository configuration (`.projectz.json`, `.agent/projectz.json`, and `.agent/orchestrate.md` walked up from `PROJECTZ_REPO_DIR` or the working directory), `~/.config/projectz/config.json`, and the matched `*-tokens.json` file under `~/.config/projectz` (`PROJECTZ_CONFIG_DIR`), falling back to `<config-dir>/upload-screenshot.env`.

Resolution rules and optional overrides:

- `PROJECTZ_URL`: Control plane base URL (environment override; otherwise resolved from project or global config, matched `*-tokens.json`, or `<config-dir>/upload-screenshot.env`).
- `PROJECTZ_TOKEN`: Bearer token with `tasks:write` scope (optional when local `DEV_BYPASS_AUTH=true`; otherwise selects the `builder_agent` token from the matched `*-tokens.json`, global config, or `upload-screenshot.env`).
- `PROJECTZ_CONFIG_DIR`: Global config directory (default: `~/.config/projectz`).
- `PROJECTZ_REPO_DIR`: Repository directory for project discovery (default: current working directory).
- `PROJECTZ_SLUG`: Optional token profile slug (`<config-dir>/<slug>-tokens.json`).
- `PROJECTZ_TOKEN_FILE`: Optional explicit `*-tokens.json` file path.
- `PROJECTZ_ACTOR`: Optional builder actor ID override inside the matched token file.

Fallback to `<config-dir>/upload-screenshot.env` is origin-isolated: if `PROJECTZ_URL` is already resolved from environment, repo config, or global config, a token in `upload-screenshot.env` is only used when its `PROJECTZ_URL` matches the resolved URL (or is unset).

## Usage

Run [`upload-screenshot.sh`](upload-screenshot.sh) from your checkout. Set `skill_dir` to the directory containing this skill.

```sh
bash "$skill_dir/upload-screenshot.sh" <work-item-id> <image-file> [label]
bash "$skill_dir/upload-screenshot.sh" --pair <work-item-id> <before-image> <after-image> [label-prefix]
```

Supported formats are PNG (`image/png`), WebP (`image/webp`), and JPEG (`image/jpeg`) up to 5 MiB. When `cwebp` or macOS `sips` is present, PNG/JPEG inputs can be converted before upload, or uploaded directly.

Pair mode uploads both files under a shared `pairGroup` (`before` and `after` roles) and rejects byte-identical images both locally (`shasum`) and on the server (`409` / `400`).

Paste the printed Markdown lines directly into the PR or MR body alongside `Work-Item: <ITEM_KEY>`. Uploaded media also appears automatically in `get_task_context`, the **Work Item Details** dialog, and the full-detail ticket page (`/tickets/:itemKey`).
