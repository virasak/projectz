import {
  createEffect,
  createMemo,
  createStore,
  createUniqueId,
  For,
  onCleanup,
  Show,
  untrack,
} from "solid-js";
import {
  ACTOR_ROLE_METADATA,
  type ActorRecord,
  type ActorRole,
  type AuthenticatedActor,
  type DeviceEnrollmentSummary,
  fetchActors,
  fetchDeviceEnrollments,
  formatUserCode,
  hasScope,
  revokeActorToken,
  rotateActorToken,
  updateActorRecord,
} from "../api";
import { formatTimestamp } from "../lib/format";
import { ActorTokenDialog } from "../components/ActorTokenDialog";
import {
  BANNER_TONE_CLASSES,
  PILL_BASE,
  PILL_NEUTRAL,
  ROLE_PILL_CLASSES,
  STATUS_PILL_CLASSES,
} from "../components/StatusBadge";
import { type RevealedActorToken, TokenRevealDialog } from "../components/TokenRevealDialog";
import { Button } from "../components/ui/Button";
import { cx } from "../components/ui/classes";
import { TextInput } from "../components/ui/Field";
import {
  AlertCircle,
  ArrowLeft,
  Fingerprint,
  Info,
  Laptop,
  Plus,
  RefreshCw,
} from "../components/ui/icons";
import { Select, type SelectOption } from "../components/ui/Select";
import { buildDevicePath, isPlainLeftClick } from "../router";

export interface AdminTokensViewProps {
  currentActor: AuthenticatedActor | null;
  projectKey?: string | null;
  refreshNonce?: number;
  backHref?: string;
  backLabel?: string;
  onNavigateWorkspace?: () => void;
  onNavigateDevice?: (code: string | null) => void;
  initialActors?: readonly ActorRecord[];
  onMutated?: (message: string) => Promise<void> | void;
}

type StatusFilter = "all" | "active" | "inactive" | "no_token";

type DialogState =
  { mode: "create"; initialRole: ActorRole } | { mode: "edit"; actor: ActorRecord } | null;

type ConfirmActorAction = { kind: "rotate" | "revoke"; actorId: string } | null;

interface AdminTokensDataState {
  actors: ActorRecord[];
  pendingEnrollments: DeviceEnrollmentSummary[];
  loading: boolean;
  loadError: string | null;
  actionError: string | null;
  busyActorId: string | null;
}

interface AdminTokensFilterState {
  role: ActorRole | "all";
  status: StatusFilter;
  query: string;
}

interface AdminTokensUiState {
  dialog: DialogState;
  revealedToken: RevealedActorToken | null;
  confirmAction: ConfirmActorAction;
}

type PendingFocusTarget = {
  actorId: string;
  action: "rotate" | "confirm_rotate" | "revoke" | "confirm_revoke";
};

const STATUS_FILTER_OPTIONS: readonly SelectOption[] = [
  { value: "all", label: "All Statuses" },
  { value: "active", label: "Active" },
  { value: "inactive", label: "Inactive" },
  { value: "no_token", label: "No Token" },
];

function isStatusFilter(value: string): value is StatusFilter {
  return value === "all" || value === "active" || value === "inactive" || value === "no_token";
}

function getRoleShortLabel(role: ActorRole): string {
  return ACTOR_ROLE_METADATA.find((item) => item.role === role)?.shortLabel ?? role;
}

function formatShortFingerprint(fingerprint: string): string {
  if (fingerprint.startsWith("SHA256:") && fingerprint.length > 17) {
    return `${fingerprint.slice(0, 15)}…`;
  }
  return fingerprint.length > 18 ? `${fingerprint.slice(0, 15)}…` : fingerprint;
}

function upsertActorInList(list: readonly ActorRecord[], updated: ActorRecord): ActorRecord[] {
  const exists = list.some((item) => item.id === updated.id);
  if (!exists) {
    return [updated, ...list];
  }
  return list.map((item) => (item.id === updated.id ? updated : item));
}

