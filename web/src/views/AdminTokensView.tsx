import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  onCleanup,
  Show,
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
import { type RevealedActorToken, TokenRevealDialog } from "../components/TokenRevealDialog";
import { Button } from "../components/ui/Button";
import { TextInput } from "../components/ui/Field";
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

  const [actors, setActors] = createSignal<ActorRecord[]>(
    props.initialActors ? [...props.initialActors] : []
  );
  const [loading, setLoading] = createSignal(props.initialActors === undefined && canReadActors());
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
  const initialActorsProvided = props.initialActors !== undefined;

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

  createEffect(
    () => [canReadActors(), props.refreshNonce ?? 0] as const,
    ([canRead, nonce]) => {
      if (initialActorsProvided && nonce === 0) {
        return;
      }
      if (!canRead) {
        setLoading(false);
        return;
      }
      void loadActors();
    }
  );

  createEffect(
    () => [confirmRotateActorId(), confirmRevokeActorId()] as const,
    ([rotId, revId]) => {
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
    }
  );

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
        <div class="admin-back-row">
          <a
            href={href()}
            class="ticket-back-link"
            onClick={(event) => {
              if (!props.onNavigateWorkspace || !isPlainLeftClick(event)) {
                return;
              }
              event.preventDefault();
              props.onNavigateWorkspace();
            }}
          >
            ← {props.backLabel ?? "Back to Workspace"}
          </a>
        </div>
      )}
    </Show>
  );

  return (
    <Show
      when={!(props.currentActor && !canReadActors())}
      fallback={
        <section aria-labelledby={headingId} class="settings-layout">
          <BackNavigation />
          <div class="page-header">
            <div>
              <div class="admin-title-row">
                <h1 id={headingId}>Admin — Role Token Management</h1>
                <span class="pill pill-neutral">Global</span>
              </div>
              <p class="page-subtitle">Manage role-scoped actors and SHA-256 bearer credentials.</p>
            </div>
          </div>
          <div class="status-banner" data-tone="error" role="alert">
            <span>
              Access denied: actor <span class="mono">{props.currentActor?.id}</span> lacks the{" "}
              <span class="mono">actors:read</span> scope required to inspect role tokens.
            </span>
          </div>
        </section>
      }
    >
      <section aria-labelledby={headingId} class="admin-tokens-layout">
        <BackNavigation />
        <div class="page-header">
          <div>
            <div class="admin-title-row">
              <h1 id={headingId}>Admin — Role Token Management</h1>
              <span class="pill pill-neutral">Global</span>
            </div>
            <p class="page-subtitle">
              Issue, rotate, scope, and revoke SHA-256 bearer tokens for each control-plane role.
              Separate builder and reviewer actors enforce actor separation.
            </p>
          </div>

          <div class="inline-actions">
            <Button type="button" onClick={() => void loadActors()} disabled={loading()}>
              {loading() ? "Refreshing…" : "Refresh"}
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
                New Role Token
              </Button>
            </Show>
          </div>
        </div>

        <Show when={props.currentActor && !canWriteActors()}>
          <div class="status-banner" data-tone="info" role="status">
            <span>
              Read-only mode: actor <span class="mono">{props.currentActor?.id}</span> has{" "}
              <span class="mono">actors:read</span> without <span class="mono">actors:write</span>.
            </span>
          </div>
        </Show>

        <Show when={loadError()}>
          {(err) => (
            <div class="status-banner" data-tone="error" role="alert">
              <span>{err()}</span>
            </div>
          )}
        </Show>

        <Show when={actionError()}>
          {(err) => (
            <div class="status-banner" data-tone="error" role="alert">
              <span>{err()}</span>
              <Button size="sm" onClick={() => setActionError(null)}>
                Dismiss
              </Button>
            </div>
          )}
        </Show>

        <section aria-labelledby={rolesHeadingId} class="settings-card">
          <div class="field-label-row">
            <h2 id={rolesHeadingId}>Control-Plane Roles</h2>
            <span class="field-hint">
              {actors().length} total actor(s) · {actors().filter((a) => a.hasToken).length}{" "}
              active/issued token(s)
            </span>
          </div>

          <div class="role-cards-grid">
            <For each={ACTOR_ROLE_METADATA}>
              {(meta) => {
                const stats = () =>
                  roleCounts().get(meta.role) ?? { total: 0, active: 0, withToken: 0 };
                const isSelected = () => roleFilter() === meta.role;
                return (
                  <article class="role-card" data-selected={isSelected() ? "true" : "false"}>
                    <div class="role-card-header">
                      <div>
                        <h3>{meta.label}</h3>
                        <span class="pill pill-role mono" data-role={meta.role}>
                          {meta.role}
                        </span>
                      </div>
                    </div>

                    <p class="role-card-description">{meta.description}</p>

                    <div class="role-card-stats tabular">
                      <span>{stats().total} actor(s)</span>
                      <span>{stats().active} active</span>
                      <span>{stats().withToken} token(s)</span>
                    </div>

                    <div class="scope-pills">
                      <For each={meta.defaultScopes}>
                        {(scope) => <span class="pill pill-neutral mono">{scope}</span>}
                      </For>
                    </div>

                    <div class="role-card-actions">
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

        <section class="settings-card">
          <div class="tokens-toolbar">
            <fieldset class="tokens-filter-chips">
              <legend class="visually-hidden">Filter by actor role</legend>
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

            <div class="tokens-toolbar-inputs">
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

              <TextInput
                id={searchInputId}
                type="search"
                aria-label="Filter actors and tokens"
                placeholder="Filter by actor ID, display name, role, or scope…"
                value={searchQuery()}
                onValueChange={setSearchQuery}
                class="tokens-search-input"
              />
            </div>
          </div>

          <Show
            when={!(loading() && actors().length === 0)}
            fallback={<p class="field-hint">Loading actors and role tokens…</p>}
          >
            <Show
              when={actors().length > 0}
              fallback={
                <div class="workers-empty-hint">
                  <p class="workers-empty-title">No actors provisioned yet.</p>
                  <p class="field-hint">
                    Create your first role-scoped token for a builder, reviewer, triage, human, or
                    system actor.
                  </p>
                </div>
              }
            >
              <Show
                when={filteredActors().length > 0}
                fallback={
                  <div class="workers-empty-hint">
                    <p class="workers-empty-title">No actors match the current filter.</p>
                    <div class="inline-actions">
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
                  </div>
                }
              >
                <section tabindex={0} aria-labelledby={tableCaptionId} class="table-wrapper">
                  <table class="tokens-table">
                    <caption id={tableCaptionId}>
                      Role Actors &amp; Bearer Tokens ({filteredActors().length})
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">Actor</th>
                        <th scope="col">Role</th>
                        <th scope="col">Status</th>
                        <th scope="col">Token</th>
                        <th scope="col">Scopes</th>
                        <th scope="col">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      <For each={filteredActors()}>
                        {(item) => {
                          const isSelf = () => props.currentActor?.id === item.id;
                          const isBusy = () => busyActorId() === item.id;
                          const confirmingRotate = () => confirmRotateActorId() === item.id;
                          const confirmingRevoke = () => confirmRevokeActorId() === item.id;
                          const revokeDisabled = () =>
                            isBusy() || (isSelf() && props.currentActor?.authSource === "bearer");
                          onCleanup(() => {
                            rotateButtonRefs.delete(item.id);
                            confirmRotateButtonRefs.delete(item.id);
                            revokeButtonRefs.delete(item.id);
                            confirmRevokeButtonRefs.delete(item.id);
                          });

                          return (
                            <tr>
                              <th scope="row">
                                <div class="worker-actor">
                                  <span class="worker-name">
                                    {item.displayName}{" "}
                                    <Show when={isSelf()}>
                                      <span class="pill pill-ready">You</span>
                                    </Show>
                                  </span>
                                  <span class="worker-meta mono">{item.id}</span>
                                </div>
                              </th>
                              <td>
                                <span class="pill pill-role mono" data-role={item.role}>
                                  {item.role}
                                </span>
                              </td>
                              <td>
                                <span
                                  class={item.isActive ? "pill pill-status" : "pill pill-neutral"}
                                  data-status={item.isActive ? "done" : undefined}
                                >
                                  {item.isActive ? "Active" : "Inactive"}
                                </span>
                              </td>
                              <td>
                                <div class="worker-actor">
                                  <Show
                                    when={item.hasToken}
                                    fallback={<span class="worker-meta">No token</span>}
                                  >
                                    <span class="mono">
                                      {item.tokenPrefix
                                        ? `${item.tokenPrefix}…`
                                        : "Configured (legacy)"}
                                    </span>
                                    <Show when={item.tokenRotatedAt}>
                                      {(rotatedAt) => (
                                        <span class="worker-meta">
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
                              <td>
                                <div class="scope-pills">
                                  <For each={item.scopes}>
                                    {(scope) => <span class="pill pill-neutral mono">{scope}</span>}
                                  </For>
                                </div>
                              </td>
                              <td>
                                <Show
                                  when={canWriteActors()}
                                  fallback={<span class="field-hint">Read-only</span>}
                                >
                                  <div class="inline-actions">
                                    <Button
                                      type="button"
                                      size="sm"
                                      disabled={isBusy()}
                                      onClick={() => setDialogState({ mode: "edit", actor: item })}
                                    >
                                      Edit
                                      <span class="visually-hidden"> {item.id}</span>
                                    </Button>

                                    <Show
                                      when={confirmingRotate()}
                                      fallback={
                                        <Button
                                          ref={(el) => {
                                            rotateButtonRefs.set(item.id, el);
                                          }}
                                          type="button"
                                          size="sm"
                                          disabled={isBusy()}
                                          onClick={() => {
                                            setConfirmRevokeActorId(null);
                                            pendingFocus = {
                                              actorId: item.id,
                                              action: "confirm_rotate",
                                            };
                                            setConfirmRotateActorId(item.id);
                                          }}
                                        >
                                          {item.hasToken ? "Rotate Token" : "Issue Token"}
                                          <span class="visually-hidden"> {item.id}</span>
                                        </Button>
                                      }
                                    >
                                      <Button
                                        ref={(el) => {
                                          confirmRotateButtonRefs.set(item.id, el);
                                        }}
                                        type="button"
                                        size="sm"
                                        variant="primary"
                                        disabled={isBusy()}
                                        onClick={() => void handleConfirmRotate(item)}
                                      >
                                        {isBusy() ? "Rotating…" : "Confirm Rotate"}
                                        <span class="visually-hidden"> {item.id}</span>
                                      </Button>
                                      <Button
                                        type="button"
                                        size="sm"
                                        disabled={isBusy()}
                                        onClick={() => {
                                          pendingFocus = { actorId: item.id, action: "rotate" };
                                          setConfirmRotateActorId(null);
                                        }}
                                      >
                                        Cancel
                                      </Button>
                                    </Show>

                                    <Show when={item.hasToken}>
                                      <Show
                                        when={confirmingRevoke()}
                                        fallback={
                                          <Button
                                            ref={(el) => {
                                              revokeButtonRefs.set(item.id, el);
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
                                                actorId: item.id,
                                                action: "confirm_revoke",
                                              };
                                              setConfirmRevokeActorId(item.id);
                                            }}
                                          >
                                            Revoke Token
                                            <span class="visually-hidden"> {item.id}</span>
                                          </Button>
                                        }
                                      >
                                        <Button
                                          ref={(el) => {
                                            confirmRevokeButtonRefs.set(item.id, el);
                                          }}
                                          type="button"
                                          size="sm"
                                          variant="danger"
                                          disabled={revokeDisabled()}
                                          onClick={() => void handleConfirmRevoke(item)}
                                        >
                                          {isBusy() ? "Revoking…" : "Confirm Revoke"}
                                          <span class="visually-hidden"> {item.id}</span>
                                        </Button>
                                        <Button
                                          type="button"
                                          size="sm"
                                          disabled={isBusy()}
                                          onClick={() => {
                                            pendingFocus = { actorId: item.id, action: "revoke" };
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
                                      variant={item.isActive ? "default" : "approve"}
                                      disabled={isBusy() || isSelf()}
                                      title={
                                        isSelf()
                                          ? "Cannot deactivate your own authenticated actor"
                                          : undefined
                                      }
                                      onClick={() => void handleToggleActive(item)}
                                    >
                                      {item.isActive ? "Deactivate" : "Activate"}
                                      <span class="visually-hidden"> {item.id}</span>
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
