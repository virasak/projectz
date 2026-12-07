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

Set these environment variables (or place them in `~/.config/projectz/upload-screenshot.env` as `KEY=VALUE` lines):

- `PROJECTZ_URL` (for example `https://projectz.virasak.com` or `http://localhost:8787`)
- `PROJECTZ_TOKEN` (Bearer token for an actor with `tasks:write` scope; optional only when local `DEV_BYPASS_AUTH=true`)

## Usage

Run [`upload-screenshot.sh`](upload-screenshot.sh) from your checkout. Set `skill_dir` to the directory containing this skill.

```sh
bash "$skill_dir/upload-screenshot.sh" <work-item-id> <image-file> [label]
bash "$skill_dir/upload-screenshot.sh" --pair <work-item-id> <before-image> <after-image> [label-prefix]
```

Supported formats are PNG (`image/png`), WebP (`image/webp`), and JPEG (`image/jpeg`) up to 5 MiB. When `cwebp` or macOS `sips` is present, PNG/JPEG inputs can be converted before upload, or uploaded directly.

Pair mode uploads both files under a shared `pairGroup` (`before` and `after` roles) and rejects byte-identical images both locally (`shasum`) and on the server (`409` / `400`).

Paste the printed Markdown lines directly into the PR or MR body alongside `Work-Item: <ITEM_KEY>`. Uploaded media also appears automatically in `get_task_context`, the **Work Item Details** dialog, and the full-detail ticket page (`/tickets/:itemKey`).
