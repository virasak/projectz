import type { JSX } from "@solidjs/web";
import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type ActorRecord,
  type AuthenticatedActor,
  type DeviceEnrollmentSummary,
  fetchActors,
  fetchDeviceEnrollment,
  fetchDeviceEnrollments,
  type ProjectRecord,
} from "../web/src/api";
import { buildDevicePath, parseLocation } from "../web/src/router";
import { AdminTokensView } from "../web/src/views/AdminTokensView";
import { DeviceApprovalView } from "../web/src/views/DeviceApprovalView";

const disposers: Array<() => void> = [];

function mountSolid(factory: () => JSX.Element): HTMLElement {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const dispose = render(factory, host);
  disposers.push(() => {
    dispose();
    host.remove();
  });
  return host;
}

afterEach(() => {
  while (disposers.length > 0) {
    disposers.pop()?.();
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function setInputValue(el: HTMLInputElement, value: string): void {
  el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

function findButtonByText(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll("button")).find((btn) =>
    (btn.textContent ?? "").includes(text)
  );
}

function makeAdminActor(overrides?: Partial<AuthenticatedActor>): AuthenticatedActor {
  return {
    id: "admin-1",
    displayName: "Admin Operator",
    role: "human",
    scopes: ["*"],
    authSource: "bearer",
    ...overrides,
  };
}

function makeProject(overrides?: Partial<ProjectRecord>): ProjectRecord {
  return {
    id: "proj-core",
    key: "CORE",
    name: "Core Platform",
    description: "Control plane",
    defaultBudget: {
      maxAttempts: 3,
      maxFixRounds: 2,
      maxTurns: 25,
      maxCostUsd: 5,
    },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeEnrollment(overrides?: Partial<DeviceEnrollmentSummary>): DeviceEnrollmentSummary {
  return {
    id: "enr-1",
    userCode: "ABCDEFGH",
    status: "pending",
    publicKeyFingerprint: "SHA256:AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcd",
    deviceName: "Vir-MacBook-Pro",
    hostname: "vir-mbp.local",
    requestedRole: "builder",
    requestedProject: "CORE",
    lane: "fast",
    runtime: "agy",
    reviewFocus: null,
    isAdvisory: false,
    clientVersion: "0.4.2",
    expiresAt: new Date(Date.now() + 9 * 60_000).toISOString(),
    approvedBy: null,
    approvedAt: null,
    approvedActorId: null,
    approvedProjectId: null,
    deniedBy: null,
    deniedAt: null,
    decisionNote: null,
    consumedAt: null,
    createdAt: "2026-12-25T12:00:00.000Z",
    updatedAt: "2026-12-25T12:00:00.000Z",
    ...overrides,
  };
}

function makeActorRecord(overrides?: Partial<ActorRecord>): ActorRecord {
  return {
    id: "builder-mbp",
    displayName: "Vir-MacBook-Pro",
    role: "builder_agent",
    scopes: ["tasks:read", "tasks:claim", "tasks:write"],
    isActive: true,
    hasToken: true,
    tokenPrefix: "pz_tok_abc12",
    tokenRotatedAt: "2026-12-25T12:05:00.000Z",
    publicKeyFingerprint: "SHA256:AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcd",
    createdAt: "2026-12-25T12:05:00.000Z",
    updatedAt: "2026-12-25T12:05:00.000Z",
    ...overrides,
  };
}

describe("device auth router", () => {
  it("parses /device and /setup/worker routes and builds device paths", () => {
    expect(parseLocation("/device", "?code=ABCD-EFGH")).toEqual({
      kind: "device",
      code: "ABCD-EFGH",
    });
    expect(parseLocation("/setup/worker", "?code=abcd1234")).toEqual({
      kind: "device",
      code: "abcd1234",
    });
    expect(parseLocation("/setup/worker/", "")).toEqual({
      kind: "device",
      code: null,
    });
    expect(buildDevicePath()).toBe("/device");
    expect(buildDevicePath(null)).toBe("/device");
    expect(buildDevicePath("ABCD-EFGH")).toBe("/device?code=ABCD-EFGH");
  });
});

describe("DeviceApprovalView", () => {
  it("renders manual code entry and pending device requests list", async () => {
    const pendingReq = makeEnrollment();
    const onNavigateDevice = vi.fn();

    const host = mountSolid(() => (
      <DeviceApprovalView
        code={null}
        currentActor={makeAdminActor()}
        projects={[makeProject()]}
        initialPending={[pendingReq]}
        onNavigateDevice={onNavigateDevice}
      />
    ));

    expect(host.textContent).toContain("Vir-MacBook-Pro");
    expect(host.textContent).toContain("vir-mbp.local");
    expect(host.textContent).toContain("ABCD-EFGH");
    expect(host.textContent).toContain("SHA256:AbCdEfGh…");

    const reviewLink = Array.from(host.querySelectorAll("a")).find(
      (a) => a.textContent?.trim() === "Review"
    );
    expect(reviewLink?.getAttribute("href")).toBe("/device?code=ABCD-EFGH");

    const codeInput = host.querySelector('input[placeholder="XXXX-XXXX"]') as HTMLInputElement;
    setInputValue(codeInput, "wxyz2345");
    flush();
    expect(codeInput.value).toBe("WXYZ-2345");

    const submitBtn = findButtonByText(host, "Review Request");
    submitBtn?.click();
    flush();
    expect(onNavigateDevice).toHaveBeenCalledWith("WXYZ-2345");
  });

  it("shows code and fingerprint, never auto-approves on mount, warns on wildcard scope, and approves on click", async () => {
    const enrollment = makeEnrollment();
    const approvedEnrollment = makeEnrollment({
      status: "approved",
      approvedBy: "admin-1",
      approvedAt: "2026-12-25T12:10:00.000Z",
      approvedActorId: "mbp-builder-01",
      approvedProjectId: "proj-core",
    });

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/approve") && init?.method === "POST") {
        return Promise.resolve(
          jsonResponse({
            enrollment: approvedEnrollment,
            actor: makeActorRecord({ id: "mbp-builder-01" }),
          })
        );
      }
      return Promise.resolve(jsonResponse({ enrollment }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const onMutated = vi.fn();
    const host = mountSolid(() => (
      <DeviceApprovalView
        code="ABCD-EFGH"
        currentActor={makeAdminActor()}
        projects={[makeProject()]}
        initialEnrollment={enrollment}
        onMutated={onMutated}
      />
    ));

    expect(host.querySelector("[data-verification-code]")?.textContent).toBe("ABCD-EFGH");
    expect(host.querySelector("[data-key-fingerprint]")?.textContent).toBe(
      enrollment.publicKeyFingerprint
    );
    expect(host.textContent).toContain(
      "Confirm this code and key fingerprint match your worker terminal before approving."
    );
    expect(host.textContent).toContain("vir-mbp.local");
    expect(host.textContent).toContain("0.4.2");

    expect(fetchMock).not.toHaveBeenCalled();

    const expandScopesBtn = findButtonByText(host, "Edit Scopes");
    expandScopesBtn?.click();
    flush();

    const wildcardLabel = Array.from(host.querySelectorAll("label")).find((lbl) =>
      lbl.textContent?.includes("Full access across all control-plane")
    );
    const wildcardCheckbox = wildcardLabel?.querySelector('[role="checkbox"]') as
      | HTMLElement
      | null
      | undefined;
    expect(wildcardCheckbox).not.toBeNull();
    expect(wildcardCheckbox).toBeDefined();
    wildcardCheckbox?.click();
    flush();

    expect(host.textContent).toContain("High-privilege scope warning");

    const actorIdInput = host.querySelector(
      'input[placeholder="Auto-generated if blank"]'
    ) as HTMLInputElement;
    setInputValue(actorIdInput, "mbp-builder-01");

    const noteInput = host.querySelector(
      'input[placeholder="Optional audit note for this approval or denial"]'
    ) as HTMLInputElement;
    setInputValue(noteInput, "Verified on desk");
    flush();

    const approveBtn = findButtonByText(host, "Approve & Register Device");
    approveBtn?.click();

    await vi.waitFor(() => {
      expect(host.textContent).toContain("Device Approved");
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [reqUrl, reqInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(reqUrl).toBe("/api/v1/device-auth/requests/ABCD-EFGH/approve");
    expect(reqInit.method).toBe("POST");
    const sentBody = JSON.parse(String(reqInit.body));
    expect(sentBody).toMatchObject({
      displayName: "Vir-MacBook-Pro",
      actorId: "mbp-builder-01",
      role: "builder_agent",
      projectId: "proj-core",
      decisionNote: "Verified on desk",
    });
    expect(sentBody.scopes).toContain("*");
    expect(onMutated).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("mbp-builder-01");
    expect(host.textContent).toContain("retrieve its scoped token automatically");
  });

  it("denies a pending request with optional decision note", async () => {
    const enrollment = makeEnrollment();
    const denied = makeEnrollment({
      status: "denied",
      deniedBy: "admin-1",
      deniedAt: "2026-12-25T12:12:00.000Z",
      decisionNote: "Unrecognized hostname",
    });
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ enrollment: denied })));
    vi.stubGlobal("fetch", fetchMock);

    const host = mountSolid(() => (
      <DeviceApprovalView
        code="ABCD-EFGH"
        currentActor={makeAdminActor()}
        projects={[makeProject()]}
        initialEnrollment={enrollment}
      />
    ));

    const noteInput = host.querySelector(
      'input[placeholder="Optional audit note for this approval or denial"]'
    ) as HTMLInputElement;
    setInputValue(noteInput, "Unrecognized hostname");
    flush();

    findButtonByText(host, "Deny Request")?.click();

    await vi.waitFor(() => {
      expect(host.textContent).toContain("Request Denied");
    });

    const [reqUrl, reqInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(reqUrl).toBe("/api/v1/device-auth/requests/ABCD-EFGH/deny");
    expect(reqInit.method).toBe("POST");
    expect(JSON.parse(String(reqInit.body))).toEqual({ decisionNote: "Unrecognized hostname" });
    expect(host.textContent).toContain("admin-1");
    expect(host.textContent).toContain("Unrecognized hostname");
  });

  it("renders read-only, consumed, expired, denied, and 404 states", async () => {
    const readOnlyHost = mountSolid(() => (
      <DeviceApprovalView
        code="ABCD-EFGH"
        currentActor={makeAdminActor({ scopes: ["actors:read"] })}
        projects={[makeProject()]}
        initialEnrollment={makeEnrollment({ status: "pending" })}
      />
    ));
    expect(readOnlyHost.textContent).toContain("Read-only mode");
    expect(findButtonByText(readOnlyHost, "Approve & Register Device")).toBeUndefined();

    const consumedHost = mountSolid(() => (
      <DeviceApprovalView
        code="ABCD-EFGH"
        currentActor={makeAdminActor()}
        projects={[makeProject()]}
        initialEnrollment={makeEnrollment({
          status: "consumed",
          approvedActorId: "mbp-builder-01",
          consumedAt: "2026-12-25T12:15:00.000Z",
        })}
      />
    ));
    expect(consumedHost.textContent).toContain("mbp-builder-01");
    expect(consumedHost.textContent).toContain(
      "Registered and credential delivered. The worker client can now connect."
    );

    const expiredHost = mountSolid(() => (
      <DeviceApprovalView
        code="ABCD-EFGH"
        currentActor={makeAdminActor()}
        projects={[makeProject()]}
        initialEnrollment={makeEnrollment({ status: "expired" })}
      />
    ));
    expect(expiredHost.textContent).toContain("Request Expired");
    expect(expiredHost.textContent).toContain("projectz-builder setup");

    const fetch404 = vi.fn(() =>
      Promise.resolve(
        jsonResponse({ error: { code: "NOT_FOUND", message: "Enrollment not found" } }, 404)
      )
    );
    vi.stubGlobal("fetch", fetch404);
    const notFoundHost = mountSolid(() => (
      <DeviceApprovalView
        code="ZZZZ-9999"
        currentActor={makeAdminActor()}
        projects={[makeProject()]}
      />
    ));
    await vi.waitFor(() => {
      expect(notFoundHost.textContent).toContain("Device Request Not Found");
    });
    expect(notFoundHost.textContent).toContain("Enter Code Manually");
  });

  it("warns on a pending enrollment that is behind and keeps Approve and Deny available", () => {
    const pendingHost = mountSolid(() => (
      <DeviceApprovalView
        code="ABCD-EFGH"
        currentActor={makeAdminActor()}
        projects={[makeProject()]}
        controlPlaneVersion="v0.9.0"
        initialEnrollment={makeEnrollment({ clientVersion: "v0.8.0", status: "pending" })}
      />
    ));
    const warning = pendingHost.querySelector("[data-version-skew='behind']");
    expect(warning?.getAttribute("role")).toBe("status");
    expect(warning?.textContent).toContain(
      "Client v0.8.0 is behind control plane v0.9.0. Upgrade projectz-worker, projectz-builder, projectz-reviewer, projectz-triage, and projectz-onboard together."
    );
    expect(findButtonByText(pendingHost, "Approve & Register Device")).toBeDefined();
    expect(findButtonByText(pendingHost, "Deny Request")).toBeDefined();

    const approvedHost = mountSolid(() => (
      <DeviceApprovalView
        code="ABCD-EFGH"
        currentActor={makeAdminActor()}
        projects={[makeProject()]}
        controlPlaneVersion="v0.9.0"
        initialEnrollment={makeEnrollment({
          clientVersion: "v0.8.0",
          status: "approved",
          approvedBy: "admin-1",
          approvedAt: "2026-12-25T12:10:00.000Z",
        })}
      />
    ));
    expect(approvedHost.querySelector("[data-version-skew='behind']")).toBeNull();
    expect(approvedHost.textContent).not.toContain("is behind control plane");
  });
});

describe("AdminTokensView device auth integration", () => {
  it("shows pending device requests banner and actor publicKeyFingerprint badge", async () => {
    const actor = makeActorRecord();
    const pending = makeEnrollment({ userCode: "WXYZ2345", deviceName: "Linux-Runner-1" });
    const onNavigateDevice = vi.fn();

    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/v1/device-auth/requests")) {
        return Promise.resolve(jsonResponse({ enrollments: [pending] }));
      }
      if (url.includes("/api/v1/actors")) {
        return Promise.resolve(jsonResponse({ actors: [actor] }));
      }
      return Promise.resolve(jsonResponse({}));
    });
    vi.stubGlobal("fetch", fetchMock);

    const host = mountSolid(() => (
      <AdminTokensView currentActor={makeAdminActor()} onNavigateDevice={onNavigateDevice} />
    ));

    await vi.waitFor(() => {
      expect(host.textContent).toContain("Pending Device Requests (1)");
      expect(host.textContent).toContain("Linux-Runner-1");
    });

    const reviewLink = Array.from(host.querySelectorAll("a")).find(
      (a) => a.textContent?.trim() === "Review"
    );
    expect(reviewLink?.getAttribute("href")).toBe("/device?code=WXYZ-2345");
    reviewLink?.click();
    expect(onNavigateDevice).toHaveBeenCalledWith("WXYZ-2345");

    const fpBadge = host.querySelector('[data-key-fingerprint-badge="true"]');
    expect(fpBadge).not.toBeNull();
    expect(fpBadge?.getAttribute("title")).toBe(actor.publicKeyFingerprint);
    expect(fpBadge?.textContent).toContain("SHA256:AbCdEfGh…");
  });

  it("fails soft when device-auth endpoint returns unexpected payload", async () => {
    const actor = makeActorRecord({ publicKeyFingerprint: null });
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/v1/device-auth/requests")) {
        return Promise.resolve(jsonResponse({}));
      }
      if (url.includes("/api/v1/actors")) {
        return Promise.resolve(jsonResponse({ actors: [actor] }));
      }
      return Promise.resolve(jsonResponse({}));
    });
    vi.stubGlobal("fetch", fetchMock);

    const host = mountSolid(() => <AdminTokensView currentActor={makeAdminActor()} />);

    await vi.waitFor(() => {
      expect(host.textContent).toContain("Vir-MacBook-Pro");
    });
    expect(host.textContent).not.toContain("Pending Device Requests");
    expect(host.querySelector('[data-tone="error"]')).toBeNull();
    expect(host.querySelector('[data-key-fingerprint-badge="true"]')).toBeNull();
  });
});

