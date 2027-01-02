import {
  createEffect,
  createMemo,
  createSignal,
  createStore,
  createUniqueId,
  Show,
} from "solid-js";
import {
  type CreateWorkItemPayload,
  sendProjectCommand,
  type WorkItemRecord,
  type WorkItemType,
} from "../api";
import { BANNER_TONE_CLASSES, PILL_BASE, STATUS_PILL_CLASSES } from "./StatusBadge";
import { Button } from "./ui/Button";
import { cx } from "./ui/classes";
import { Dialog, DialogClose } from "./ui/Dialog";
import { Field, FieldError, FieldLabel, TextArea, TextInput } from "./ui/Field";
import { AlertCircle } from "./ui/icons";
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

export const QUICK_WORK_ITEM_TITLE_MAX_LENGTH = 240;

export type QuickWorkItemPreset = "bug" | "feature" | "improvement";

export type CreateWorkItemDialogMode = QuickWorkItemPreset | "full" | null;

export interface QuickWorkItemPresetConfig {
  readonly menuLabel: string;
  readonly menuDescription: string;
  readonly dialogTitle: string;
  readonly badgeLabel: string;
  readonly titlePlaceholder: string;
  readonly descriptionPlaceholder: string;
  readonly submitLabel: string;
  readonly workItemType: WorkItemType;
  readonly labels: readonly string[];
}

export const QUICK_WORK_ITEM_PRESET_ORDER: readonly QuickWorkItemPreset[] = [
  "bug",
  "feature",
  "improvement",
];

export const QUICK_WORK_ITEM_PRESETS: Record<QuickWorkItemPreset, QuickWorkItemPresetConfig> = {
  bug: {
    menuLabel: "Bug",
    menuDescription: "Report something broken",
    dialogTitle: "New Bug",
    badgeLabel: "Backlog · Bug",
    titlePlaceholder: "Login button does not respond on mobile",
    descriptionPlaceholder: "Steps to reproduce, expected vs. actual behavior…",
    submitLabel: "Create Bug",
    workItemType: "bug",
    labels: [],
  },
  feature: {
    menuLabel: "Feature",
    menuDescription: "Request new capability",
    dialogTitle: "New Feature",
    badgeLabel: "Backlog · Feature",
    titlePlaceholder: "Add keyboard shortcut to open search",
    descriptionPlaceholder: "What should this do and who benefits?",
    submitLabel: "Create Feature",
    workItemType: "feature",
    labels: [],
  },
  improvement: {
    menuLabel: "Improvement",
    menuDescription: "Refine existing behavior",
    dialogTitle: "New Improvement",
    badgeLabel: "Backlog · Chore (improvement)",
    titlePlaceholder: "Make empty board state clearer for new projects",
    descriptionPlaceholder: "What feels rough today and how should it improve?",
    submitLabel: "Create Improvement",
    workItemType: "chore",
    labels: ["improvement"],
  },
};

export interface QuickWorkItemInput {
  title: string;
  description: string;
}

export interface QuickWorkItemValidationResult {
  fieldErrors: {
    title?: string;
    description?: string;
  };
  payload: CreateWorkItemPayload | null;
}

export function validateQuickWorkItemInput(
  preset: QuickWorkItemPreset,
  input: QuickWorkItemInput
): QuickWorkItemValidationResult {
  const trimmedTitle = input.title.trim();
  const trimmedDescription = input.description.trim();
  const fieldErrors: QuickWorkItemValidationResult["fieldErrors"] = {};

  if (trimmedTitle.length === 0) {
    fieldErrors.title = "Enter a concise title for the work item.";
  } else if (trimmedTitle.length > QUICK_WORK_ITEM_TITLE_MAX_LENGTH) {
    fieldErrors.title = `Title must be ${QUICK_WORK_ITEM_TITLE_MAX_LENGTH} characters or fewer.`;
  }

  if (trimmedDescription.length === 0) {
    fieldErrors.description = "Provide a short description for PM triage.";
  }

  if (fieldErrors.title || fieldErrors.description) {
    return { fieldErrors, payload: null };
  }

  const config = QUICK_WORK_ITEM_PRESETS[preset];
  return {
    fieldErrors,
    payload: {
      type: config.workItemType,
      title: trimmedTitle,
      specMarkdown: trimmedDescription,
      acceptanceCriteria: [],
      status: "backlog",
      priority: 2,
      labels: [...config.labels],
      isBrief: true,
    },
  };
}

export function buildQuickWorkItemPayload(
  preset: QuickWorkItemPreset,
  input: QuickWorkItemInput
): CreateWorkItemPayload | null {
  return validateQuickWorkItemInput(preset, input).payload;
}

export interface QuickWorkItemDialogProps {
  preset: QuickWorkItemPreset | null;
  projectId: string;
  onClose: () => void;
  onCreated: (item: WorkItemRecord) => Promise<void> | void;
}

interface QuickWorkItemFormState {
  title: string;
  description: string;
  touched: {
    title: boolean;
    description: boolean;
  };
  submitError: string | null;
}

function createInitialQuickWorkItemForm(): QuickWorkItemFormState {
  return {
    title: "",
    description: "",
    touched: {
      title: false,
      description: false,
    },
    submitError: null,
  };
}

