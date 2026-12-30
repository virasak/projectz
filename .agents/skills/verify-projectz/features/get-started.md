# Get Started checklist

The `Get Started` tab (first tab in `Control plane sections`, auto-opened after creating a new project; `Board` is the default tab on `/`) shows a five-step onboarding checklist for the selected project: `Project created`, `Repository linked`, `VCS integration enabled`, `Agent daemon connected`, and `First work item created`.

## Sub-features

- `get-started-render` renders heading `Get Started`, the project key pill, and the step progress count.

## How to get to it (user POV)

- Click tab `Get Started` in `Control plane sections`.

## Driving it with browser_subagent

Preconditions: seeded `CORE` project.

- **Open the checklist.** Click tab `Get Started`. Confirm heading `Get Started`, text `Complete these 5 setup steps to onboard Agent PM Core`, and all five step sections (`Project created`, `Repository linked`, `VCS integration enabled`, `Agent daemon connected`, and `First work item created`). Capture `$EVIDENCE_DIR/get-started.png` and `GET /api/v1/projects/:projectId/board`.

## Gotchas

- On `<1024px` viewports, `Get Started` is excluded from the mobile bottom navigation and reached through the sidebar drawer (or `?tab=get-started`).
- The progress count in the tab name (for example `4/5`) depends on seeded state; assert against the rendered steps, not a fixed number.
- Source: `web/src/views/GetStartedView.tsx`.