interface HungCall {
  url: string;
  init?: RequestInit;
  resolve: (value: Response) => void;
  reject: (reason: unknown) => void;
}

function installHungFetch(): HungCall[] {
  const calls: HungCall[] = [];
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    return new Promise<Response>((resolve, reject) => {
      calls.push({ url: String(input), init, resolve, reject });
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return calls;
}

function callsFor(calls: readonly HungCall[], part: string): HungCall[] {
  return calls.filter((call) => call.url.includes(part));
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  flush();
}

function mountOwned(factory: () => JSX.Element): { host: HTMLElement; dispose: () => void } {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const disposeRender = render(factory, host);
  let disposed = false;
  const dispose = () => {
    if (disposed) {
      return;
    }
    disposed = true;
    disposeRender();
    host.remove();
  };
  disposers.push(dispose);
  return { host, dispose };
}

function inputByLabel(root: ParentNode, text: string): HTMLInputElement {
  const label = Array.from(root.querySelectorAll("label")).find((el) =>
    (el.textContent ?? "").includes(text)
  );
  const id = label?.getAttribute("for");
  const input = id ? document.getElementById(id) : null;
  if (!(input instanceof HTMLInputElement)) {
    throw new Error(`missing input for ${text}`);
  }
  return input;
}

describe("fetch abort signal forwarding", () => {
  it("forwards AbortSignal only when options provide one", async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/v1/actors")) {
        return Promise.resolve(jsonResponse({ actors: [] }));
      }
      if (url.includes("/api/v1/device-auth/requests/")) {
        return Promise.resolve(jsonResponse({ enrollment: makeEnrollment() }));
      }
      return Promise.resolve(jsonResponse({ enrollments: [] }));
    });
    vi.stubGlobal("fetch", fetchMock);

    await fetchActors();
    await fetchActors("reviewer_agent");
    await fetchDeviceEnrollments("pending");
    await fetchDeviceEnrollment("ABCD-EFGH");

    for (const call of fetchMock.mock.calls) {
      const init = call[1] as RequestInit | undefined;
      expect(init?.signal).toBeUndefined();
    }

    const controller = new AbortController();
    await fetchActors(undefined, { signal: controller.signal });
    await fetchDeviceEnrollments(undefined, { signal: controller.signal });
    await fetchDeviceEnrollment("ABCD-EFGH", { signal: controller.signal });

    expect((fetchMock.mock.calls[4]?.[1] as RequestInit | undefined)?.signal).toBe(controller.signal);
    expect((fetchMock.mock.calls[5]?.[1] as RequestInit | undefined)?.signal).toBe(controller.signal);
    expect((fetchMock.mock.calls[6]?.[1] as RequestInit | undefined)?.signal).toBe(controller.signal);
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain("role=reviewer_agent");
    expect(String(fetchMock.mock.calls[5]?.[0])).toBe("/api/v1/device-auth/requests");
  });
});

