import {
  createEffect,
  createMemo,
  createSignal,
  createStore,
  createUniqueId,
  For,
  Show,
  untrack,
} from "solid-js";
import {
  ACTOR_ROLE_METADATA,
  type ActorRole,
  type ActorScope,
  ApiError,
  type ApproveDeviceEnrollmentInput,
  type AuthenticatedActor,
  approveDeviceEnrollment,
  type DeviceEnrollmentStatus,
  type DeviceEnrollmentSummary,
  denyDeviceEnrollment,
  fetchDeviceEnrollment,
  fetchDeviceEnrollments,
  formatUserCode,
  hasScope,
  normalizeUserCode,
  type ProjectRecord,
  ROLE_DEFAULT_SCOPES,
  SCOPE_GROUPS,
} from "../api";
import {
  BANNER_TONE_CLASSES,
  formatCountdown,
  PILL_BASE,
  PILL_NEUTRAL,
  ROLE_PILL_CLASSES,
  STATUS_PILL_CLASSES,
} from "../components/StatusBadge";
import { Button } from "../components/ui/Button";
import { cx } from "../components/ui/classes";
import {
  CheckboxRow,
  Field,
  FieldDescription,
  FieldLabel,
  FieldLegend,
  FieldSet,
  TextInput,
} from "../components/ui/Field";
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  Clock,
  Fingerprint,
  Info,
  KeyRound,
  Laptop,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from "../components/ui/icons";
import { Select, type SelectOption } from "../components/ui/Select";
import { isActorRole } from "../lib/actorTokenValidation";
import { createNowClock } from "../lib/clock";
import { buildDevicePath, isPlainLeftClick } from "../router";

export interface DeviceApprovalViewProps {
  code: string | null;
  currentActor: AuthenticatedActor | null;
  projects: readonly ProjectRecord[];
  refreshNonce?: number;
  backHref?: string;
  backLabel?: string;
  onNavigateWorkspace?: () => void;
  onNavigateDevice?: (code: string | null) => void;
  onNavigateAdmin?: () => void;
  initialEnrollment?: DeviceEnrollmentSummary | null;
  initialPending?: readonly DeviceEnrollmentSummary[];
  onMutated?: (message: string) => Promise<void> | void;
}

interface EnrollmentDataState {
  enrollment: DeviceEnrollmentSummary | null;
  loading: boolean;
  notFound: boolean;
  loadError: string | null;
  pending: DeviceEnrollmentSummary[];
  pendingLoading: boolean;
  pendingError: string | null;
  actionError: string | null;
  submittingAction: "approve" | "deny" | null;
}

interface ApprovalFormState {
  displayName: string;
  actorId: string;
  role: ActorRole;
  projectId: string;
  scopes: ActorScope[];
  scopesCustomized: boolean;
  decisionNote: string;
}

const ROLE_SELECT_OPTIONS: readonly SelectOption[] = ACTOR_ROLE_METADATA.map((meta) => ({
  value: meta.role,
  label: `${meta.label} (${meta.role})`,
}));

const ENROLLMENT_STATUS_BADGE: Record<DeviceEnrollmentStatus, { label: string; classes: string }> =
  {
    pending: { label: "Pending Approval", classes: STATUS_PILL_CLASSES.awaiting_human_approval },
    approved: { label: "Approved", classes: STATUS_PILL_CLASSES.done },
    consumed: { label: "Connected", classes: STATUS_PILL_CLASSES.done },
    denied: { label: "Denied", classes: STATUS_PILL_CLASSES.quarantined },
    expired: { label: "Expired", classes: STATUS_PILL_CLASSES.blocked },
  };

const HIGH_PRIVILEGE_SCOPES: ReadonlySet<string> = new Set(["*", "actors:write", "actors:*"]);

function formatShortFingerprint(fingerprint: string): string {
  if (fingerprint.startsWith("SHA256:") && fingerprint.length > 17) {
    return `${fingerprint.slice(0, 15)}…`;
  }
  return fingerprint.length > 18 ? `${fingerprint.slice(0, 15)}…` : fingerprint;
}

function formatCodeDraft(raw: string): string {
  const cleaned = normalizeUserCode(raw)
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 8);
  if (cleaned.length > 4) {
    return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
  }
  return cleaned;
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

function resolveDefaultRole(enrollment: DeviceEnrollmentSummary): ActorRole {
  if (enrollment.requestedRole === "reviewer") {
    return "reviewer_agent";
  }
  if (enrollment.requestedRole === "pm") {
    return "triage_agent";
  }
  return "builder_agent";
}

