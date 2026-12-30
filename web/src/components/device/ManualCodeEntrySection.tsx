import { createMemo, createUniqueId, For, Show } from "solid-js";
import { type DeviceEnrollmentSummary, formatUserCode, normalizeUserCode } from "../../api";
import { buildDevicePath, isPlainLeftClick } from "../../router";
import { BANNER_TONE_CLASSES, formatCountdown, PILL_BASE, PILL_NEUTRAL } from "../StatusBadge";
import { Button } from "../ui/Button";
import { cx } from "../ui/classes";
import { Field, FieldLabel, TextInput } from "../ui/Field";
import { AlertCircle, Clock, Fingerprint, KeyRound, Laptop } from "../ui/icons";
import { formatCodeDraft, formatShortFingerprint, getRequestedRolePillClass } from "./helpers";

export interface ManualCodeEntrySectionProps {
  manualInput: string;
  onManualInputChange: (value: string) => void;
  onManualSubmit: (event: SubmitEvent) => void;
  pending: readonly DeviceEnrollmentSummary[];
  pendingLoading: boolean;
  pendingError: string | null;
  nowMs: number;
  onSelectDevice: (formattedCode: string) => void;
}

export function ManualCodeEntrySection(props: ManualCodeEntrySectionProps) {
  const manualCodeInputId = createUniqueId();
  const pendingHeadingId = createUniqueId();

  return (
    <div class="flex flex-col gap-5">
      <form
        class="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-5"
        onSubmit={(event) => props.onManualSubmit(event)}
      >
        <div class="flex items-center gap-2">
          <KeyRound class="size-4 shrink-0 text-accent" aria-hidden="true" />
          <h2 class="m-0 text-sm font-semibold text-text-primary">Enter Verification Code</h2>
        </div>
        <div class="flex flex-col gap-3 sm:flex-row sm:items-end">
          <Field class="flex-1">
            <FieldLabel for={manualCodeInputId}>Device Code</FieldLabel>
            <TextInput
              id={manualCodeInputId}
              type="text"
              required
              autocomplete="off"
              autocorrect="off"
              autocapitalize="characters"
              spellcheck={false}
              placeholder="XXXX-XXXX"
              value={props.manualInput}
              class="font-mono text-lg tracking-widest uppercase"
              onInput={(event) => {
                const formatted = formatCodeDraft(event.currentTarget.value);
                event.currentTarget.value = formatted;
                props.onManualInputChange(formatted);
              }}
            />
          </Field>
          <Button
            type="submit"
            variant="primary"
            disabled={normalizeUserCode(props.manualInput).length === 0}
          >
            Review Request
          </Button>
        </div>
        <p class="m-0 text-xs text-text-muted">
          Enter the 8-character code displayed in your worker terminal.
        </p>
      </form>

      <section
        aria-labelledby={pendingHeadingId}
        class="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-5"
      >
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h2 id={pendingHeadingId} class="m-0 text-sm font-semibold text-text-primary">
            Pending Device Requests
          </h2>
          <span class="text-xs text-text-muted tabular-nums">{props.pending.length} pending</span>
        </div>

        <Show when={props.pendingError}>
          {(err) => (
            <div
              class={cx(
                "flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
                BANNER_TONE_CLASSES.error
              )}
              role="alert"
            >
              <AlertCircle class="size-4 shrink-0" aria-hidden="true" />
              <span>{err()}</span>
            </div>
          )}
        </Show>

        <Show
          when={!(props.pendingLoading && props.pending.length === 0)}
          fallback={<p class="m-0 text-xs text-text-muted">Loading pending device requests…</p>}
        >
          <Show
            when={props.pending.length > 0}
            fallback={
              <div class="rounded-lg border border-dashed border-border-strong bg-canvas p-5">
                <p class="m-0 text-sm font-semibold text-text-primary">
                  No pending device requests.
                </p>
                <p class="mt-1 mb-0 text-xs text-text-muted">
                  Run <span class="font-mono">projectz-builder setup</span> on a worker machine to
                  initiate a new enrollment request.
                </p>
              </div>
            }
          >
            <ul class="m-0 flex list-none flex-col gap-2.5 p-0">
              <For each={props.pending} keyed={(req) => req.id}>
                {(req) => {
                  const countdown = createMemo(() => formatCountdown(req().expiresAt, props.nowMs));
                  const formattedCode = () => formatUserCode(req().userCode);
                  return (
                    <li class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border-subtle bg-canvas p-3.5">
                      <div class="flex min-w-0 flex-1 flex-col gap-1">
                        <div class="flex flex-wrap items-center gap-2">
                          <Laptop class="size-4 shrink-0 text-text-secondary" aria-hidden="true" />
                          <span class="font-medium text-text-primary">{req().deviceName}</span>
                          <span class="font-mono text-xs text-text-muted">{req().hostname}</span>
                          <span
                            class={cx(PILL_BASE, getRequestedRolePillClass(req().requestedRole))}
                          >
                            {req().requestedRole}
                          </span>
                          <Show when={req().isAdvisory}>
                            <span class={PILL_NEUTRAL}>Advisory</span>
                          </Show>
                        </div>
                        <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-text-secondary">
                          <span class="font-mono font-semibold text-text-primary">
                            {formattedCode()}
                          </span>
                          <span
                            class="inline-flex items-center gap-1 font-mono text-text-muted"
                            title={req().publicKeyFingerprint}
                          >
                            <Fingerprint class="size-3 shrink-0" aria-hidden="true" />
                            {formatShortFingerprint(req().publicKeyFingerprint)}
                          </span>
                          <span
                            class={cx(
                              "inline-flex items-center gap-1 font-mono tabular-nums",
                              countdown().expired ? "text-status-quarantine-fg" : "text-text-muted"
                            )}
                          >
                            <Clock class="size-3 shrink-0" aria-hidden="true" />
                            {countdown().label}
                          </span>
                        </div>
                      </div>

                      <a
                        href={buildDevicePath(formattedCode())}
                        class="inline-flex h-8 items-center justify-center rounded-md border border-transparent bg-accent-solid px-3 text-xs font-medium text-accent-contrast no-underline transition-colors hover:bg-accent-solid-hover"
                        onClick={(event) => {
                          if (!isPlainLeftClick(event)) {
                            return;
                          }
                          event.preventDefault();
                          props.onSelectDevice(formattedCode());
                        }}
                      >
                        Review
                      </a>
                    </li>
                  );
                }}
              </For>
            </ul>
          </Show>
        </Show>
      </section>
    </div>
  );
}
