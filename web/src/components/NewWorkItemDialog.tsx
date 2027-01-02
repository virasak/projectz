import {
  createEffect,
  createMemo,
  createSignal,
  createStore,
  createUniqueId,
  For,
  Show,
} from "solid-js";
import {
  formatProviderDisplayName,
  type ProjectRepositoryRecord,
  sendProjectCommand,
  type WorkItemRecord,
  type WorkItemType,
} from "../api";
import { BANNER_TONE_CLASSES } from "./StatusBadge";
import { Button } from "./ui/Button";
import { cx } from "./ui/classes";
import { Dialog, DialogClose } from "./ui/Dialog";
import {
  CheckboxRow,
  Field,
  FieldError,
  FieldLabel,
  FieldLegend,
  FieldSet,
  TextArea,
  TextInput,
} from "./ui/Field";
import { AlertCircle } from "./ui/icons";
import { Select, type SelectOption } from "./ui/Select";
import { toast } from "./ui/Toast";
import {
  createPendingMediaController,
  WorkItemImagePicker,
} from "./WorkItemImagePicker";
import {
  type CreateSubmissionPhase,
  type PendingMediaAttachment,
  submissionButtonLabel,
  uploadPendingMediaSequentially,
} from "./workItemImagePicker";

interface NewWorkItemDialogProps {
  open: boolean;
  projectId: string;
  repositories: readonly ProjectRepositoryRecord[];
  existingItems: readonly WorkItemRecord[];
  onClose: () => void;
  onCreated: (item: WorkItemRecord) => Promise<void> | void;
}

interface NewWorkItemFormState {
  title: string;
  type: WorkItemType;
  priority: number;
  status: "ready" | "awaiting_spec_approval" | "specifying" | "backlog";
  targetRepoId: string;
  lane: string;
  isBrief: boolean;
  labelsText: string;
  specMarkdown: string;
  criteriaText: string;
  maxTurns: string;
  maxCost: string;
  selectedBlockers: string[];
  touched: {
    title: boolean;
    specMarkdown: boolean;
    acceptanceCriteria: boolean;
  };
  submitError: string | null;
}

function createInitialWorkItemForm(): NewWorkItemFormState {
  return {
    title: "",
    type: "feature",
    priority: 1,
    status: "ready",
    targetRepoId: "",
    lane: "",
    isBrief: false,
    labelsText: "",
    specMarkdown: "",
    criteriaText: "",
    maxTurns: "",
    maxCost: "",
    selectedBlockers: [],
    touched: {
      title: false,
      specMarkdown: false,
      acceptanceCriteria: false,
    },
    submitError: null,
  };
}

const NONE_REPO_VALUE = "__none__";

const WORK_ITEM_TYPE_OPTIONS: readonly SelectOption[] = [
  { value: "feature", label: "Feature" },
  { value: "bug", label: "Bug" },
  { value: "chore", label: "Chore" },
  { value: "spike", label: "Spike" },
  { value: "epic", label: "Epic" },
];

const PRIORITY_OPTIONS: readonly SelectOption[] = [
  { value: "0", label: "P0 — Critical" },
  { value: "1", label: "P1 — High" },
  { value: "2", label: "P2 — Normal" },
  { value: "3", label: "P3 — Low" },
  { value: "4", label: "P4 — Backlog" },
];

const INITIAL_STATUS_OPTIONS: readonly SelectOption[] = [
  { value: "ready", label: "Ready" },
  { value: "awaiting_spec_approval", label: "Awaiting Spec Approval" },
  { value: "specifying", label: "Specifying" },
  { value: "backlog", label: "Backlog" },
];

function isWorkItemType(value: string): value is WorkItemType {
  return (
    value === "feature" ||
    value === "bug" ||
    value === "chore" ||
    value === "spike" ||
    value === "epic"
  );
}