function getRequestedRolePillClass(requestedRole: DeviceEnrollmentSummary["requestedRole"]): string {
  if (requestedRole === "reviewer") {
    return ROLE_PILL_CLASSES.reviewer_agent;
  }
  if (requestedRole === "pm") {
    return ROLE_PILL_CLASSES.triage_agent;
  }
  return ROLE_PILL_CLASSES.builder_agent;
}

function resolveMatchedProjectId(
  requestedProject: string | null,
  projects: readonly ProjectRecord[]
): string {
  if (!requestedProject) {
    return "";
  }
  const needle = requestedProject.trim().toLowerCase();
  const match = projects.find(
    (project) => project.id.toLowerCase() === needle || project.key.toLowerCase() === needle
  );
  return match?.id ?? "";
}

function buildInitialForm(
  enrollment: DeviceEnrollmentSummary,
  projects: readonly ProjectRecord[]
): ApprovalFormState {
  const role = resolveDefaultRole(enrollment);
  return {
    displayName: enrollment.deviceName,
    actorId: "",
    role,
    projectId: resolveMatchedProjectId(enrollment.requestedProject, projects),
    scopes: [...ROLE_DEFAULT_SCOPES[role]],
    scopesCustomized: false,
    decisionNote: "",
  };
}

function isNotFoundError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 404;
}

