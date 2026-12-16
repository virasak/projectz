import { createMemo, createSignal, createUniqueId, For, Show } from "solid-js";
import {
  createWorkItem,
  formatProviderDisplayName,
  type ProjectRepositoryRecord,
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

interface NewWorkItemDialogProps {
  open: boolean;
  projectId: string;
  repositories: readonly ProjectRepositoryRecord[];
  existingItems: readonly WorkItemRecord[];
  onClose: () => void;
  onCreated: (item: WorkItemRecord) => Promise<void> | void;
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

  const [title, setTitle] = createSignal("");
  const [type, setType] = createSignal<WorkItemType>("feature");
  const [priority, setPriority] = createSignal(1);
  const [status, setStatus] = createSignal<"ready" | "backlog">("ready");
  const [targetRepoId, setTargetRepoId] = createSignal<string>("");
  const [lane, setLane] = createSignal("");
  const [isBrief, setIsBrief] = createSignal(false);
  const [labelsText, setLabelsText] = createSignal("");
  const [specMarkdown, setSpecMarkdown] = createSignal("");
  const [criteriaText, setCriteriaText] = createSignal("");
  const [maxTurns, setMaxTurns] = createSignal("");
  const [maxCost, setMaxCost] = createSignal("");
  const [selectedBlockers, setSelectedBlockers] = createSignal<string[]>([]);
  const [titleTouched, setTitleTouched] = createSignal(false);
  const [specTouched, setSpecTouched] = createSignal(false);
  const [submitError, setSubmitError] = createSignal<string | null>(null);
  const [submitting, setSubmitting] = createSignal(false);

  const titleInvalid = () => titleTouched() && title().trim().length === 0;
  const specInvalid = () => specTouched() && specMarkdown().trim().length === 0;

  const resetForm = () => {
    setTitle("");
    setType("feature");
    setPriority(1);
    setStatus("ready");
    setTargetRepoId("");
    setLane("");
    setIsBrief(false);
    setLabelsText("");
    setSpecMarkdown("");
    setCriteriaText("");
    setMaxTurns("");
    setMaxCost("");
    setSelectedBlockers([]);
    setTitleTouched(false);
    setSpecTouched(false);
    setSubmitError(null);
  };

  const toggleBlocker = (id: string) => {
    setSelectedBlockers((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const handleSubmit = async (event: SubmitEvent) => {
    event.preventDefault();
    setTitleTouched(true);
    setSpecTouched(true);

    if (title().trim().length === 0 || specMarkdown().trim().length === 0) {
      const msg = "Title and specification markdown are required.";
      setSubmitError(msg);
      toast.error("Missing required fields", { description: msg });
      return;
    }

    const acceptanceCriteria = criteriaText()
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    const labels = labelsText()
      .split(",")
      .map((label) => label.trim())
      .filter((label) => label.length > 0);

    const parsedTurns = Number.parseInt(maxTurns().trim(), 10);
    const parsedCost = Number.parseFloat(maxCost().trim());
    const budget: { maxAgentTurns?: number; maxCostUsd?: number } = {};
    if (Number.isInteger(parsedTurns) && parsedTurns > 0) {
      budget.maxAgentTurns = parsedTurns;
    }
    if (Number.isFinite(parsedCost) && parsedCost > 0) {
      budget.maxCostUsd = parsedCost;
    }

    setSubmitting(true);
    setSubmitError(null);
    try {
      const created = await createWorkItem(props.projectId, {
        type: type(),
        title: title().trim(),
        specMarkdown: specMarkdown().trim(),
        acceptanceCriteria,
        status: status(),
        priority: priority(),
        targetRepoId: targetRepoId() || null,
        labels,
        lane: lane().trim() || null,
        isBrief: isBrief(),
        blockerIds: selectedBlockers(),
        budget: Object.keys(budget).length > 0 ? budget : undefined,
      });
      resetForm();
      await props.onCreated(created);
      props.onClose();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to create work item";
      setSubmitError(msg);
      toast.error("Create work item failed", { description: msg });
    } finally {
      setSubmitting(false);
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
          props.onClose();
        }
      }}
      title="Create Work Item"
      footer={
        <>
          <DialogClose>Cancel</DialogClose>
          <Button type="submit" form={formId} variant="primary" disabled={submitting()}>
            {submitting() ? "Creating…" : "Create Work Item"}
          </Button>
        </>
      }
    >
      <form id={formId} class="flex flex-col gap-4" onSubmit={handleSubmit} novalidate>
        <Show when={submitError()}>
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
            value={title()}
            onBlur={() => setTitleTouched(true)}
            onValueChange={setTitle}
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
              value={type()}
              onValueChange={(val) => {
                if (isWorkItemType(val)) {
                  setType(val);
                }
              }}
              options={WORK_ITEM_TYPE_OPTIONS}
            />
          </Field>

          <Field name="priority">
            <FieldLabel>Priority</FieldLabel>
            <Select
              name="priority"
              value={String(priority())}
              onValueChange={(val) => {
                const parsed = Number.parseInt(val, 10);
                if (Number.isInteger(parsed)) {
                  setPriority(parsed);
                }
              }}
              options={PRIORITY_OPTIONS}
            />
          </Field>

          <Field name="status">
            <FieldLabel>Initial Status</FieldLabel>
            <Select
              name="status"
              value={status()}
              onValueChange={(val) => setStatus(val === "backlog" ? "backlog" : "ready")}
              options={INITIAL_STATUS_OPTIONS}
            />
          </Field>

          <Field name="targetRepoId">
            <FieldLabel>Target Repository</FieldLabel>
            <Select
              name="targetRepoId"
              value={targetRepoId() || NONE_REPO_VALUE}
              onValueChange={(val) => setTargetRepoId(val === NONE_REPO_VALUE ? "" : val)}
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
            value={specMarkdown()}
            onBlur={() => setSpecTouched(true)}
            onValueChange={setSpecMarkdown}
          />
          <Show when={specInvalid()}>
            <FieldError match>
              Provide specification instructions for the executing agent.
            </FieldError>
          </Show>
        </Field>

        <Field name="acceptanceCriteria">
          <FieldLabel>Acceptance Criteria (one per line)</FieldLabel>
          <TextArea value={criteriaText()} onValueChange={setCriteriaText} />
        </Field>

        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field name="lane">
            <FieldLabel>Lane (optional)</FieldLabel>
            <TextInput
              type="text"
              value={lane()}
              onValueChange={setLane}
              placeholder="product, platform, backend"
            />
          </Field>
          <Field name="labels">
            <FieldLabel>Labels (comma-separated)</FieldLabel>
            <TextInput
              type="text"
              value={labelsText()}
              onValueChange={setLabelsText}
              placeholder="auth, api"
            />
          </Field>
          <Field name="maxAgentTurns">
            <FieldLabel>Max Agent Turns (optional)</FieldLabel>
            <TextInput
              type="number"
              min={1}
              max={10000}
              value={maxTurns()}
              onValueChange={setMaxTurns}
            />
          </Field>
          <Field name="maxCostUsd">
            <FieldLabel>Max Cost USD (optional)</FieldLabel>
            <TextInput
              type="number"
              min={0.1}
              step={0.5}
              value={maxCost()}
              onValueChange={setMaxCost}
            />
          </Field>
        </div>

        <CheckboxRow name="isBrief" checked={isBrief()} onCheckedChange={setIsBrief}>
          Lightweight brief
        </CheckboxRow>

        <Show when={props.existingItems.length > 0}>
          <FieldSet>
            <FieldLegend>Blocked By (optional)</FieldLegend>
            <div class="grid max-h-44 grid-cols-1 gap-2 overflow-y-auto rounded-lg border border-border-subtle bg-canvas p-3 sm:grid-cols-2">
              <For each={props.existingItems}>
                {(item) => (
                  <CheckboxRow
                    checked={selectedBlockers().includes(item.id)}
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
      </form>
    </Dialog>
  );
}
