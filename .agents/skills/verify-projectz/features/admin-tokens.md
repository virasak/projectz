# Admin role tokens

The Global Admin Role Token Management page (`/admin` or `/admin/tokens`) lets operators with `actors:read` inspect control-plane actors and lets admins with `actors:write` issue, scope, rotate, revoke, and activate/deactivate SHA-256 Bearer credentials with self-lockout protection.

## Sub-features

- `admin-role-cards` renders five `Control-Plane Roles` overview cards (`human`, `builder_agent`, `reviewer_agent`, `triage_agent`, `system`) with default scopes and live actor/token counts.
- `admin-filter` filters the `Role Actors & Bearer Tokens` table by role buttons/cards, token status (`All Statuses`, `Active`, `Inactive`, `No Token`), and search text (`Filter by actor ID, display name, role, or scope…`).
- `admin-create-reveal` provisions a new scoped actor via `Create Role Token` (`ActorTokenDialog`) and displays the one-time Bearer secret and quickstart snippet in `Role Token Created` (`TokenRevealDialog`), leaving only `tokenPrefix` visible afterwards.
- `admin-edit-scopes` updates an actor's display name, role, permission scopes, or active state via `Edit Actor — <id>`.
- `admin-rotate-revoke` performs two-step confirmation (`Rotate Token` -> `Confirm Rotate`, `Revoke Token` -> `Confirm Revoke`, showing `Issue Token` when `hasToken === false`) and records `tokenRotatedAt` metadata.
- `admin-device-requests` conditionally renders a `Pending Device Requests (<N>)` panel above `Control-Plane Roles` with `Open Device Auth` and `Review` links to `/device` when pending enrollments exist.
- `admin-self-guard` blocks deactivating yourself, removing `actors:write` from yourself, or revoking your own active Bearer token.

## How to get to it (user POV)

- Click the `Admin` link in the sidebar footer (`aria-current="page"` when active).
- Navigate directly to `$BASE_URL/admin` or `$BASE_URL/admin/tokens` (or `$BASE_URL/?tab=admin`).
- Click `+ New <Role> Token` on any role card, or `New Role Token` in the page header.
- Click `Edit`, `Rotate Token`, `Revoke Token`, or `Activate` / `Deactivate` on any row in `Role Actors & Bearer Tokens`.

## Driving it with browser_subagent and curl

Preconditions:

- Isolated instance is running, `verify-env.sh doctor "$RUN_ID"` passed, and `CORE` demo data is seeded (`verify-env.sh seed "$RUN_ID"`).
- `DEV_BYPASS_AUTH=true` provides `Local Developer (human)` with `["*"]` (includes `actors:read` and `actors:write`).

- **Open Admin page.** Click link `Admin` in the sidebar footer (or visit `$BASE_URL/admin`). Confirm heading `Admin — Role Token Management`, `Global` badge, five `Control-Plane Roles` cards, and the 5 seeded actors (`human-admin`, `builder-alpha`, `builder-beta`, `reviewer-omega`, `triage-bot`) inside `Role Actors & Bearer Tokens`.
- **Create a new role token and verify one-time reveal.** Click `New Role Token` to open `Create Role Token`. Select `Role` `Reviewer Agent (reviewer_agent)`, fill `Display Name` (the `*` is `aria-hidden`) with `Verify Admin Reviewer`, fill `Actor ID (optional)` with `verify-admin-rev`, and click `Create Token`. Confirm dialog `Role Token Created` displays the raw `apm_...` token, `tokenPrefix` warning, and `npm run reviewer -- ...` quickstart snippet. Click `I Have Saved This Token`.
- **Filter and edit scopes.** Type `verify-admin-rev` in `Filter by actor ID, display name, role, or scope…`, confirm only `verify-admin-rev` renders with its `tokenPrefix…`. Click `Edit verify-admin-rev` to open `Edit Actor — verify-admin-rev`, toggle a non-default scope (for example `tasks:write`; `artifacts:read` starts checked for `reviewer_agent` and checkbox labels include their descriptions), and click `Save Changes`.
- **Rotate, revoke, and deactivate.** Click `Rotate Token verify-admin-rev` then `Confirm Rotate verify-admin-rev`, confirm `Role Token Rotated` reveals a new token, and click `I Have Saved This Token`. Next click `Revoke Token verify-admin-rev` then `Confirm Revoke verify-admin-rev`, confirm the `Token` column shows `No token` and the button changes to `Issue Token verify-admin-rev`. Click `Deactivate verify-admin-rev` and confirm status changes to `Inactive`.
- **Cross-check REST parity and capture proof.** Save the screenshot to `$EVIDENCE_DIR/admin-tokens.png` and query the actors endpoint.
  ```bash
  curl -fsS "$BASE_URL/api/v1/actors" | tee "$EVIDENCE_DIR/actors-after.json"
  ```
  Confirm `actors-after.json` lists `verify-admin-rev` with `hasToken == false`, `isActive == false`, and never exposes `tokenHash` or raw tokens.

## Gotchas

- `POST /api/v1/actors` and `POST /api/v1/actors/:actorId/rotate-token` return `Cache-Control: no-store` and reveal the raw Bearer token exactly once; only `tokenPrefix` (`8` chars) and `tokenRotatedAt` remain readable later.
- Wait for the second confirmation click (`Confirm Rotate` / `Confirm Revoke`) when rotating or revoking tokens; clicking `Rotate Token` / `Revoke Token` alone only opens the inline confirmation button.
- An authenticated actor cannot deactivate itself (`isSelf()`), drop its own `actors:write` scope, or revoke its own active Bearer token (`authSource === "bearer"`).
