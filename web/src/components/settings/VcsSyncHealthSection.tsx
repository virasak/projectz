import { createEffect, createSignal, createUniqueId, For, onCleanup, Show } from "solid-js";
import {
  ApiError,
  fetchProjectWebhookDeliveries,
  reconcileProjectPullRequests,
  type ReconcileStalePrsOutcome,
  type ReconcileStalePrsResult,
  type VcsProviderMetadata,
  type VcsWebhookDelivery,
} from "../../api";
import { isAbortError } from "../../lib/errors";
import { formatTimestamp } from "../../lib/format";
import { buildTicketPath } from "../../router";
import { BANNER_TONE_CLASSES, getProviderPillClass, PILL_BASE } from "../StatusBadge";
import { Button } from "../ui/Button";
import { cx } from "../ui/classes";
import { AlertCircle } from "../ui/icons";
import { getProviderDisplayName } from "./constants";

export interface VcsSyncHealthSectionProps {
  projectId: string;
  providers: readonly VcsProviderMetadata[];
  canWriteProjects?: boolean;
}

const RECONCILE_BODY = { minAgeSeconds: 0, limit: 50 } as const;

export function formatReconcileSummary(result: ReconcileStalePrsResult): string {
  const mode = result.dryRun ? "Dry run" : "Live run";
  const counts = `Scanned ${result.scanned}, merged ${result.merged}, closed ${result.closed}, still open ${result.stillOpen}, skipped ${result.skipped}, errors ${result.errors}.`;
  if (result.scanned === 50) {
    return `${mode}. ${counts} This batch stopped at 50 open links. Another run continues with the next oldest unsynced links.`;
  }
  if (result.scanned === 0) {
    return `${mode}. ${counts} There are no open PR or MR links to reconcile.`;
  }
  return `${mode}. ${counts}`;
}

export function formatReconcileOutcome(outcome: ReconcileStalePrsOutcome): string {
  switch (outcome) {
    case "merged":
      return "Merged";
    case "closed":
      return "Closed";
    case "still_open":
      return "Still open";
    case "skipped":
      return "Skipped";
    case "error":
      return "Error";
    default: {
      const _exhaustive: never = outcome;
      return _exhaustive;
    }
  }
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback;
}

