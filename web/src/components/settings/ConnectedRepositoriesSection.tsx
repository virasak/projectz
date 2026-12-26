import { createEffect, createUniqueId, For, onCleanup, Show, untrack } from "solid-js";
import {
  type ActiveVcsProviderId,
  deleteProjectRepository,
  type ProjectRepositoryRecord,
  updateProjectRepository,
  type VcsProviderMetadata,
} from "../../api";
import { createKeyedStore } from "../../lib/stores";
import { BANNER_TONE_CLASSES, getProviderPillClass, PILL_BASE } from "../StatusBadge";
import { Button } from "../ui/Button";
import { cx } from "../ui/classes";
import { AlertCircle, Trash2 } from "../ui/icons";
import { toast } from "../ui/Toast";
import { AddRepositoryForm } from "./AddRepositoryForm";
import { getProviderDisplayName } from "./constants";

interface RepoTableState {
  error: string | null;
  busyRepoId: string | null;
  confirmRemoveRepoId: string | null;
}

export interface ConnectedRepositoriesSectionProps {
  projectId: string;
  repositories: readonly ProjectRepositoryRecord[];
  providers: readonly VcsProviderMetadata[];
  activeProviders: readonly (VcsProviderMetadata & { id: ActiveVcsProviderId })[];
  defaultRepoProvider: ActiveVcsProviderId;
  canWriteProjects?: boolean;
  onMutated: (message: string) => Promise<void> | void;
}

