import { createMemo, createUniqueId, Show } from "solid-js";
import {
  type ActiveVcsProviderId,
  createProjectRepository,
  type VcsProviderMetadata,
} from "../../api";
import { createKeyedStore } from "../../lib/stores";
import { BANNER_TONE_CLASSES } from "../StatusBadge";
import { Button } from "../ui/Button";
import { cx } from "../ui/classes";
import {
  CheckboxRow,
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  TextInput,
} from "../ui/Field";
import { AlertCircle, Plus } from "../ui/icons";
import { Select, type SelectOption } from "../ui/Select";
import { toast } from "../ui/Toast";
import { isActiveProviderId, parseNonNegativeIntInput } from "./constants";

interface AddRepoFormState {
  providerOverride: ActiveVcsProviderId | null;
  owner: string;
  repoName: string;
  defaultBranch: string;
  installationId: string;
  autoMergeEnabled: boolean;
  touched: {
    owner: boolean;
    repo: boolean;
    branch: boolean;
    install: boolean;
  };
  error: string | null;
  submitting: boolean;
}

function createInitialAddRepoForm(): AddRepoFormState {
  return {
    providerOverride: null,
    owner: "",
    repoName: "",
    defaultBranch: "main",
    installationId: "0",
    autoMergeEnabled: false,
    touched: {
      owner: false,
      repo: false,
      branch: false,
      install: false,
    },
    error: null,
    submitting: false,
  };
}

export interface AddRepositoryFormProps {
  projectId: string;
  defaultRepoProvider: ActiveVcsProviderId;
  activeProviders: readonly (VcsProviderMetadata & { id: ActiveVcsProviderId })[];
  onMutated: (message: string) => Promise<void> | void;
}

