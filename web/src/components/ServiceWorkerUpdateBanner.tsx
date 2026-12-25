import { BANNER_TONE_CLASSES } from "./StatusBadge";
import { Button } from "./ui/Button";
import { cx } from "./ui/classes";
import { RefreshCw } from "./ui/icons";

export interface ServiceWorkerUpdateBannerProps {
  onReload: () => void;
  onDismiss: () => void;
}

export function ServiceWorkerUpdateBanner(props: ServiceWorkerUpdateBannerProps) {
  return (
    <div
      role="status"
      aria-live="polite"
      data-sw-update-banner="true"
      class={cx(
        "flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5 text-xs font-medium sm:text-sm",
        BANNER_TONE_CLASSES.info
      )}
    >
      <div class="flex items-center gap-2">
        <RefreshCw class="size-4 shrink-0" aria-hidden="true" />
        <span>A new version of Agent PM is available.</span>
      </div>
      <div class="flex items-center gap-2">
        <Button variant="primary" size="sm" onClick={() => props.onReload()}>
          Reload to update
        </Button>
        <Button size="sm" onClick={() => props.onDismiss()}>
          Dismiss
        </Button>
      </div>
    </div>
  );
}
