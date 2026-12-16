import {
  createEffect,
  createMemo,
  createSignal,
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
  fetchActors,
  hasScope,
  revokeActorToken,
  rotateActorToken,
  updateActorRecord,
} from "../api";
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
import { AlertCircle, ArrowLeft, Info, Plus, RefreshCw } from "../components/ui/icons";
import { Select, type SelectOption } from "../components/ui/Select";
import { isPlainLeftClick } from "../router";

export interface AdminTokensViewProps {
  currentActor: AuthenticatedActor | null;
  projectKey?: string | null;
  refreshNonce?: number;
  backHref?: string;
  backLabel?: string;
  onNavigateWorkspace?: () => void;
  initialActors?: readonly ActorRecord[];
  onMutated?: (message: string) => Promise<void> | void;
}

type StatusFilter = "all" | "active" | "inactive" | "no_token";

type DialogState =
  { mode: "create"; initialRole: ActorRole } | { mode: "edit"; actor: ActorRecord } | null;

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

function formatTimestamp(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    return iso;
  }
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(ms);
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
  const [actors, setActors] = createSignal<ActorRecord[]>(initialActors ? [...initialActors] : []);
  const [loading, setLoading] = createSignal(!initialActorsProvided && untrack(canReadActors));
  const [loadError, setLoadError] = createSignal<string | null>(null);
  const [actionError, setActionError] = createSignal<string | null>(null);
  const [roleFilter, setRoleFilter] = createSignal<ActorRole | "all">("all");
  const [statusFilter, setStatusFilter] = createSignal<StatusFilter>("all");
  const [searchQuery, setSearchQuery] = createSignal("");
  const [dialogState, setDialogState] = createSignal<DialogState>(null);
  const [revealedToken, setRevealedToken] = createSignal<RevealedActorToken | null>(null);
  const [confirmRotateActorId, setConfirmRotateActorId] = createSignal<string | null>(null);
  const [confirmRevokeActorId, setConfirmRevokeActorId] = createSignal<string | null>(null);
  const [busyActorId, setBusyActorId] = createSignal<string | null>(null);

  const rotateButtonRefs = new Map<string, HTMLButtonElement>();
  const confirmRotateButtonRefs = new Map<string, HTMLButtonElement>();
  const revokeButtonRefs = new Map<string, HTMLButtonElement>();
  const confirmRevokeButtonRefs = new Map<string, HTMLButtonElement>();
  let pendingFocus: PendingFocusTarget | null = null;

  const loadActors = async () => {
    if (!canReadActors()) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const list = await fetchActors();
      setActors(list);
    } catch (err: unknown) {
      setLoadError(err instanceof Error ? err.message : "Failed to load role actors");
    } finally {
      setLoading(false);
    }
  };

  const actorLoadKey = createMemo(
    () => `${canReadActors() ? "1" : "0"}:${props.refreshNonce ?? 0}`
  );

  createEffect(actorLoadKey, () => {
    const canRead = untrack(canReadActors);
    const nonce = untrack(() => props.refreshNonce ?? 0);
    if (initialActorsProvided && nonce === 0) {
      return;
    }
    if (!canRead) {
      setLoading(false);
      return;
    }
    void loadActors();
  });

  const confirmFocusKey = createMemo(
    () => `${confirmRotateActorId() ?? ""}\0${confirmRevokeActorId() ?? ""}`
  );

  createEffect(confirmFocusKey, () => {
    const rotId = untrack(confirmRotateActorId);
    const revId = untrack(confirmRevokeActorId);
    if (!pendingFocus) {
      return;
    }
    if (pendingFocus.action === "confirm_rotate" && rotId === pendingFocus.actorId) {
      confirmRotateButtonRefs.get(pendingFocus.actorId)?.focus();
      pendingFocus = null;
      return;
    }
    if (pendingFocus.action === "rotate" && rotId === null) {
      rotateButtonRefs.get(pendingFocus.actorId)?.focus();
      pendingFocus = null;
      return;
    }
    if (pendingFocus.action === "confirm_revoke" && revId === pendingFocus.actorId) {
      confirmRevokeButtonRefs.get(pendingFocus.actorId)?.focus();
      pendingFocus = null;
      return;
    }
    if (pendingFocus.action === "revoke" && revId === null) {
      revokeButtonRefs.get(pendingFocus.actorId)?.focus();
      pendingFocus = null;
    }
  });

  const roleCounts = createMemo(() => {
    const map = new Map<ActorRole, { total: number; active: number; withToken: number }>();
    for (const meta of ACTOR_ROLE_METADATA) {
      map.set(meta.role, { total: 0, active: 0, withToken: 0 });
    }
    for (const item of actors()) {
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
    const needle = searchQuery().trim().toLowerCase();
    const curRole = roleFilter();
    const curStatus = statusFilter();
    return actors().filter((item) => {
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
    setActors((prev) => upsertActorInList(prev, result.actor));
    setActionError(null);
    setRevealedToken({
      actor: result.actor,
      token: result.token,
      mode: "created",
    });
    await props.onMutated?.(
      `Created ${getRoleShortLabel(result.actor.role)} token for ${result.actor.id}`
    );
  };

  const handleUpdated = async (updated: ActorRecord) => {
    setActors((prev) => upsertActorInList(prev, updated));
    setActionError(null);
    await props.onMutated?.(`Updated actor ${updated.id}`);
  };

  const handleConfirmRotate = async (target: ActorRecord) => {
    setBusyActorId(target.id);
    setActionError(null);
    try {
      const rotated = await rotateActorToken(target.id);
      setActors((prev) => upsertActorInList(prev, rotated.actor));
      setConfirmRotateActorId(null);
      setRevealedToken({
        actor: rotated.actor,
        token: rotated.token,
        mode: "rotated",
      });
      await props.onMutated?.(`Rotated bearer token for ${target.id}`);
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : "Failed to rotate token");
    } finally {
      setBusyActorId(null);
    }
  };

  const handleConfirmRevoke = async (target: ActorRecord) => {
    setBusyActorId(target.id);
    setActionError(null);
    try {
      const updated = await revokeActorToken(target.id);
      setActors((prev) => upsertActorInList(prev, updated));
      setConfirmRevokeActorId(null);
      await props.onMutated?.(`Revoked bearer token for ${target.id}`);
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : "Failed to revoke token");
    } finally {
      setBusyActorId(null);
    }
  };

  const handleToggleActive = async (target: ActorRecord) => {
    setBusyActorId(target.id);
    setActionError(null);
    try {
      const updated = await updateActorRecord(target.id, { isActive: !target.isActive });
      setActors((prev) => upsertActorInList(prev, updated));
      await props.onMutated?.(
        `${updated.isActive ? "Activated" : "Deactivated"} actor ${updated.id}`
      );
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : "Failed to update actor status");
    } finally {
      setBusyActorId(null);
    }
  };

  const BackNavigation = () => (
    <Show when={props.backHref}>
      {(href) => (
        <div>
          <a
            href={href()}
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
            <Button type="button" onClick={() => void loadActors()} disabled={loading()}>
              <RefreshCw
                class={cx("size-3.5 shrink-0", loading() && "animate-spin")}
                aria-hidden="true"
              />
              <span>{loading() ? "Refreshing…" : "Refresh"}</span>
            </Button>
            <Show when={canWriteActors()}>
              <Button
                type="button"
                variant="primary"
                onClick={() => {
                  const rf = roleFilter();
                  setDialogState({
                    mode: "create",
                    initialRole: rf === "all" ? "builder_agent" : rf,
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

        <Show when={loadError()}>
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

        <Show when={actionError()}>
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
              <Button size="sm" onClick={() => setActionError(null)}>
                Dismiss
              </Button>
            </div>
          )}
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
              {actors().length} total actor(s) · {actors().filter((a) => a.hasToken).length}{" "}
              active/issued token(s)
            </span>
          </div>

          <div class="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
            <For each={ACTOR_ROLE_METADATA}>
              {(meta) => {
                const stats = () =>
                  roleCounts().get(meta.role) ?? { total: 0, active: 0, withToken: 0 };
                const isSelected = () => roleFilter() === meta.role;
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
                          setRoleFilter((prev) => (prev === meta.role ? "all" : meta.role))
                        }
                      >
                        {isSelected() ? "Showing Role" : "Filter Role"}
                      </Button>
                      <Show when={canWriteActors()}>
                        <Button
                          type="button"
                          size="sm"
                          onClick={() => setDialogState({ mode: "create", initialRole: meta.role })}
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
                variant={roleFilter() === "all" ? "primary" : "default"}
                aria-pressed={roleFilter() === "all" ? "true" : "false"}
                onClick={() => setRoleFilter("all")}
              >
                All Roles ({actors().length})
              </Button>
              <For each={ACTOR_ROLE_METADATA}>
                {(meta) => {
                  const count = () => roleCounts().get(meta.role)?.total ?? 0;
                  const selected = () => roleFilter() === meta.role;
                  return (
                    <Button
                      type="button"
                      size="sm"
                      variant={selected() ? "primary" : "default"}
                      aria-pressed={selected() ? "true" : "false"}
                      onClick={() => setRoleFilter(meta.role)}
                    >
                      {meta.shortLabel} ({count()})
                    </Button>
                  );
                }}
              </For>
            </fieldset>

            <div class="flex flex-1 basis-72 flex-wrap items-center justify-end gap-2">
              <div class="w-40">
                <Select
                  ariaLabel="Filter by token status"
                  value={statusFilter()}
                  onValueChange={(next) => {
                    if (isStatusFilter(next)) {
                      setStatusFilter(next);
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
                value={searchQuery()}
                onValueChange={setSearchQuery}
                class="min-w-56 flex-1 sm:max-w-80"
              />
            </div>
          </div>

          <Show
            when={!(loading() && actors().length === 0)}
            fallback={<p class="m-0 text-xs text-text-muted">Loading actors and role tokens…</p>}
          >
            <Show
              when={actors().length > 0}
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
                        setRoleFilter("all");
                        setStatusFilter("all");
                        setSearchQuery("");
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
                  class="overflow-x-auto rounded-lg border border-border-subtle"
                >
                  <table class="w-full border-collapse text-left text-sm">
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
                          const isBusy = () => busyActorId() === actorId;
                          const confirmingRotate = () => confirmRotateActorId() === actorId;
                          const confirmingRevoke = () => confirmRevokeActorId() === actorId;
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
                                </div>
                              </th>
                              <td class="px-3.5 py-2.5 whitespace-nowrap">
                                <span
                                  class={cx(PILL_BASE, ROLE_PILL_CLASSES[item().role], "font-mono")}
                                  data-role={item().role}
                                >
                                  {item().role}
                                </span>
                              </td>
                              <td class="px-3.5 py-2.5 whitespace-nowrap">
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
                              <td class="px-3.5 py-2.5">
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
                              <td class="px-3.5 py-2.5">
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
                              <td class="px-3.5 py-2.5">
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
                                        setDialogState({ mode: "edit", actor: item() })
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
                                            setConfirmRevokeActorId(null);
                                            pendingFocus = {
                                              actorId,
                                              action: "confirm_rotate",
                                            };
                                            setConfirmRotateActorId(actorId);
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
                                          setConfirmRotateActorId(null);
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
                                              setConfirmRotateActorId(null);
                                              pendingFocus = {
                                                actorId,
                                                action: "confirm_revoke",
                                              };
                                              setConfirmRevokeActorId(actorId);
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
                                            setConfirmRevokeActorId(null);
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
          open={dialogState() !== null}
          mode={dialogState()?.mode ?? "create"}
          initialRole={(() => {
            const ds = dialogState();
            return ds?.mode === "create" ? ds.initialRole : undefined;
          })()}
          editingActor={(() => {
            const ds = dialogState();
            return ds?.mode === "edit" ? ds.actor : null;
          })()}
          isSelf={(() => {
            const ds = dialogState();
            return (
              ds?.mode === "edit" &&
              props.currentActor !== null &&
              ds.actor.id === props.currentActor.id
            );
          })()}
          onClose={() => setDialogState(null)}
          onCreated={handleCreated}
          onUpdated={handleUpdated}
        />

        <TokenRevealDialog
          open={revealedToken() !== null}
          revealed={revealedToken()}
          projectKey={props.projectKey}
          onClose={() => setRevealedToken(null)}
        />
      </section>
    </Show>
  );
}