export function NewWorkItemDialog(props: NewWorkItemDialogProps) {
  const formId = createUniqueId();
  const [form, setForm] = createStore<NewWorkItemFormState>(createInitialWorkItemForm());
  const [phase, setPhase] = createSignal<CreateSubmissionPhase>({ kind: "editing" });
  let latestPhaseKind: CreateSubmissionPhase["kind"] = "editing";
  const applyPhase = (next: CreateSubmissionPhase) => {
    latestPhaseKind = next.kind;
    setPhase(next);
  };
  const media = createPendingMediaController();

  const isBusy = () => phase().kind === "creating" || phase().kind === "uploading";
  const isRetryMode = () => phase().kind === "retry_uploads";
  const fieldsDisabled = () => isBusy() || isRetryMode();

  const titleInvalid = () => form.touched.title && form.title.trim().length === 0;
  const specInvalid = () => form.touched.specMarkdown && form.specMarkdown.trim().length === 0;
  const criteriaInvalid = () =>
    form.touched.acceptanceCriteria &&
    form.status === "awaiting_spec_approval" &&
    form.criteriaText
      .split("\n")
      .every((line) => line.trim().length === 0);

  const resetForm = () => {
    setForm(() => createInitialWorkItemForm());
  };

  createEffect(
    () => props.open,
    (isOpen) => {
      if (!isOpen) {
        media.clear();
        if (latestPhaseKind === "retry_uploads") {
          resetForm();
        }
        applyPhase({ kind: "editing" });
      }
    }
  );

  const handleClose = () => {
    if (isRetryMode()) {
      resetForm();
    }
    media.clear();
    applyPhase({ kind: "editing" });
    props.onClose();
  };

  const toggleBlocker = (id: string) => {
    setForm((draft) => {
      const idx = draft.selectedBlockers.indexOf(id);
      if (idx >= 0) {
        draft.selectedBlockers.splice(idx, 1);
      } else {
        draft.selectedBlockers.push(id);
      }
    });
  };

  const uploadBatch = async (
    createdItem: WorkItemRecord,
    pending: readonly PendingMediaAttachment[],
    notifyCreated: boolean
  ) => {
    applyPhase({
      kind: "uploading",
      createdItem,
      current: 1,
      total: pending.length,
    });
    const { uploadedIds, failed } = await uploadPendingMediaSequentially({
      workItemId: createdItem.id,
      attachments: pending,
      onProgress: (current, total) => {
        applyPhase({
          kind: "uploading",
          createdItem,
          current,
          total,
        });
      },
    });

    if (failed.length === 0) {
      resetForm();
      media.clear();
      applyPhase({ kind: "editing" });
      if (notifyCreated) {
        await props.onCreated(createdItem);
      }
      props.onClose();
      return;
    }

    media.retainOnlyFailed(uploadedIds, failed);
    if (notifyCreated) {
      await props.onCreated(createdItem);
    }
    toast.warning(
      `${createdItem.itemKey}: ${failed.length} image${failed.length === 1 ? "" : "s"} failed to upload`,
      {
        description:
          "Your work item was created. Retry the failed uploads below or click Done.",
      }
    );
    applyPhase({ kind: "retry_uploads", createdItem });
  };

  const handleSubmit = async (event: SubmitEvent) => {
    event.preventDefault();
    const currentPhase = phase();
    if (currentPhase.kind === "creating" || currentPhase.kind === "uploading") {
      return;
    }
    if (currentPhase.kind === "retry_uploads") {
      const pending = media.attachments();
      if (pending.length === 0) {
        resetForm();
        media.clear();
        applyPhase({ kind: "editing" });
        props.onClose();
        return;
      }
      await uploadBatch(currentPhase.createdItem, pending, false);
      return;
    }

    setForm((draft) => {
      draft.touched.title = true;
      draft.touched.specMarkdown = true;
      draft.touched.acceptanceCriteria = true;
    });

    if (form.title.trim().length === 0 || form.specMarkdown.trim().length === 0) {
      const msg = "Title and specification markdown are required.";
      setForm((draft) => {
        draft.submitError = msg;
      });
      toast.error("Missing required fields", { description: msg });
      return;
    }

    const acceptanceCriteria = form.criteriaText
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    if (form.status === "awaiting_spec_approval" && acceptanceCriteria.length === 0) {
      const msg = "Awaiting Spec Approval requires at least one acceptance criterion.";
      setForm((draft) => {
        draft.submitError = msg;
      });
      toast.error("Missing acceptance criteria", { description: msg });
      return;
    }

    const labels = form.labelsText
      .split(",")
      .map((label) => label.trim())
      .filter((label) => label.length > 0);

    const parsedTurns = Number.parseInt(form.maxTurns.trim(), 10);
    const parsedCost = Number.parseFloat(form.maxCost.trim());
    const budget: { maxAgentTurns?: number; maxCostUsd?: number } = {};
    if (Number.isInteger(parsedTurns) && parsedTurns > 0) {
      budget.maxAgentTurns = parsedTurns;
    }
    if (Number.isFinite(parsedCost) && parsedCost > 0) {
      budget.maxCostUsd = parsedCost;
    }

    setForm((draft) => {
      draft.submitError = null;
    });
    applyPhase({ kind: "creating" });
    try {
      const res = await sendProjectCommand(props.projectId, {
        type: "create_work_item",
        itemType: form.type,
        title: form.title.trim(),
        specMarkdown: form.specMarkdown.trim(),
        acceptanceCriteria,
        status: form.status,
        priority: form.priority,
        targetRepoId: form.targetRepoId || null,
        labels,
        lane: form.lane.trim() || null,
        isBrief: form.isBrief,
        blockerIds: [...form.selectedBlockers],
        budget: Object.keys(budget).length > 0 ? budget : undefined,
      });
      const pending = media.attachments();
      if (pending.length === 0) {
        resetForm();
        media.clear();
        applyPhase({ kind: "editing" });
        await props.onCreated(res.workItem);
        props.onClose();
        return;
      }
      await uploadBatch(res.workItem, pending, true);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to create work item";
      setForm((draft) => {
        draft.submitError = msg;
      });
      applyPhase({ kind: "editing" });
      toast.error("Create work item failed", { description: msg });
    }
  };

  const repoOptions = createMemo<SelectOption[]>(() => [
    { value: NONE_REPO_VALUE, label: "None" },
    ...props.repositories.map((repo) => ({
      value: repo.id,
      label: `[${formatProviderDisplayName(repo.provider)}] ${repo.owner}/${repo.repo}`,
    })),
  ]);

  return (
    <Dialog
      open={props.open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          handleClose();
        }
      }}
      title="Create Work Item"
      footer={
        <>
          <DialogClose>{isRetryMode() ? "Done" : "Cancel"}</DialogClose>
          <Button type="submit" form={formId} variant="primary" disabled={isBusy()}>
            {submissionButtonLabel(phase(), "Create Work Item")}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        class="flex flex-col gap-4"
        onSubmit={handleSubmit}
        onPaste={(event) => {
          if (!fieldsDisabled()) {
            media.handlePaste(event);
          }
        }}
        novalidate
      >
        <Show when={form.submitError}>
          {(err) => (
            <div
              class={cx(
                "flex items-center gap-2 rounded-lg border px-3 py-2 text-sm font-medium",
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

        <Field name="title" invalid={titleInvalid() ? true : undefined}>
          <FieldLabel>
            Title <span aria-hidden="true">*</span>
          </FieldLabel>
          <TextInput
            type="text"
            required
            data-autofocus=""
            value={form.title}
            disabled={fieldsDisabled()}
            onBlur={() =>
              setForm((draft) => {
                draft.touched.title = true;
              })
            }
            onValueChange={(val) =>
              setForm((draft) => {
                draft.title = val;
              })
            }
          />
          <Show when={titleInvalid()}>
            <FieldError match>Enter a concise title for the work item.</FieldError>
          </Show>
        </Field>

        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field name="type">
            <FieldLabel>Type</FieldLabel>
            <Select
              name="type"
              value={form.type}
              disabled={fieldsDisabled()}
              onValueChange={(val) => {
                if (isWorkItemType(val)) {
                  setForm((draft) => {
                    draft.type = val;
                  });
                }
              }}
              options={WORK_ITEM_TYPE_OPTIONS}
            />
          </Field>

          <Field name="priority">
            <FieldLabel>Priority</FieldLabel>
            <Select
              name="priority"
              value={String(form.priority)}
              disabled={fieldsDisabled()}
              onValueChange={(val) => {
                const parsed = Number.parseInt(val, 10);
                if (Number.isInteger(parsed)) {
                  setForm((draft) => {
                    draft.priority = parsed;
                  });
                }
              }}
              options={PRIORITY_OPTIONS}
            />
          </Field>

          <Field name="status">
            <FieldLabel>Initial Status</FieldLabel>
            <Select
              name="status"
              value={form.status}
              disabled={fieldsDisabled()}
              onValueChange={(val) =>
                setForm((draft) => {
                  draft.status =
                    val === "backlog" ||
                    val === "specifying" ||
                    val === "awaiting_spec_approval"
                      ? val
                      : "ready";
                })
              }
              options={INITIAL_STATUS_OPTIONS}
            />
          </Field>

          <Field name="targetRepoId">
            <FieldLabel>Target Repository</FieldLabel>
            <Select
              name="targetRepoId"
              value={form.targetRepoId || NONE_REPO_VALUE}
              disabled={fieldsDisabled()}
              onValueChange={(val) =>
                setForm((draft) => {
                  draft.targetRepoId = val === NONE_REPO_VALUE ? "" : val;
                })
              }
              options={repoOptions()}
            />
          </Field>
        </div>

        <Field name="specMarkdown" invalid={specInvalid() ? true : undefined}>
          <FieldLabel>
            Specification Markdown <span aria-hidden="true">*</span>
          </FieldLabel>
          <TextArea
            required
            value={form.specMarkdown}
            disabled={fieldsDisabled()}
            onBlur={() =>
              setForm((draft) => {
                draft.touched.specMarkdown = true;
              })
            }
            onValueChange={(val) =>
              setForm((draft) => {
                draft.specMarkdown = val;
              })
            }
          />
          <Show when={specInvalid()}>
            <FieldError match>
              Provide specification instructions for the executing agent.
            </FieldError>
          </Show>
        </Field>

        <Field name="acceptanceCriteria" invalid={criteriaInvalid() ? true : undefined}>
          <FieldLabel>Acceptance Criteria (one per line)</FieldLabel>
          <TextArea
            value={form.criteriaText}
            disabled={fieldsDisabled()}
            onBlur={() =>
              setForm((draft) => {
                draft.touched.acceptanceCriteria = true;
              })
            }
            onValueChange={(val) =>
              setForm((draft) => {
                draft.criteriaText = val;
              })
            }
          />
          <Show when={criteriaInvalid()}>
            <FieldError match>
              Awaiting Spec Approval requires at least one acceptance criterion.
            </FieldError>
          </Show>
        </Field>

        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field name="lane">
            <FieldLabel>Lane (optional)</FieldLabel>
            <TextInput
              type="text"
              value={form.lane}
              disabled={fieldsDisabled()}
              onValueChange={(val) =>
                setForm((draft) => {
                  draft.lane = val;
                })
              }
              placeholder="product, platform, backend"
            />
          </Field>
          <Field name="labels">
            <FieldLabel>Labels (comma-separated)</FieldLabel>
            <TextInput
              type="text"
              value={form.labelsText}
              disabled={fieldsDisabled()}
              onValueChange={(val) =>
                setForm((draft) => {
                  draft.labelsText = val;
                })
              }
              placeholder="auth, api"
            />
          </Field>
          <Field name="maxAgentTurns">
            <FieldLabel>Max Agent Turns (optional)</FieldLabel>
            <TextInput
              type="number"
              min={1}
              max={10000}
              value={form.maxTurns}
              disabled={fieldsDisabled()}
              onValueChange={(val) =>
                setForm((draft) => {
                  draft.maxTurns = val;
                })
              }
            />
          </Field>
          <Field name="maxCostUsd">
            <FieldLabel>Max Cost USD (optional)</FieldLabel>
            <TextInput
              type="number"
              min={0.1}
              step={0.5}
              value={form.maxCost}
              disabled={fieldsDisabled()}
              onValueChange={(val) =>
                setForm((draft) => {
                  draft.maxCost = val;
                })
              }
            />
          </Field>
        </div>

        <CheckboxRow
          name="isBrief"
          checked={form.isBrief}
          disabled={fieldsDisabled()}
          onCheckedChange={(checked) =>
            setForm((draft) => {
              draft.isBrief = checked;
            })
          }
        >
          Lightweight brief
        </CheckboxRow>

        <Show when={props.existingItems.length > 0}>
          <FieldSet>
            <FieldLegend>Blocked By (optional)</FieldLegend>
            <div class="grid max-h-44 grid-cols-1 gap-2 overflow-y-auto rounded-lg border border-border-subtle bg-canvas p-3 sm:grid-cols-2">
              <For each={props.existingItems}>
                {(item) => (
                  <CheckboxRow
                    checked={form.selectedBlockers.includes(item.id)}
                    disabled={fieldsDisabled()}
                    onCheckedChange={() => toggleBlocker(item.id)}
                  >
                    <span class="font-mono text-xs text-text-secondary">{item.itemKey}</span>{" "}
                    <span>{item.title}</span>
                  </CheckboxRow>
                )}
              </For>
            </div>
          </FieldSet>
        </Show>

        <WorkItemImagePicker
          attachments={media.attachments()}
          errors={media.errors()}
          onAddFiles={media.addFiles}
          onRemove={media.remove}
          onLabelChange={media.updateLabel}
          disabled={isBusy()}
          allowAdd={!isRetryMode()}
          idPrefix={formId}
        />
      </form>
    </Dialog>
  );
}
