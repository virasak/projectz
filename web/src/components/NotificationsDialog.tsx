import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import {
  createPushSubscription,
  deletePushSubscription,
  fetchNotificationConfig,
  fetchPushSubscriptions,
  type NotificationCategory,
  type NotificationConfigResponse,
  type ProjectRecord,
  type PushSubscriptionView,
  sendTestPushNotification,
  updatePushSubscription,
} from "../api";
import { formatTimestamp } from "../lib/format";
import {
  detectDefaultDeviceLabel,
  detectNotificationEnvironment,
  getCurrentPushSubscription,
  type LocalNotificationPreferences,
  type NotificationEnvironment,
  readStoredPushSubscriptionId,
  subscribeBrowserPush,
  unsubscribeBrowserPush,
  writeStoredPushSubscriptionId,
} from "../lib/notifications";
import { BANNER_TONE_CLASSES, PILL_BASE, PILL_NEUTRAL } from "./StatusBadge";
import { Button } from "./ui/Button";
import { cx } from "./ui/classes";
import { Dialog, DialogClose } from "./ui/Dialog";
import { CheckboxRow } from "./ui/Field";
import {
  AlertCircle,
  AlertTriangle,
  Bell,
  BellOff,
  BellRing,
  CheckCircle2,
  Info,
  Trash2,
} from "./ui/icons";
import { SegmentedControl } from "./ui/SegmentedControl";

export interface NotificationsDialogProps {
  open: boolean;
  onClose: () => void;
  selectedProject: ProjectRecord | null;
  localPrefs: LocalNotificationPreferences;
  onLocalPrefsChange: (next: LocalNotificationPreferences) => void;
  onStatusChanged?: (enabled: boolean) => void;
}

type PushScope = "all" | "project" | "other";

interface FeedbackBanner {
  tone: "info" | "success" | "warning" | "error";
  text: string;
}

const CATEGORY_ITEMS: ReadonlyArray<{
  key: NotificationCategory;
  label: string;
  description: string;
}> = [
  {
    key: "attention",
    label: "Needs attention",
    description: "Approvals, quarantines, and required review blocks.",
  },
  {
    key: "state_change",
    label: "State changes",
    description: "Ready, in review, changes requested, done, blocked, awaiting external, canceled, and PR events.",
  },
  {
    key: "worker",
    label: "Worker alerts",
    description: "Daemon disconnects, dispatch pause/resume, and worker errors.",
  },
];

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

