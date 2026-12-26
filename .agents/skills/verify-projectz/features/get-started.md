# Get Started checklist

The `Get Started` tab (default `Control plane sections` tab, accessible name like `Get Started 4/5`) shows a five-step onboarding checklist for the selected project: project created, repository linked, webhooks, agent daemons, and first work item.

## Sub-features

- `get-started-render` renders heading `Get Started`, the project key pill, and the step progress count.

## How to get to it (user POV)

- Click tab `Get Started` in `Control plane sections`.

## Driving it with browser_subagent

Preconditions: seeded `CORE` project.

- **Open the checklist.** Click tab `Get Started`. Confirm heading `Get Started`, text `Complete these 5 setup steps to onboard Agent PM Core`, and sections including `Project created` and `Repository linked`. Capture `$EVIDENCE_DIR/get-started.png` and `GET /api/v1/projects/:projectId/board`.

## Gotchas

- The progress count in the tab name (for example `4/5`) depends on seeded state; assert against the rendered steps, not a fixed number.
- Source: `web/src/views/GetStartedView.tsx`.
