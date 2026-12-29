import { createUniqueId, For, Show } from "solid-js";
import type { VerificationPacket } from "../../api";
import { MarkdownView } from "../MarkdownView";
import { PILL_BASE, STATUS_PILL_CLASSES } from "../StatusBadge";
import { Button } from "../ui/Button";
import { cx } from "../ui/classes";
import { Field, FieldError, FieldLabel, TextArea, TextInput } from "../ui/Field";
import { SegmentedControl } from "../ui/SegmentedControl";
import { SPEC_MODE_OPTIONS, type SpecViewMode } from "./helpers";

export interface TicketSpecSectionProps {
  specMarkdown: string;
  acceptanceCriteria: string[];
  packet: VerificationPacket | null;
  allTestsPassed: boolean;
  hasBlockingFinding: boolean;
  canWriteTasks: boolean;
  specMode: SpecViewMode;
  editing: boolean;
  title: string;
  spec: string;
  criteria: string;
  titleInvalid: boolean;
  specInvalid: boolean;
  actionBusy: boolean;
  savingContent: boolean;
  onSpecModeChange: (mode: SpecViewMode) => void;
  onTitleChange: (value: string) => void;
  onSpecChange: (value: string) => void;
  onCriteriaChange: (value: string) => void;
  onTitleBlur: () => void;
  onSpecBlur: () => void;
  onTitleInputRef: (el: HTMLInputElement | undefined) => void;
  onSpecInputRef: (el: HTMLTextAreaElement | undefined) => void;
  onSubmit: (event: SubmitEvent) => void;
  onCancel: () => void;
}

