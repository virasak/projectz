import { onCleanup } from "solid-js";
import { createKeyedStore } from "./stores";

export type CopyFeedbackState = "idle" | "copied" | "failed";

export interface CopyFeedback {
  readonly state: () => CopyFeedbackState;
  readonly status: () => string;
  readonly copy: (text: string) => Promise<boolean>;
  readonly reset: () => void;
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function") {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall back to execCommand when Async Clipboard API is unavailable or denied.
    }
  }

  if (typeof document === "undefined" || !document.body) {
    return false;
  }

  const previousFocus = document.activeElement;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "0";
  textarea.style.left = "0";
  textarea.style.opacity = "0";
  textarea.style.pointerEvents = "none";
  document.body.appendChild(textarea);
  textarea.select();

  try {
    return typeof document.execCommand === "function" ? document.execCommand("copy") : false;
  } catch {
    return false;
  } finally {
    textarea.remove();
    if (typeof HTMLElement !== "undefined" && previousFocus instanceof HTMLElement) {
      previousFocus.focus({ preventScroll: true });
    }
  }
}

/**
 * Manages transient clipboard copy status (`idle` / `copied` / `failed`) with automatic timeout
 * reset and live-region announcement deduplication.
 */
export function createCopyFeedback(options?: {
  resetKey?: () => unknown;
  resetAfterMs?: number;
}): CopyFeedback {
  const resetAfterMs = options?.resetAfterMs ?? 2000;
  const resetKey = options?.resetKey ?? (() => null);

  const [feedback, setFeedback] = createKeyedStore<{
    state: CopyFeedbackState;
    status: string;
  }>(resetKey, () => ({
    state: "idle",
    status: "",
  }));

  let timer: number | null = null;
  let lastAnnouncement = "";

  const clearTimer = () => {
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
  };

  onCleanup(clearTimer);

  const reset = () => {
    clearTimer();
    setFeedback((draft) => {
      draft.state = "idle";
      draft.status = "";
    });
  };

  const copy = async (text: string): Promise<boolean> => {
    clearTimer();
    const copied = await copyTextToClipboard(text);
    let message = copied ? "Copied" : "Copy failed";
    if (message === lastAnnouncement) {
      message += "\u00A0";
    }
    lastAnnouncement = message;
    setFeedback((draft) => {
      draft.state = copied ? "copied" : "failed";
      draft.status = message;
    });

    if (resetAfterMs > 0) {
      timer = window.setTimeout(() => {
        timer = null;
        setFeedback((draft) => {
          draft.state = "idle";
          draft.status = "";
        });
      }, resetAfterMs);
    }

    return copied;
  };

  return {
    state: () => feedback.state,
    status: () => feedback.status,
    copy,
    reset,
  };
}
