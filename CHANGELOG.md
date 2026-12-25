# Changelog

All notable changes to Agent PM Control Plane (`projectz`) are recorded here. Release tags use semantic versioning and trigger both the Worker production deployment workflow and the CLI release workflow (`projectz-worker`, `projectz-reviewer`, `projectz-onboard`, and portable skills).

## v0.1.0 (2026-12-25)

Minor release adding RFC 8628 + Ed25519 worker device authorization, live worker log streaming, the `specifying` lifecycle state with state-machine-driven UI controls, installable PWA and mobile navigation, collapsible sidebar navigation, npm-managed skills, and upgraded dependencies.

### Added

- **RFC 8628 + Ed25519 worker device authorization (`#47`).** Adds `projectz-worker setup` and `projectz-reviewer setup` with Ed25519 proof-of-possession keys, terminal QR code rendering, `--new-key`, `--no-qr`, `--no-wait`, `--resume`, `--connect`, and `--expires-in`. Adds D1 migration `migrations/0006_worker_device_auth.sql` (`worker_device_enrollments` table and actor public key columns), `/api/v1/device-auth/*` endpoints, the `/device` approval UI (`DeviceApprovalView`, also routed at `/setup/worker`), and pending device request badges in `/admin`.
- **Worker log and lifecycle event streaming (`#44`).** Streams batched daemon logs, stdout/stderr agent output, and lifecycle events over `/ws/projects/:projectId/worker` into `ProjectCoordinatorDO`'s `worker_logs` SQLite table (retaining up to 500 entries per client and 5,000 per project). Adds `GET /api/v1/projects/:projectId/worker-logs`, the `list_worker_logs` MCP tool (bringing the server to 21 tools), and the live **Worker Logs** panel (`WorkerLogsPanel`) in **Telemetry**.
- **Installable PWA and mobile responsive UX (`#42`, `#43`).** Adds `web/public/manifest.webmanifest` (with Board, Approval Inbox, and Telemetry shortcuts), app icons, and service worker `web/public/sw.js` (`agent-pm-shell-v2` with offline 503 fallback and `SKIP_WAITING`). Adds `MobileBottomNav` with Inbox badge, swipe-to-dismiss sidebar drawer, offline banner, bottom-sheet dialogs, mobile Kanban scroll-snap with Column Jump Strip, `DagView` Fit/100% zoom, `WorkItemDialog` Move Status control, touch-drag guards, and `RESUME_SYNC` reconnect handling.
- **`specifying` lifecycle status (`#39`).** Adds `specifying` between `backlog` and `ready` (13 total states, 7 Kanban columns), guarding `specifying -> ready` and `ready` creation on non-empty `specMarkdown` and `acceptanceCriteria`. Updates `skills/projectz-pm/SKILL.md` and `docs/glossary.md`.
- **State-machine-driven UI controls (`#40`).** Adds `getWorkItemCapabilities` in `src/domain/state-machine.ts` so Board drag-and-drop, `WorkItemDialog`, and `TicketDetailView` render actions and status targets from XState capabilities instead of branching on status strings.
- **Collapsible project sidebar and footer (`#37`, `#38`).** Moves project switching and workspace navigation into a collapsible left `ProjectSidebar`, and consolidates account identity, connected-worker badge, **Admin**, and theme controls into the sidebar footer.

### Changed

- **Full-width Kanban layout (`#41`).** Displays all seven Kanban columns in a single full-width row on desktop viewports.
- **npm-managed skills (`#45`).** Adds the `skills` CLI devDependency, pins 8 Cloudflare skills in `package.json`, commits `skills-lock.json`, and chains `skills sync` and `skills add ./skills` inside `npm run prepare`. Documents fresh-worktree setup in `AGENTS.md`.
- **Dependency upgrades and TypeScript 7 (`#46`).** Upgrades `@modelcontextprotocol/server` (`^2.6.0`), `@solidjs/web` (`^2.0.6`), `solid-js` (`^2.0.6`), `agents` (`^0.38.1`), `hono` (`^5.0.5`), `xstate` (`6.0.0-beta.15`), `typescript` (`^7.1.2`), `vitest` (`^5.1.2`), `vite` (`^8.4.6`), `jsdom` (`^31.3.0`), and `wrangler` (`^4.177.0`), fixing TS 7 typecheck issues.
- **Documentation sync.** Updates `README.md`, `docs/getting-started.md`, `docs/glossary.md`, `docs/onboarding-project.md`, `docs/manual/index.html`, `docs/slides/index.html`, and `.agents/skills/verify-projectz/` for all features through `#47`.

### Upgrade notes

- Apply D1 migration `0006_worker_device_auth.sql` before serving device authorization traffic (automated by `.github/workflows/ci.yml` on `main` and `v*` tags).
- On a fresh checkout or git worktree, run `npm ci` (or `npm run prepare` if `node_modules/` exists) to populate gitignored skills under `.agents/skills/` and `.claude/skills/`.

## v0.0.2 (2026-12-17)

- Automatic project and global config resolution across `projectz-worker`, `projectz-reviewer`, and `projectz-onboard` (`#36`).
- Documentation, visual manual, slide deck, and verification recipe updates with refreshed Light/Dark screenshots (`#35`).
- Markdown specification rendering in `WorkItemDialog` (`#34`).
- Solid 2 frontend migration and store-based state simplification (`#31`, `#33`).

## v0.0.1 (2026-12-14)

- Initial GitHub Releases packaging and installer (`scripts/package-cli.sh`, `scripts/install.sh`, `.github/workflows/release-cli.yml`) for `projectz-worker`, `projectz-reviewer`, `projectz-onboard`, and the five portable `projectz-*` skills (`#30`).
- Per-role MCP configuration (`#29`), global `/admin` role token management (`#28`), Board List view and drag-and-drop (`#26`, `#27`), portable `projectz-onboard` skill (`#25`), Cloudflare Access cookie fallback (`#24`), UI project creation (`#22`), reviewer daemon and `review_leases` (`#20`), and worker client daemon (`#19`).
