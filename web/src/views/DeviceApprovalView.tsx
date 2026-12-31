import {
  createEffect,
  createMemo,
  createSignal,
  createStore,
  createUniqueId,
  onCleanup,
  Show,
  untrack,
} from "solid-js";
import {
  type ActorScope,
  type ApproveDeviceEnrollmentInput,
  type AuthenticatedActor,
  approveDeviceEnrollment,
  type DeviceEnrollmentSummary,
  denyDeviceEnrollment,
  fetchDeviceEnrollment,
  fetchDeviceEnrollments,
  formatUserCode,
  hasScope,
  normalizeUserCode,
  type ProjectRecord,
  ROLE_DEFAULT_SCOPES,
} from "../api";
import { ApprovalConfigForm } from "../components/device/ApprovalConfigForm";
import { EnrollmentDetailsCard } from "../components/device/EnrollmentDetailsCard";
import { EnrollmentOutcomePanels } from "../components/device/EnrollmentOutcomePanels";
import {
  type ApprovalFormState,
  buildInitialForm,
  type EnrollmentDataState,
  isNotFoundError,
} from "../components/device/helpers";
import { ManualCodeEntrySection } from "../components/device/ManualCodeEntrySection";
import { BANNER_TONE_CLASSES, PILL_NEUTRAL } from "../components/StatusBadge";
import { Button } from "../components/ui/Button";
import { cx } from "../components/ui/classes";
import { AlertCircle, ArrowLeft, RefreshCw } from "../components/ui/icons";
import type { SelectOption } from "../components/ui/Select";
import { isActorRole } from "../lib/actorTokenValidation";
import { createNowClock } from "../lib/clock";
import { buildDevicePath, isPlainLeftClick } from "../router";