export function NotificationsDialog(props: NotificationsDialogProps) {
  const [env, setEnv] = createSignal<NotificationEnvironment>(detectNotificationEnvironment());
  const [config, setConfig] = createSignal<NotificationConfigResponse | null>(null);
  const [subscriptions, setSubscriptions] = createSignal<PushSubscriptionView[]>([]);
  const [hasBrowserSub, setHasBrowserSub] = createSignal(false);
  const [currentSubscriptionId, setCurrentSubscriptionId] = createSignal<string | null>(
    readStoredPushSubscriptionId()
  );
  const [scope, setScope] = createSignal<PushScope>("all");
  const [loading, setLoading] = createSignal(false);
  const [loadError, setLoadError] = createSignal<string | null>(null);
  const [busyAction, setBusyAction] = createSignal<string | null>(null);
  const [feedback, setFeedback] = createSignal<FeedbackBanner | null>(null);

  let loadSeq = 0;

  const notifyStatus = (subs: readonly PushSubscriptionView[], browserSubscribed: boolean) => {
    const anyEnabled = subs.some((sub) => sub.enabled);
    props.onStatusChanged?.(browserSubscribed || anyEnabled);
  };

  const refreshState = async () => {
    loadSeq += 1;
    const seq = loadSeq;
    setLoading(true);
    setLoadError(null);
    setEnv(detectNotificationEnvironment());

    const [configRes, subsRes, browserSubRes] = await Promise.allSettled([
      fetchNotificationConfig(),
      fetchPushSubscriptions(),
      getCurrentPushSubscription(),
    ]);

    if (seq !== loadSeq) {
      return;
    }

    const errors: string[] = [];
    if (configRes.status === "fulfilled") {
      setConfig(configRes.value);
    } else {
      setConfig(null);
      errors.push(getErrorMessage(configRes.reason, "Failed to load notification configuration."));
    }

    const browserSubKnown = browserSubRes.status === "fulfilled";
    const browserSubscribed = browserSubKnown && browserSubRes.value !== null;
    if (browserSubKnown) {
      setHasBrowserSub(browserSubscribed);
      if (!browserSubscribed) {
        setCurrentSubscriptionId(null);
        writeStoredPushSubscriptionId(null);
      }
    }

    const nextSubs = subsRes.status === "fulfilled" ? subsRes.value : [];
    if (subsRes.status === "fulfilled") {
      setSubscriptions(nextSubs);
      const candidateId = currentSubscriptionId() ?? readStoredPushSubscriptionId();
      if (browserSubscribed || !browserSubKnown) {
        const matchedSub = candidateId
          ? (nextSubs.find((sub) => sub.id === candidateId) ?? null)
          : null;
        if (matchedSub) {
          setCurrentSubscriptionId(matchedSub.id);
          writeStoredPushSubscriptionId(matchedSub.id);
          if (matchedSub.projectId === null) {
            setScope("all");
          } else if (matchedSub.projectId === props.selectedProject?.id) {
            setScope("project");
          } else {
            setScope("other");
          }
        } else if (candidateId) {
          setCurrentSubscriptionId(null);
          writeStoredPushSubscriptionId(null);
        }
      }
    } else {
      errors.push(getErrorMessage(subsRes.reason, "Failed to load push subscriptions."));
    }

    notifyStatus(nextSubs, browserSubKnown ? browserSubscribed : hasBrowserSub());

    if (errors.length > 0) {
      setLoadError(errors.join(" "));
    }
    setLoading(false);
  };

  createEffect(
    () => props.open,
    (isOpen) => {
      if (isOpen) {
        setFeedback(null);
        void refreshState();
      }
    }
  );

  const currentSubscription = createMemo<PushSubscriptionView | null>(() => {
    const trackedId = currentSubscriptionId();
    if (!trackedId) {
      return null;
    }
    return subscriptions().find((sub) => sub.id === trackedId) ?? null;
  });

  const scopeOptions = createMemo(() => {
    const proj = props.selectedProject;
    const activeSub = currentSubscription();
    const otherProjectId =
      activeSub?.projectId && activeSub.projectId !== proj?.id ? activeSub.projectId : null;
    const options: Array<{ value: PushScope; label: string }> = [
      { value: "all", label: "All projects" },
    ];
    if (proj) {
      options.push({ value: "project", label: `Current project (${proj.key})` });
    }
    if (otherProjectId) {
      options.push({ value: "other", label: `Project ${otherProjectId}` });
    }
    return options;
  });

  const canManageBrowserPush = createMemo(() => {
    const cfg = config();
    const currentEnv = env();
    return Boolean(
      cfg?.webPushConfigured && currentEnv.supported && currentEnv.permission !== "denied"
    );
  });

  const formatScopeLabel = (projectId: string | null): string => {
    if (!projectId) {
      return "All projects";
    }
    const proj = props.selectedProject;
    if (proj && proj.id === projectId) {
      return proj.key;
    }
    return `Project ${projectId}`;
  };

  const handleForegroundToggle = (checked: boolean) => {
    props.onLocalPrefsChange({
      foregroundToasts: checked,
      categories: { ...props.localPrefs.categories },
    });
  };

  const handleCategoryToggle = async (category: NotificationCategory, checked: boolean) => {
    const nextCategories = {
      ...props.localPrefs.categories,
      [category]: checked,
    };
    props.onLocalPrefsChange({
      foregroundToasts: props.localPrefs.foregroundToasts,
      categories: nextCategories,
    });

    const activeSub = currentSubscription();
    if (!activeSub) {
      if (hasBrowserSub()) {
        setFeedback({
          tone: "info",
          text: "Saved locally for foreground toasts. Re-enable push on this device to sync background alert categories.",
        });
      }
      return;
    }
    setFeedback(null);
    try {
      const updated = await updatePushSubscription(activeSub.id, { categories: nextCategories });
      setSubscriptions((prev) => {
        const next = prev.map((sub) => (sub.id === updated.id ? updated : sub));
        notifyStatus(next, hasBrowserSub());
        return next;
      });
    } catch (error) {
      setFeedback({
        tone: "error",
        text: getErrorMessage(error, "Saved locally, but failed to sync category preferences."),
      });
    }
  };

  const handleScopeChange = async (nextScope: PushScope) => {
    if (nextScope === "other") {
      return;
    }
    setScope(nextScope);
    const activeSub = currentSubscription();
    if (!activeSub) {
      if (hasBrowserSub()) {
        setFeedback({
          tone: "info",
          text: "Scope saved for your next subscription. Re-enable push on this device to update the active server subscription.",
        });
      }
      return;
    }
    const projectId = nextScope === "project" ? (props.selectedProject?.id ?? null) : null;
    setBusyAction("scope");
    setFeedback(null);
    try {
      const updated = await updatePushSubscription(activeSub.id, { projectId });
      setSubscriptions((prev) => {
        const next = prev.map((sub) => (sub.id === updated.id ? updated : sub));
        notifyStatus(next, hasBrowserSub());
        return next;
      });
      setFeedback({
        tone: "success",
        text: `Updated push scope to ${formatScopeLabel(updated.projectId)}.`,
      });
    } catch (error) {
      setFeedback({
        tone: "error",
        text: getErrorMessage(error, "Failed to update push scope."),
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleEnablePush = async () => {
    const cfg = config();
    if (!cfg?.vapidPublicKey) {
      return;
    }
    setBusyAction("enable");
    setFeedback(null);
    try {
      let permission = env().permission;
      if (permission === "default") {
        permission = await window.Notification.requestPermission();
        setEnv(detectNotificationEnvironment());
      }
      if (permission !== "granted") {
        setFeedback({
          tone: "warning",
          text: "Notification permission was not granted. Enable it in browser settings to receive background alerts.",
        });
        return;
      }

      const browserSub = await subscribeBrowserPush(cfg.vapidPublicKey);
      const projectId = scope() === "project" ? (props.selectedProject?.id ?? null) : null;
      const created = await createPushSubscription({
        ...browserSub,
        projectId,
        deviceLabel: detectDefaultDeviceLabel(),
        categories: { ...props.localPrefs.categories },
      });

      setCurrentSubscriptionId(created.id);
      writeStoredPushSubscriptionId(created.id);
      setScope(
        created.projectId === null
          ? "all"
          : created.projectId === props.selectedProject?.id
            ? "project"
            : "other"
      );
      setHasBrowserSub(true);
      setSubscriptions((prev) => {
        const next = [created, ...prev.filter((sub) => sub.id !== created.id)];
        notifyStatus(next, true);
        return next;
      });
      setFeedback({
        tone: "success",
        text: `Push notifications enabled for ${created.deviceLabel}.`,
      });
    } catch (error) {
      setFeedback({
        tone: "error",
        text: getErrorMessage(error, "Failed to enable push notifications."),
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleDisableThisDevice = async () => {
    setBusyAction("disable");
    setFeedback(null);
    try {
      await unsubscribeBrowserPush();
      const activeSub = currentSubscription();
      if (activeSub) {
        await deletePushSubscription(activeSub.id);
        setCurrentSubscriptionId(null);
        writeStoredPushSubscriptionId(null);
        setSubscriptions((prev) => {
          const next = prev.filter((sub) => sub.id !== activeSub.id);
          notifyStatus(next, false);
          return next;
        });
        setFeedback({
          tone: "success",
          text: "Push notifications disabled on this device.",
        });
      } else {
        setCurrentSubscriptionId(null);
        writeStoredPushSubscriptionId(null);
        notifyStatus(subscriptions(), false);
        setFeedback({
          tone: "info",
          text: "Browser push subscription removed on this device. Remove any older device entry below if no longer needed.",
        });
      }
      setHasBrowserSub(false);
    } catch (error) {
      setFeedback({
        tone: "error",
        text: getErrorMessage(error, "Failed to disable push notifications."),
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleSendTest = async () => {
    setBusyAction("test");
    setFeedback(null);
    try {
      const activeSub = currentSubscription();
      const res = await sendTestPushNotification(
        activeSub ? { subscriptionId: activeSub.id } : undefined
      );
      const summary = `Test notification result: ${res.sent} sent, ${res.failed} failed, ${res.removed} removed.`;
      setFeedback({
        tone: res.failed > 0 ? "warning" : "success",
        text: summary,
      });
      if (res.removed > 0) {
        await refreshState();
      }
    } catch (error) {
      setFeedback({
        tone: "error",
        text: getErrorMessage(error, "Failed to send test notification."),
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleSubscriptionEnabled = async (sub: PushSubscriptionView) => {
    setBusyAction(`toggle:${sub.id}`);
    setFeedback(null);
    try {
      const updated = await updatePushSubscription(sub.id, { enabled: !sub.enabled });
      setSubscriptions((prev) => {
        const next = prev.map((item) => (item.id === updated.id ? updated : item));
        notifyStatus(next, hasBrowserSub());
        return next;
      });
    } catch (error) {
      setFeedback({
        tone: "error",
        text: getErrorMessage(error, "Failed to update device notification state."),
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteSubscription = async (sub: PushSubscriptionView) => {
    setBusyAction(`delete:${sub.id}`);
    setFeedback(null);
    try {
      await deletePushSubscription(sub.id);
      if (currentSubscriptionId() === sub.id) {
        setCurrentSubscriptionId(null);
        writeStoredPushSubscriptionId(null);
      }
      setSubscriptions((prev) => {
        const next = prev.filter((item) => item.id !== sub.id);
        notifyStatus(next, hasBrowserSub());
        return next;
      });
      setFeedback({
        tone: "success",
        text: `Removed ${sub.deviceLabel}.`,
      });
    } catch (error) {
      setFeedback({
        tone: "error",
        text: getErrorMessage(error, "Failed to remove push subscription."),
      });
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <Dialog
      open={props.open}
      onOpenChange={(open) => {
        if (!open) {
          props.onClose();
        }
      }}
      title={
        <span class="inline-flex items-center gap-2">
          <Bell class="size-4.5 text-accent" aria-hidden="true" />
          Notifications
        </span>
      }
      description="Control foreground in-app toasts, alert categories, and Web Push devices."
      class="w-[min(640px,calc(100vw-2rem))]"
      footer={
        <DialogClose size="sm" variant="default">
          Done
        </DialogClose>
      }
    >
      <Show when={loading()}>
        <div
          role="status"
          aria-live="polite"
          class={cx(
            "flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-xs font-medium",
            BANNER_TONE_CLASSES.info
          )}
        >
          <Info class="size-4 shrink-0" aria-hidden="true" />
          <span>Loading notification settings…</span>
        </div>
      </Show>

      <Show when={loadError()}>
        {(err) => (
          <div
            role="alert"
            class={cx(
              "flex items-start gap-2 rounded-lg border px-3.5 py-2.5 text-xs font-medium",
              BANNER_TONE_CLASSES.error
            )}
          >
            <AlertCircle class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span>{err()}</span>
          </div>
        )}
      </Show>

      <Show when={feedback()}>
        {(item) => (
          <div
            role={item().tone === "error" ? "alert" : "status"}
            aria-live={item().tone === "error" ? "assertive" : "polite"}
            class={cx(
              "flex items-start gap-2 rounded-lg border px-3.5 py-2.5 text-xs font-medium",
              BANNER_TONE_CLASSES[item().tone]
            )}
          >
            <Show
              when={item().tone === "error"}
              fallback={
                <Show
                  when={item().tone === "warning"}
                  fallback={
                    <Show
                      when={item().tone === "success"}
                      fallback={<Info class="mt-0.5 size-4 shrink-0" aria-hidden="true" />}
                    >
                      <CheckCircle2 class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                    </Show>
                  }
                >
                  <AlertTriangle class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                </Show>
              }
            >
              <AlertCircle class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            </Show>
            <span>{item().text}</span>
          </div>
        )}
      </Show>

      <Show when={env().needsIosHomeScreenInstall}>
        <div
          role="status"
          class={cx(
            "flex items-start gap-2.5 rounded-lg border px-3.5 py-3 text-xs leading-relaxed",
            BANNER_TONE_CLASSES.warning
          )}
        >
          <AlertTriangle class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <div>
            <p class="m-0 font-semibold">Install to Home Screen for iOS Push</p>
            <p class="mt-1 mb-0">
              On iOS, tap <strong>Share → Add to Home Screen</strong> and open the installed app to
              enable background push notifications.
            </p>
          </div>
        </div>
      </Show>

      <Show when={!env().needsIosHomeScreenInstall && !env().supported}>
        <div
          role="status"
          class="flex items-start gap-2.5 rounded-lg border border-border-subtle bg-surface-muted px-3.5 py-3 text-xs leading-relaxed text-text-secondary"
        >
          <BellOff class="mt-0.5 size-4 shrink-0 text-text-muted" aria-hidden="true" />
          <span>
            This browser does not support Web Push notifications. Foreground in-app toast alerts
            remain available while this tab is open.
          </span>
        </div>
      </Show>

      <Show when={env().supported && env().permission === "denied"}>
        <div
          role="status"
          class={cx(
            "flex items-start gap-2.5 rounded-lg border px-3.5 py-3 text-xs leading-relaxed",
            BANNER_TONE_CLASSES.warning
          )}
        >
          <AlertTriangle class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <div>
            <p class="m-0 font-semibold">Browser notifications are blocked</p>
            <p class="mt-1 mb-0">
              Allow notifications for this site in your browser settings, then reopen this dialog to
              enable background push alerts.
            </p>
          </div>
        </div>
      </Show>

      <Show when={config() && !config()?.webPushConfigured}>
        <div
          role="status"
          class={cx(
            "flex items-start gap-2.5 rounded-lg border px-3.5 py-3 text-xs leading-relaxed",
            BANNER_TONE_CLASSES.info
          )}
        >
          <Info class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <span>
            Background Web Push is not yet configured on this server (missing{" "}
            <code class="font-mono text-[11px]">VAPID_PUBLIC_KEY</code> /{" "}
            <code class="font-mono text-[11px]">VAPID_PRIVATE_KEY</code> secrets). Foreground
            in-app toasts still work immediately.
          </span>
        </div>
      </Show>

      <section class="flex flex-col gap-2.5 rounded-lg border border-border-subtle bg-surface-muted/30 p-3.5">
        <h2 class="m-0 text-xs font-semibold uppercase tracking-wide text-text-secondary">
          In-app foreground alerts
        </h2>
        <CheckboxRow
          checked={props.localPrefs.foregroundToasts}
          onCheckedChange={handleForegroundToggle}
        >
          <span class="font-medium text-text-primary">Show in-app toast alerts</span>
          <span class="block text-xs text-text-muted">
            Display live toast notifications in this tab and deduplicate against service worker push
            events.
          </span>
        </CheckboxRow>
      </section>

      <section class="flex flex-col gap-3 rounded-lg border border-border-subtle bg-surface-muted/30 p-3.5">
        <h2 class="m-0 text-xs font-semibold uppercase tracking-wide text-text-secondary">
          Notification categories
        </h2>
        <div class="flex flex-col gap-2.5">
          <For each={CATEGORY_ITEMS}>
            {(item) => (
              <CheckboxRow
                checked={props.localPrefs.categories[item.key]}
                onCheckedChange={(checked) => {
                  void handleCategoryToggle(item.key, checked);
                }}
              >
                <span class="font-medium text-text-primary">{item.label}</span>
                <span class="block text-xs text-text-muted">{item.description}</span>
              </CheckboxRow>
            )}
          </For>
        </div>
      </section>

      <Show when={canManageBrowserPush()}>
        <section class="flex flex-col gap-3 rounded-lg border border-border-subtle bg-surface-muted/30 p-3.5">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h2 class="m-0 text-xs font-semibold uppercase tracking-wide text-text-secondary">
              This device
            </h2>
            <span
              class={cx(
                PILL_BASE,
                hasBrowserSub()
                  ? "bg-status-done-bg text-status-done-fg"
                  : "bg-status-muted-bg text-status-muted-fg"
              )}
            >
              {hasBrowserSub() ? "Subscribed" : "Not subscribed"}
            </span>
          </div>

          <Show when={props.selectedProject || scope() === "other"}>
            <div class="flex flex-col gap-1.5">
              <span class="text-xs font-medium text-text-secondary">Project scope</span>
              <SegmentedControl<PushScope>
                ariaLabel="Push notification project scope"
                value={scope()}
                onValueChange={(next) => {
                  void handleScopeChange(next);
                }}
                options={scopeOptions()}
                disabled={busyAction() !== null}
                fullWidth
              />
            </div>
          </Show>

          <div class="flex flex-wrap items-center gap-2">
            <Show
              when={hasBrowserSub()}
              fallback={
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  disabled={busyAction() !== null}
                  onClick={() => {
                    void handleEnablePush();
                  }}
                >
                  <BellRing class="size-3.5 shrink-0" aria-hidden="true" />
                  <span>
                    {busyAction() === "enable" ? "Enabling…" : "Enable Push Notifications"}
                  </span>
                </Button>
              }
            >
              <Button
                type="button"
                variant="danger"
                size="sm"
                disabled={busyAction() !== null}
                onClick={() => {
                  void handleDisableThisDevice();
                }}
              >
                <BellOff class="size-3.5 shrink-0" aria-hidden="true" />
                <span>
                  {busyAction() === "disable" ? "Disabling…" : "Disable on This Device"}
                </span>
              </Button>
            </Show>
          </div>
        </section>
      </Show>

      <section class="flex flex-col gap-2.5">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex items-center gap-2">
            <h2 class="m-0 text-xs font-semibold uppercase tracking-wide text-text-secondary">
              Active devices
            </h2>
            <span class="text-xs tabular-nums text-text-muted">
              {subscriptions().length} registered
            </span>
          </div>
          <Show when={config()?.webPushConfigured}>
            <Button
              type="button"
              variant="default"
              size="sm"
              disabled={busyAction() !== null || subscriptions().length === 0}
              onClick={() => {
                void handleSendTest();
              }}
            >
              <Bell class="size-3.5 shrink-0" aria-hidden="true" />
              <span>{busyAction() === "test" ? "Sending…" : "Send Test Notification"}</span>
            </Button>
          </Show>
        </div>

        <Show
          when={subscriptions().length > 0}
          fallback={
            <p class="m-0 rounded-lg border border-dashed border-border-subtle px-3.5 py-4 text-center text-xs text-text-muted">
              No push notification devices registered yet.
            </p>
          }
        >
          <ul class="m-0 flex list-none flex-col gap-2 p-0">
            <For each={subscriptions()}>
              {(sub) => (
                <li class="flex flex-col gap-2 rounded-lg border border-border-subtle bg-surface p-3">
                  <div class="flex flex-wrap items-start justify-between gap-2">
                    <div class="min-w-0 flex-1">
                      <div class="flex flex-wrap items-center gap-1.5">
                        <span class="truncate text-sm font-medium text-text-primary">
                          {sub.deviceLabel}
                        </span>
                        <Show when={sub.id === currentSubscriptionId()}>
                          <span class={cx(PILL_BASE, "bg-accent-soft text-accent")}>
                            This device
                          </span>
                        </Show>
                        <span class={PILL_NEUTRAL}>{formatScopeLabel(sub.projectId)}</span>
                        <span
                          class={cx(
                            PILL_BASE,
                            sub.enabled
                              ? "bg-status-done-bg text-status-done-fg"
                              : "bg-status-muted-bg text-status-muted-fg"
                          )}
                        >
                          {sub.enabled ? "Enabled" : "Paused"}
                        </span>
                      </div>
                      <div class="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-text-muted">
                        <span class="font-mono text-[11px]">{sub.endpointHost}</span>
                        <span>Added {formatTimestamp(sub.createdAt)}</span>
                        <Show when={sub.lastSentAt}>
                          {(sentAt) => <span>Last sent {formatTimestamp(sentAt())}</span>}
                        </Show>
                      </div>
                      <Show when={sub.lastError || sub.failureCount > 0}>
                        <p class="mt-1 mb-0 text-xs text-status-quarantine-fg">
                          Failures: {sub.failureCount}
                          {sub.lastError ? ` — ${sub.lastError}` : ""}
                        </p>
                      </Show>
                    </div>

                    <div class="flex shrink-0 items-center gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        variant="default"
                        disabled={busyAction() !== null}
                        aria-label={
                          sub.enabled ? `Pause ${sub.deviceLabel}` : `Enable ${sub.deviceLabel}`
                        }
                        onClick={() => {
                          void handleToggleSubscriptionEnabled(sub);
                        }}
                      >
                        {sub.enabled ? "Pause" : "Enable"}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="danger"
                        disabled={busyAction() !== null}
                        aria-label={`Remove ${sub.deviceLabel}`}
                        onClick={() => {
                          void handleDeleteSubscription(sub);
                        }}
                      >
                        <Trash2 class="size-3.5 shrink-0" aria-hidden="true" />
                        <span>Remove</span>
                      </Button>
                    </div>
                  </div>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </section>
    </Dialog>
  );
}