export function DeviceApprovalView(props: DeviceApprovalViewProps) {
  const headingId = createUniqueId();
  const formId = createUniqueId();
  const manualCodeInputId = createUniqueId();
  const displayNameInputId = createUniqueId();
  const actorIdInputId = createUniqueId();
  const roleSelectId = createUniqueId();
  const projectSelectId = createUniqueId();
  const decisionNoteInputId = createUniqueId();
  const pendingHeadingId = createUniqueId();
  const scopesPanelId = createUniqueId();

  const initialEnrollment = untrack(() => props.initialEnrollment);
  const initialEnrollmentProvided = initialEnrollment !== undefined;
  const initialPending = untrack(() => props.initialPending);
  const initialPendingProvided = initialPending !== undefined;
  const initialCode = untrack(() => props.code);
  const initialProjects = untrack(() => props.projects);

  const [manualCode, setManualCode] = createSignal<string | null>(null);
  const [manualInput, setManualInput] = createSignal("");
  const [scopesExpanded, setScopesExpanded] = createSignal(false);

  const effectiveCode = createMemo<string | null>(() => props.code ?? manualCode());
  const canWriteActors = () =>
    props.currentActor !== null && hasScope(props.currentActor, "actors:write");

  const [data, setData] = createStore<EnrollmentDataState>({
    enrollment: initialEnrollment ?? null,
    loading: !initialEnrollmentProvided && Boolean(initialCode),
    notFound: false,
    loadError: null,
    pending: initialPending ? [...initialPending] : [],
    pendingLoading: !initialPendingProvided && !initialCode,
    pendingError: null,
    actionError: null,
    submittingAction: null,
  });

  const [form, setForm] = createStore<ApprovalFormState>(
    initialEnrollment
      ? buildInitialForm(initialEnrollment, initialProjects)
      : {
          displayName: "",
          actorId: "",
          role: "builder_agent",
          projectId: "",
          scopes: [...ROLE_DEFAULT_SCOPES.builder_agent],
          scopesCustomized: false,
          decisionNote: "",
        }
  );

  let lastSeededEnrollmentKey = initialEnrollment
    ? `${initialEnrollment.id}:${initialEnrollment.updatedAt}`
    : "";

  const resetFormFromEnrollment = (enrollment: DeviceEnrollmentSummary) => {
    const next = buildInitialForm(enrollment, untrack(() => props.projects));
    setForm((draft) => {
      draft.displayName = next.displayName;
      draft.actorId = next.actorId;
      draft.role = next.role;
      draft.projectId = next.projectId;
      draft.scopes = next.scopes;
      draft.scopesCustomized = next.scopesCustomized;
      draft.decisionNote = next.decisionNote;
    });
    lastSeededEnrollmentKey = `${enrollment.id}:${enrollment.updatedAt}`;
  };

  createEffect(
    () => props.code,
    (nextPropCode) => {
      if (nextPropCode !== null) {
        setManualCode(null);
      }
    }
  );

  const loadEnrollment = async (code: string) => {
    setData((draft) => {
      draft.loading = true;
      draft.notFound = false;
      draft.loadError = null;
      draft.actionError = null;
    });
    try {
      const enrollment = await fetchDeviceEnrollment(code);
      setData((draft) => {
        draft.enrollment = enrollment;
        draft.notFound = false;
      });
      const seedKey = `${enrollment.id}:${enrollment.updatedAt}`;
      if (seedKey !== lastSeededEnrollmentKey) {
        resetFormFromEnrollment(enrollment);
      }
    } catch (err: unknown) {
      if (isNotFoundError(err)) {
        setData((draft) => {
          draft.enrollment = null;
          draft.notFound = true;
          draft.loadError = null;
        });
      } else {
        const message =
          err instanceof Error ? err.message : "Failed to load device authorization request";
        setData((draft) => {
          draft.enrollment = null;
          draft.notFound = false;
          draft.loadError = message;
        });
      }
    } finally {
      setData((draft) => {
        draft.loading = false;
      });
    }
  };

  const loadPending = async () => {
    setData((draft) => {
      draft.pendingLoading = true;
      draft.pendingError = null;
    });
    try {
      const list = await fetchDeviceEnrollments("pending");
      setData((draft) => {
        draft.pending = list;
      });
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : "Failed to load pending device requests";
      setData((draft) => {
        draft.pendingError = message;
      });
    } finally {
      setData((draft) => {
        draft.pendingLoading = false;
      });
    }
  };

  let initialLoadSkipped = false;
  const loadKey = createMemo(() => `${effectiveCode() ?? ""}\0${props.refreshNonce ?? 0}`);

  createEffect(loadKey, () => {
    const code = untrack(effectiveCode);
    const nonce = untrack(() => props.refreshNonce ?? 0);
    if (!initialLoadSkipped && nonce === 0) {
      initialLoadSkipped = true;
      if (code && initialEnrollmentProvided) {
        return;
      }
      if (!code && initialPendingProvided) {
        return;
      }
    }
    if (code) {
      void loadEnrollment(code);
    } else {
      setData((draft) => {
        draft.enrollment = null;
        draft.notFound = false;
        draft.loadError = null;
        draft.actionError = null;
        draft.loading = false;
      });
      void loadPending();
    }
  });

  const projectOptions = createMemo<readonly SelectOption[]>(() => [
    { value: "", label: "No default project" },
    ...props.projects.map((project) => ({
      value: project.id,
      label: `${project.key} — ${project.name}`,
    })),
  ]);

  const clockActive = createMemo(
    () =>
      data.enrollment?.status === "pending" ||
      (!effectiveCode() && data.pending.length > 0)
  );
  const nowMs = createNowClock(clockActive);

  const hasHighPrivilegeScope = createMemo(() =>
    form.scopes.some((scope) => HIGH_PRIVILEGE_SCOPES.has(scope))
  );

  const goToDevice = (nextCode: string | null) => {
    if (props.onNavigateDevice) {
      props.onNavigateDevice(nextCode);
    } else {
      setManualCode(nextCode);
    }
  };

  const handleManualSubmit = (event: SubmitEvent) => {
    event.preventDefault();
    const normalized = normalizeUserCode(manualInput());
    if (!normalized) {
      return;
    }
    const formatted = formatUserCode(normalized);
    setManualInput(formatted);
    goToDevice(formatted);
  };

  const handleRoleChange = (nextVal: string) => {
    if (!isActorRole(nextVal)) {
      return;
    }
    setForm((draft) => {
      draft.role = nextVal;
      if (!draft.scopesCustomized) {
        draft.scopes = [...ROLE_DEFAULT_SCOPES[nextVal]];
      }
    });
    setData((draft) => {
      draft.actionError = null;
    });
  };

  const handleToggleScope = (scope: ActorScope, checked: boolean) => {
    setForm((draft) => {
      draft.scopesCustomized = true;
      const idx = draft.scopes.indexOf(scope);
      if (checked && idx < 0) {
        draft.scopes.push(scope);
      } else if (!checked && idx >= 0) {
        draft.scopes.splice(idx, 1);
      }
    });
    setData((draft) => {
      draft.actionError = null;
    });
  };

  const handleApplyRoleDefaults = () => {
    setForm((draft) => {
      draft.scopes = [...ROLE_DEFAULT_SCOPES[draft.role]];
      draft.scopesCustomized = false;
    });
    setData((draft) => {
      draft.actionError = null;
    });
  };

  const handleApprove = async (event: SubmitEvent) => {
    event.preventDefault();
    const current = data.enrollment;
    const targetCode = effectiveCode();
    if (!current || !targetCode || current.status !== "pending") {
      return;
    }
    if (form.scopes.length === 0) {
      setData((draft) => {
        draft.actionError = "Select at least one permission scope before approving.";
      });
      return;
    }
    const payload: ApproveDeviceEnrollmentInput = {
      role: form.role,
      scopes: [...form.scopes],
      projectId: form.projectId.length > 0 ? form.projectId : null,
    };
    const trimmedName = form.displayName.trim();
    if (trimmedName.length > 0) {
      payload.displayName = trimmedName;
    }
    const trimmedActorId = form.actorId.trim();
    if (trimmedActorId.length > 0) {
      payload.actorId = trimmedActorId;
    }
    const trimmedNote = form.decisionNote.trim();
    if (trimmedNote.length > 0) {
      payload.decisionNote = trimmedNote;
    }

    setData((draft) => {
      draft.submittingAction = "approve";
      draft.actionError = null;
    });
    try {
      const result = await approveDeviceEnrollment(targetCode, payload);
      setData((draft) => {
        draft.enrollment = result.enrollment;
      });
      await props.onMutated?.(
        `Approved device ${result.enrollment.deviceName} as ${result.actor.id}`
      );
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : "Failed to approve device authorization request";
      setData((draft) => {
        draft.actionError = message;
      });
    } finally {
      setData((draft) => {
        draft.submittingAction = null;
      });
    }
  };

  const handleDeny = async () => {
    const current = data.enrollment;
    const targetCode = effectiveCode();
    if (!current || !targetCode || current.status !== "pending") {
      return;
    }
    const trimmedNote = form.decisionNote.trim();
    setData((draft) => {
      draft.submittingAction = "deny";
      draft.actionError = null;
    });
    try {
      const result = await denyDeviceEnrollment(
        targetCode,
        trimmedNote.length > 0 ? { decisionNote: trimmedNote } : undefined
      );
      setData((draft) => {
        draft.enrollment = result.enrollment;
      });
      await props.onMutated?.(`Denied device request ${formatUserCode(result.enrollment.userCode)}`);
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : "Failed to deny device authorization request";
      setData((draft) => {
        draft.actionError = message;
      });
    } finally {
      setData((draft) => {
        draft.submittingAction = null;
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
    <section aria-labelledby={headingId} class="mx-auto flex w-full max-w-4xl flex-col gap-5">
      <BackNavigation />

      <div class="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div class="flex flex-wrap items-center gap-2">
            <h1 id={headingId} class="m-0 text-xl font-semibold tracking-tight text-text-primary">
              Authorize Worker Device
            </h1>
            <span class={PILL_NEUTRAL}>Device Auth</span>
          </div>
          <p class="mt-0.5 mb-0 text-xs text-text-secondary">
            Verify the enrollment code and public key fingerprint printed by{" "}
            <span class="font-mono">projectz-worker setup</span> before issuing scoped credentials.
          </p>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <Show when={effectiveCode()}>
            {(code) => (
              <>
                <a
                  href={buildDevicePath(null)}
                  class="inline-flex h-8 items-center rounded-md border border-border-subtle bg-surface px-2.5 text-xs font-medium text-text-primary no-underline transition-colors hover:border-border-strong hover:bg-surface-muted"
                  onClick={(event) => {
                    if (!isPlainLeftClick(event)) {
                      return;
                    }
                    event.preventDefault();
                    goToDevice(null);
                  }}
                >
                  Enter Another Code
                </a>
                <Button
                  type="button"
                  size="sm"
                  disabled={data.loading}
                  onClick={() => void loadEnrollment(code())}
                >
                  <RefreshCw
                    class={cx("size-3.5 shrink-0", data.loading && "animate-spin")}
                    aria-hidden="true"
                  />
                  <span>{data.loading ? "Refreshing…" : "Refresh"}</span>
                </Button>
              </>
            )}
          </Show>
          <Show when={!effectiveCode()}>
            <Button
              type="button"
              size="sm"
              disabled={data.pendingLoading}
              onClick={() => void loadPending()}
            >
              <RefreshCw
                class={cx("size-3.5 shrink-0", data.pendingLoading && "animate-spin")}
                aria-hidden="true"
              />
              <span>{data.pendingLoading ? "Refreshing…" : "Refresh"}</span>
            </Button>
          </Show>
        </div>
      </div>

      <Show
        when={effectiveCode()}
        fallback={
          <div class="flex flex-col gap-5">
            <form
              class="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-5"
              onSubmit={handleManualSubmit}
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
                    value={manualInput()}
                    class="font-mono text-lg tracking-widest uppercase"
                    onInput={(event) => {
                      const formatted = formatCodeDraft(event.currentTarget.value);
                      event.currentTarget.value = formatted;
                      setManualInput(formatted);
                    }}
                  />
                </Field>
                <Button
                  type="submit"
                  variant="primary"
                  disabled={normalizeUserCode(manualInput()).length === 0}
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
                <span class="text-xs text-text-muted tabular-nums">
                  {data.pending.length} pending
                </span>
              </div>

              <Show when={data.pendingError}>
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
                when={!(data.pendingLoading && data.pending.length === 0)}
                fallback={
                  <p class="m-0 text-xs text-text-muted">Loading pending device requests…</p>
                }
              >
                <Show
                  when={data.pending.length > 0}
                  fallback={
                    <div class="rounded-lg border border-dashed border-border-strong bg-canvas p-5">
                      <p class="m-0 text-sm font-semibold text-text-primary">
                        No pending device requests.
                      </p>
                      <p class="mt-1 mb-0 text-xs text-text-muted">
                        Run <span class="font-mono">projectz-worker setup</span> on a worker machine
                        to initiate a new enrollment request.
                      </p>
                    </div>
                  }
                >
                  <ul class="m-0 flex list-none flex-col gap-2.5 p-0">
                    <For each={data.pending} keyed={(req) => req.id}>
                      {(req) => {
                        const countdown = createMemo(() =>
                          formatCountdown(req().expiresAt, nowMs())
                        );
                        const formattedCode = () => formatUserCode(req().userCode);
                        return (
                          <li class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border-subtle bg-canvas p-3.5">
                            <div class="flex min-w-0 flex-1 flex-col gap-1">
                              <div class="flex flex-wrap items-center gap-2">
                                <Laptop
                                  class="size-4 shrink-0 text-text-secondary"
                                  aria-hidden="true"
                                />
                                <span class="font-medium text-text-primary">
                                  {req().deviceName}
                                </span>
                                <span class="font-mono text-xs text-text-muted">
                                  {req().hostname}
                                </span>
                                <span
                                  class={cx(
                                    PILL_BASE,
                                    getRequestedRolePillClass(req().requestedRole)
                                  )}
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
                                    countdown().expired
                                      ? "text-status-quarantine-fg"
                                      : "text-text-muted"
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
                                goToDevice(formattedCode());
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
        }
      >
        {(activeCode) => (
          <div class="flex flex-col gap-4">
            <Show
              when={!data.loading || data.enrollment !== null}
              fallback={
                <section class="rounded-xl border border-border-subtle bg-surface p-6">
                  <p class="m-0 text-sm text-text-secondary">
                    Loading device request{" "}
                    <span class="font-mono font-medium">{activeCode()}</span>…
                  </p>
                </section>
              }
            >
              <Show when={data.notFound}>
                <section
                  role="alert"
                  class="flex flex-col items-start gap-3 rounded-xl border border-border-subtle bg-surface p-6"
                >
                  <div class="flex items-center gap-2 text-status-quarantine-fg">
                    <AlertCircle class="size-5 shrink-0" aria-hidden="true" />
                    <h2 class="m-0 text-base font-semibold">Device Request Not Found</h2>
                  </div>
                  <p class="m-0 text-sm text-text-secondary">
                    No enrollment request was found for code{" "}
                    <span class="font-mono font-semibold text-text-primary">{activeCode()}</span>.
                    Double-check the code printed in your worker terminal or enter a different code.
                  </p>
                  <a
                    href={buildDevicePath(null)}
                    class="inline-flex h-9 items-center rounded-md border border-border-subtle bg-surface px-3.5 text-sm font-medium text-text-primary no-underline hover:bg-surface-muted"
                    onClick={(event) => {
                      if (!isPlainLeftClick(event)) {
                        return;
                      }
                      event.preventDefault();
                      goToDevice(null);
                    }}
                  >
                    Enter Code Manually
                  </a>
                </section>
              </Show>

              <Show when={data.loadError}>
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

              <Show when={data.enrollment}>
                {(enrollment) => {
                  const statusMeta = () => ENROLLMENT_STATUS_BADGE[enrollment().status];
                  const countdown = createMemo(() =>
                    formatCountdown(enrollment().expiresAt, nowMs())
                  );
                  return (
                    <>
                      <section class="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-5">
                        <div class="flex flex-wrap items-center justify-between gap-2">
                          <div class="flex items-center gap-2">
                            <ShieldCheck class="size-5 shrink-0 text-accent" aria-hidden="true" />
                            <h2 class="m-0 text-base font-semibold text-text-primary">
                              Security Verification
                            </h2>
                          </div>
                          <span
                            class={cx(PILL_BASE, statusMeta().classes)}
                            data-enrollment-status={enrollment().status}
                          >
                            {statusMeta().label}
                          </span>
                        </div>

                        <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
                          <div class="flex flex-col gap-1 rounded-lg border border-border-subtle bg-canvas p-4">
                            <span class="text-xs font-medium text-text-secondary">
                              Verification Code
                            </span>
                            <span
                              class="font-mono text-3xl font-bold tracking-widest text-text-primary"
                              data-verification-code="true"
                            >
                              {formatUserCode(enrollment().userCode)}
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
                              {enrollment().publicKeyFingerprint}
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
                            Confirm this code and key fingerprint match your worker terminal before
                            approving.
                          </span>
                        </div>

                        <dl class="m-0 grid grid-cols-1 gap-x-6 gap-y-3 border-t border-border-subtle pt-4 text-xs sm:grid-cols-2 lg:grid-cols-3">
                          <div class="flex flex-col gap-0.5">
                            <dt class="font-medium text-text-muted">Device Name</dt>
                            <dd class="m-0 font-semibold text-text-primary">
                              {enrollment().deviceName}
                            </dd>
                          </div>
                          <div class="flex flex-col gap-0.5">
                            <dt class="font-medium text-text-muted">Hostname</dt>
                            <dd class="m-0 font-mono text-text-primary">
                              {enrollment().hostname}
                            </dd>
                          </div>
                          <div class="flex flex-col gap-0.5">
                            <dt class="font-medium text-text-muted">Requested Role</dt>
                            <dd class="m-0 flex flex-wrap items-center gap-1.5">
                              <span
                                class={cx(
                                  PILL_BASE,
                                  getRequestedRolePillClass(enrollment().requestedRole)
                                )}
                              >
                                {enrollment().requestedRole}
                              </span>
                              <Show when={enrollment().isAdvisory}>
                                <span class={PILL_NEUTRAL}>Advisory</span>
                              </Show>
                            </dd>
                          </div>
                          <div class="flex flex-col gap-0.5">
                            <dt class="font-medium text-text-muted">Requested Project</dt>
                            <dd class="m-0 font-mono text-text-primary">
                              {enrollment().requestedProject ?? "None"}
                            </dd>
                          </div>
                          <div class="flex flex-col gap-0.5">
                            <dt class="font-medium text-text-muted">Lane</dt>
                            <dd class="m-0 font-mono text-text-primary">
                              {enrollment().lane ?? "Default"}
                            </dd>
                          </div>
                          <div class="flex flex-col gap-0.5">
                            <dt class="font-medium text-text-muted">Runtime</dt>
                            <dd class="m-0 font-mono text-text-primary">{enrollment().runtime}</dd>
                          </div>
                          <Show when={enrollment().reviewFocus}>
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
                              {enrollment().clientVersion ?? "Unknown"}
                            </dd>
                          </div>
                          <div class="flex flex-col gap-0.5">
                            <dt class="font-medium text-text-muted">Created</dt>
                            <dd class="m-0 text-text-primary">
                              <time datetime={enrollment().createdAt}>
                                {formatTimestamp(enrollment().createdAt)}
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

                      <Show when={enrollment().status === "pending" && canWriteActors()}>
                        <form
                          id={formId}
                          class="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-5"
                          onSubmit={handleApprove}
                        >
                          <h2 class="m-0 text-base font-semibold text-text-primary">
                            Approval Configuration
                          </h2>

                          <Show when={data.actionError}>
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

                          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                            <Field>
                              <FieldLabel for={displayNameInputId}>Display Name</FieldLabel>
                              <TextInput
                                id={displayNameInputId}
                                type="text"
                                maxlength={120}
                                value={form.displayName}
                                onValueChange={(val) =>
                                  setForm((draft) => {
                                    draft.displayName = val;
                                  })
                                }
                              />
                            </Field>

                            <Field>
                              <FieldLabel for={actorIdInputId}>Actor ID (optional)</FieldLabel>
                              <TextInput
                                id={actorIdInputId}
                                type="text"
                                maxlength={100}
                                autocomplete="off"
                                autocorrect="off"
                                autocapitalize="none"
                                spellcheck={false}
                                placeholder="Auto-generated if blank"
                                value={form.actorId}
                                class="font-mono"
                                onValueChange={(val) =>
                                  setForm((draft) => {
                                    draft.actorId = val;
                                  })
                                }
                              />
                              <FieldDescription>
                                Leave blank to let the control plane assign an actor ID.
                              </FieldDescription>
                            </Field>

                            <Field>
                              <FieldLabel for={roleSelectId}>Role</FieldLabel>
                              <Select
                                id={roleSelectId}
                                value={form.role}
                                onValueChange={handleRoleChange}
                                options={ROLE_SELECT_OPTIONS}
                              />
                            </Field>

                            <Field>
                              <FieldLabel for={projectSelectId}>Project (optional)</FieldLabel>
                              <Select
                                id={projectSelectId}
                                value={form.projectId}
                                onValueChange={(next) =>
                                  setForm((draft) => {
                                    draft.projectId = next;
                                  })
                                }
                                options={projectOptions()}
                              />
                            </Field>
                          </div>

                          <Show when={hasHighPrivilegeScope()}>
                            <div
                              class={cx(
                                "flex items-start gap-2 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
                                BANNER_TONE_CLASSES.warning
                              )}
                              data-tone="warning"
                              role="alert"
                            >
                              <ShieldAlert class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                              <span>
                                High-privilege scope warning: selected scopes include{" "}
                                <span class="font-mono">
                                  {form.scopes
                                    .filter((scope) => HIGH_PRIVILEGE_SCOPES.has(scope))
                                    .join(", ")}
                                </span>
                                . Only grant administrative access to trusted devices.
                              </span>
                            </div>
                          </Show>

                          <FieldSet>
                            <div class="flex flex-wrap items-center justify-between gap-2">
                              <FieldLegend>
                                Permission Scopes ({form.scopes.length} selected)
                              </FieldLegend>
                              <div class="flex items-center gap-2">
                                <Button type="button" size="sm" onClick={handleApplyRoleDefaults}>
                                  Apply Role Defaults
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  aria-expanded={scopesExpanded() ? "true" : "false"}
                                  aria-controls={scopesPanelId}
                                  onClick={() => setScopesExpanded((prev) => !prev)}
                                >
                                  <span>{scopesExpanded() ? "Hide Scopes" : "Edit Scopes"}</span>
                                  <ChevronDown
                                    class={cx(
                                      "size-3.5 shrink-0 transition-transform",
                                      scopesExpanded() && "rotate-180"
                                    )}
                                    aria-hidden="true"
                                  />
                                </Button>
                              </div>
                            </div>

                            <div class="flex flex-wrap gap-1">
                              <For each={form.scopes}>
                                {(scope) => (
                                  <span
                                    class={cx(
                                      PILL_NEUTRAL,
                                      "font-mono text-[11px]",
                                      HIGH_PRIVILEGE_SCOPES.has(scope) &&
                                        "border-status-approval-fg/40 bg-status-approval-bg text-status-approval-fg"
                                    )}
                                  >
                                    {scope}
                                  </span>
                                )}
                              </For>
                            </div>

                            <Show when={scopesExpanded()}>
                              <div
                                id={scopesPanelId}
                                class="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2"
                              >
                                <For each={SCOPE_GROUPS}>
                                  {(group) => (
                                    <div class="flex flex-col gap-2 rounded-lg border border-border-subtle bg-canvas p-3">
                                      <div class="text-xs font-semibold text-text-primary">
                                        {group.label}
                                      </div>
                                      <div class="flex flex-col gap-2">
                                        <For each={group.scopes}>
                                          {(opt) => (
                                            <CheckboxRow
                                              name={`scope-${opt.scope}`}
                                              checked={form.scopes.includes(opt.scope)}
                                              onCheckedChange={(checked) =>
                                                handleToggleScope(opt.scope, checked)
                                              }
                                            >
                                              <span class="flex flex-col gap-0.5">
                                                <span class="font-mono text-xs font-semibold text-text-primary">
                                                  {opt.scope}
                                                </span>
                                                <span class="text-xs text-text-muted">
                                                  {opt.description}
                                                </span>
                                              </span>
                                            </CheckboxRow>
                                          )}
                                        </For>
                                      </div>
                                    </div>
                                  )}
                                </For>
                              </div>
                            </Show>
                          </FieldSet>

                          <Field>
                            <FieldLabel for={decisionNoteInputId}>
                              Decision Note (optional)
                            </FieldLabel>
                            <TextInput
                              id={decisionNoteInputId}
                              type="text"
                              maxlength={500}
                              placeholder="Optional audit note for this approval or denial"
                              value={form.decisionNote}
                              onValueChange={(val) =>
                                setForm((draft) => {
                                  draft.decisionNote = val;
                                })
                              }
                            />
                          </Field>

                          <div class="flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle pt-4">
                            <Button
                              type="button"
                              variant="danger"
                              disabled={data.submittingAction !== null}
                              onClick={() => void handleDeny()}
                            >
                              <XCircle class="size-4 shrink-0" aria-hidden="true" />
                              <span>
                                {data.submittingAction === "deny" ? "Denying…" : "Deny Request"}
                              </span>
                            </Button>

                            <Button
                              type="submit"
                              variant="approve"
                              disabled={data.submittingAction !== null}
                            >
                              <CheckCircle2 class="size-4 shrink-0" aria-hidden="true" />
                              <span>
                                {data.submittingAction === "approve"
                                  ? "Approving…"
                                  : "Approve & Register Device"}
                              </span>
                            </Button>
                          </div>
                        </form>
                      </Show>

                      <Show when={enrollment().status === "pending" && !canWriteActors()}>
                        <div
                          class={cx(
                            "flex items-center gap-2 rounded-lg border px-4 py-3 text-sm font-medium",
                            BANNER_TONE_CLASSES.info
                          )}
                          role="status"
                        >
                          <Info class="size-4 shrink-0" aria-hidden="true" />
                          <span>
                            Read-only mode: you need the{" "}
                            <span class="font-mono">actors:write</span> scope to approve or deny
                            device enrollment requests.
                          </span>
                        </div>
                      </Show>

                      <Show when={enrollment().status === "approved"}>
                        <section
                          role="status"
                          class={cx(
                            "flex flex-col gap-2 rounded-xl border p-5",
                            BANNER_TONE_CLASSES.success
                          )}
                        >
                          <div class="flex items-center gap-2">
                            <CheckCircle2 class="size-5 shrink-0" aria-hidden="true" />
                            <h2 class="m-0 text-base font-semibold">Device Approved</h2>
                          </div>
                          <p class="m-0 text-sm">
                            Registered actor{" "}
                            <span class="font-mono font-semibold">
                              {enrollment().approvedActorId ?? "assigned"}
                            </span>{" "}
                            with key fingerprint{" "}
                            <span class="break-all font-mono">
                              {enrollment().publicKeyFingerprint}
                            </span>
                            .
                          </p>
                          <p class="m-0 text-xs opacity-90">
                            The worker client will retrieve its scoped token automatically on its
                            next poll.
                          </p>
                        </section>
                      </Show>

                      <Show when={enrollment().status === "consumed"}>
                        <section
                          role="status"
                          class={cx(
                            "flex flex-col gap-2 rounded-xl border p-5",
                            BANNER_TONE_CLASSES.success
                          )}
                        >
                          <div class="flex items-center gap-2">
                            <CheckCircle2 class="size-5 shrink-0" aria-hidden="true" />
                            <h2 class="m-0 text-base font-semibold">
                              Device Registered &amp; Connected
                            </h2>
                          </div>
                          <p class="m-0 text-sm">
                            Actor{" "}
                            <span class="font-mono font-semibold">
                              {enrollment().approvedActorId ?? "assigned"}
                            </span>
                            : Registered and credential delivered. The worker client can now
                            connect.
                          </p>
                        </section>
                      </Show>

                      <Show when={enrollment().status === "denied"}>
                        <section
                          role="status"
                          class={cx(
                            "flex flex-col gap-2 rounded-xl border p-5",
                            BANNER_TONE_CLASSES.error
                          )}
                        >
                          <div class="flex items-center gap-2">
                            <XCircle class="size-5 shrink-0" aria-hidden="true" />
                            <h2 class="m-0 text-base font-semibold">Request Denied</h2>
                          </div>
                          <p class="m-0 text-sm">
                            Denied by{" "}
                            <span class="font-mono font-semibold">
                              {enrollment().deniedBy ?? "unknown"}
                            </span>
                            <Show when={enrollment().deniedAt}>
                              {(deniedAt) => (
                                <>
                                  {" "}
                                  on{" "}
                                  <time datetime={deniedAt()}>{formatTimestamp(deniedAt())}</time>
                                </>
                              )}
                            </Show>
                            .
                          </p>
                          <Show when={enrollment().decisionNote}>
                            {(note) => <p class="m-0 text-xs opacity-90">Note: {note()}</p>}
                          </Show>
                        </section>
                      </Show>

                      <Show when={enrollment().status === "expired"}>
                        <section
                          role="status"
                          class={cx(
                            "flex flex-col gap-2 rounded-xl border p-5",
                            BANNER_TONE_CLASSES.warning
                          )}
                        >
                          <div class="flex items-center gap-2">
                            <AlertTriangle class="size-5 shrink-0" aria-hidden="true" />
                            <h2 class="m-0 text-base font-semibold">Request Expired</h2>
                          </div>
                          <p class="m-0 text-sm">
                            This enrollment request has expired. Re-run{" "}
                            <span class="font-mono font-semibold">projectz-worker setup</span> on
                            the worker machine to generate a fresh code.
                          </p>
                        </section>
                      </Show>
                    </>
                  );
                }}
              </Show>
            </Show>
          </div>
        )}
      </Show>
    </section>
  );
}
