import { useId, useRef, useState, type FormEvent } from "react";
import {
  createWorkItem,
  type ProjectRepositoryRecord,
  type WorkItemRecord,
  type WorkItemType,
} from "../api";
import { useDialogModal } from "./StatusBadge";

interface NewWorkItemDialogProps {
  open: boolean;
  projectId: string;
  repositories: readonly ProjectRepositoryRecord[];
  existingItems: readonly WorkItemRecord[];
  onClose: () => void;
  onCreated: (item: WorkItemRecord) => Promise<void> | void;
}

export function NewWorkItemDialog({
  open,
  projectId,
  repositories,
  existingItems,
  onClose,
  onCreated,
}: NewWorkItemDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleHeadingId = useId();
  const titleInputId = useId();
  const titleErrorId = useId();
  const typeSelectId = useId();
  const prioritySelectId = useId();
  const statusSelectId = useId();
  const repoSelectId = useId();
  const labelsInputId = useId();
  const specInputId = useId();
  const specErrorId = useId();
  const criteriaInputId = useId();
  const turnsInputId = useId();
  const costInputId = useId();

  const [title, setTitle] = useState("");
  const [type, setType] = useState<WorkItemType>("feature");
  const [priority, setPriority] = useState(1);
  const [status, setStatus] = useState<"ready" | "backlog">("ready");
  const [targetRepoId, setTargetRepoId] = useState<string>("");
  const [labelsText, setLabelsText] = useState("");
  const [specMarkdown, setSpecMarkdown] = useState("");
  const [criteriaText, setCriteriaText] = useState("");
  const [maxTurns, setMaxTurns] = useState("");
  const [maxCost, setMaxCost] = useState("");
  const [selectedBlockers, setSelectedBlockers] = useState<string[]>([]);
  const [titleTouched, setTitleTouched] = useState(false);
  const [specTouched, setSpecTouched] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useDialogModal(dialogRef, open, onClose);

  const titleInvalid = titleTouched && title.trim().length === 0;
  const specInvalid = specTouched && specMarkdown.trim().length === 0;

  const resetForm = () => {
    setTitle("");
    setType("feature");
    setPriority(1);
    setStatus("ready");
    setTargetRepoId("");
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

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setTitleTouched(true);
    setSpecTouched(true);

    if (title.trim().length === 0 || specMarkdown.trim().length === 0) {
      setSubmitError("Title and specification markdown are required.");
      return;
    }

    const acceptanceCriteria = criteriaText
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    const labels = labelsText
      .split(",")
      .map((label) => label.trim())
      .filter((label) => label.length > 0);

    const parsedTurns = Number.parseInt(maxTurns.trim(), 10);
    const parsedCost = Number.parseFloat(maxCost.trim());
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
      const created = await createWorkItem(projectId, {
        type,
        title: title.trim(),
        specMarkdown: specMarkdown.trim(),
        acceptanceCriteria,
        status,
        priority,
        targetRepoId: targetRepoId || null,
        labels,
        blockerIds: selectedBlockers,
        budget: Object.keys(budget).length > 0 ? budget : undefined,
      });
      resetForm();
      await onCreated(created);
      onClose();
    } catch (err: unknown) {
      setSubmitError(err instanceof Error ? err.message : "Failed to create work item");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="control-dialog"
      aria-labelledby={titleHeadingId}
    >
      <div className="dialog-header">
        <h1 id={titleHeadingId}>Create Work Item</h1>
        <form method="dialog">
          <button type="submit" className="btn btn-sm">
            Close
          </button>
        </form>
      </div>

      <form onSubmit={handleSubmit} noValidate>
        <div className="dialog-body">
          {submitError ? (
            <div className="status-banner" data-tone="error" role="alert">
              <span>{submitError}</span>
            </div>
          ) : null}

          <div className="field-stack">
            <label htmlFor={titleInputId}>
              Title <span aria-hidden="true">*</span>
            </label>
            <input
              id={titleInputId}
              name="title"
              type="text"
              required
              autoFocus
              value={title}
              aria-invalid={titleInvalid ? "true" : undefined}
              aria-describedby={titleInvalid ? titleErrorId : undefined}
              onBlur={() => setTitleTouched(true)}
              onChange={(e) => setTitle(e.target.value)}
            />
            {titleInvalid ? (
              <span id={titleErrorId} className="field-error">
                Enter a concise title for the work item.
              </span>
            ) : null}
          </div>

          <div className="form-grid">
            <div className="field-stack">
              <label htmlFor={typeSelectId}>Type</label>
              <select
                id={typeSelectId}
                name="type"
                value={type}
                onChange={(e) => {
                  const val = e.target.value;
                  if (
                    val === "epic" ||
                    val === "feature" ||
                    val === "bug" ||
                    val === "chore" ||
                    val === "spike"
                  ) {
                    setType(val);
                  }
                }}
              >
                <option value="feature">Feature</option>
                <option value="bug">Bug</option>
                <option value="chore">Chore</option>
                <option value="spike">Spike</option>
                <option value="epic">Epic</option>
              </select>
            </div>

            <div className="field-stack">
              <label htmlFor={prioritySelectId}>Priority</label>
              <select
                id={prioritySelectId}
                name="priority"
                value={String(priority)}
                onChange={(e) => setPriority(Number.parseInt(e.target.value, 10))}
              >
                <option value="0">P0 — Critical</option>
                <option value="1">P1 — High</option>
                <option value="2">P2 — Normal</option>
                <option value="3">P3 — Low</option>
                <option value="4">P4 — Backlog</option>
              </select>
            </div>

            <div className="field-stack">
              <label htmlFor={statusSelectId}>Initial Status</label>
              <select
                id={statusSelectId}
                name="status"
                value={status}
                onChange={(e) => setStatus(e.target.value === "backlog" ? "backlog" : "ready")}
              >
                <option value="ready">Ready</option>
                <option value="backlog">Backlog</option>
              </select>
            </div>

            <div className="field-stack">
              <label htmlFor={repoSelectId}>Target Repository</label>
              <select
                id={repoSelectId}
                name="targetRepoId"
                value={targetRepoId}
                onChange={(e) => setTargetRepoId(e.target.value)}
              >
                <option value="">None</option>
                {repositories.map((repo) => (
                  <option key={repo.id} value={repo.id}>
                    {repo.githubOwner}/{repo.githubRepo}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="field-stack">
            <label htmlFor={specInputId}>
              Specification Markdown <span aria-hidden="true">*</span>
            </label>
            <textarea
              id={specInputId}
              name="specMarkdown"
              required
              value={specMarkdown}
              aria-invalid={specInvalid ? "true" : undefined}
              aria-describedby={specInvalid ? specErrorId : undefined}
              onBlur={() => setSpecTouched(true)}
              onChange={(e) => setSpecMarkdown(e.target.value)}
            />
            {specInvalid ? (
              <span id={specErrorId} className="field-error">
                Provide specification instructions for the executing agent.
              </span>
            ) : null}
          </div>

          <div className="field-stack">
            <label htmlFor={criteriaInputId}>Acceptance Criteria (one per line)</label>
            <textarea
              id={criteriaInputId}
              name="acceptanceCriteria"
              value={criteriaText}
              onChange={(e) => setCriteriaText(e.target.value)}
            />
          </div>

          <div className="form-grid">
            <div className="field-stack">
              <label htmlFor={labelsInputId}>Labels (comma-separated)</label>
              <input
                id={labelsInputId}
                name="labels"
                type="text"
                value={labelsText}
                onChange={(e) => setLabelsText(e.target.value)}
                placeholder="auth, api"
              />
            </div>
            <div className="field-stack">
              <label htmlFor={turnsInputId}>Max Agent Turns (optional)</label>
              <input
                id={turnsInputId}
                name="maxAgentTurns"
                type="number"
                min={1}
                max={10000}
                value={maxTurns}
                onChange={(e) => setMaxTurns(e.target.value)}
              />
            </div>
            <div className="field-stack">
              <label htmlFor={costInputId}>Max Cost USD (optional)</label>
              <input
                id={costInputId}
                name="maxCostUsd"
                type="number"
                min={0.1}
                step={0.5}
                value={maxCost}
                onChange={(e) => setMaxCost(e.target.value)}
              />
            </div>
          </div>

          {existingItems.length > 0 ? (
            <fieldset className="field-stack">
              <legend>Blocked By (optional)</legend>
              <div className="checkbox-grid">
                {existingItems.map((item) => {
                  const checkboxId = `blocker-${item.id}`;
                  return (
                    <div key={item.id} className="checkbox-row">
                      <input
                        id={checkboxId}
                        type="checkbox"
                        checked={selectedBlockers.includes(item.id)}
                        onChange={() => toggleBlocker(item.id)}
                      />
                      <label htmlFor={checkboxId}>
                        <span className="mono">{item.itemKey}</span> {item.title}
                      </label>
                    </div>
                  );
                })}
              </div>
            </fieldset>
          ) : null}
        </div>

        <div className="dialog-footer">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={submitting}>
            {submitting ? "Creating…" : "Create Work Item"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