export interface DeviceApprovalViewProps {
  code: string | null;
  currentActor: AuthenticatedActor | null;
  projects: readonly ProjectRecord[];
  controlPlaneVersion?: string | null;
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

export function DeviceApprovalView(props: DeviceApprovalViewProps) {
  const headingId = createUniqueId();

  const initialEnrollment = untrack(() => props.initialEnrollment);
  const initialEnrollmentProvided = initialEnrollment !== undefined;
  const initialPending = untrack(() => props.initialPending);
  const initialPendingProvided = initialPending !== undefined;
  const initialCode = untrack(() => props.code);
  const initialProjects = untrack(() => props.projects);

  const [manualCode, setManualCode] = createSignal<string | null>(null);
  const [manualInput, setManualInput] = createSignal("");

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
    const next = buildInitialForm(
      enrollment,
      untrack(() => props.projects)
    );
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

  let disposed = false;
  let enrollmentController: AbortController | null = null;
  let enrollmentSeq = 0;
  let pendingController: AbortController | null = null;
  let pendingSeq = 0;

  const invalidateEnrollmentLoad = () => {
    enrollmentSeq += 1;
    enrollmentController?.abort();
    enrollmentController = null;
  };

  const invalidatePendingLoad = () => {
    pendingSeq += 1;
    pendingController?.abort();
    pendingController = null;
  };

  onCleanup(() => {
    disposed = true;
    enrollmentController?.abort();
    pendingController?.abort();
  });

  const loadEnrollment = async (code: string) => {
    enrollmentController?.abort();
    const controller = new AbortController();
    enrollmentController = controller;
    const seq = ++enrollmentSeq;
    const isStale = () => disposed || seq !== enrollmentSeq || controller.signal.aborted;
    setData((draft) => {
      draft.loading = true;
      draft.notFound = false;
      draft.loadError = null;
      draft.actionError = null;
    });
    try {
      if (isStale()) {
        return;
      }
      const enrollment = await fetchDeviceEnrollment(code, { signal: controller.signal });
      if (isStale()) {
        return;
      }
      setData((draft) => {
        draft.enrollment = enrollment;
        draft.notFound = false;
      });
      const seedKey = `${enrollment.id}:${enrollment.updatedAt}`;
      if (seedKey !== lastSeededEnrollmentKey) {
        resetFormFromEnrollment(enrollment);
      }
    } catch (err: unknown) {
      if (isStale()) {
        return;
      }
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
      if (!isStale()) {
        setData((draft) => {
          draft.loading = false;
        });
      }
    }
  };

  const loadPending = async () => {
    pendingController?.abort();
    const controller = new AbortController();
    pendingController = controller;
    const seq = ++pendingSeq;
    const isStale = () => disposed || seq !== pendingSeq || controller.signal.aborted;
    setData((draft) => {
      draft.pendingLoading = true;
      draft.pendingError = null;
    });
    try {
      if (isStale()) {
        return;
      }
      const list = await fetchDeviceEnrollments("pending", { signal: controller.signal });
      if (isStale()) {
        return;
      }
      setData((draft) => {
        draft.pending = list;
      });
    } catch (err: unknown) {
      if (isStale()) {
        return;
      }
      const message = err instanceof Error ? err.message : "Failed to load pending device requests";
      setData((draft) => {
        draft.pendingError = message;
      });
    } finally {
      if (!isStale()) {
        setData((draft) => {
          draft.pendingLoading = false;
        });
      }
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
      invalidatePendingLoad();
      setData((draft) => {
        draft.pendingLoading = false;
      });
      void loadEnrollment(code);
    } else {
      invalidateEnrollmentLoad();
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
    () => data.enrollment?.status === "pending" || (!effectiveCode() && data.pending.length > 0)
  );
  const nowMs = createNowClock(clockActive);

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
      await props.onMutated?.(
        `Denied device request ${formatUserCode(result.enrollment.userCode)}`
      );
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
            <span class="font-mono">projectz-builder setup</span> before issuing scoped credentials.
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
          <ManualCodeEntrySection
            manualInput={manualInput()}
            onManualInputChange={setManualInput}
            onManualSubmit={handleManualSubmit}
            pending={data.pending}
            pendingLoading={data.pendingLoading}
            pendingError={data.pendingError}
            nowMs={nowMs()}
            onSelectDevice={goToDevice}
          />
        }
      >
        {(activeCode) => (
          <div class="flex flex-col gap-4">
            <Show
              when={!data.loading || data.enrollment !== null}
              fallback={
                <section class="rounded-xl border border-border-subtle bg-surface p-6">
                  <p class="m-0 text-sm text-text-secondary">
                    Loading device request <span class="font-mono font-medium">{activeCode()}</span>
                    …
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
                {(enrollment) => (
                  <>
                    <EnrollmentDetailsCard
                      enrollment={enrollment()}
                      nowMs={nowMs()}
                      controlPlaneVersion={props.controlPlaneVersion}
                    />

                    <Show when={enrollment().status === "pending" && canWriteActors()}>
                      <ApprovalConfigForm
                        form={form}
                        projectOptions={projectOptions()}
                        actionError={data.actionError}
                        submittingAction={data.submittingAction}
                        onSubmit={handleApprove}
                        onDisplayNameChange={(val) =>
                          setForm((draft) => {
                            draft.displayName = val;
                          })
                        }
                        onActorIdChange={(val) =>
                          setForm((draft) => {
                            draft.actorId = val;
                          })
                        }
                        onRoleChange={handleRoleChange}
                        onProjectChange={(next) =>
                          setForm((draft) => {
                            draft.projectId = next;
                          })
                        }
                        onDecisionNoteChange={(val) =>
                          setForm((draft) => {
                            draft.decisionNote = val;
                          })
                        }
                        onApplyRoleDefaults={handleApplyRoleDefaults}
                        onToggleScope={handleToggleScope}
                        onDeny={() => void handleDeny()}
                      />
                    </Show>

                    <EnrollmentOutcomePanels
                      enrollment={enrollment()}
                      canWriteActors={canWriteActors()}
                    />
                  </>
                )}
              </Show>
            </Show>
          </div>
        )}
      </Show>
    </section>
  );
}
