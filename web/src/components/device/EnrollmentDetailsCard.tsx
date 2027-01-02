import { createMemo, Show } from "solid-js";
import {
  compareReleaseVersions,
  formatReleaseVersion,
} from "../../../../src/domain/release-version";
import { type DeviceEnrollmentSummary, formatUserCode } from "../../api";
import { formatTimestamp } from "../../lib/format";
import { BANNER_TONE_CLASSES, formatCountdown, PILL_BASE, PILL_NEUTRAL } from "../StatusBadge";
import { cx } from "../ui/classes";
import { AlertTriangle, Clock, Fingerprint, Info, ShieldCheck } from "../ui/icons";
import { ENROLLMENT_STATUS_BADGE, getRequestedRolePillClass } from "./helpers";

export interface EnrollmentDetailsCardProps {
  enrollment: DeviceEnrollmentSummary;
  nowMs: number;
  controlPlaneVersion?: string | null;
}

export function EnrollmentDetailsCard(props: EnrollmentDetailsCardProps) {
  const statusMeta = () => ENROLLMENT_STATUS_BADGE[props.enrollment.status];
  const countdown = createMemo(() => formatCountdown(props.enrollment.expiresAt, props.nowMs));
  const versionSkewWarning = createMemo(() => {
    if (props.enrollment.status !== "pending") {
      return null;
    }
    const plane = props.controlPlaneVersion?.trim() ?? "";
    const client = props.enrollment.clientVersion;
    if (plane.length === 0 || !client) {
      return null;
    }
    if (compareReleaseVersions(client, plane) !== "behind") {
      return null;
    }
    return `Client ${formatReleaseVersion(client)} is behind control plane ${formatReleaseVersion(plane)}. Upgrade projectz-worker, projectz-builder, projectz-reviewer, projectz-triage, and projectz-onboard together.`;
  });

  return (
    <section class="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-5">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          <ShieldCheck class="size-5 shrink-0 text-accent" aria-hidden="true" />
          <h2 class="m-0 text-base font-semibold text-text-primary">Security Verification</h2>
        </div>
        <span
          class={cx(PILL_BASE, statusMeta().classes)}
          data-enrollment-status={props.enrollment.status}
        >
          {statusMeta().label}
        </span>
      </div>

      <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
        <div class="flex flex-col gap-1 rounded-lg border border-border-subtle bg-canvas p-4">
          <span class="text-xs font-medium text-text-secondary">Verification Code</span>
          <span
            class="font-mono text-3xl font-bold tracking-widest text-text-primary"
            data-verification-code="true"
          >
            {formatUserCode(props.enrollment.userCode)}
          </span>
        </div>

        <div class="flex flex-col gap-1 rounded-lg border border-border-subtle bg-canvas p-4">
          <span class="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary">
            <Fingerprint class="size-3.5 shrink-0" aria-hidden="true" />
            Public Key Fingerprint
          </span>
          <span
            class="break-all font-mono text-xs font-semibold leading-relaxed text-text-primary"
            data-key-fingerprint="true"
          >
            {props.enrollment.publicKeyFingerprint}
          </span>
        </div>
      </div>

      <div
        class={cx(
          "flex items-center gap-2 rounded-lg border px-3 py-2 text-xs font-medium",
          BANNER_TONE_CLASSES.info
        )}
        role="note"
      >
        <Info class="size-4 shrink-0" aria-hidden="true" />
        <span>
          Confirm this code and key fingerprint match your worker terminal before approving.
        </span>
      </div>

      <Show when={versionSkewWarning()}>
        {(warning) => (
          <div
            role="status"
            data-version-skew="behind"
            class={cx(
              "flex items-start gap-2 rounded-lg border px-3 py-2 text-xs font-medium",
              BANNER_TONE_CLASSES.warning
            )}
          >
            <AlertTriangle class="size-4 shrink-0" aria-hidden="true" />
            <span>{warning()}</span>
          </div>
        )}
      </Show>

      <dl class="m-0 grid grid-cols-1 gap-x-6 gap-y-3 border-t border-border-subtle pt-4 text-xs sm:grid-cols-2 lg:grid-cols-3">
        <div class="flex flex-col gap-0.5">
          <dt class="font-medium text-text-muted">Device Name</dt>
          <dd class="m-0 font-semibold text-text-primary">{props.enrollment.deviceName}</dd>
        </div>
        <div class="flex flex-col gap-0.5">
          <dt class="font-medium text-text-muted">Hostname</dt>
          <dd class="m-0 font-mono text-text-primary">{props.enrollment.hostname}</dd>
        </div>
        <div class="flex flex-col gap-0.5">
          <dt class="font-medium text-text-muted">Requested Role</dt>
          <dd class="m-0 flex flex-wrap items-center gap-1.5">
            <span class={cx(PILL_BASE, getRequestedRolePillClass(props.enrollment.requestedRole))}>
              {props.enrollment.requestedRole}
            </span>
            <Show when={props.enrollment.isAdvisory}>
              <span class={PILL_NEUTRAL}>Advisory</span>
            </Show>
          </dd>
        </div>
        <div class="flex flex-col gap-0.5">
          <dt class="font-medium text-text-muted">Requested Project</dt>
          <dd class="m-0 font-mono text-text-primary">
            {props.enrollment.requestedProject ?? "None"}
          </dd>
        </div>
        <div class="flex flex-col gap-0.5">
          <dt class="font-medium text-text-muted">Lane</dt>
          <dd class="m-0 font-mono text-text-primary">{props.enrollment.lane ?? "Default"}</dd>
        </div>
        <div class="flex flex-col gap-0.5">
          <dt class="font-medium text-text-muted">Runtime</dt>
          <dd class="m-0 font-mono text-text-primary">{props.enrollment.runtime}</dd>
        </div>
        <Show when={props.enrollment.reviewFocus}>
          {(focus) => (
            <div class="flex flex-col gap-0.5">
              <dt class="font-medium text-text-muted">Review Focus</dt>
              <dd class="m-0 text-text-primary">{focus()}</dd>
            </div>
          )}
        </Show>
        <div class="flex flex-col gap-0.5">
          <dt class="font-medium text-text-muted">Client Version</dt>
          <dd class="m-0 font-mono text-text-primary">
            {props.enrollment.clientVersion ?? "Unknown"}
          </dd>
        </div>
        <div class="flex flex-col gap-0.5">
          <dt class="font-medium text-text-muted">Created</dt>
          <dd class="m-0 text-text-primary">
            <time datetime={props.enrollment.createdAt}>
              {formatTimestamp(props.enrollment.createdAt)}
            </time>
          </dd>
        </div>
        <div class="flex flex-col gap-0.5">
          <dt class="font-medium text-text-muted">Expires</dt>
          <dd class="m-0 flex items-center gap-1.5">
            <span
              class={cx(
                "inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono font-semibold tabular-nums",
                countdown().expired
                  ? "bg-status-quarantine-bg text-status-quarantine-fg"
                  : "bg-status-active-bg text-status-active-fg"
              )}
              data-expired={String(countdown().expired)}
            >
              <Clock class="size-3 shrink-0" aria-hidden="true" />
              {countdown().label}
            </span>
          </dd>
        </div>
      </dl>
    </section>
  );
}
