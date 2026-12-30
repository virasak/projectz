import { createMemo, createSignal, createUniqueId, Show, untrack } from "solid-js";
import type {
  ActiveVcsProviderId,
  ProjectRecord,
  ProjectRepositoryRecord,
  ProjectVcsSettings,
  VcsProviderId,
  VcsProviderMetadata,
} from "../api";
import { ConnectedRepositoriesSection } from "../components/settings/ConnectedRepositoriesSection";
import { VcsSyncHealthSection } from "../components/settings/VcsSyncHealthSection";
import {
  DEFAULT_VCS_PROVIDERS,
  resolveDefaultRepoProvider,
} from "../components/settings/constants";
import { VcsProviderSettingsSection } from "../components/settings/VcsProviderSettingsSection";
import { BANNER_TONE_CLASSES } from "../components/StatusBadge";
import { cx } from "../components/ui/classes";
import { AlertCircle } from "../components/ui/icons";
import { buildVcsSyncKey } from "../lib/vcsSettingsSync";

export { buildVcsSyncKey };

export interface ProjectSettingsViewProps {
  project: ProjectRecord;
  vcsSettings: ProjectVcsSettings;
  vcsProviders: readonly VcsProviderMetadata[];
  repositories: readonly ProjectRepositoryRecord[];
  canWriteProjects?: boolean;
  onMutated: (message: string) => Promise<void> | void;
  initialSelectedProvider?: VcsProviderId;
}

/** Per-project settings view for configuring VCS integration and managing connected repositories. */
export function ProjectSettingsView(props: ProjectSettingsViewProps) {
  const canWriteProjects = () => props.canWriteProjects !== false;
  const pageHeadingId = createUniqueId();

  const providers = () =>
    props.vcsProviders.length > 0 ? props.vcsProviders : DEFAULT_VCS_PROVIDERS;
  const activeProviders = createMemo(() =>
    providers().filter(
      (item): item is VcsProviderMetadata & { id: ActiveVcsProviderId } => item.id !== "none"
    )
  );

  const serverSyncKey = createMemo(() => buildVcsSyncKey(props.project.id, props.vcsSettings));

  const [selectedProvider, setSelectedProvider] = createSignal<VcsProviderId>((prev) => {
    serverSyncKey();
    return prev === undefined
      ? untrack(() => props.initialSelectedProvider ?? props.vcsSettings.provider)
      : untrack(() => props.vcsSettings.provider);
  });

  const defaultRepoProvider = createMemo<ActiveVcsProviderId>(() =>
    resolveDefaultRepoProvider(selectedProvider(), props.vcsSettings)
  );

  return (
    <section aria-labelledby={pageHeadingId} class="flex flex-col gap-5">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 id={pageHeadingId} class="m-0 text-xl font-semibold tracking-tight text-text-primary">
            Project Settings
          </h1>
          <p class="mt-0.5 mb-0 text-xs text-text-secondary">
            <span class="font-mono">{props.project.key}</span> · {props.project.name} — Configure
            VCS integration and connected repositories.
          </p>
        </div>
      </div>

      <Show when={!canWriteProjects()}>
        <div
          class={cx(
            "flex items-center gap-2 rounded-lg border px-3.5 py-2.5 text-xs",
            BANNER_TONE_CLASSES.info
          )}
          role="status"
          data-scope-note="projects:write"
        >
          <AlertCircle class="size-3.5 shrink-0" aria-hidden="true" />
          <span>
            Read-only mode: your actor lacks <code class="font-mono">projects:write</code> scope.
            VCS settings and connected repositories cannot be modified.
          </span>
        </div>
      </Show>

      <div class="flex flex-col gap-5">
        <VcsProviderSettingsSection
          project={props.project}
          vcsSettings={props.vcsSettings}
          providers={providers()}
          selectedProvider={selectedProvider()}
          onSelectProvider={setSelectedProvider}
          serverSyncKey={serverSyncKey()}
          canWriteProjects={canWriteProjects()}
          onMutated={props.onMutated}
        />

        <VcsSyncHealthSection
          projectId={props.project.id}
          providers={providers()}
          canWriteProjects={canWriteProjects()}
        />

        <ConnectedRepositoriesSection
          projectId={props.project.id}
          repositories={props.repositories}
          providers={providers()}
          activeProviders={activeProviders()}
          defaultRepoProvider={defaultRepoProvider()}
          canWriteProjects={canWriteProjects()}
          onMutated={props.onMutated}
        />
      </div>
    </section>
  );
}