/** Operator controls for PR/MR reconcile and the accepted webhook delivery list. */
export function VcsSyncHealthSection(props: VcsSyncHealthSectionProps) {
  const canWriteProjects = () => props.canWriteProjects !== false;
  const headingId = createUniqueId();
  const reconcileCaptionId = createUniqueId();
  const deliveriesCaptionId = createUniqueId();

  const [deliveries, setDeliveries] = createSignal<VcsWebhookDelivery[] | null>(null);
  const [deliveriesLoading, setDeliveriesLoading] = createSignal(true);
  const [deliveriesError, setDeliveriesError] = createSignal<string | null>(null);
  const [confirming, setConfirming] = createSignal(false);
  const [running, setRunning] = createSignal(false);
  const [reconcileError, setReconcileError] = createSignal<string | null>(null);
  const [reconcileResult, setReconcileResult] = createSignal<ReconcileStalePrsResult | null>(null);

  let activeController: AbortController | null = null;
  let reconcileInFlight = false;
  let disposed = false;
  let reconcileGeneration = 0;

  const resetReconcileState = () => {
    reconcileGeneration += 1;
    reconcileInFlight = false;
    setConfirming(false);
    setRunning(false);
    setReconcileError(null);
    setReconcileResult(null);
  };

  const loadDeliveries = (projectId: string, mode: "reset" | "refresh") => {
    activeController?.abort();
    const controller = new AbortController();
    activeController = controller;
    if (mode === "reset") {
      setDeliveries(null);
    }
    setDeliveriesError(null);
    setDeliveriesLoading(true);
    void fetchProjectWebhookDeliveries(projectId, { limit: 20, signal: controller.signal })
      .then((rows) => {
        if (controller.signal.aborted) {
          return;
        }
        setDeliveries(rows);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || isAbortError(error)) {
          return;
        }
        setDeliveriesError(errorMessage(error, "Could not load webhook deliveries."));
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setDeliveriesLoading(false);
        }
      });
  };

  onCleanup(() => {
    disposed = true;
    reconcileGeneration += 1;
    activeController?.abort();
  });

  createEffect(
    () => props.projectId,
    (projectId) => {
      resetReconcileState();
      loadDeliveries(projectId, "reset");
    }
  );

  const runReconcile = async (dryRun: boolean) => {
    if (!canWriteProjects() || reconcileInFlight) {
      return;
    }
    const projectId = props.projectId;
    const requestId = ++reconcileGeneration;
    const isStale = () =>
      disposed || requestId !== reconcileGeneration || props.projectId !== projectId;

    reconcileInFlight = true;
    setRunning(true);
    setReconcileError(null);
    try {
      const result = await reconcileProjectPullRequests(projectId, {
        ...RECONCILE_BODY,
        dryRun,
      });
      if (isStale()) {
        return;
      }
      setReconcileResult(result);
      setConfirming(false);
    } catch (error) {
      if (isStale()) {
        return;
      }
      setReconcileError(errorMessage(error, "Reconcile failed."));
    } finally {
      if (!isStale()) {
        reconcileInFlight = false;
        setRunning(false);
      }
    }
  };

  const writeTitle = () => (canWriteProjects() ? undefined : "Requires projects:write");
  const showEmptyDeliveries = () =>
    !deliveriesLoading() && deliveriesError() === null && deliveries()?.length === 0;
  const showLoadingDeliveries = () =>
    deliveriesLoading() && (deliveries()?.length ?? 0) === 0;

  return (
    <section
      class="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-4 sm:p-5"
      aria-labelledby={headingId}
      data-section="vcs-sync"
    >
      <div class="border-b border-border-subtle pb-3">
        <h2 id={headingId} class="m-0 text-base font-semibold text-text-primary">
          VCS sync
        </h2>
      </div>

      <div class="flex flex-col gap-2 text-xs leading-relaxed text-text-secondary">
        <p class="m-0">
          Dry run reads provider state and does not update projectz. Reconcile now can mark a
          linked work item done when the provider says the PR or MR is merged.
        </p>
        <p class="m-0">
          These buttons scan every open link immediately, up to 50 per run. The hourly job still
          waits until a link is an hour stale.
        </p>
        <p class="m-0">
          The delivery table lists accepted deliveries only. It does not list rejected signatures,
          duplicates, or webhooks that never arrived, and a row does not name a work item. Open the
          ticket from the reconcile result.
        </p>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        <Show
          when={confirming()}
          fallback={
            <>
              <Button
                type="button"
                size="sm"
                disabled={!canWriteProjects() || running()}
                title={writeTitle()}
                onClick={() => {
                  void runReconcile(true);
                }}
              >
                {running() ? "Running dry run…" : "Dry run"}
                <Show when={!canWriteProjects()}>
                  <span class="sr-only"> Requires projects:write</span>
                </Show>
              </Button>
              <Button
                type="button"
                size="sm"
                variant="primary"
                disabled={!canWriteProjects() || running()}
                title={writeTitle()}
                onClick={() => {
                  if (!canWriteProjects() || reconcileInFlight) {
                    return;
                  }
                  setConfirming(true);
                }}
              >
                Reconcile now
                <Show when={!canWriteProjects()}>
                  <span class="sr-only"> Requires projects:write</span>
                </Show>
              </Button>
            </>
          }
        >
          <Button
            type="button"
            size="sm"
            variant="primary"
            disabled={running()}
            onClick={() => {
              void runReconcile(false);
            }}
          >
            {running() ? "Reconciling…" : "Confirm reconcile"}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={running()}
            onClick={() => {
              if (reconcileInFlight) {
                return;
              }
              setConfirming(false);
            }}
          >
            Cancel
          </Button>
        </Show>
        <Button
          type="button"
          size="sm"
          disabled={deliveriesLoading()}
          onClick={() => loadDeliveries(props.projectId, "refresh")}
        >
          Refresh deliveries
        </Button>
      </div>

      <Show when={reconcileError()}>
        {(err) => (
          <div
            class={cx(
              "flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
              BANNER_TONE_CLASSES.error
            )}
            data-tone="error"
            role="alert"
          >
            <AlertCircle class="size-4 shrink-0" aria-hidden="true" />
            <span>{err()}</span>
          </div>
        )}
      </Show>

      <Show when={reconcileResult()}>
        {(result) => (
          <div class="flex flex-col gap-3">
            <p class="m-0 text-sm text-text-primary" role="status">
              {formatReconcileSummary(result())}
            </p>
            <Show when={result().items.length > 0}>
              <section
                class="responsive-table-wrap overflow-x-auto rounded-lg border border-border-subtle"
                tabindex={0}
                aria-labelledby={reconcileCaptionId}
              >
                <table data-responsive-table="true" class="w-full border-collapse text-left text-sm">
                  <caption
                    id={reconcileCaptionId}
                    class="border-b border-border-subtle bg-surface-muted/40 px-4 py-2.5 text-left text-xs font-semibold text-text-secondary"
                  >
                    Reconcile results ({result().items.length})
                  </caption>
                  <thead>
                    <tr class="border-b border-border-subtle bg-surface-muted/60 text-xs font-semibold text-text-secondary">
                      <th scope="col" class="px-3.5 py-2.5">
                        Provider
                      </th>
                      <th scope="col" class="px-3.5 py-2.5">
                        Pull request
                      </th>
                      <th scope="col" class="px-3.5 py-2.5">
                        Outcome
                      </th>
                      <th scope="col" class="px-3.5 py-2.5">
                        State
                      </th>
                      <th scope="col" class="px-3.5 py-2.5">
                        Detail
                      </th>
                      <th scope="col" class="px-3.5 py-2.5">
                        Work item
                      </th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-border-subtle">
                    <For each={result().items}>
                      {(item) => {
                        const detail = item.error ?? item.reason;
                        return (
                          <tr>
                            <th scope="row" class="px-3.5 py-2.5 font-normal whitespace-nowrap">
                              <span
                                class={cx(PILL_BASE, getProviderPillClass(item.provider))}
                                data-provider={item.provider}
                              >
                                {getProviderDisplayName(item.provider, props.providers)}
                              </span>
                            </th>
                            <td
                              data-label="Pull request"
                              class="px-3.5 py-2.5 font-mono text-xs text-text-primary"
                            >
                              {item.owner}/{item.repo}#{item.prNumber}
                            </td>
                            <td data-label="Outcome" class="px-3.5 py-2.5 text-xs text-text-primary">
                              {formatReconcileOutcome(item.outcome)}
                            </td>
                            <td data-label="State" class="px-3.5 py-2.5 text-xs text-text-secondary">
                              {item.prState ?? "—"}
                            </td>
                            <td
                              data-label="Detail"
                              class="px-3.5 py-2.5 font-mono text-xs break-all text-text-secondary"
                            >
                              {detail ?? "—"}
                            </td>
                            <td data-label="Work item" class="px-3.5 py-2.5 text-xs">
                              <Show
                                when={item.itemKey}
                                fallback={
                                  <span class="font-mono break-all text-text-secondary">
                                    {item.workItemId}
                                  </span>
                                }
                              >
                                {(itemKey) => (
                                  <a
                                    href={buildTicketPath(itemKey())}
                                    class="font-mono text-accent no-underline hover:underline"
                                  >
                                    {itemKey()}
                                  </a>
                                )}
                              </Show>
                            </td>
                          </tr>
                        );
                      }}
                    </For>
                  </tbody>
                </table>
              </section>
            </Show>
          </div>
        )}
      </Show>

      <Show when={deliveriesError()}>
        {(err) => (
          <div
            class={cx(
              "flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
              BANNER_TONE_CLASSES.error
            )}
            data-tone="error"
            role="alert"
          >
            <AlertCircle class="size-4 shrink-0" aria-hidden="true" />
            <span>{err()}</span>
          </div>
        )}
      </Show>

      <Show when={showLoadingDeliveries()}>
        <p class="m-0 text-xs text-text-muted">Loading deliveries…</p>
      </Show>

      <Show when={showEmptyDeliveries()}>
        <p class="m-0 text-xs text-text-muted">
          No accepted webhook deliveries in the last 30 days.
        </p>
      </Show>

      <Show when={(deliveries()?.length ?? 0) > 0}>
        <section
          class="responsive-table-wrap overflow-x-auto rounded-lg border border-border-subtle"
          tabindex={0}
          aria-labelledby={deliveriesCaptionId}
        >
          <table data-responsive-table="true" class="w-full border-collapse text-left text-sm">
            <caption
              id={deliveriesCaptionId}
              class="border-b border-border-subtle bg-surface-muted/40 px-4 py-2.5 text-left text-xs font-semibold text-text-secondary"
            >
              Accepted webhook deliveries ({deliveries()?.length ?? 0})
            </caption>
            <thead>
              <tr class="border-b border-border-subtle bg-surface-muted/60 text-xs font-semibold text-text-secondary">
                <th scope="col" class="px-3.5 py-2.5">
                  Provider
                </th>
                <th scope="col" class="px-3.5 py-2.5">
                  Event
                </th>
                <th scope="col" class="px-3.5 py-2.5">
                  Delivery
                </th>
                <th scope="col" class="px-3.5 py-2.5">
                  Received
                </th>
              </tr>
            </thead>
            <tbody class="divide-y divide-border-subtle">
              <For each={deliveries() ?? []}>
                {(row) => (
                  <tr>
                    <th scope="row" class="px-3.5 py-2.5 font-normal whitespace-nowrap">
                      <span
                        class={cx(PILL_BASE, getProviderPillClass(row.provider))}
                        data-provider={row.provider}
                      >
                        {getProviderDisplayName(row.provider, props.providers)}
                      </span>
                    </th>
                    <td data-label="Event" class="px-3.5 py-2.5 font-mono text-xs text-text-primary">
                      {row.eventType}
                    </td>
                    <td
                      data-label="Delivery"
                      class="px-3.5 py-2.5 font-mono text-xs break-all text-text-secondary"
                    >
                      {row.deliveryId}
                    </td>
                    <td data-label="Received" class="px-3.5 py-2.5 text-xs whitespace-nowrap">
                      <time datetime={row.receivedAt} title={row.receivedAt}>
                        {formatTimestamp(row.receivedAt)}
                      </time>
                    </td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </section>
      </Show>
    </section>
  );
}