export function TicketSpecSection(props: TicketSpecSectionProps) {
  const criteriaCaptionId = createUniqueId();

  return (
    <section class="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-4 sm:p-5">
      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle pb-3">
        <h2 class="m-0 text-base font-semibold text-text-primary">
          Specification &amp; Acceptance Criteria
        </h2>
        <Show when={!(props.canWriteTasks && props.editing)}>
          <SegmentedControl
            ariaLabel="Specification view mode"
            value={props.specMode}
            onValueChange={(mode) => props.onSpecModeChange(mode)}
            options={SPEC_MODE_OPTIONS}
          />
        </Show>
      </div>

      <Show
        when={props.canWriteTasks && props.editing}
        fallback={
          <>
            <Show
              when={props.specMarkdown.trim().length > 0}
              fallback={
                <p class="m-0 text-xs text-text-muted">No specification markdown provided.</p>
              }
            >
              <Show
                when={props.specMode === "rendered"}
                fallback={
                  <pre class="m-0 max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border-subtle bg-canvas p-3.5 font-mono text-xs leading-relaxed text-text-primary">
                    {props.specMarkdown}
                  </pre>
                }
              >
                <MarkdownView markdown={props.specMarkdown} />
              </Show>
            </Show>

            <div class="flex flex-col gap-2 border-t border-border-subtle pt-4">
              <h3 class="m-0 text-sm font-semibold text-text-primary">
                Acceptance Criteria ({props.acceptanceCriteria.length})
              </h3>
              <Show
                when={props.acceptanceCriteria.length > 0}
                fallback={
                  <p class="m-0 text-xs text-text-muted">No acceptance criteria specified.</p>
                }
              >
                <Show
                  when={props.packet}
                  fallback={
                    <ul class="m-0 list-disc space-y-1 pl-5 text-sm text-text-primary">
                      <For each={props.acceptanceCriteria}>
                        {(criterion) => <li>{criterion}</li>}
                      </For>
                    </ul>
                  }
                >
                  {(p) => (
                    <section
                      tabindex={0}
                      aria-labelledby={criteriaCaptionId}
                      class="responsive-table-wrap overflow-x-auto rounded-lg border border-border-subtle"
                    >
                      <table
                        data-responsive-table="true"
                        class="w-full border-collapse text-left text-xs"
                      >
                        <caption
                          id={criteriaCaptionId}
                          class="border-b border-border-subtle bg-surface-muted/40 px-3 py-2 text-left text-xs font-semibold text-text-secondary"
                        >
                          Acceptance Criteria Verification ({props.acceptanceCriteria.length})
                        </caption>
                        <thead>
                          <tr class="border-b border-border-subtle bg-surface-muted/60 text-xs font-semibold text-text-secondary">
                            <th scope="col" class="px-3 py-2">
                              Acceptance Criterion
                            </th>
                            <th scope="col" class="px-3 py-2">
                              Status
                            </th>
                            <th scope="col" class="px-3 py-2">
                              Evidence
                            </th>
                          </tr>
                        </thead>
                        <tbody class="divide-y divide-border-subtle">
                          <For each={props.acceptanceCriteria}>
                            {(criterion) => {
                              const status = () =>
                                props.allTestsPassed && !props.hasBlockingFinding
                                  ? "done"
                                  : "quarantined";
                              const label = () =>
                                props.allTestsPassed && !props.hasBlockingFinding
                                  ? "Pass"
                                  : "Needs Review";
                              const evidence = () =>
                                props.hasBlockingFinding
                                  ? "Open blocking review finding"
                                  : `${p().testsRun.filter((t) => t.passed).length}/${p().testsRun.length} test commands passed`;
                              return (
                                <tr>
                                  <th scope="row" class="px-3 py-2 font-medium text-text-primary">
                                    {criterion}
                                  </th>
                                  <td data-label="Status" class="px-3 py-2 whitespace-nowrap">
                                    <span
                                      class={cx(PILL_BASE, STATUS_PILL_CLASSES[status()])}
                                      data-status={status()}
                                    >
                                      {label()}
                                    </span>
                                  </td>
                                  <td data-label="Evidence" class="px-3 py-2 text-text-secondary">
                                    {evidence()}
                                  </td>
                                </tr>
                              );
                            }}
                          </For>
                        </tbody>
                      </table>
                    </section>
                  )}
                </Show>
              </Show>
            </div>
          </>
        }
      >
        <form class="flex flex-col gap-4" onSubmit={(e) => props.onSubmit(e)} novalidate>
          <Field name="title" invalid={props.titleInvalid ? true : undefined}>
            <FieldLabel>
              Title <span aria-hidden="true">*</span>
            </FieldLabel>
            <TextInput
              ref={(el) => {
                props.onTitleInputRef(el);
              }}
              type="text"
              required
              value={props.title}
              onBlur={() => props.onTitleBlur()}
              onValueChange={(val) => props.onTitleChange(val)}
            />
            <Show when={props.titleInvalid}>
              <FieldError match>Enter a concise title for the work item.</FieldError>
            </Show>
          </Field>

          <Field name="specMarkdown" invalid={props.specInvalid ? true : undefined}>
            <FieldLabel>
              Specification Markdown <span aria-hidden="true">*</span>
            </FieldLabel>
            <TextArea
              ref={(el) => {
                props.onSpecInputRef(el);
              }}
              required
              rows={10}
              value={props.spec}
              onBlur={() => props.onSpecBlur()}
              onValueChange={(val) => props.onSpecChange(val)}
            />
            <Show when={props.specInvalid}>
              <FieldError match>
                Provide specification instructions for the executing agent.
              </FieldError>
            </Show>
          </Field>

          <Field name="acceptanceCriteria">
            <FieldLabel>Acceptance Criteria (one per line)</FieldLabel>
            <TextArea
              rows={5}
              value={props.criteria}
              onValueChange={(val) => props.onCriteriaChange(val)}
            />
          </Field>

          <div class="flex flex-wrap items-center gap-2">
            <Button type="submit" variant="primary" disabled={props.actionBusy}>
              {props.savingContent ? "Saving…" : "Save Changes"}
            </Button>
            <Button type="button" disabled={props.actionBusy} onClick={() => props.onCancel()}>
              Cancel
            </Button>
          </div>
        </form>
      </Show>
    </section>
  );
}
