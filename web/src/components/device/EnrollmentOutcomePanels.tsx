import { Show } from "solid-js";
import type { DeviceEnrollmentSummary } from "../../api";
import { formatTimestamp } from "../../lib/format";
import { BANNER_TONE_CLASSES } from "../StatusBadge";
import { cx } from "../ui/classes";
import { AlertTriangle, CheckCircle2, Info, XCircle } from "../ui/icons";

export interface EnrollmentOutcomePanelsProps {
  enrollment: DeviceEnrollmentSummary;
  canWriteActors: boolean;
}

export function EnrollmentOutcomePanels(props: EnrollmentOutcomePanelsProps) {
  return (
    <>
      <Show when={props.enrollment.status === "pending" && !props.canWriteActors}>
        <div
          class={cx(
            "flex items-center gap-2 rounded-lg border px-4 py-3 text-sm font-medium",
            BANNER_TONE_CLASSES.info
          )}
          role="status"
        >
          <Info class="size-4 shrink-0" aria-hidden="true" />
          <span>
            Read-only mode: you need the <span class="font-mono">actors:write</span> scope to
            approve or deny device enrollment requests.
          </span>
        </div>
      </Show>

      <Show when={props.enrollment.status === "approved"}>
        <section
          role="status"
          class={cx("flex flex-col gap-2 rounded-xl border p-5", BANNER_TONE_CLASSES.success)}
        >
          <div class="flex items-center gap-2">
            <CheckCircle2 class="size-5 shrink-0" aria-hidden="true" />
            <h2 class="m-0 text-base font-semibold">Device Approved</h2>
          </div>
          <p class="m-0 text-sm">
            Registered actor{" "}
            <span class="font-mono font-semibold">
              {props.enrollment.approvedActorId ?? "assigned"}
            </span>{" "}
            with key fingerprint{" "}
            <span class="break-all font-mono">{props.enrollment.publicKeyFingerprint}</span>.
          </p>
          <p class="m-0 text-xs opacity-90">
            The worker client will retrieve its scoped token automatically on its next poll.
          </p>
        </section>
      </Show>

      <Show when={props.enrollment.status === "consumed"}>
        <section
          role="status"
          class={cx("flex flex-col gap-2 rounded-xl border p-5", BANNER_TONE_CLASSES.success)}
        >
          <div class="flex items-center gap-2">
            <CheckCircle2 class="size-5 shrink-0" aria-hidden="true" />
            <h2 class="m-0 text-base font-semibold">Device Registered &amp; Connected</h2>
          </div>
          <p class="m-0 text-sm">
            Actor{" "}
            <span class="font-mono font-semibold">
              {props.enrollment.approvedActorId ?? "assigned"}
            </span>
            : Registered and credential delivered. The worker client can now connect.
          </p>
        </section>
      </Show>

      <Show when={props.enrollment.status === "denied"}>
        <section
          role="status"
          class={cx("flex flex-col gap-2 rounded-xl border p-5", BANNER_TONE_CLASSES.error)}
        >
          <div class="flex items-center gap-2">
            <XCircle class="size-5 shrink-0" aria-hidden="true" />
            <h2 class="m-0 text-base font-semibold">Request Denied</h2>
          </div>
          <p class="m-0 text-sm">
            Denied by{" "}
            <span class="font-mono font-semibold">{props.enrollment.deniedBy ?? "unknown"}</span>
            <Show when={props.enrollment.deniedAt}>
              {(deniedAt) => (
                <>
                  {" "}
                  on <time datetime={deniedAt()}>{formatTimestamp(deniedAt())}</time>
                </>
              )}
            </Show>
            .
          </p>
          <Show when={props.enrollment.decisionNote}>
            {(note) => <p class="m-0 text-xs opacity-90">Note: {note()}</p>}
          </Show>
        </section>
      </Show>

      <Show when={props.enrollment.status === "expired"}>
        <section
          role="status"
          class={cx("flex flex-col gap-2 rounded-xl border p-5", BANNER_TONE_CLASSES.warning)}
        >
          <div class="flex items-center gap-2">
            <AlertTriangle class="size-5 shrink-0" aria-hidden="true" />
            <h2 class="m-0 text-base font-semibold">Request Expired</h2>
          </div>
          <p class="m-0 text-sm">
            This enrollment request has expired. Re-run{" "}
            <span class="font-mono font-semibold">projectz-builder setup</span> on the worker machine
            to generate a fresh code.
          </p>
        </section>
      </Show>
    </>
  );
}