/** Connected repositories table with auto-merge toggle, removal confirmation, and add form. */
export function ConnectedRepositoriesSection(props: ConnectedRepositoriesSectionProps) {
  const canWriteProjects = () => props.canWriteProjects !== false;
  const repoSectionHeadingId = createUniqueId();
  const reposCaptionId = createUniqueId();

  const [repoTable, setRepoTable] = createKeyedStore<RepoTableState>(
    () => props.projectId,
    () => ({
      error: null,
      busyRepoId: null,
      confirmRemoveRepoId: null,
    })
  );

  const removeButtonRefs = new Map<string, HTMLButtonElement>();
  const confirmRemoveButtonRefs = new Map<string, HTMLButtonElement>();
  let pendingRepoFocus: {
    projectId: string;
    repoId: string;
    target: "confirm" | "remove";
  } | null = null;

  createEffect(
    () => repoTable.confirmRemoveRepoId,
    (confirmId) => {
      if (!pendingRepoFocus) {
        return;
      }
      if (pendingRepoFocus.projectId !== untrack(() => props.projectId)) {
        pendingRepoFocus = null;
        return;
      }
      if (pendingRepoFocus.target === "confirm" && confirmId === pendingRepoFocus.repoId) {
        confirmRemoveButtonRefs.get(pendingRepoFocus.repoId)?.focus();
        pendingRepoFocus = null;
        return;
      }
      if (pendingRepoFocus.target === "remove" && confirmId === null) {
        removeButtonRefs.get(pendingRepoFocus.repoId)?.focus();
        pendingRepoFocus = null;
      }
    }
  );

  const handleToggleAutoMerge = async (repo: ProjectRepositoryRecord) => {
    if (!canWriteProjects()) {
      return;
    }
    setRepoTable((draft) => {
      draft.busyRepoId = repo.id;
      draft.error = null;
    });
    try {
      const nextEnabled = !repo.autoMergeEnabled;
      await updateProjectRepository(props.projectId, repo.id, {
        autoMergeEnabled: nextEnabled,
      });
      await props.onMutated(
        `${nextEnabled ? "Enabled" : "Disabled"} auto-merge for ${repo.owner}/${repo.repo}`
      );
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to update repository";
      setRepoTable((draft) => {
        draft.error = message;
      });
      toast.error("Repository update failed", { description: message });
    } finally {
      setRepoTable((draft) => {
        draft.busyRepoId = null;
      });
    }
  };

  const handleConfirmRemoveRepo = async (repo: ProjectRepositoryRecord) => {
    if (!canWriteProjects()) {
      return;
    }
    setRepoTable((draft) => {
      draft.busyRepoId = repo.id;
      draft.error = null;
    });
    try {
      await deleteProjectRepository(props.projectId, repo.id);
      setRepoTable((draft) => {
        draft.confirmRemoveRepoId = null;
      });
      await props.onMutated(`Removed repository ${repo.owner}/${repo.repo}`);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to remove repository";
      setRepoTable((draft) => {
        draft.error = message;
      });
      toast.error("Failed to remove repository", { description: message });
    } finally {
      setRepoTable((draft) => {
        draft.busyRepoId = null;
      });
    }
  };

  return (
    <section
      class="flex flex-col gap-4 rounded-xl border border-border-subtle bg-surface p-4 sm:p-5"
      aria-labelledby={repoSectionHeadingId}
    >
      <h2 id={repoSectionHeadingId} class="m-0 text-base font-semibold text-text-primary">
        Connected Repositories
      </h2>

      <Show when={repoTable.error}>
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

      <Show
        when={props.repositories.length > 0}
        fallback={
          <p class="m-0 text-xs text-text-muted">
            No repositories connected to this project yet. Add one below to link pull requests and
            work items.
          </p>
        }
      >
        <section
          tabindex={0}
          aria-labelledby={reposCaptionId}
          class="responsive-table-wrap overflow-x-auto rounded-lg border border-border-subtle"
        >
          <table data-responsive-table="true" class="w-full border-collapse text-left text-sm">
            <caption
              id={reposCaptionId}
              class="border-b border-border-subtle bg-surface-muted/40 px-4 py-2.5 text-left text-xs font-semibold text-text-secondary"
            >
              Connected Repositories ({props.repositories.length})
            </caption>
            <thead>
              <tr class="border-b border-border-subtle bg-surface-muted/60 text-xs font-semibold text-text-secondary">
                <th scope="col" class="px-3.5 py-2.5">
                  Provider
                </th>
                <th scope="col" class="px-3.5 py-2.5">
                  Repository
                </th>
                <th scope="col" class="px-3.5 py-2.5">
                  Default Branch
                </th>
                <th scope="col" class="px-3.5 py-2.5">
                  Installation ID
                </th>
                <th scope="col" class="px-3.5 py-2.5">
                  Auto-Merge
                </th>
                <th scope="col" class="px-3.5 py-2.5">
                  Actions
                </th>
              </tr>
            </thead>
            <tbody class="divide-y divide-border-subtle">
              <For each={props.repositories} keyed={(repo) => repo.id}>
                {(repo) => {
                  const repoId = untrack(() => repo().id);
                  const isBusy = () => repoTable.busyRepoId === repoId;
                  const confirmingRemove = () => repoTable.confirmRemoveRepoId === repoId;
                  onCleanup(() => {
                    removeButtonRefs.delete(repoId);
                    confirmRemoveButtonRefs.delete(repoId);
                  });
                  return (
                    <tr class="transition-colors hover:bg-surface-muted/40">
                      <th scope="row" class="px-3.5 py-2.5 font-normal whitespace-nowrap">
                        <span
                          class={cx(PILL_BASE, getProviderPillClass(repo().provider))}
                          data-provider={repo().provider}
                        >
                          {getProviderDisplayName(repo().provider, props.providers)}
                        </span>
                      </th>
                      <td data-label="Repository" class="px-3.5 py-2.5 font-mono text-xs text-text-primary">
                        {repo().owner}/{repo().repo}
                      </td>
                      <td data-label="Default Branch" class="px-3.5 py-2.5 font-mono text-xs text-text-secondary">
                        {repo().defaultBranch}
                      </td>
                      <td data-label="Installation ID" class="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-secondary">
                        {repo().provider === "github" ? repo().installationId : "—"}
                      </td>
                      <td data-label="Auto-Merge" class="px-3.5 py-2.5 whitespace-nowrap">
                        <Button
                          type="button"
                          size="sm"
                          variant={repo().autoMergeEnabled ? "approve" : "default"}
                          aria-pressed={repo().autoMergeEnabled ? "true" : "false"}
                          aria-label={`Auto-merge for ${repo().owner}/${repo().repo}`}
                          disabled={!canWriteProjects() || isBusy()}
                          onClick={() => void handleToggleAutoMerge(repo())}
                        >
                          {repo().autoMergeEnabled ? "Enabled" : "Disabled"}
                        </Button>
                      </td>
                      <td data-label="Actions" data-stack="true" class="px-3.5 py-2.5 whitespace-nowrap">
                        <Show
                          when={canWriteProjects()}
                          fallback={<span class="text-xs text-text-muted">Read-only</span>}
                        >
                          <Show
                            when={confirmingRemove()}
                            fallback={
                              <Button
                                ref={(el) => {
                                  removeButtonRefs.set(repoId, el);
                                }}
                                type="button"
                                size="sm"
                                variant="danger"
                                disabled={isBusy()}
                                onClick={() => {
                                  pendingRepoFocus = {
                                    projectId: props.projectId,
                                    repoId,
                                    target: "confirm",
                                  };
                                  setRepoTable((draft) => {
                                    draft.confirmRemoveRepoId = repoId;
                                  });
                                }}
                              >
                                <Trash2 class="size-3.5 shrink-0" aria-hidden="true" />
                                <span>
                                  Remove{" "}
                                  <span class="sr-only">
                                    {repo().owner}/{repo().repo}
                                  </span>
                                </span>
                              </Button>
                            }
                          >
                            <div class="flex flex-wrap items-center gap-1.5">
                              <Button
                                ref={(el) => {
                                  confirmRemoveButtonRefs.set(repoId, el);
                                }}
                                type="button"
                                size="sm"
                                variant="danger"
                                disabled={isBusy()}
                                onClick={() => void handleConfirmRemoveRepo(repo())}
                              >
                                {isBusy() ? "Removing…" : "Confirm Remove"}
                                <span class="sr-only">
                                  {" "}
                                  {repo().owner}/{repo().repo}
                                </span>
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                disabled={isBusy()}
                                onClick={() => {
                                  pendingRepoFocus = {
                                    projectId: props.projectId,
                                    repoId,
                                    target: "remove",
                                  };
                                  setRepoTable((draft) => {
                                    draft.confirmRemoveRepoId = null;
                                  });
                                }}
                              >
                                Cancel
                              </Button>
                            </div>
                          </Show>
                        </Show>
                      </td>
                    </tr>
                  );
                }}
              </For>
            </tbody>
          </table>
        </section>
      </Show>

      <Show when={canWriteProjects()}>
        <AddRepositoryForm
          projectId={props.projectId}
          defaultRepoProvider={props.defaultRepoProvider}
          activeProviders={props.activeProviders}
          onMutated={props.onMutated}
        />
      </Show>
    </section>
  );
}
