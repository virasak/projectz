import type { WorkItemMediaRecord } from "../../api";
import { isSafeLinkUrl } from "../../router";

export type MediaStepDirection = "prev" | "next" | "home" | "end";

export function resolveSafeMedia(media: readonly WorkItemMediaRecord[]): WorkItemMediaRecord[] {
  return media.filter((item) => isSafeLinkUrl(item.url));
}

export function resolveActiveMediaIndex(
  safeMedia: readonly WorkItemMediaRecord[],
  selectedMediaId: string | null,
  lastKnownIndex = 0
): number {
  if (selectedMediaId === null || safeMedia.length === 0) {
    return -1;
  }
  const matchIndex = safeMedia.findIndex((item) => item.id === selectedMediaId);
  if (matchIndex >= 0) {
    return matchIndex;
  }
  return Math.max(0, Math.min(safeMedia.length - 1, Math.trunc(lastKnownIndex)));
}

export function stepMediaIndex(
  currentIndex: number,
  total: number,
  direction: MediaStepDirection
): number {
  if (total <= 0) {
    return -1;
  }
  const clamped = Math.max(0, Math.min(total - 1, Math.trunc(currentIndex)));
  switch (direction) {
    case "prev":
      return Math.max(0, clamped - 1);
    case "next":
      return Math.min(total - 1, clamped + 1);
    case "home":
      return 0;
    case "end":
      return total - 1;
    default: {
      const _exhaustive: never = direction;
      return _exhaustive;
    }
  }
}
