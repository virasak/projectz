import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ACTOR_ROLE_METADATA,
  fetchActors,
  hasScope,
  revokeActorToken,
  rotateActorToken,
  updateActorRecord,
  type ActorRecord,
  type ActorRole,
  type AuthenticatedActor,
} from "../api";
import { ActorTokenDialog } from "../components/ActorTokenDialog";
import { TokenRevealDialog, type RevealedActorToken } from "../components/TokenRevealDialog";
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
  | { mode: "create"; initialRole: ActorRole }
  | { mode: "edit"; actor: ActorRecord }
  | null;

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
  return (
    value === "all" ||
    value === "active" ||
    value === "inactive" ||
    value === "no_token"
  );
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
export function AdminTokensView({
  currentActor,
  projectKey = null,
  refreshNonce = 0,
  backHref,
  backLabel = "Back to Workspace",
  onNavigateWorkspace,
  initialActors,
  onMutated,
}: AdminTokensViewProps) {
  const headingId = useId();
  const rolesHeadingId = useId();
  const tableCaptionId = useId();
  const searchInputId = useId();

  const canReadActors = currentActor !== null && hasScope(currentActor, "actors:read");
  const canWriteActors = currentActor !== null && hasScope(currentActor, "actors:write");

  const [actors, setActors] = useState<ActorRecord[]>(() =>
    initialActors ? [...initialActors] : []
  );
  const [loading, setLoading] = useState(() => initialActors === undefined && canReadActors);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [roleFilter, setRoleFilter] = useState<ActorRole | "all">("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [dialogState, setDialogState] = useState<DialogState>(null);
  const [revealedToken, setRevealedToken] = useState<RevealedActorToken | null>(null);
  const [confirmRotateActorId, setConfirmRotateActorId] = useState<string | null>(null);
  const [confirmRevokeActorId, setConfirmRevokeActorId] = useState<string | null>(null);
  const [busyActorId, setBusyActorId] = useState<string | null>(null);

  const rotateButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const confirmRotateButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const revokeButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const confirmRevokeButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const pendingFocusRef = useRef<PendingFocusTarget | null>(null);
  const initialActorsProvidedRef = useRef(initialActors !== undefined);

  const loadActors = useCallback(async () => {
    if (!canReadActors) {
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
  }, [canReadActors]);

  useEffect(() => {
    if (initialActorsProvidedRef.current && refreshNonce === 0) {
      return;
    }
    void loadActors();
  }, [loadActors, refreshNonce]);

  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending) {
      return;
    }
    if (pending.action === "confirm_rotate" && confirmRotateActorId === pending.actorId) {
      confirmRotateButtonRefs.current.get(pending.actorId)?.focus();
      pendingFocusRef.current = null;
      return;
    }
    if (pending.action === "rotate" && confirmRotateActorId === null) {
      rotateButtonRefs.current.get(pending.actorId)?.focus();
      pendingFocusRef.current = null;
      return;
    }
    if (pending.action === "confirm_revoke" && confirmRevokeActorId === pending.actorId) {
      confirmRevokeButtonRefs.current.get(pending.actorId)?.focus();
      pendingFocusRef.current = null;
      return;
    }
    if (pending.action === "revoke" && confirmRevokeActorId === null) {
      revokeButtonRefs.current.get(pending.actorId)?.focus();
      pendingFocusRef.current = null;
    }
  }, [confirmRotateActorId, confirmRevokeActorId]);

  const roleCounts = useMemo(() => {
    const map = new Map<
      ActorRole,
      { total: number; active: number; withToken: number }
    >();
    for (const meta of ACTOR_ROLE_METADATA) {
      map.set(meta.role, { total: 0, active: 0, withToken: 0 });
    }
    for (const item of actors) {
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
  }, [actors]);

  const filteredActors = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    return actors.filter((item) => {
      if (roleFilter !== "all" && item.role !== roleFilter) {
        return false;
      }
      if (statusFilter === "active" && !item.isActive) {
        return false;
      }
      if (statusFilter === "inactive" && item.isActive) {
        return false;
      }
      if (statusFilter === "no_token" && item.hasToken) {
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
  }, [actors, roleFilter, statusFilter, searchQuery]);

  const handleCreated = async (result: { actor: ActorRecord; token: string }) => {
    setActors((prev) => upsertActorInList(prev, result.actor));
    setActionError(null);
    setRevealedToken({
      actor: result.actor,
      token: result.token,
      mode: "created",
    });
    await onMutated?.(`Created ${getRoleShortLabel(result.actor.role)} token for ${result.actor.id}`);
  };

  const handleUpdated = async (updated: ActorRecord) => {
    setActors((prev) => upsertActorInList(prev, updated));
    setActionError(null);
    await onMutated?.(`Updated actor ${updated.id}`);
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
      await onMutated?.(`Rotated bearer token for ${target.id}`);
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
      await onMutated?.(`Revoked bearer token for ${target.id}`);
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
      await onMutated?.(
        `${updated.isActive ? "Activated" : "Deactivated"} actor ${updated.id}`
      );
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : "Failed to update actor status");
    } finally {
      setBusyActorId(null);
    }
  };

  const backNavigation = backHref ? (
    <div className="admin-back-row">
      <a
        href={backHref}
        className="ticket-back-link"
        onClick={(event) => {
          if (!onNavigateWorkspace || !isPlainLeftClick(event)) {
            return;
          }
          event.preventDefault();
          onNavigateWorkspace();
        }}
      >
        ← {backLabel}
      </a>
    </div>
  ) : null;

  if (currentActor && !canReadActors) {
    return (
      <section aria-labelledby={headingId} className="settings-layout">
        {backNavigation}
        <div className="page-header">
          <div>
            <div className="admin-title-row">
              <h1 id={headingId}>Admin — Role Token Management</h1>
              <span className="pill pill-neutral">Global</span>
            </div>
            <p className="page-subtitle">
              Manage role-scoped actors and SHA-256 bearer credentials.
            </p>
          </div>
        </div>
        <div className="status-banner" data-tone="error" role="alert">
          <span>
            Access denied: actor <span className="mono">{currentActor.id}</span> lacks the{" "}
            <span className="mono">actors:read</span> scope required to inspect role tokens.
          </span>
        </div>
      </section>
    );
  }

  return (
    <section aria-labelledby={headingId} className="admin-tokens-layout">
      {backNavigation}
      <div className="page-header">
        <div>
          <div className="admin-title-row">
            <h1 id={headingId}>Admin — Role Token Management</h1>
            <span className="pill pill-neutral">Global</span>
          </div>
          <p className="page-subtitle">
            Issue, rotate, scope, and revoke SHA-256 bearer tokens for each control-plane role.
            Separate builder and reviewer actors enforce actor separation.
          </p>
        </div>

        <div className="inline-actions">
          <Button
            type="button"
            onClick={() => void loadActors()}
            disabled={loading}
          >
            {loading ? "Refreshing…" : "Refresh"}
          </Button>
          {canWriteActors ? (
            <Button
              type="button"
              variant="primary"
              onClick={() =>
                setDialogState({
                  mode: "create",
                  initialRole: roleFilter === "all" ? "builder_agent" : roleFilter,
                })
              }
            >
              New Role Token
            </Button>
          ) : null}
        </div>
      </div>

      {currentActor && !canWriteActors ? (
        <div className="status-banner" data-tone="info" role="status">
          <span>
            Read-only mode: actor <span className="mono">{currentActor.id}</span> has{" "}
            <span className="mono">actors:read</span> without{" "}
            <span className="mono">actors:write</span>.
          </span>
        </div>
      ) : null}

      {loadError ? (
        <div className="status-banner" data-tone="error" role="alert">
          <span>{loadError}</span>
        </div>
      ) : null}

      {actionError ? (
        <div className="status-banner" data-tone="error" role="alert">
          <span>{actionError}</span>
          <Button size="sm" onClick={() => setActionError(null)}>
            Dismiss
          </Button>
        </div>
      ) : null}

      <section aria-labelledby={rolesHeadingId} className="settings-card">
        <div className="field-label-row">
          <h2 id={rolesHeadingId}>Control-Plane Roles</h2>
          <span className="field-hint">
            {actors.length} total actor(s) · {actors.filter((a) => a.hasToken).length} active/issued
            token(s)
          </span>
        </div>

        <div className="role-cards-grid">
          {ACTOR_ROLE_METADATA.map((meta) => {
            const stats = roleCounts.get(meta.role) ?? { total: 0, active: 0, withToken: 0 };
            const isSelected = roleFilter === meta.role;
            return (
              <article
                key={meta.role}
                className="role-card"
                data-selected={isSelected ? "true" : "false"}
              >
                <div className="role-card-header">
                  <div>
                    <h3>{meta.label}</h3>
                    <span className="pill pill-role mono" data-role={meta.role}>
                      {meta.role}
                    </span>
                  </div>
                </div>

                <p className="role-card-description">{meta.description}</p>

                <div className="role-card-stats tabular">
                  <span>{stats.total} actor(s)</span>
                  <span>{stats.active} active</span>
                  <span>{stats.withToken} token(s)</span>
                </div>

                <div className="scope-pills">
                  {meta.defaultScopes.map((scope) => (
                    <span key={scope} className="pill pill-neutral mono">
                      {scope}
                    </span>
                  ))}
                </div>

                <div className="role-card-actions">
                  <Button
                    type="button"
                    size="sm"
                    variant={isSelected ? "primary" : "default"}
                    aria-pressed={isSelected}
                    onClick={() =>
                      setRoleFilter((prev) => (prev === meta.role ? "all" : meta.role))
                    }
                  >
                    {isSelected ? "Showing Role" : "Filter Role"}
                  </Button>
                  {canWriteActors ? (
                    <Button
                      type="button"
                      size="sm"
                      onClick={() =>
                        setDialogState({ mode: "create", initialRole: meta.role })
                      }
                    >
                      + New {meta.shortLabel} Token
                    </Button>
                  ) : null}
                </div>
              </article>
            );
          })}
        </div>
      </section>

      <section className="settings-card">
        <div className="tokens-toolbar">
          <fieldset className="tokens-filter-chips">
            <legend className="visually-hidden">Filter by actor role</legend>
            <Button
              type="button"
              size="sm"
              variant={roleFilter === "all" ? "primary" : "default"}
              aria-pressed={roleFilter === "all"}
              onClick={() => setRoleFilter("all")}
            >
              All Roles ({actors.length})
            </Button>
            {ACTOR_ROLE_METADATA.map((meta) => {
              const count = roleCounts.get(meta.role)?.total ?? 0;
              const selected = roleFilter === meta.role;
              return (
                <Button
                  key={meta.role}
                  type="button"
                  size="sm"
                  variant={selected ? "primary" : "default"}
                  aria-pressed={selected}
                  onClick={() => setRoleFilter(meta.role)}
                >
                  {meta.shortLabel} ({count})
                </Button>
              );
            })}
          </fieldset>

          <div className="tokens-toolbar-inputs">
            <Select
              ariaLabel="Filter by token status"
              value={statusFilter}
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
              value={searchQuery}
              onValueChange={setSearchQuery}
              className="tokens-search-input"
            />
          </div>
        </div>

        {loading && actors.length === 0 ? (
          <p className="field-hint">Loading actors and role tokens…</p>
        ) : actors.length === 0 ? (
          <div className="workers-empty-hint">
            <p className="workers-empty-title">No actors provisioned yet.</p>
            <p className="field-hint">
              Create your first role-scoped token for a builder, reviewer, triage, human, or
              system actor.
            </p>
          </div>
        ) : filteredActors.length === 0 ? (
          <div className="workers-empty-hint">
            <p className="workers-empty-title">No actors match the current filter.</p>
            <div className="inline-actions">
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
        ) : (
          <section tabIndex={0} aria-labelledby={tableCaptionId} className="table-wrapper">
            <table className="tokens-table">
              <caption id={tableCaptionId}>
                Role Actors &amp; Bearer Tokens ({filteredActors.length})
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
                {filteredActors.map((item) => {
                  const isSelf = currentActor?.id === item.id;
                  const isBusy = busyActorId === item.id;
                  const confirmingRotate = confirmRotateActorId === item.id;
                  const confirmingRevoke = confirmRevokeActorId === item.id;
                  const revokeDisabled =
                    isBusy || (isSelf && currentActor?.authSource === "bearer");

                  return (
                    <tr key={item.id}>
                      <th scope="row">
                        <div className="worker-actor">
                          <span className="worker-name">
                            {item.displayName}{" "}
                            {isSelf ? <span className="pill pill-ready">You</span> : null}
                          </span>
                          <span className="worker-meta mono">{item.id}</span>
                        </div>
                      </th>
                      <td>
                        <span className="pill pill-role mono" data-role={item.role}>
                          {item.role}
                        </span>
                      </td>
                      <td>
                        <span
                          className={item.isActive ? "pill pill-status" : "pill pill-neutral"}
                          data-status={item.isActive ? "done" : undefined}
                        >
                          {item.isActive ? "Active" : "Inactive"}
                        </span>
                      </td>
                      <td>
                        <div className="worker-actor">
                          {item.hasToken ? (
                            <>
                              <span className="mono">
                                {item.tokenPrefix
                                  ? `${item.tokenPrefix}…`
                                  : "Configured (legacy)"}
                              </span>
                              {item.tokenRotatedAt ? (
                                <span className="worker-meta">
                                  Issued{" "}
                                  <time
                                    dateTime={item.tokenRotatedAt}
                                    title={item.tokenRotatedAt}
                                  >
                                    {formatTimestamp(item.tokenRotatedAt)}
                                  </time>
                                </span>
                              ) : null}
                            </>
                          ) : (
                            <span className="worker-meta">No token</span>
                          )}
                        </div>
                      </td>
                      <td>
                        <div className="scope-pills">
                          {item.scopes.map((scope) => (
                            <span key={scope} className="pill pill-neutral mono">
                              {scope}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td>
                        {canWriteActors ? (
                          <div className="inline-actions">
                            <Button
                              type="button"
                              size="sm"
                              disabled={isBusy}
                              onClick={() => setDialogState({ mode: "edit", actor: item })}
                            >
                              Edit
                              <span className="visually-hidden"> {item.id}</span>
                            </Button>

                            {confirmingRotate ? (
                              <>
                                <Button
                                  ref={(el) => {
                                    if (el) {
                                      confirmRotateButtonRefs.current.set(item.id, el);
                                    } else {
                                      confirmRotateButtonRefs.current.delete(item.id);
                                    }
                                  }}
                                  type="button"
                                  size="sm"
                                  variant="primary"
                                  disabled={isBusy}
                                  onClick={() => void handleConfirmRotate(item)}
                                >
                                  {isBusy ? "Rotating…" : "Confirm Rotate"}
                                  <span className="visually-hidden"> {item.id}</span>
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  disabled={isBusy}
                                  onClick={() => {
                                    pendingFocusRef.current = {
                                      actorId: item.id,
                                      action: "rotate",
                                    };
                                    setConfirmRotateActorId(null);
                                  }}
                                >
                                  Cancel
                                </Button>
                              </>
                            ) : (
                              <Button
                                ref={(el) => {
                                  if (el) {
                                    rotateButtonRefs.current.set(item.id, el);
                                  } else {
                                    rotateButtonRefs.current.delete(item.id);
                                  }
                                }}
                                type="button"
                                size="sm"
                                disabled={isBusy}
                                onClick={() => {
                                  setConfirmRevokeActorId(null);
                                  pendingFocusRef.current = {
                                    actorId: item.id,
                                    action: "confirm_rotate",
                                  };
                                  setConfirmRotateActorId(item.id);
                                }}
                              >
                                {item.hasToken ? "Rotate Token" : "Issue Token"}
                                <span className="visually-hidden"> {item.id}</span>
                              </Button>
                            )}

                            {item.hasToken ? (
                              confirmingRevoke ? (
                                <>
                                  <Button
                                    ref={(el) => {
                                      if (el) {
                                        confirmRevokeButtonRefs.current.set(item.id, el);
                                      } else {
                                        confirmRevokeButtonRefs.current.delete(item.id);
                                      }
                                    }}
                                    type="button"
                                    size="sm"
                                    variant="danger"
                                    disabled={revokeDisabled}
                                    onClick={() => void handleConfirmRevoke(item)}
                                  >
                                    {isBusy ? "Revoking…" : "Confirm Revoke"}
                                    <span className="visually-hidden"> {item.id}</span>
                                  </Button>
                                  <Button
                                    type="button"
                                    size="sm"
                                    disabled={isBusy}
                                    onClick={() => {
                                      pendingFocusRef.current = {
                                        actorId: item.id,
                                        action: "revoke",
                                      };
                                      setConfirmRevokeActorId(null);
                                    }}
                                  >
                                    Cancel
                                  </Button>
                                </>
                              ) : (
                                <Button
                                  ref={(el) => {
                                    if (el) {
                                      revokeButtonRefs.current.set(item.id, el);
                                    } else {
                                      revokeButtonRefs.current.delete(item.id);
                                    }
                                  }}
                                  type="button"
                                  size="sm"
                                  variant="danger"
                                  disabled={revokeDisabled}
                                  title={
                                    isSelf && currentActor?.authSource === "bearer"
                                      ? "Cannot revoke your own active bearer token"
                                      : undefined
                                  }
                                  onClick={() => {
                                    setConfirmRotateActorId(null);
                                    pendingFocusRef.current = {
                                      actorId: item.id,
                                      action: "confirm_revoke",
                                    };
                                    setConfirmRevokeActorId(item.id);
                                  }}
                                >
                                  Revoke Token
                                  <span className="visually-hidden"> {item.id}</span>
                                </Button>
                              )
                            ) : null}

                            <Button
                              type="button"
                              size="sm"
                              variant={item.isActive ? "default" : "approve"}
                              disabled={isBusy || isSelf}
                              title={
                                isSelf
                                  ? "Cannot deactivate your own authenticated actor"
                                  : undefined
                              }
                              onClick={() => void handleToggleActive(item)}
                            >
                              {item.isActive ? "Deactivate" : "Activate"}
                              <span className="visually-hidden"> {item.id}</span>
                            </Button>
                          </div>
                        ) : (
                          <span className="field-hint">Read-only</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </section>
        )}
      </section>

      <ActorTokenDialog
        open={dialogState !== null}
        mode={dialogState?.mode ?? "create"}
        initialRole={dialogState?.mode === "create" ? dialogState.initialRole : undefined}
        editingActor={dialogState?.mode === "edit" ? dialogState.actor : null}
        isSelf={
          dialogState?.mode === "edit" &&
          currentActor !== null &&
          dialogState.actor.id === currentActor.id
        }
        onClose={() => setDialogState(null)}
        onCreated={handleCreated}
        onUpdated={handleUpdated}
      />

      <TokenRevealDialog
        open={revealedToken !== null}
        revealed={revealedToken}
        projectKey={projectKey}
        onClose={() => setRevealedToken(null)}
      />
    </section>
  );
}