export function QuickWorkItemDialog(props: QuickWorkItemDialogProps) {
  const formId = createUniqueId();
  const [lastPreset, setLastPreset] = createSignal<QuickWorkItemPreset>("bug");
  const [form, setForm] = createStore<QuickWorkItemFormState>(createInitialQuickWorkItemForm());
  const [phase, setPhase] = createSignal<CreateSubmissionPhase>({ kind: "editing" });
  let latestPhaseKind: CreateSubmissionPhase["kind"] = "editing";
  const applyPhase = (next: CreateSubmissionPhase) => {
    latestPhaseKind = next.kind;
    setPhase(next);
  };
  const media = createPendingMediaController();
  let prevPreset: QuickWorkItemPreset | null = null;

  const isBusy = () => phase().kind === "creating" || phase().kind === "uploading";
  const isRetryMode = () => phase().kind === "retry_uploads";
  const fieldsDisabled = () => isBusy() || isRetryMode();

  const resetForm = () => {
    setForm(() => createInitialQuickWorkItemForm());
  };

  createEffect(
    () => props.preset,
    (next) => {
      if (next === null) {
        media.clear();
        if (latestPhaseKind === "retry_uploads") {
          resetForm();
        }
        applyPhase({ kind: "editing" });
        return;
      }
      const switchingPreset = prevPreset !== null && prevPreset !== next;
      prevPreset = next;
      setLastPreset(next);
      if (switchingPreset) {
        media.clear();
        applyPhase({ kind: "editing" });
      }
      setForm((draft) => {
        if (switchingPreset) {
          draft.title = "";
          draft.description = "";
        }
        draft.touched.title = false;
        draft.touched.description = false;
        draft.submitError = null;
      });
    }
  );

  const displayPreset = () => props.preset ?? lastPreset();
  const presetConfig = createMemo(() => QUICK_WORK_ITEM_PRESETS[displayPreset()]);

  const validation = createMemo(() =>
    validateQuickWorkItemInput(displayPreset(), {
      title: form.title,
      description: form.description,
    })
  );

  const titleError = () => (form.touched.title ? validation().fieldErrors.title : undefined);
  const descriptionError = () =>
    form.touched.description ? validation().fieldErrors.description : undefined;

  const handleClose = () => {
    if (isRetryMode()) {
      resetForm();
    }
    media.clear();
    applyPhase({ kind: "editing" });
    props.onClose();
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

    const activePreset = props.preset ?? displayPreset();
    setForm((draft) => {
      draft.touched.title = true;
      draft.touched.description = true;
    });

    const result = validateQuickWorkItemInput(activePreset, {
      title: form.title,
      description: form.description,
    });
    if (!result.payload) {
      const msg =
        result.fieldErrors.title && result.fieldErrors.description
          ? "Title and short description are required."
          : (result.fieldErrors.title ??
            result.fieldErrors.description ??
            "Please fix the highlighted fields.");
      setForm((draft) => {
        draft.submitError = msg;
      });
      toast.error("Invalid work item", { description: msg });
      return;
    }

    setForm((draft) => {
      draft.submitError = null;
    });
    applyPhase({ kind: "creating" });
    try {
      const { type: itemType, ...rest } = result.payload;
      const res = await sendProjectCommand(props.projectId, {
        type: "create_work_item",
        itemType,
        ...rest,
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

  return (
    <Dialog
      open={props.preset !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          handleClose();
        }
      }}
      class="sm:max-w-lg"
      headerMeta={
        <span class={cx(PILL_BASE, STATUS_PILL_CLASSES.backlog)} data-quick-badge="true">
          {presetConfig().badgeLabel}
        </span>
      }
      title={presetConfig().dialogTitle}
      description="Created in Backlog for PM triage. A PM agent or operator will complete the spec, acceptance criteria, lane, priority, and dependencies."
      footer={
        <>
          <DialogClose>{isRetryMode() ? "Done" : "Cancel"}</DialogClose>
          <Button type="submit" form={formId} variant="primary" disabled={isBusy()}>
            {submissionButtonLabel(phase(), presetConfig().submitLabel)}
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

        <Field name="title" invalid={titleError() ? true : undefined}>
          <FieldLabel>
            Title <span aria-hidden="true">*</span>
          </FieldLabel>
          <TextInput
            type="text"
            required
            data-autofocus=""
            maxlength={QUICK_WORK_ITEM_TITLE_MAX_LENGTH}
            placeholder={presetConfig().titlePlaceholder}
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
                draft.submitError = null;
              })
            }
          />
          <Show when={titleError()}>{(err) => <FieldError match>{err()}</FieldError>}</Show>
        </Field>

        <Field name="description" invalid={descriptionError() ? true : undefined}>
          <FieldLabel>
            Short Description <span aria-hidden="true">*</span>
          </FieldLabel>
          <TextArea
            required
            placeholder={presetConfig().descriptionPlaceholder}
            value={form.description}
            disabled={fieldsDisabled()}
            onBlur={() =>
              setForm((draft) => {
                draft.touched.description = true;
              })
            }
            onValueChange={(val) =>
              setForm((draft) => {
                draft.description = val;
                draft.submitError = null;
              })
            }
          />
          <Show when={descriptionError()}>{(err) => <FieldError match>{err()}</FieldError>}</Show>
        </Field>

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
