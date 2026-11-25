import { logWarn } from "../lib/logger";

/** Dispatches an optional JSON webhook notification without throwing on delivery failure. */
export async function dispatchOptionalWebhook(
  url: string | undefined,
  payload: Record<string, unknown>
): Promise<void> {
  if (!url) {
    return;
  }
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      logWarn("optional_webhook_non_ok", {
        url,
        status: response.status,
      });
    }
  } catch (error) {
    logWarn("optional_webhook_failed", {
      url,
      error,
    });
  }
}
