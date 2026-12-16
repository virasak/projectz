import { createEffect, createSignal } from "solid-js";

/**
 * Reactive wall-clock timestamp (in ms) that ticks at `intervalMs` only while `active()` is true.
 */
export function createNowClock(active: () => boolean, intervalMs = 1000): () => number {
  const [nowMs, setNowMs] = createSignal(Date.now());

  createEffect(active, (isActive) => {
    if (!isActive) {
      return;
    }
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, intervalMs);
    return () => window.clearInterval(timer);
  });

  return nowMs;
}
