import type { JSX } from "@solidjs/web";
import { Errored } from "solid-js";
import type { ThemePreference } from "../../lib/pwa";
import type { ActiveTab } from "../../machines/workspaceMachine";
import { Button } from "../ui/Button";
import { AlertCircle } from "../ui/icons";
import type { SegmentedOption } from "../ui/SegmentedControl";

export const TAB_TITLES: Record<ActiveTab, string> = {
  "get-started": "Get Started",
  board: "Execution Board",
  dag: "Dependency DAG",
  inbox: "Approval Inbox",
  coordination: "Coordination",
  telemetry: "Telemetry",
  settings: "Project Settings",
};

export const THEME_OPTIONS: readonly SegmentedOption<ThemePreference>[] = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

export function formatBoundaryError(raw: unknown): string {
  if (raw instanceof Error && raw.message) {
    return raw.message;
  }
  if (typeof raw === "string" && raw.length > 0) {
    return raw;
  }
  return "An unexpected rendering error occurred.";
}

export function ViewErrorBoundary(props: { label: string; children: JSX.Element }) {
  return (
    <Errored
      fallback={(err, reset) => (
        <section
          role="alert"
          class="flex flex-col items-start gap-3 rounded-xl border border-status-quarantine-border bg-status-quarantine-bg/40 p-6 text-status-quarantine-fg"
        >
          <div class="flex items-center gap-2">
            <AlertCircle class="size-4 shrink-0" aria-hidden="true" />
            <h2 class="m-0 text-base font-semibold">Failed to render {props.label}</h2>
          </div>
          <p class="m-0 text-sm opacity-90">{formatBoundaryError(err())}</p>
          <Button size="sm" onClick={reset}>
            Retry
          </Button>
        </section>
      )}
    >
      {props.children}
    </Errored>
  );
}

export function renderViewLoadingFallback(title: string) {
  return (
    <section class="rounded-xl border border-border-subtle bg-surface p-6">
      <h1 class="m-0 text-lg font-semibold text-text-primary">{title}</h1>
      <p class="mt-1.5 mb-0 text-sm text-text-secondary">Loading view…</p>
    </section>
  );
}
