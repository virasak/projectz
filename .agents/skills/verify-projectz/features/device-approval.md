# Worker device approval

The `/device` page (alias `/setup/worker`, optional `?code=`) lets a human approve RFC 8628 worker device requests: enter a verification code or review pending requests, then approve or deny.

## Sub-features

- `device-render` renders `Authorize Worker Device`, `Enter Verification Code`, and `Pending Device Requests`.
- `device-decide` approves or denies a pending request.

## How to get to it (user POV)

- Navigate to `$BASE_URL/device` or `$BASE_URL/setup/worker` (also `/device?code=<code>`).

## Driving it with browser_subagent

Preconditions: running instance with `DEV_BYPASS_AUTH=true`.

- **Open the page.** Navigate to `$BASE_URL/device`. Confirm heading `Authorize Worker Device`, heading `Enter Verification Code`, and heading `Pending Device Requests`. The manual code form always renders a `Review Request` submit button (disabled when `Device Code` is empty); each pending row renders a `Review` link. Capture `$EVIDENCE_DIR/device-approval.png`.
- **Decide (needs a pending request).** Create one from a worker setup flow (or an unauthenticated Ed25519-signed `POST /api/v1/device-auth/start`), click the row's `Review` link (or enter the code in `Device Code` and click `Review Request`). On the pending review card, `data-version-skew="behind"` renders when the CLI version trails the control plane (it disappears after the request leaves `pending`). Click `Approve & Register Device` or `Deny Request`; the page then shows `Device Approved` or `Request Denied`. Without a pending request this step is unreachable; report it as such.

## Gotchas

- Unknown, expired, or consumed codes render `Device Request Not Found`, `Request Expired`, or `Device Registered & Connected`.
- Source: `web/src/views/DeviceApprovalView.tsx`, `web/src/router.ts` (`DEVICE_PATH_RE`).
