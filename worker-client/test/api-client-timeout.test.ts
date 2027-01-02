import { afterEach, describe, expect, it, vi } from "vitest";
import type { UsageReportInput } from "../../src/domain/schemas";
import { DEFAULT_REQUEST_TIMEOUT_MS, ProjectzApiClient, ProjectzApiError } from "../src/api-client";
import { classifyLeaseError } from "../src/machines/workerJobMachine";

const BASE_URL = "https://projectz.example.com";

const usageInput: UsageReportInput = {
  runId: "run_1",
  runtime: "grok",
  turnsDelta: 1,
  inputTokens: 1,
  outputTokens: 1,
  cachedTokens: 0,
  costUsdDelta: 0,
  costSource: "unpriced",
};

function stalledResponse(status: number): Response {
  const body = new ReadableStream({
    pull() {
      return new Promise(() => {});
    },
  });
  return new Response(body, {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function hangUntilAbort(init: RequestInit | undefined): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const signal = init?.signal;
    if (!signal) {
      return;
    }
    const abort = () => {
      reject(new DOMException("aborted", "AbortError"));
    };
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}

async function expectTimeout(pending: Promise<unknown>, timeoutMs: number): Promise<void> {
  await expect(pending).rejects.toSatisfy((error: unknown) => {
    expect(error).toBeInstanceOf(DOMException);
    expect(error).toMatchObject({
      name: "TimeoutError",
      message: `Request timed out after ${timeoutMs}ms`,
    });
    expect(error).not.toBeInstanceOf(ProjectzApiError);
    return true;
  });
}

describe("ProjectzApiClient request timeouts", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("exports a 15s default and rejects non-finite or non-positive requestTimeoutMs", () => {
    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBe(15_000);
    const client = new ProjectzApiClient({ baseUrl: BASE_URL });
    expect(client).toBeInstanceOf(ProjectzApiClient);

    for (const requestTimeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new ProjectzApiClient({ baseUrl: BASE_URL, requestTimeoutMs })).toThrow(
        RangeError
      );
    }
  });

  it("uses the default timeout and an explicit custom timeout", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn<typeof fetch>(() => new Promise(() => {}));

    const defaultClient = new ProjectzApiClient({ baseUrl: BASE_URL, fetchImpl });
    let defaultSettled = false;
    const defaultPending = defaultClient.resolveProject("proj").then(
      () => {
        defaultSettled = true;
      },
      () => {
        defaultSettled = true;
      }
    );
    await vi.advanceTimersByTimeAsync(DEFAULT_REQUEST_TIMEOUT_MS - 1);
    expect(defaultSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await defaultPending;
    expect(defaultSettled).toBe(true);

    const customMs = 25;
    const customClient = new ProjectzApiClient({
      baseUrl: BASE_URL,
      fetchImpl,
      requestTimeoutMs: customMs,
    });
    let customSettled = false;
    const customPending = customClient.resolveProject("proj").then(
      () => {
        customSettled = true;
      },
      (error: unknown) => {
        customSettled = true;
        expect(error).toBeInstanceOf(DOMException);
        expect(error).toMatchObject({
          name: "TimeoutError",
          message: `Request timed out after ${customMs}ms`,
        });
      }
    );
    await vi.advanceTimersByTimeAsync(customMs - 1);
    expect(customSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await customPending;
    expect(customSettled).toBe(true);
  });

  it("passes an AbortSignal from all 13 fetch calls and clears the timer", async () => {
    const signals: AbortSignal[] = [];
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");
    const fetchImpl: typeof fetch = async (_input, init) => {
      const signal = init?.signal;
      if (!(signal instanceof AbortSignal)) {
        throw new Error("missing AbortSignal");
      }
      signals.push(signal);
      return new Response(JSON.stringify({ error: { code: "DOWN", message: "down" } }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      });
    };
    const client = new ProjectzApiClient({ baseUrl: BASE_URL, token: "tok", fetchImpl });
    const calls: Array<() => Promise<unknown>> = [
      () => client.resolveProject("proj"),
      () => client.listReadyTasks("proj"),
      () => client.listBacklogTasks("proj"),
      () => client.claimBacklogTask("wi_1"),
      () => client.renewBacklogLease("wi_1"),
      () => client.releaseBacklogTask("wi_1"),
      () => client.claimTask("wi_1"),
      () => client.renewLease("wi_1", 1),
      () => client.listReviewTasks("proj"),
      () => client.claimReview("wi_1", { reviewedSha: "abc" }),
      () => client.renewReview("wi_1", "lease_1"),
      () => client.releaseReview("wi_1", "lease_1"),
      () => client.reportUsage("wi_1", usageInput),
    ];

    for (const call of calls) {
      try {
        await call();
      } catch (error) {
        expect(error).toBeInstanceOf(ProjectzApiError);
      }
    }

    expect(signals).toHaveLength(13);
    for (const signal of signals) {
      expect(signal.aborted).toBe(false);
    }
    expect(clearTimeoutSpy).toHaveBeenCalledTimes(13);
  });

  it("rejects with TimeoutError when fetch honors the signal, without an unhandled rejection", async () => {
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    const timeoutMs = 1_000;
    try {
      let aborted = false;
      const fetchImpl: typeof fetch = (_input, init) => {
        const signal = init?.signal;
        signal?.addEventListener("abort", () => {
          aborted = true;
        });
        return hangUntilAbort(init);
      };
      const client = new ProjectzApiClient({
        baseUrl: BASE_URL,
        fetchImpl,
        requestTimeoutMs: timeoutMs,
      });
      const pending = client.renewLease("wi_1", 4);
      const assertion = expectTimeout(pending, timeoutMs);
      await vi.advanceTimersByTimeAsync(timeoutMs);
      await assertion;
      expect(aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(unhandled).toEqual([]);
      expect(classifyLeaseError(null)).toBe("transient");
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("rejects with TimeoutError when fetch ignores the signal, without an unhandled rejection", async () => {
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    const timeoutMs = 40;
    try {
      const client = new ProjectzApiClient({
        baseUrl: BASE_URL,
        requestTimeoutMs: timeoutMs,
        fetchImpl: () => new Promise(() => {}),
      });
      const pending = client.listReadyTasks("proj");
      const assertion = expectTimeout(pending, timeoutMs);
      await vi.advanceTimersByTimeAsync(timeoutMs);
      await assertion;
      await vi.advanceTimersByTimeAsync(0);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("times out a stalled response body read for json and text", async () => {
    vi.useFakeTimers();
    const timeoutMs = 50;
    const client = new ProjectzApiClient({
      baseUrl: BASE_URL,
      requestTimeoutMs: timeoutMs,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/api/v1/projects")) {
          return stalledResponse(200);
        }
        return stalledResponse(503);
      },
    });

    const jsonRead = client.resolveProject("proj");
    const jsonAssertion = expectTimeout(jsonRead, timeoutMs);
    await vi.advanceTimersByTimeAsync(timeoutMs);
    await jsonAssertion;

    const textRead = client.renewLease("wi_1", 2);
    const textAssertion = expectTimeout(textRead, timeoutMs);
    await vi.advanceTimersByTimeAsync(timeoutMs);
    await textAssertion;
  });

  it("returns false from releaseBacklogTask when the request times out", async () => {
    vi.useFakeTimers();
    const client = new ProjectzApiClient({
      baseUrl: BASE_URL,
      requestTimeoutMs: 30,
      fetchImpl: () => new Promise(() => {}),
    });
    const pending = client.releaseBacklogTask("wi_1");
    const assertion = expect(pending).resolves.toBe(false);
    await vi.advanceTimersByTimeAsync(30);
    await assertion;
  });

  it("caps reportUsage per-call timeout with requestTimeoutMs, rejects invalid timeoutMs, and leaves other methods unchanged", async () => {
    vi.useFakeTimers();
    const requestTimeoutMs = 100;
    const fetchImpl = vi.fn<typeof fetch>((_input, init) => hangUntilAbort(init));
    const client = new ProjectzApiClient({
      baseUrl: BASE_URL,
      requestTimeoutMs,
      fetchImpl,
    });
    const callReportUsage = client.reportUsage.bind(client) as (
      workItemId: string,
      input: UsageReportInput,
      options?: { timeoutMs?: number }
    ) => Promise<unknown>;

    for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(callReportUsage("wi_1", usageInput, { timeoutMs })).rejects.toThrow(
        RangeError
      );
    }
    expect(fetchImpl).not.toHaveBeenCalled();

    let shortenedSettled = false;
    const shortenedPending = callReportUsage("wi_1", usageInput, { timeoutMs: 40 });
    const shortenedAssertion = expectTimeout(shortenedPending, 40).finally(() => {
      shortenedSettled = true;
    });
    await vi.advanceTimersByTimeAsync(39);
    expect(shortenedSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await shortenedAssertion;
    expect(shortenedSettled).toBe(true);

    let cappedSettled = false;
    const cappedPending = callReportUsage("wi_1", usageInput, { timeoutMs: 500 });
    const cappedAssertion = expectTimeout(cappedPending, requestTimeoutMs).finally(() => {
      cappedSettled = true;
    });
    await vi.advanceTimersByTimeAsync(requestTimeoutMs - 1);
    expect(cappedSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await cappedAssertion;
    expect(cappedSettled).toBe(true);

    let otherSettled = false;
    const otherPending = client.resolveProject("proj");
    const otherAssertion = expectTimeout(otherPending, requestTimeoutMs).finally(() => {
      otherSettled = true;
    });
    await vi.advanceTimersByTimeAsync(requestTimeoutMs - 1);
    expect(otherSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await otherAssertion;
    expect(otherSettled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