describe("AdminTokensView stale loader guards", () => {
  it("ignores superseded resolve, reject, and finally when fetch ignores AbortSignal", async () => {
    const calls = installHungFetch();
    const [nonce, setNonce] = createSignal(0);
    const host = mountSolid(() => (
      <AdminTokensView currentActor={makeAdminActor()} refreshNonce={nonce()} />
    ));

    await vi.waitFor(() => {
      expect(callsFor(calls, "/api/v1/actors")).toHaveLength(1);
      expect(callsFor(calls, "/api/v1/device-auth/requests")).toHaveLength(1);
    });

    setNonce(1);
    flush();
    setNonce(2);
    flush();

    await vi.waitFor(() => {
      expect(callsFor(calls, "/api/v1/actors")).toHaveLength(3);
      expect(callsFor(calls, "/api/v1/device-auth/requests")).toHaveLength(3);
    });

    const [rejectedActors, resolvedActors, freshActors] = callsFor(calls, "/api/v1/actors");
    const [resolvedPending, rejectedPending, freshPending] = callsFor(
      calls,
      "/api/v1/device-auth/requests"
    );
    expect(rejectedActors?.init?.signal?.aborted).toBe(true);
    expect(resolvedActors?.init?.signal?.aborted).toBe(true);
    expect(resolvedPending?.init?.signal?.aborted).toBe(true);
    expect(freshActors?.init?.signal?.aborted).toBe(false);

    rejectedActors?.reject(new Error("stale actor failure"));
    resolvedActors?.resolve(
      jsonResponse({ actors: [makeActorRecord({ displayName: "Stale Actor" })] })
    );
    resolvedPending?.resolve(
      jsonResponse({
        enrollments: [makeEnrollment({ deviceName: "Stale Device", userCode: "WXYZ2345" })],
      })
    );
    rejectedPending?.reject(new Error("stale pending failure"));
    await settle();

    expect(host.textContent).not.toContain("Stale Actor");
    expect(host.textContent).not.toContain("Stale Device");
    expect(host.textContent).not.toContain("stale actor failure");
    expect(host.textContent).not.toContain("stale pending failure");
    expect(host.textContent).toContain("Refreshing…");

    freshActors?.resolve(
      jsonResponse({ actors: [makeActorRecord({ displayName: "Fresh Actor" })] })
    );
    freshPending?.resolve(
      jsonResponse({
        enrollments: [makeEnrollment({ deviceName: "Fresh Device", userCode: "WXYZ2345" })],
      })
    );
    await vi.waitFor(() => {
      expect(host.textContent).toContain("Fresh Actor");
      expect(host.textContent).toContain("Fresh Device");
    });
    expect(host.textContent).not.toContain("Refreshing…");
    expect(host.textContent).not.toContain("Stale Actor");
  });

  it("aborts in-flight reads when actors:read is lost and ignores late settlements", async () => {
    const calls = installHungFetch();
    const [actor, setActor] = createSignal(makeAdminActor());
    const host = mountSolid(() => <AdminTokensView currentActor={actor()} />);

    await vi.waitFor(() => {
      expect(callsFor(calls, "/api/v1/actors")).toHaveLength(1);
    });

    setActor(makeAdminActor({ scopes: ["actors:write"] }));
    flush();

    const actorsCall = callsFor(calls, "/api/v1/actors")[0];
    const pendingCall = callsFor(calls, "/api/v1/device-auth/requests")[0];
    expect(actorsCall?.init?.signal?.aborted).toBe(true);
    expect(pendingCall?.init?.signal?.aborted).toBe(true);
    expect(host.textContent).toContain("lacks the");
    expect(host.textContent).not.toContain("Refreshing…");

    actorsCall?.resolve(
      jsonResponse({ actors: [makeActorRecord({ displayName: "Stale Actor" })] })
    );
    pendingCall?.reject(new Error("stale pending failure"));
    await settle();
    expect(host.textContent).not.toContain("Stale Actor");
    expect(host.textContent).not.toContain("stale pending failure");

    setActor(makeAdminActor());
    flush();
    expect(host.textContent).not.toContain("Stale Actor");
    expect(host.textContent).toContain("Refreshing…");

    const freshActors = callsFor(calls, "/api/v1/actors").at(-1);
    const freshPending = callsFor(calls, "/api/v1/device-auth/requests").at(-1);
    expect(freshActors?.init?.signal?.aborted).toBe(false);
    freshActors?.resolve(
      jsonResponse({ actors: [makeActorRecord({ displayName: "Fresh Actor" })] })
    );
    freshPending?.resolve(jsonResponse({ enrollments: [] }));
    await vi.waitFor(() => {
      expect(host.textContent).toContain("Fresh Actor");
    });
  });

  it("ignores settlements that resolve after unmount", async () => {
    const calls = installHungFetch();
    const mounted = mountOwned(() => <AdminTokensView currentActor={makeAdminActor()} />);

    await vi.waitFor(() => {
      expect(callsFor(calls, "/api/v1/actors")).toHaveLength(1);
    });

    mounted.dispose();
    const actorsCall = callsFor(calls, "/api/v1/actors")[0];
    const pendingCall = callsFor(calls, "/api/v1/device-auth/requests")[0];
    expect(actorsCall?.init?.signal?.aborted).toBe(true);
    expect(pendingCall?.init?.signal?.aborted).toBe(true);
    actorsCall?.reject(new DOMException("The operation was aborted.", "AbortError"));
    pendingCall?.resolve(
      jsonResponse({
        enrollments: [makeEnrollment({ deviceName: "Stale Device", userCode: "WXYZ2345" })],
      })
    );
    await settle();
    expect(mounted.host.textContent).not.toContain("Stale Device");
    expect(mounted.host.textContent).not.toContain("Aborted");
  });
});