/** Control-plane admin view for managing role-scoped actors and bearer tokens. */
export function AdminTokensView(props: AdminTokensViewProps) {
  const headingId = createUniqueId();
  const rolesHeadingId = createUniqueId();
  const tableCaptionId = createUniqueId();
  const searchInputId = createUniqueId();

  const canReadActors = () =>
    props.currentActor !== null && hasScope(props.currentActor, "actors:read");
  const canWriteActors = () =>
    props.currentActor !== null && hasScope(props.currentActor, "actors:write");

  const initialActors = untrack(() => props.initialActors);
  const initialActorsProvided = initialActors !== undefined;
  const [data, setData] = createStore<AdminTokensDataState>({
    actors: initialActors ? [...initialActors] : [],
    pendingEnrollments: [],
    loading: !initialActorsProvided && untrack(canReadActors),
    loadError: null,
    actionError: null,
    busyActorId: null,
  });
  const [filters, setFilters] = createStore<AdminTokensFilterState>({
    role: "all",
    status: "all",
    query: "",
  });
  const [ui, setUi] = createStore<AdminTokensUiState>({
    dialog: null,
    revealedToken: null,
    confirmAction: null,
  });

  const rotateButtonRefs = new Map<string, HTMLButtonElement>();
  const confirmRotateButtonRefs = new Map<string, HTMLButtonElement>();
  const revokeButtonRefs = new Map<string, HTMLButtonElement>();
  const confirmRevokeButtonRefs = new Map<string, HTMLButtonElement>();
  let pendingFocus: PendingFocusTarget | null = null;

  let disposed = false;
  let actorsController: AbortController | null = null;
  let actorsSeq = 0;
  let pendingEnrollmentsController: AbortController | null = null;
  let pendingEnrollmentsSeq = 0;

  const invalidateActorsLoad = () => {
    actorsSeq += 1;
    actorsController?.abort();
    actorsController = null;
  };

  const invalidatePendingEnrollmentsLoad = () => {
    pendingEnrollmentsSeq += 1;
    pendingEnrollmentsController?.abort();
    pendingEnrollmentsController = null;
  };

  const clearActorReadLoads = () => {
    invalidateActorsLoad();
    invalidatePendingEnrollmentsLoad();
    setData((draft) => {
      draft.loading = false;
    });
  };

  onCleanup(() => {
    disposed = true;
    actorsController?.abort();
    pendingEnrollmentsController?.abort();
  });

  const loadPendingEnrollments = async () => {
    if (!untrack(canReadActors)) {
      clearActorReadLoads();
      return;
    }
    pendingEnrollmentsController?.abort();
    const controller = new AbortController();
    pendingEnrollmentsController = controller;
    const seq = ++pendingEnrollmentsSeq;
    const isStale = () => disposed || seq !== pendingEnrollmentsSeq || controller.signal.aborted;
    try {
      if (isStale()) {
        return;
      }
      const list = await fetchDeviceEnrollments("pending", { signal: controller.signal });
      if (isStale()) {
        return;
      }
      if (Array.isArray(list)) {
        setData((draft) => {
          draft.pendingEnrollments = list;
        });
      }
    } catch {
      if (isStale()) {
        return;
      }
      // Fail-soft so unmocked/unavailable device-auth endpoints never block actor management
    }
  };

  const loadActors = async () => {
    if (!untrack(canReadActors)) {
      clearActorReadLoads();
      return;
    }
    actorsController?.abort();
    const controller = new AbortController();
    actorsController = controller;
    const seq = ++actorsSeq;
    const isStale = () => disposed || seq !== actorsSeq || controller.signal.aborted;
    setData((draft) => {
      draft.loading = true;
      draft.loadError = null;
    });
    try {
      if (isStale()) {
        return;
      }
      const list = await fetchActors(undefined, { signal: controller.signal });
      if (isStale()) {
        return;
      }
      setData((draft) => {
        draft.actors = list;
      });
    } catch (err: unknown) {
      if (isStale()) {
        return;
      }
      const msg = err instanceof Error ? err.message : "Failed to load role actors";
      setData((draft) => {
        draft.loadError = msg;
      });
    } finally {
      if (!isStale()) {
        setData((draft) => {
          draft.loading = false;
        });
      }
    }
  };

  const refreshAll = () => {
    void loadActors();
    void loadPendingEnrollments();
  };

  const actorLoadKey = createMemo(
    () => `${canReadActors() ? "1" : "0"}:${props.refreshNonce ?? 0}`
  );

  createEffect(actorLoadKey, () => {
    const canRead = untrack(canReadActors);
    const nonce = untrack(() => props.refreshNonce ?? 0);
    if (!canRead) {
      clearActorReadLoads();
      return;
    }
    if (initialActorsProvided && nonce === 0) {
      return;
    }
    refreshAll();
  });

  const confirmFocusKey = createMemo(() =>
    ui.confirmAction ? `${ui.confirmAction.kind}\0${ui.confirmAction.actorId}` : ""
  );

  createEffect(confirmFocusKey, () => {
    const currentKind = untrack(() => ui.confirmAction?.kind ?? null);
    const currentActorId = untrack(() => ui.confirmAction?.actorId ?? null);
    if (!pendingFocus) {
      return;
    }
    if (
      pendingFocus.action === "confirm_rotate" &&
      currentKind === "rotate" &&
      currentActorId === pendingFocus.actorId
    ) {
      confirmRotateButtonRefs.get(pendingFocus.actorId)?.focus();
      pendingFocus = null;
      return;
    }
    if (pendingFocus.action === "rotate" && currentKind !== "rotate") {
      rotateButtonRefs.get(pendingFocus.actorId)?.focus();
      pendingFocus = null;
      return;
    }
    if (
      pendingFocus.action === "confirm_revoke" &&
      currentKind === "revoke" &&
      currentActorId === pendingFocus.actorId
    ) {
      confirmRevokeButtonRefs.get(pendingFocus.actorId)?.focus();
      pendingFocus = null;
      return;
    }
    if (pendingFocus.action === "revoke" && currentKind !== "revoke") {
      revokeButtonRefs.get(pendingFocus.actorId)?.focus();
      pendingFocus = null;
    }
  });

  const roleCounts = createMemo(() => {
    const map = new Map<ActorRole, { total: number; active: number; withToken: number }>();
    for (const meta of ACTOR_ROLE_METADATA) {
      map.set(meta.role, { total: 0, active: 0, withToken: 0 });
    }
    for (const item of data.actors) {
      const stats = map.get(item.role);
      if (stats) {
        stats.total += 1;
        if (item.isActive) {
          stats.active += 1;
        }
        if (item.hasToken) {
          stats.withToken += 1;
        }
      }
    }
    return map;
  });

  const filteredActors = createMemo(() => {
    const needle = filters.query.trim().toLowerCase();
    const curRole = filters.role;
    const curStatus = filters.status;
    return data.actors.filter((item) => {
      if (curRole !== "all" && item.role !== curRole) {
        return false;
      }
      if (curStatus === "active" && !item.isActive) {
        return false;
      }
      if (curStatus === "inactive" && item.isActive) {
        return false;
      }
      if (curStatus === "no_token" && item.hasToken) {
        return false;
      }
      if (needle.length > 0) {
        const haystacks = [
          item.id.toLowerCase(),
          item.displayName.toLowerCase(),
          item.role.toLowerCase(),
          item.tokenPrefix?.toLowerCase() ?? "",
          ...item.scopes.map((s) => s.toLowerCase()),
        ];
        if (!haystacks.some((text) => text.includes(needle))) {
          return false;
        }
      }
      return true;
    });
  });

  const handleCreated = async (result: { actor: ActorRecord; token: string }) => {
    setData((draft) => {
      draft.actors = upsertActorInList(draft.actors, result.actor);
      draft.actionError = null;
    });
    setUi((draft) => {
      draft.revealedToken = {
        actor: result.actor,
        token: result.token,
        mode: "created",
      };
    });
    await props.onMutated?.(
      `Created ${getRoleShortLabel(result.actor.role)} token for ${result.actor.id}`
    );
  };

  const handleUpdated = async (updated: ActorRecord) => {
    setData((draft) => {
      draft.actors = upsertActorInList(draft.actors, updated);
      draft.actionError = null;
    });
    await props.onMutated?.(`Updated actor ${updated.id}`);
  };

  const handleConfirmRotate = async (target: ActorRecord) => {
    setData((draft) => {
      draft.busyActorId = target.id;
      draft.actionError = null;
    });
    try {
      const rotated = await rotateActorToken(target.id);
      setData((draft) => {
        draft.actors = upsertActorInList(draft.actors, rotated.actor);
      });
      setUi((draft) => {
        draft.confirmAction = null;
        draft.revealedToken = {
          actor: rotated.actor,
          token: rotated.token,
          mode: "rotated",
        };
      });
      await props.onMutated?.(`Rotated bearer token for ${target.id}`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to rotate token";
      setData((draft) => {
        draft.actionError = msg;
      });
    } finally {
      setData((draft) => {
        draft.busyActorId = null;
      });
    }
  };

  const handleConfirmRevoke = async (target: ActorRecord) => {
    setData((draft) => {
      draft.busyActorId = target.id;
      draft.actionError = null;
    });
    try {
      const updated = await revokeActorToken(target.id);
      setData((draft) => {
        draft.actors = upsertActorInList(draft.actors, updated);
      });
      setUi((draft) => {
        draft.confirmAction = null;
      });
      await props.onMutated?.(`Revoked bearer token for ${target.id}`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to revoke token";
      setData((draft) => {
        draft.actionError = msg;
      });
    } finally {
      setData((draft) => {
        draft.busyActorId = null;
      });
    }
  };

  const handleToggleActive = async (target: ActorRecord) => {
    setData((draft) => {
      draft.busyActorId = target.id;
      draft.actionError = null;
    });
    try {
      const updated = await updateActorRecord(target.id, { isActive: !target.isActive });
      setData((draft) => {
        draft.actors = upsertActorInList(draft.actors, updated);
      });
      await props.onMutated?.(
        `${updated.isActive ? "Activated" : "Deactivated"} actor ${updated.id}`
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to update actor status";
      setData((draft) => {
        draft.actionError = msg;
      });
    } finally {
      setData((draft) => {
        draft.busyActorId = null;
      });
    }
  };

  const BackNavigation = () => (
    <Show when={props.backHref}>
      {(href) => (
        <div>
          <a
            href={href()}
            data-touch-target="true"
            class="inline-flex items-center gap-1.5 text-xs font-medium text-text-secondary no-underline hover:text-accent"
            onClick={(event) => {
              if (!props.onNavigateWorkspace || !isPlainLeftClick(event)) {
                return;
              }
              event.preventDefault();
              props.onNavigateWorkspace();
            }}
          >
            <ArrowLeft class="size-3.5 shrink-0" aria-hidden="true" />
            <span>{props.backLabel ?? "Back to Workspace"}</span>
          </a>
        </div>
      )}
    </Show>
  );

  return (
    <Show
      when={!(props.currentActor && !canReadActors())}
      fallback={
        <section aria-labelledby={headingId} class="flex flex-col gap-4">
          <BackNavigation />
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div class="flex flex-wrap items-center gap-2">
                <h1
                  id={headingId}
                  class="m-0 text-xl font-semibold tracking-tight text-text-primary"
                >
                  Admin — Role Token Management
                </h1>
                <span class={PILL_NEUTRAL}>Global</span>
              </div>
              <p class="mt-0.5 mb-0 text-xs text-text-secondary">
                Manage role-scoped actors and SHA-256 bearer credentials.
              </p>
            </div>
          </div>
          <div
            class={cx(
              "flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
              BANNER_TONE_CLASSES.error
            )}
            data-tone="error"
            role="alert"
          >
            <AlertCircle class="size-4 shrink-0" aria-hidden="true" />
            <span>
              Access denied: actor <span class="font-mono">{props.currentActor?.id}</span> lacks the{" "}
              <span class="font-mono">actors:read</span> scope required to inspect role tokens.
            </span>
          </div>
        </section>
      }
    >
      <section aria-labelledby={headingId} class="flex flex-col gap-5">
        <BackNavigation />
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div class="flex flex-wrap items-center gap-2">
              <h1 id={headingId} class="m-0 text-xl font-semibold tracking-tight text-text-primary">
                Admin — Role Token Management
              </h1>
              <span class={PILL_NEUTRAL}>Global</span>
            </div>
            <p class="mt-0.5 mb-0 text-xs text-text-secondary">
              Issue, rotate, scope, and revoke SHA-256 bearer tokens for each control-plane role.
              Separate builder and reviewer actors enforce actor separation.
            </p>
          </div>

          <div class="flex flex-wrap items-center gap-2">
            <Button type="button" onClick={refreshAll} disabled={data.loading}>
              <RefreshCw
                class={cx("size-3.5 shrink-0", data.loading && "animate-spin")}
                aria-hidden="true"
              />
              <span>{data.loading ? "Refreshing…" : "Refresh"}</span>
            </Button>
            <Show when={canWriteActors()}>
              <Button
                type="button"
                variant="primary"
                onClick={() => {
                  const rf = filters.role;
                  setUi((draft) => {
                    draft.dialog = {
                      mode: "create",
                      initialRole: rf === "all" ? "builder_agent" : rf,
                    };
                  });
                }}
              >
                <Plus class="size-4 shrink-0" aria-hidden="true" />
                <span>New Role Token</span>
              </Button>
            </Show>
          </div>
        </div>

        <Show when={props.currentActor && !canWriteActors()}>
          <div
            class={cx(
              "flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
              BANNER_TONE_CLASSES.info
            )}
            data-tone="info"
            role="status"
          >
            <Info class="size-4 shrink-0" aria-hidden="true" />
            <span>
              Read-only mode: actor <span class="font-mono">{props.currentActor?.id}</span> has{" "}
              <span class="font-mono">actors:read</span> without{" "}
              <span class="font-mono">actors:write</span>.
            </span>
          </div>
        </Show>

        <Show when={data.loadError}>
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

        <Show when={data.actionError}>
          {(err) => (
            <div
              class={cx(
                "flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
                BANNER_TONE_CLASSES.error
              )}
              data-tone="error"
              role="alert"
            >
              <div class="flex items-center gap-2">
                <AlertCircle class="size-4 shrink-0" aria-hidden="true" />
                <span>{err()}</span>
              </div>
              <Button
                size="sm"
                onClick={() =>
                  setData((draft) => {
                    draft.actionError = null;
                  })
                }
              >
                Dismiss
              </Button>
            </div>
          )}
        </Show>

        <Show when={data.pendingEnrollments.length > 0}>
          <section
            aria-label="Pending Device Requests"
            class="flex flex-col gap-3 rounded-xl border border-status-approval-fg/35 bg-status-approval-bg/35 p-4"
          >
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="flex items-center gap-2">
                <Laptop class="size-4 shrink-0 text-status-approval-fg" aria-hidden="true" />
                <h2 class="m-0 text-sm font-semibold text-text-primary">
                  Pending Device Requests ({data.pendingEnrollments.length})
                </h2>
              </div>
              <a
                href={buildDevicePath(null)}
                class="text-xs font-medium text-accent no-underline hover:underline"
                onClick={(event) => {
                  if (!props.onNavigateDevice || !isPlainLeftClick(event)) {
                    return;
                  }
                  event.preventDefault();
                  props.onNavigateDevice(null);
                }}
              >
                Open Device Auth
              </a>
            </div>
            <ul class="m-0 flex list-none flex-col gap-2 p-0">
              <For each={data.pendingEnrollments} keyed={(req) => req.id}>
                {(req) => {
                  const formattedCode = () => formatUserCode(req().userCode);
                  return (
                    <li class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border-subtle bg-surface px-3.5 py-2.5">
                      <div class="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-xs">
                        <span class="font-medium text-text-primary">{req().deviceName}</span>
                        <span class="font-mono text-text-muted">{req().hostname}</span>
                        <span
                          class={cx(
                            PILL_BASE,
                            req().requestedRole === "reviewer"
                              ? ROLE_PILL_CLASSES.reviewer_agent
                              : req().requestedRole === "triage"
                                ? ROLE_PILL_CLASSES.triage_agent
                                : ROLE_PILL_CLASSES.builder_agent
                          )}
                        >
                          {req().requestedRole}
                        </span>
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
                      </div>
                      <a
                        href={buildDevicePath(formattedCode())}
                        class="inline-flex h-7 items-center rounded-md border border-transparent bg-accent-solid px-2.5 text-xs font-medium text-accent-contrast no-underline transition-colors hover:bg-accent-solid-hover"
                        onClick={(event) => {
                          if (!props.onNavigateDevice || !isPlainLeftClick(event)) {
                            return;
                          }
                          event.preventDefault();
                          props.onNavigateDevice(formattedCode());
                        }}
                      >
                        Review
                      </a>
                    </li>
                  );
                }}
              </For>
            </ul>
          </section>
        </Show>

        <section
          aria-labelledby={rolesHeadingId}
          class="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4"
        >
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h2 id={rolesHeadingId} class="m-0 text-sm font-semibold text-text-primary">
              Control-Plane Roles
            </h2>
            <span class="text-xs text-text-muted tabular-nums">
              {data.actors.length} total actor(s) · {data.actors.filter((a) => a.hasToken).length}{" "}
              active/issued token(s)
            </span>
          </div>

          <div class="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
            <For each={ACTOR_ROLE_METADATA}>
              {(meta) => {
                const stats = () =>
                  roleCounts().get(meta.role) ?? { total: 0, active: 0, withToken: 0 };
                const isSelected = () => filters.role === meta.role;
                return (
                  <article
                    class={cx(
                      "flex min-w-0 flex-col gap-2.5 rounded-lg border p-3.5 transition-colors forced-colors:data-[selected=true]:border-[Highlight] forced-colors:data-[selected=true]:outline-2 forced-colors:data-[selected=true]:-outline-offset-2 forced-colors:data-[selected=true]:outline-[Highlight]",
                      isSelected()
                        ? "border-accent bg-accent-soft/45"
                        : "border-border-subtle bg-canvas"
                    )}
                    data-selected={isSelected() ? "true" : "false"}
                  >
                    <div class="flex flex-wrap items-start justify-between gap-2">
                      <div class="flex flex-col gap-1">
                        <h3 class="m-0 text-sm font-semibold text-text-primary">{meta.label}</h3>
                        <span
                          class={cx(PILL_BASE, ROLE_PILL_CLASSES[meta.role], "w-fit font-mono")}
                          data-role={meta.role}
                        >
                          {meta.role}
                        </span>
                      </div>
                    </div>

                    <p class="m-0 text-xs leading-relaxed text-text-secondary">
                      {meta.description}
                    </p>

                    <div class="flex flex-wrap gap-x-3 gap-y-1 text-xs font-medium tabular-nums text-text-secondary">
                      <span>{stats().total} actor(s)</span>
                      <span>{stats().active} active</span>
                      <span>{stats().withToken} token(s)</span>
                    </div>

                    <div class="flex flex-wrap gap-1">
                      <For each={meta.defaultScopes}>
                        {(scope) => (
                          <span class={cx(PILL_NEUTRAL, "font-mono text-[11px]")}>{scope}</span>
                        )}
                      </For>
                    </div>

                    <div class="mt-auto flex flex-wrap items-center gap-2 pt-1.5">
                      <Button
                        type="button"
                        size="sm"
                        variant={isSelected() ? "primary" : "default"}
                        aria-pressed={isSelected() ? "true" : "false"}
                        onClick={() =>
                          setFilters((draft) => {
                            draft.role = draft.role === meta.role ? "all" : meta.role;
                          })
                        }
                      >
                        {isSelected() ? "Showing Role" : "Filter Role"}
                      </Button>
                      <Show when={canWriteActors()}>
                        <Button
                          type="button"
                          size="sm"
                          onClick={() =>
                            setUi((draft) => {
                              draft.dialog = { mode: "create", initialRole: meta.role };
                            })
                          }
                        >
                          + New {meta.shortLabel} Token
                        </Button>
                      </Show>
                    </div>
                  </article>
                );
              }}
            </For>
          </div>
        </section>

        <section class="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4">
          <div class="flex flex-wrap items-center justify-between gap-3">
            <fieldset class="m-0 flex min-w-0 flex-wrap items-center gap-1.5 border-0 p-0">
              <legend class="sr-only">Filter by actor role</legend>
              <Button
                type="button"
                size="sm"
                variant={filters.role === "all" ? "primary" : "default"}
                aria-pressed={filters.role === "all" ? "true" : "false"}
                onClick={() =>
                  setFilters((draft) => {
                    draft.role = "all";
                  })
                }
              >
                All Roles ({data.actors.length})
              </Button>
              <For each={ACTOR_ROLE_METADATA}>
                {(meta) => {
                  const count = () => roleCounts().get(meta.role)?.total ?? 0;
                  const selected = () => filters.role === meta.role;
                  return (
                    <Button
                      type="button"
                      size="sm"
                      variant={selected() ? "primary" : "default"}
                      aria-pressed={selected() ? "true" : "false"}
                      onClick={() =>
                        setFilters((draft) => {
                          draft.role = meta.role;
                        })
                      }
                    >
                      {meta.shortLabel} ({count()})
                    </Button>
                  );
                }}
              </For>
            </fieldset>

            <div class="flex w-full flex-col gap-2 sm:flex-1 sm:flex-row sm:flex-wrap sm:items-center sm:justify-end">
              <div class="w-full sm:w-40">
                <Select
                  ariaLabel="Filter by token status"
                  value={filters.status}
                  onValueChange={(next) => {
                    if (isStatusFilter(next)) {
                      setFilters((draft) => {
                        draft.status = next;
                      });
                    }
                  }}
                  options={STATUS_FILTER_OPTIONS}
                />
              </div>

              <TextInput
                id={searchInputId}
                type="search"
                aria-label="Filter actors and tokens"
                placeholder="Filter by actor ID, display name, role, or scope…"
                value={filters.query}
                onValueChange={(val) =>
                  setFilters((draft) => {
                    draft.query = val;
                  })
                }
                class="w-full sm:min-w-56 sm:max-w-80 sm:flex-1"
              />
            </div>
          </div>

          <Show
            when={!(data.loading && data.actors.length === 0)}
            fallback={<p class="m-0 text-xs text-text-muted">Loading actors and role tokens…</p>}
          >
            <Show
              when={data.actors.length > 0}
              fallback={
                <div class="rounded-lg border border-dashed border-border-strong bg-canvas p-5">
                  <p class="m-0 text-sm font-semibold text-text-primary">
                    No actors provisioned yet.
                  </p>
                  <p class="mt-1 mb-0 text-xs text-text-muted">
                    Create your first role-scoped token for a builder, reviewer, triage, human, or
                    system actor.
                  </p>
                </div>
              }
            >
              <Show
                when={filteredActors().length > 0}
                fallback={
                  <div class="flex flex-col items-start gap-2 rounded-lg border border-dashed border-border-strong bg-canvas p-5">
                    <p class="m-0 text-sm font-semibold text-text-primary">
                      No actors match the current filter.
                    </p>
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => {
                        setFilters((draft) => {
                          draft.role = "all";
                          draft.status = "all";
                          draft.query = "";
                        });
                      }}
                    >
                      Clear Filters
                    </Button>
                  </div>
                }
              >
                <section
                  tabindex={0}
                  aria-labelledby={tableCaptionId}
                  class="responsive-table-wrap overflow-x-auto rounded-lg border border-border-subtle"
                >
                  <table data-responsive-table="true" class="w-full border-collapse text-left text-sm">
                    <caption
                      id={tableCaptionId}
                      class="border-b border-border-subtle bg-surface-muted/40 px-4 py-2.5 text-left text-xs font-semibold text-text-secondary"
                    >
                      Role Actors &amp; Bearer Tokens ({filteredActors().length})
                    </caption>
                    <thead>
                      <tr class="border-b border-border-subtle bg-surface-muted/60 text-xs font-semibold text-text-secondary">
                        <th scope="col" class="px-3.5 py-2.5">
                          Actor
                        </th>
                        <th scope="col" class="px-3.5 py-2.5">
                          Role
                        </th>
                        <th scope="col" class="px-3.5 py-2.5">
                          Status
                        </th>
                        <th scope="col" class="px-3.5 py-2.5">
                          Token
                        </th>
                        <th scope="col" class="px-3.5 py-2.5">
                          Scopes
                        </th>
                        <th scope="col" class="px-3.5 py-2.5">
                          Actions
                        </th>
                      </tr>
                    </thead>
                    <tbody class="divide-y divide-border-subtle">
                      <For each={filteredActors()} keyed={(item) => item.id}>
                        {(item) => {
                          const actorId = untrack(() => item().id);
                          const isSelf = () => props.currentActor?.id === actorId;
                          const isBusy = () => data.busyActorId === actorId;
                          const confirmingRotate = () =>
                            ui.confirmAction?.kind === "rotate" &&
                            ui.confirmAction.actorId === actorId;
                          const confirmingRevoke = () =>
                            ui.confirmAction?.kind === "revoke" &&
                            ui.confirmAction.actorId === actorId;
                          const revokeDisabled = () =>
                            isBusy() || (isSelf() && props.currentActor?.authSource === "bearer");
                          onCleanup(() => {
                            rotateButtonRefs.delete(actorId);
                            confirmRotateButtonRefs.delete(actorId);
                            revokeButtonRefs.delete(actorId);
                            confirmRevokeButtonRefs.delete(actorId);
                          });

                          return (
                            <tr class="transition-colors hover:bg-surface-muted/40">
                              <th scope="row" class="px-3.5 py-2.5 font-normal">
                                <div class="flex flex-col gap-0.5">
                                  <span class="font-medium text-text-primary">
                                    {item().displayName}{" "}
                                    <Show when={isSelf()}>
                                      <span class={cx(PILL_BASE, STATUS_PILL_CLASSES.ready)}>
                                        You
                                      </span>
                                    </Show>
                                  </span>
                                  <span class="font-mono text-xs text-text-muted">{item().id}</span>
                                  <Show when={item().publicKeyFingerprint}>
                                    {(fp) => (
                                      <span
                                        class={cx(
                                          PILL_NEUTRAL,
                                          "mt-0.5 w-fit font-mono text-[11px]"
                                        )}
                                        title={fp()}
                                        data-key-fingerprint-badge="true"
                                      >
                                        <Fingerprint class="size-3 shrink-0" aria-hidden="true" />
                                        {formatShortFingerprint(fp())}
                                      </span>
                                    )}
                                  </Show>
                                </div>
                              </th>
                              <td data-label="Role" class="px-3.5 py-2.5 whitespace-nowrap">
                                <span
                                  class={cx(PILL_BASE, ROLE_PILL_CLASSES[item().role], "font-mono")}
                                  data-role={item().role}
                                >
                                  {item().role}
                                </span>
                              </td>
                              <td data-label="Status" class="px-3.5 py-2.5 whitespace-nowrap">
                                <span
                                  class={
                                    item().isActive
                                      ? cx(PILL_BASE, STATUS_PILL_CLASSES.done)
                                      : PILL_NEUTRAL
                                  }
                                  data-status={item().isActive ? "done" : undefined}
                                >
                                  {item().isActive ? "Active" : "Inactive"}
                                </span>
                              </td>
                              <td data-label="Token" class="px-3.5 py-2.5">
                                <div class="flex flex-col gap-0.5">
                                  <Show
                                    when={item().hasToken}
                                    fallback={<span class="text-xs text-text-muted">No token</span>}
                                  >
                                    <span class="font-mono text-xs text-text-primary">
                                      {item().tokenPrefix
                                        ? `${item().tokenPrefix}…`
                                        : "Configured (legacy)"}
                                    </span>
                                    <Show when={item().tokenRotatedAt}>
                                      {(rotatedAt) => (
                                        <span class="text-xs text-text-muted">
                                          Issued{" "}
                                          <time datetime={rotatedAt()} title={rotatedAt()}>
                                            {formatTimestamp(rotatedAt())}
                                          </time>
                                        </span>
                                      )}
                                    </Show>
                                  </Show>
                                </div>
                              </td>
                              <td data-label="Scopes" data-stack="true" class="px-3.5 py-2.5">
                                <div class="flex flex-wrap gap-1">
                                  <For each={item().scopes}>
                                    {(scope) => (
                                      <span class={cx(PILL_NEUTRAL, "font-mono text-[11px]")}>
                                        {scope}
                                      </span>
                                    )}
                                  </For>
                                </div>
                              </td>
                              <td data-label="Actions" data-stack="true" class="px-3.5 py-2.5">
                                <Show
                                  when={canWriteActors()}
                                  fallback={<span class="text-xs text-text-muted">Read-only</span>}
                                >
                                  <div class="flex flex-wrap items-center gap-1.5">
                                    <Button
                                      type="button"
                                      size="sm"
                                      disabled={isBusy()}
                                      onClick={() =>
                                        setUi((draft) => {
                                          draft.dialog = { mode: "edit", actor: item() };
                                        })
                                      }
                                    >
                                      Edit
                                      <span class="sr-only"> {item().id}</span>
                                    </Button>

                                    <Show
                                      when={confirmingRotate()}
                                      fallback={
                                        <Button
                                          ref={(el) => {
                                            rotateButtonRefs.set(actorId, el);
                                          }}
                                          type="button"
                                          size="sm"
                                          disabled={isBusy()}
                                          onClick={() => {
                                            pendingFocus = {
                                              actorId,
                                              action: "confirm_rotate",
                                            };
                                            setUi((draft) => {
                                              draft.confirmAction = { kind: "rotate", actorId };
                                            });
                                          }}
                                        >
                                          {item().hasToken ? "Rotate Token" : "Issue Token"}
                                          <span class="sr-only"> {item().id}</span>
                                        </Button>
                                      }
                                    >
                                      <Button
                                        ref={(el) => {
                                          confirmRotateButtonRefs.set(actorId, el);
                                        }}
                                        type="button"
                                        size="sm"
                                        variant="primary"
                                        disabled={isBusy()}
                                        onClick={() => void handleConfirmRotate(item())}
                                      >
                                        {isBusy() ? "Rotating…" : "Confirm Rotate"}
                                        <span class="sr-only"> {item().id}</span>
                                      </Button>
                                      <Button
                                        type="button"
                                        size="sm"
                                        disabled={isBusy()}
                                        onClick={() => {
                                          pendingFocus = { actorId, action: "rotate" };
                                          setUi((draft) => {
                                            draft.confirmAction = null;
                                          });
                                        }}
                                      >
                                        Cancel
                                      </Button>
                                    </Show>

                                    <Show when={item().hasToken}>
                                      <Show
                                        when={confirmingRevoke()}
                                        fallback={
                                          <Button
                                            ref={(el) => {
                                              revokeButtonRefs.set(actorId, el);
                                            }}
                                            type="button"
                                            size="sm"
                                            variant="danger"
                                            disabled={revokeDisabled()}
                                            title={
                                              isSelf() &&
                                              props.currentActor?.authSource === "bearer"
                                                ? "Cannot revoke your own active bearer token"
                                                : undefined
                                            }
                                            onClick={() => {
                                              pendingFocus = {
                                                actorId,
                                                action: "confirm_revoke",
                                              };
                                              setUi((draft) => {
                                                draft.confirmAction = { kind: "revoke", actorId };
                                              });
                                            }}
                                          >
                                            Revoke Token
                                            <span class="sr-only"> {item().id}</span>
                                          </Button>
                                        }
                                      >
                                        <Button
                                          ref={(el) => {
                                            confirmRevokeButtonRefs.set(actorId, el);
                                          }}
                                          type="button"
                                          size="sm"
                                          variant="danger"
                                          disabled={revokeDisabled()}
                                          onClick={() => void handleConfirmRevoke(item())}
                                        >
                                          {isBusy() ? "Revoking…" : "Confirm Revoke"}
                                          <span class="sr-only"> {item().id}</span>
                                        </Button>
                                        <Button
                                          type="button"
                                          size="sm"
                                          disabled={isBusy()}
                                          onClick={() => {
                                            pendingFocus = { actorId, action: "revoke" };
                                            setUi((draft) => {
                                              draft.confirmAction = null;
                                            });
                                          }}
                                        >
                                          Cancel
                                        </Button>
                                      </Show>
                                    </Show>

                                    <Button
                                      type="button"
                                      size="sm"
                                      variant={item().isActive ? "default" : "approve"}
                                      disabled={isBusy() || isSelf()}
                                      title={
                                        isSelf()
                                          ? "Cannot deactivate your own authenticated actor"
                                          : undefined
                                      }
                                      onClick={() => void handleToggleActive(item())}
                                    >
                                      {item().isActive ? "Deactivate" : "Activate"}
                                      <span class="sr-only"> {item().id}</span>
                                    </Button>
                                  </div>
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
            </Show>
          </Show>
        </section>

        <ActorTokenDialog
          open={ui.dialog !== null}
          mode={ui.dialog?.mode ?? "create"}
          initialRole={(() => {
            const ds = ui.dialog;
            return ds?.mode === "create" ? ds.initialRole : undefined;
          })()}
          editingActor={(() => {
            const ds = ui.dialog;
            return ds?.mode === "edit" ? ds.actor : null;
          })()}
          isSelf={(() => {
            const ds = ui.dialog;
            return (
              ds?.mode === "edit" &&
              props.currentActor !== null &&
              ds.actor.id === props.currentActor.id
            );
          })()}
          onClose={() =>
            setUi((draft) => {
              draft.dialog = null;
            })
          }
          onCreated={handleCreated}
          onUpdated={handleUpdated}
        />

        <TokenRevealDialog
          open={ui.revealedToken !== null}
          revealed={ui.revealedToken}
          projectKey={props.projectKey}
          onClose={() =>
            setUi((draft) => {
              draft.revealedToken = null;
            })
          }
        />
      </section>
    </Show>
  );
}
