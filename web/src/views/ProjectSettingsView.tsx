import { createMemo, createSignal, createUniqueId, untrack } from "solid-js";
import type {
  ActiveVcsProviderId,
  ProjectRecord,
  ProjectRepositoryRecord,
  ProjectVcsSettings,
  VcsProviderId,
  VcsProviderMetadata,
} from "../api";
import { ConnectedRepositoriesSection } from "../components/settings/ConnectedRepositoriesSection";
import {
  DEFAULT_VCS_PROVIDERS,
  resolveDefaultRepoProvider,
} from "../components/settings/constants";
import { VcsProviderSettingsSection } from "../components/settings/VcsProviderSettingsSection";
import { buildVcsSyncKey } from "../lib/vcsSettingsSync";

export { buildVcsSyncKey };

export interface ProjectSettingsViewProps {
  project: ProjectRecord;
  vcsSettings: ProjectVcsSettings;
  vcsProviders: readonly VcsProviderMetadata[];
  repositories: readonly ProjectRepositoryRecord[];
  onMutated: (message: string) => Promise<void> | void;
  initialSelectedProvider?: VcsProviderId;
}

/** Per-project settings view for configuring VCS integration and managing connected repositories. */
export function ProjectSettingsView(props: ProjectSettingsViewProps) {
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

      <div class="flex flex-col gap-5">
        <VcsProviderSettingsSection
          project={props.project}
          vcsSettings={props.vcsSettings}
          providers={providers()}
          selectedProvider={selectedProvider()}
          onSelectProvider={setSelectedProvider}
          serverSyncKey={serverSyncKey()}
          onMutated={props.onMutated}
        />

        <ConnectedRepositoriesSection
          projectId={props.project.id}
          repositories={props.repositories}
          providers={providers()}
          activeProviders={activeProviders()}
          defaultRepoProvider={defaultRepoProvider()}
          onMutated={props.onMutated}
        />
      </div>
    </section>
  );
}