describe("DeviceApprovalView stale loader guards", () => {
  it("ignores a superseded enrollment settlement and keeps the edited draft", async () => {
    const calls = installHungFetch();
    const [nonce, setNonce] = createSignal(0);
    const host = mountSolid(() => (
      <DeviceApprovalView
        code="ABCD-EFGH"
        currentActor={makeAdminActor()}
        projects={[makeProject()]}
        refreshNonce={nonce()}
      />
    ));

    await vi.waitFor(() => {
      expect(callsFor(calls, "/api/v1/device-auth/requests/")).toHaveLength(1);
    });

    setNonce(1);
    flush();
    await vi.waitFor(() => {
      expect(callsFor(calls, "/api/v1/device-auth/requests/")).toHaveLength(2);
    });

    const [stale, fresh] = callsFor(calls, "/api/v1/device-auth/requests/");
    expect(stale?.init?.signal?.aborted).toBe(true);
    expect(host.textContent).toContain("Refreshing…");

    fresh?.resolve(
      jsonResponse({
        enrollment: makeEnrollment({
          deviceName: "Fresh Laptop",
          updatedAt: "2026-12-25T13:00:00.000Z",
        }),
      })
    );
    await vi.waitFor(() => {
      expect(host.textContent).toContain("Fresh Laptop");
    });

    const displayName = inputByLabel(host, "Display Name");
    setInputValue(displayName, "Custom Name");
    flush();

    stale?.resolve(
      jsonResponse({
        enrollment: makeEnrollment({
          id: "enr-stale",
          deviceName: "Stale Laptop",
          updatedAt: "2026-12-25T12:00:00.000Z",
        }),
      })
    );
    await settle();
    expect(inputByLabel(host, "Display Name").value).toBe("Custom Name");
    expect(host.textContent).not.toContain("Stale Laptop");

    setNonce(2);
    flush();
    await vi.waitFor(() => {
      expect(callsFor(calls, "/api/v1/device-auth/requests/")).toHaveLength(3);
    });
    setNonce(3);
    flush();
    await vi.waitFor(() => {
      expect(callsFor(calls, "/api/v1/device-auth/requests/")).toHaveLength(4);
    });

    const superseded = callsFor(calls, "/api/v1/device-auth/requests/")[2];
    expect(superseded?.init?.signal?.aborted).toBe(true);
    superseded?.reject(new Error("stale enrollment failure"));
    await settle();

    expect(inputByLabel(host, "Display Name").value).toBe("Custom Name");
    expect(host.textContent).not.toContain("stale enrollment failure");
    expect(host.textContent).not.toContain("Device Request Not Found");
    expect(host.textContent).toContain("Refreshing…");
    expect(host.textContent).toContain("Fresh Laptop");
  });

  it("cancels the previous mode and ignores stale pending and enrollment results", async () => {
    const calls = installHungFetch();
    const [code, setCode] = createSignal<string | null>(null);
    const host = mountSolid(() => (
      <DeviceApprovalView
        code={code()}
        currentActor={makeAdminActor()}
        projects={[makeProject()]}
      />
    ));

    await vi.waitFor(() => {
      expect(callsFor(calls, "/api/v1/device-auth/requests?")).toHaveLength(1);
    });
    expect(host.textContent).toContain("Refreshing…");

    setCode("ABCD-EFGH");
    flush();
    await vi.waitFor(() => {
      expect(callsFor(calls, "/api/v1/device-auth/requests/")).toHaveLength(1);
    });

    const pending = callsFor(calls, "/api/v1/device-auth/requests?")[0];
    expect(pending?.init?.signal?.aborted).toBe(true);
    expect(host.textContent).toContain("Refreshing…");

    setCode("ZZZZ-9999");
    flush();
    await vi.waitFor(() => {
      expect(callsFor(calls, "/api/v1/device-auth/requests/")).toHaveLength(2);
    });

    const staleEnrollment = callsFor(calls, "/api/v1/device-auth/requests/")[0];
    expect(staleEnrollment?.init?.signal?.aborted).toBe(true);
    staleEnrollment?.resolve(
      jsonResponse({ error: { code: "NOT_FOUND", message: "Enrollment not found" } }, 404)
    );
    await settle();
    expect(host.textContent).not.toContain("Device Request Not Found");
    expect(host.textContent).toContain("Refreshing…");

    setCode(null);
    flush();
    await vi.waitFor(() => {
      expect(callsFor(calls, "/api/v1/device-auth/requests?")).toHaveLength(2);
    });

    const replacedEnrollment = callsFor(calls, "/api/v1/device-auth/requests/")[1];
    expect(replacedEnrollment?.init?.signal?.aborted).toBe(true);
    expect(host.textContent).toContain("Refreshing…");

    pending?.reject(new Error("stale pending failure"));
    replacedEnrollment?.resolve(
      jsonResponse({
        enrollment: makeEnrollment({ deviceName: "Stale Laptop" }),
      })
    );
    await settle();

    expect(host.textContent).not.toContain("stale pending failure");
    expect(host.textContent).not.toContain("Stale Laptop");
    expect(host.textContent).toContain("Refreshing…");

    callsFor(calls, "/api/v1/device-auth/requests?").at(-1)?.resolve(
      jsonResponse({
        enrollments: [makeEnrollment({ deviceName: "Fresh Pending", userCode: "WXYZ2345" })],
      })
    );
    await vi.waitFor(() => {
      expect(host.textContent).toContain("Fresh Pending");
    });
    expect(host.textContent).not.toContain("Refreshing…");
  });

  it("ignores enrollment results that settle after unmount", async () => {
    const calls = installHungFetch();
    const mounted = mountOwned(() => (
      <DeviceApprovalView
        code="ABCD-EFGH"
        currentActor={makeAdminActor()}
        projects={[makeProject()]}
      />
    ));

    await vi.waitFor(() => {
      expect(callsFor(calls, "/api/v1/device-auth/requests/")).toHaveLength(1);
    });
    mounted.dispose();

    const call = callsFor(calls, "/api/v1/device-auth/requests/")[0];
    expect(call?.init?.signal?.aborted).toBe(true);
    call?.resolve(jsonResponse({ enrollment: makeEnrollment({ deviceName: "Stale Laptop" }) }));
    await settle();
    expect(mounted.host.textContent).not.toContain("Stale Laptop");
  });
});
