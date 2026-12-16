import { AlertCircle, ArrowLeft, Info, Plus, RefreshCw } from "lucide-react";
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
import {
  BANNER_TONE_CLASSES,
  PILL_BASE,
  PILL_NEUTRAL,
  ROLE_PILL_CLASSES,
  STATUS_PILL_CLASSES,
} from "../components/StatusBadge";
import { TokenRevealDialog, type RevealedActorToken } from "../components/TokenRevealDialog";
import { Button } from "../components/ui/Button";
import { cx } from "../components/ui/classes";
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
    <div>
      <a
        href={backHref}
        data-touch-target="true"
        className="inline-flex items-center gap-1.5 rounded-md border border-border-subtle bg-surface px-3 py-1.5 text-xs font-medium text-text-secondary no-underline transition-colors hover:bg-surface-muted hover:text-text-primary"
        onClick={(event) => {
          if (!onNavigateWorkspace || !isPlainLeftClick(event)) {
            return;
          }
          event.preventDefault();
          onNavigateWorkspace();
        }}
      >
        <ArrowLeft className="size-3.5 shrink-0" aria-hidden="true" />
        <span>{backLabel}</span>
      </a>
    </div>
  ) : null;

  if (currentActor && !canReadActors) {
    return (
      <section aria-labelledby={headingId} className="flex flex-col gap-4">
        {backNavigation}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1
                id={headingId}
                className="m-0 text-xl font-semibold tracking-tight text-text-primary"
              >
                Admin — Role Token Management
              </h1>
              <span className={PILL_NEUTRAL}>Global</span>
            </div>
            <p className="mt-0.5 mb-0 text-xs text-text-secondary">
              Manage role-scoped actors and SHA-256 bearer credentials.
            </p>
          </div>
        </div>
        <div
          className={cx(
            "flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
            BANNER_TONE_CLASSES.error
          )}
          data-tone="error"
          role="alert"
        >
          <AlertCircle className="size-4 shrink-0" aria-hidden="true" />
          <span>
            Access denied: actor <span className="font-mono">{currentActor.id}</span> lacks the{" "}
            <span className="font-mono">actors:read</span> scope required to inspect role tokens.
          </span>
        </div>
      </section>
    );
  }

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-5">
      {backNavigation}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1
              id={headingId}
              className="m-0 text-xl font-semibold tracking-tight text-text-primary"
            >
              Admin — Role Token Management
            </h1>
            <span className={PILL_NEUTRAL}>Global</span>
          </div>
          <p className="mt-0.5 mb-0 text-xs text-text-secondary">
            Issue, rotate, scope, and revoke SHA-256 bearer tokens for each control-plane role.
            Separate builder and reviewer actors enforce actor separation.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            onClick={() => void loadActors()}
            disabled={loading}
          >
            <RefreshCw className={cx("size-3.5 shrink-0", loading && "animate-spin")} aria-hidden="true" />
            <span>{loading ? "Refreshing…" : "Refresh"}</span>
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
              <Plus className="size-4 shrink-0" aria-hidden="true" />
              <span>New Role Token</span>
            </Button>
          ) : null}
        </div>
      </div>

      {currentActor && !canWriteActors ? (
        <div
          className={cx(
            "flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
            BANNER_TONE_CLASSES.info
          )}
          data-tone="info"
          role="status"
        >
          <Info className="size-4 shrink-0" aria-hidden="true" />
          <span>
            Read-only mode: actor <span className="font-mono">{currentActor.id}</span> has{" "}
            <span className="font-mono">actors:read</span> without{" "}
            <span className="font-mono">actors:write</span>.
          </span>
        </div>
      ) : null}

      {loadError ? (
        <div
          className={cx(
            "flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
            BANNER_TONE_CLASSES.error
          )}
          data-tone="error"
          role="alert"
        >
          <AlertCircle className="size-4 shrink-0" aria-hidden="true" />
          <span>{loadError}</span>
        </div>
      ) : null}

      {actionError ? (
        <div
          className={cx(
            "flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
            BANNER_TONE_CLASSES.error
          )}
          data-tone="error"
          role="alert"
        >
          <div className="flex items-center gap-2">
            <AlertCircle className="size-4 shrink-0" aria-hidden="true" />
            <span>{actionError}</span>
          </div>
          <Button size="sm" onClick={() => setActionError(null)}>
            Dismiss
          </Button>
        </div>
      ) : null}

      <section
        aria-labelledby={rolesHeadingId}
        className="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id={rolesHeadingId} className="m-0 text-sm font-semibold text-text-primary">
            Control-Plane Roles
          </h2>
          <span className="text-xs text-text-muted tabular-nums">
            {actors.length} total actor(s) · {actors.filter((a) => a.hasToken).length} active/issued
            token(s)
          </span>
        </div>

        <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
          {ACTOR_ROLE_METADATA.map((meta) => {
            const stats = roleCounts.get(meta.role) ?? { total: 0, active: 0, withToken: 0 };
            const isSelected = roleFilter === meta.role;
            return (
              <article
                key={meta.role}
                className={cx(
                  "flex min-w-0 flex-col gap-2.5 rounded-lg border p-3.5 transition-colors forced-colors:data-[selected=true]:border-[Highlight] forced-colors:data-[selected=true]:outline-2 forced-colors:data-[selected=true]:-outline-offset-2 forced-colors:data-[selected=true]:outline-[Highlight]",
                  isSelected
                    ? "border-accent bg-accent-soft/45"
                    : "border-border-subtle bg-canvas"
                )}
                data-selected={isSelected ? "true" : "false"}
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="flex flex-col gap-1">
                    <h3 className="m-0 text-sm font-semibold text-text-primary">{meta.label}</h3>
                    <span
                      className={cx(PILL_BASE, ROLE_PILL_CLASSES[meta.role], "w-fit font-mono")}
                      data-role={meta.role}
                    >
                      {meta.role}
                    </span>
                  </div>
                </div>

                <p className="m-0 text-xs leading-relaxed text-text-secondary">
                  {meta.description}
                </p>

                <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs font-medium tabular-nums text-text-secondary">
                  <span>{stats.total} actor(s)</span>
                  <span>{stats.active} active</span>
                  <span>{stats.withToken} token(s)</span>
                </div>

                <div className="flex flex-wrap gap-1">
                  {meta.defaultScopes.map((scope) => (
                    <span key={scope} className={cx(PILL_NEUTRAL, "font-mono text-[11px]")}>
                      {scope}
                    </span>
                  ))}
                </div>

                <div className="mt-auto flex flex-wrap items-center gap-2 pt-1.5">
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

      <section className="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <fieldset className="m-0 flex min-w-0 flex-wrap items-center gap-1.5 border-0 p-0">
            <legend className="sr-only">Filter by actor role</legend>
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

          <div className="flex flex-1 basis-72 flex-wrap items-center justify-end gap-2">
            <div className="w-40">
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
            </div>

            <TextInput
              id={searchInputId}
              type="search"
              aria-label="Filter actors and tokens"
              placeholder="Filter by actor ID, display name, role, or scope…"
              value={searchQuery}
              onValueChange={setSearchQuery}
              className="min-w-56 flex-1 sm:max-w-80"
            />
          </div>
        </div>

        {loading && actors.length === 0 ? (
          <p className="m-0 text-xs text-text-muted">Loading actors and role tokens…</p>
        ) : actors.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border-strong bg-canvas p-5">
            <p className="m-0 text-sm font-semibold text-text-primary">No actors provisioned yet.</p>
            <p className="mt-1 mb-0 text-xs text-text-muted">
              Create your first role-scoped token for a builder, reviewer, triage, human, or
              system actor.
            </p>
          </div>
        ) : filteredActors.length === 0 ? (
          <div className="flex flex-col items-start gap-2 rounded-lg border border-dashed border-border-strong bg-canvas p-5">
            <p className="m-0 text-sm font-semibold text-text-primary">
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
        ) : (
          <section
            tabIndex={0}
            aria-labelledby={tableCaptionId}
            className="overflow-x-auto rounded-lg border border-border-subtle"
          >
            <table className="w-full border-collapse text-left text-sm">
              <caption
                id={tableCaptionId}
                className="border-b border-border-subtle bg-surface-muted/40 px-4 py-2.5 text-left text-xs font-semibold text-text-secondary"
              >
                Role Actors &amp; Bearer Tokens ({filteredActors.length})
              </caption>
              <thead>
                <tr className="border-b border-border-subtle bg-surface-muted/60 text-xs font-semibold text-text-secondary">
                  <th scope="col" className="px-3.5 py-2.5">
                    Actor
                  </th>
                  <th scope="col" className="px-3.5 py-2.5">
                    Role
                  </th>
                  <th scope="col" className="px-3.5 py-2.5">
                    Status
                  </th>
                  <th scope="col" className="px-3.5 py-2.5">
                    Token
                  </th>
                  <th scope="col" className="px-3.5 py-2.5">
                    Scopes
                  </th>
                  <th scope="col" className="px-3.5 py-2.5">
                    Actions
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle">
                {filteredActors.map((item) => {
                  const isSelf = currentActor?.id === item.id;
                  const isBusy = busyActorId === item.id;
                  const confirmingRotate = confirmRotateActorId === item.id;
                  const confirmingRevoke = confirmRevokeActorId === item.id;
                  const revokeDisabled =
                    isBusy || (isSelf && currentActor?.authSource === "bearer");

                  return (
                    <tr key={item.id} className="transition-colors hover:bg-surface-muted/40">
                      <th scope="row" className="px-3.5 py-2.5 font-normal">
                        <div className="flex flex-col gap-0.5">
                          <span className="font-medium text-text-primary">
                            {item.displayName}{" "}
                            {isSelf ? (
                              <span className={cx(PILL_BASE, STATUS_PILL_CLASSES.ready)}>You</span>
                            ) : null}
                          </span>
                          <span className="font-mono text-xs text-text-muted">{item.id}</span>
                        </div>
                      </th>
                      <td className="px-3.5 py-2.5 whitespace-nowrap">
                        <span
                          className={cx(PILL_BASE, ROLE_PILL_CLASSES[item.role], "font-mono")}
                          data-role={item.role}
                        >
                          {item.role}
                        </span>
                      </td>
                      <td className="px-3.5 py-2.5 whitespace-nowrap">
                        <span
                          className={
                            item.isActive
                              ? cx(PILL_BASE, STATUS_PILL_CLASSES.done)
                              : PILL_NEUTRAL
                          }
                          data-status={item.isActive ? "done" : undefined}
                        >
                          {item.isActive ? "Active" : "Inactive"}
                        </span>
                      </td>
                      <td className="px-3.5 py-2.5">
                        <div className="flex flex-col gap-0.5">
                          {item.hasToken ? (
                            <>
                              <span className="font-mono text-xs text-text-primary">
                                {item.tokenPrefix
                                  ? `${item.tokenPrefix}…`
                                  : "Configured (legacy)"}
                              </span>
                              {item.tokenRotatedAt ? (
                                <span className="text-xs text-text-muted">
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
                            <span className="text-xs text-text-muted">No token</span>
                          )}
                        </div>
                      </td>
                      <td className="px-3.5 py-2.5">
                        <div className="flex flex-wrap gap-1">
                          {item.scopes.map((scope) => (
                            <span key={scope} className={cx(PILL_NEUTRAL, "font-mono text-[11px]")}>
                              {scope}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td className="px-3.5 py-2.5">
                        {canWriteActors ? (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Button
                              type="button"
                              size="sm"
                              disabled={isBusy}
                              onClick={() => setDialogState({ mode: "edit", actor: item })}
                            >
                              Edit
                              <span className="sr-only"> {item.id}</span>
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
                                  <span className="sr-only"> {item.id}</span>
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
                                <span className="sr-only"> {item.id}</span>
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
                                    <span className="sr-only"> {item.id}</span>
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
                                  <span className="sr-only"> {item.id}</span>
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
                              <span className="sr-only"> {item.id}</span>
                            </Button>
                          </div>
                        ) : (
                          <span className="text-xs text-text-muted">Read-only</span>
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