/** Form for connecting a new repository to the active project. */
export function AddRepositoryForm(props: AddRepositoryFormProps) {
  const addRepoHeadingId = createUniqueId();

  const [addForm, setAddForm] = createKeyedStore<AddRepoFormState>(
    () => props.projectId,
    createInitialAddRepoForm
  );

  let ownerInputRef: HTMLInputElement | undefined;
  let repoInputRef: HTMLInputElement | undefined;
  let branchInputRef: HTMLInputElement | undefined;
  let repoInstallInputRef: HTMLInputElement | undefined;

  const repoProvider = () => addForm.providerOverride ?? props.defaultRepoProvider;

  const ownerInvalid = () => addForm.touched.owner && addForm.owner.trim().length === 0;
  const repoInvalid = () => addForm.touched.repo && addForm.repoName.trim().length === 0;
  const branchInvalid = () => addForm.touched.branch && addForm.defaultBranch.trim().length === 0;
  const parsedRepoInstall = createMemo(() =>
    parseNonNegativeIntInput(addForm.installationId, {
      emptyAsNull: false,
      fieldLabel: "Installation ID",
    })
  );
  const repoInstallInvalid = () =>
    repoProvider() === "github" && addForm.touched.install && parsedRepoInstall().error !== null;

  const repoProviderOptions = createMemo<SelectOption[]>(() =>
    props.activeProviders.map((item) => ({
      value: item.id,
      label: item.displayName,
    }))
  );

  const handleAddRepo = async (event: SubmitEvent) => {
    event.preventDefault();
    const curProvider = repoProvider();
    setAddForm((draft) => {
      draft.touched.owner = true;
      draft.touched.repo = true;
      draft.touched.branch = true;
      if (curProvider === "github") {
        draft.touched.install = true;
      }
      draft.error = null;
    });

    const trimmedOwner = addForm.owner.trim();
    const trimmedRepo = addForm.repoName.trim();
    const trimmedBranch = addForm.defaultBranch.trim();

    if (trimmedOwner.length === 0) {
      setAddForm((draft) => {
        draft.error =
          curProvider === "gitlab"
            ? "Repository owner or group path is required."
            : "Repository owner is required.";
      });
      ownerInputRef?.focus();
      return;
    }
    if (trimmedRepo.length === 0) {
      setAddForm((draft) => {
        draft.error = "Repository name is required.";
      });
      repoInputRef?.focus();
      return;
    }
    if (trimmedBranch.length === 0) {
      setAddForm((draft) => {
        draft.error = "Default branch must not be empty.";
      });
      branchInputRef?.focus();
      return;
    }
    const install = parsedRepoInstall();
    if (curProvider === "github" && (install.error || install.value === null)) {
      setAddForm((draft) => {
        draft.error = install.error ?? "Installation ID must be a non-negative integer.";
      });
      repoInstallInputRef?.focus();
      return;
    }

    setAddForm((draft) => {
      draft.submitting = true;
    });
    try {
      const created = await createProjectRepository(props.projectId, {
        provider: curProvider,
        owner: trimmedOwner,
        repo: trimmedRepo,
        defaultBranch: trimmedBranch,
        ...(curProvider === "github" && install.value !== null
          ? { installationId: install.value }
          : {}),
        autoMergeEnabled: addForm.autoMergeEnabled,
      });
      setAddForm(() => createInitialAddRepoForm());
      await props.onMutated(`Connected repository ${created.owner}/${created.repo}`);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to add repository";
      setAddForm((draft) => {
        draft.error = message;
      });
      toast.error("Failed to add repository", { description: message });
    } finally {
      setAddForm((draft) => {
        draft.submitting = false;
      });
    }
  };

  return (
    <div class="flex flex-col gap-3 border-t border-border-subtle pt-4">
      <h3 id={addRepoHeadingId} class="m-0 text-sm font-semibold text-text-primary">
        Add Repository
      </h3>
      <form
        aria-labelledby={addRepoHeadingId}
        class="flex flex-col gap-4"
        onSubmit={handleAddRepo}
        novalidate
      >
        <Show when={addForm.error}>
          {(err) => (
            <div
              class={cx(
                "flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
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

        <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <Field name="repoProvider">
            <FieldLabel>Provider</FieldLabel>
            <Select
              name="repoProvider"
              value={repoProvider()}
              onValueChange={(val) => {
                if (isActiveProviderId(val)) {
                  setAddForm((draft) => {
                    draft.providerOverride = val;
                    draft.error = null;
                  });
                }
              }}
              options={repoProviderOptions()}
            />
          </Field>

          <Field name="owner" invalid={ownerInvalid() ? true : undefined}>
            <FieldLabel>
              {repoProvider() === "gitlab" ? "Owner / Group Path" : "Owner"}{" "}
              <span aria-hidden="true">*</span>
            </FieldLabel>
            <TextInput
              ref={(el) => {
                ownerInputRef = el;
              }}
              type="text"
              required
              autocorrect="off"
              autocapitalize="none"
              spellcheck={false}
              value={addForm.owner}
              onBlur={() =>
                setAddForm((draft) => {
                  draft.touched.owner = true;
                })
              }
              onValueChange={(val) =>
                setAddForm((draft) => {
                  draft.owner = val;
                  draft.error = null;
                })
              }
              placeholder={repoProvider() === "gitlab" ? "acme/platform" : "acme"}
            />
            <Show when={repoProvider() === "gitlab"}>
              <FieldDescription>
                Nested GitLab subgroups (for example, acme/platform/team) are supported.
              </FieldDescription>
            </Show>
            <Show when={ownerInvalid()}>
              <FieldError match>
                {repoProvider() === "gitlab"
                  ? "Enter the repository owner or group path."
                  : "Enter the repository owner or organization."}
              </FieldError>
            </Show>
          </Field>

          <Field name="repo" invalid={repoInvalid() ? true : undefined}>
            <FieldLabel>
              Repository <span aria-hidden="true">*</span>
            </FieldLabel>
            <TextInput
              ref={(el) => {
                repoInputRef = el;
              }}
              type="text"
              required
              autocorrect="off"
              autocapitalize="none"
              spellcheck={false}
              value={addForm.repoName}
              onBlur={() =>
                setAddForm((draft) => {
                  draft.touched.repo = true;
                })
              }
              onValueChange={(val) =>
                setAddForm((draft) => {
                  draft.repoName = val;
                  draft.error = null;
                })
              }
              placeholder="projectz"
            />
            <Show when={repoInvalid()}>
              <FieldError match>Enter the repository name.</FieldError>
            </Show>
          </Field>

          <Field name="defaultBranch" invalid={branchInvalid() ? true : undefined}>
            <FieldLabel>Default Branch</FieldLabel>
            <TextInput
              ref={(el) => {
                branchInputRef = el;
              }}
              type="text"
              autocorrect="off"
              autocapitalize="none"
              spellcheck={false}
              value={addForm.defaultBranch}
              onBlur={() =>
                setAddForm((draft) => {
                  draft.touched.branch = true;
                })
              }
              onValueChange={(val) =>
                setAddForm((draft) => {
                  draft.defaultBranch = val;
                  draft.error = null;
                })
              }
              placeholder="main"
            />
            <Show when={branchInvalid()}>
              <FieldError match>Default branch must not be empty.</FieldError>
            </Show>
          </Field>

          <Show when={repoProvider() === "github"}>
            <Field name="installationId" invalid={repoInstallInvalid() ? true : undefined}>
              <FieldLabel>Installation ID</FieldLabel>
              <TextInput
                ref={(el) => {
                  repoInstallInputRef = el;
                }}
                type="text"
                inputmode="numeric"
                autocorrect="off"
                autocapitalize="none"
                spellcheck={false}
                value={addForm.installationId}
                onBlur={() =>
                  setAddForm((draft) => {
                    draft.touched.install = true;
                  })
                }
                onValueChange={(val) =>
                  setAddForm((draft) => {
                    draft.installationId = val;
                    draft.error = null;
                  })
                }
                placeholder="0"
              />
              <Show when={repoInstallInvalid() && parsedRepoInstall().error}>
                {(err) => <FieldError match>{err()}</FieldError>}
              </Show>
            </Field>
          </Show>
        </div>

        <CheckboxRow
          name="autoMergeEnabled"
          checked={addForm.autoMergeEnabled}
          onCheckedChange={(checked) =>
            setAddForm((draft) => {
              draft.autoMergeEnabled = checked;
            })
          }
        >
          Enable auto-merge when CI passes
        </CheckboxRow>

        <div class="flex flex-wrap items-center gap-2 pt-1">
          <Button type="submit" variant="primary" disabled={addForm.submitting}>
            <Plus class="size-4 shrink-0" aria-hidden="true" />
            <span>{addForm.submitting ? "Adding…" : "Add Repository"}</span>
          </Button>
        </div>
      </form>
    </div>
  );
}
