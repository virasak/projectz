import type { JSX } from "@solidjs/web";
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkItemStatus } from "../src/domain/schemas";
import { CoordinationView } from "../web/src/views/CoordinationView";
import {
  coordinationCountCards,
  readCoordinationPrefs,
  writeCoordinationPrefs,
} from "../web/src/views/coordinationModel";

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

function cleanupAll() {
  while (disposers.length > 0) {
    disposers.pop()?.();
  }
}

afterEach(() => {
  cleanupAll();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

const STATUS_COUNTS: Record<WorkItemStatus, number> = {
  backlog: 0,
  specifying: 0,
  ready: 41,
  leased: 13,
  in_progress: 13,
  awaiting_external: 51,
  in_review: 13,
  changes_requested: 14,
  awaiting_human_approval: 13,
  blocked: 0,
  done: 0,
  quarantined: 2,
  canceled: 0,
};

function workItem(overrides: Record<string, unknown>) {
  return {
    id: "item-ready",
    projectId: "proj-1",
    itemKey: "PROJZ-1",
    permalink: "https://projectz.example/tickets/PROJZ-1",
    parentId: null,
    type: "feature",
    title: "Ready feature",
    status: "ready",
    priority: 2,
    labels: [],
    lane: "product",
    isBrief: false,
    externalWait: null,
    budget: { maxAttempts: 3, maxFixRounds: 3, maxAgentTurns: 100, maxCostUsd: 5 },
    attemptsUsed: 0,
    fixRoundsUsed: 0,
    turnsUsed: 0,
    costUsdUsed: 0,
    createdAt: "2026-12-30T00:00:00.000Z",
    updatedAt: "2026-12-30T00:00:00.000Z",
    ...overrides,
  };
}

function roleMessage(overrides: Record<string, unknown>) {
  return {
    id: "msg-unread",
    projectId: "proj-1",
    fromRole: "tl-backend",
    toRole: "pm-product",
    lane: "product",
    workItemId: "item-ready",
    subject: "Lane is clear",
    body: "Plain body line",
    status: "unread",
    createdAt: "2026-12-30T00:00:00.000Z",
    updatedAt: "2026-12-30T00:00:00.000Z",
    ...overrides,
  };
}

function bootReport() {
  return {
    projectId: "proj-1",
    roleId: "pm-product",
    lane: null,
    latestEventSeq: 12,
    countsByStatus: STATUS_COUNTS,
    readyItems: [workItem({})],
    activeItems: [
      workItem({
        id: "item-active",
        itemKey: "PROJZ-2",
        title: "Active feature",
        status: "in_progress",
        permalink: "https://projectz.example/tickets/PROJZ-2",
      }),
    ],
    awaitingExternalItems: [],
    openPullRequests: [
      {
        id: "pr-1",
        workItemId: "item-active",
        repoId: "repo-1",
        prNumber: 81,
        prUrl: "https://github.com/virasak/projectz/pull/81",
        branchName: "feat/projz-81",
        headSha: "abc",
        prState: "open",
        ciStatus: "pending",
        verificationR2Key: null,
        lastSyncedAt: "2026-12-30T00:00:00.000Z",
      },
    ],
    pendingGates: [
      {
        id: "gate-1",
        workItemId: "item-active",
        itemKey: "PROJZ-2",
        permalink: "https://projectz.example/tickets/PROJZ-2",
        workItemTitle: "Active feature",
        gateType: "trust_boundary",
        reason: "Touches auth",
        requestedBy: "builder",
        status: "pending",
        createdAt: "2026-12-30T00:00:00.000Z",
      },
    ],
    quarantinedItems: [
      workItem({
        id: "item-quar",
        itemKey: "PROJZ-9",
        title: "Quarantined incident",
        status: "quarantined",
        permalink: "https://projectz.example/tickets/PROJZ-9",
      }),
    ],
    unreadMessages: [],
  };
}

function eventsPage() {
  return {
    cursor: 12,
    events: [
      {
        projectId: "proj-1",
        seq: 12,
        lane: "product",
        source: "bus",
        workItemId: "item-ready",
        eventType: "role_message_created",
        eventLine: "pm-product received a message",
        payload: { messageId: "msg-unread" },
        createdAt: "2026-12-30T00:00:00.000Z",
      },
    ],
    eventLines: ["pm-product received a message"],
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function stubCoordinationFetch() {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.includes("/ack")) {
      return jsonResponse({ message: roleMessage({ status: "archived" }) });
    }
    if (url.includes("/boot-report")) {
      return jsonResponse(bootReport());
    }
    if (url.includes("/events")) {
      return jsonResponse(eventsPage());
    }
    if (url.includes("/role-messages") && url.includes("status=unread")) {
      return jsonResponse({ messages: [roleMessage({})] });
    }
    if (url.includes("/role-messages") && url.includes("status=seen")) {
      return jsonResponse({
        messages: [
          roleMessage({
            id: "msg-seen",
            status: "seen",
            subject: "Already read",
            body: "Seen body",
          }),
        ],
      });
    }
    return jsonResponse({ error: { code: "NOT_FOUND", message: `Unexpected ${url}` } }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls, fetchMock };
}

describe("coordination counts", () => {
  it("sums the boot-report status totals from the coordination fixture", () => {
    expect(
      coordinationCountCards({
        countsByStatus: STATUS_COUNTS,
        pendingGateCount: 1,
        unreadCount: 1,
      })
    ).toEqual({
      ready: 55,
      active: 52,
      awaitingExternal: 51,
      gates: 1,
      quarantine: 2,
      unread: 1,
    });
  });

  it("falls back when stored coordination prefs are empty, too long, or corrupt", () => {
    const storage = window.localStorage;
    storage.setItem("agent-pm-coordination:proj-1", "{");
    expect(readCoordinationPrefs("proj-1", storage)).toEqual({
      roleId: "pm-product",
      lane: "",
    });

    storage.setItem(
      "agent-pm-coordination:proj-1",
      JSON.stringify({ roleId: "", lane: "x".repeat(101) })
    );
    expect(readCoordinationPrefs("proj-1", storage)).toEqual({
      roleId: "pm-product",
      lane: "",
    });

    writeCoordinationPrefs("proj-1", { roleId: "tl-backend", lane: "product" }, storage);
    expect(readCoordinationPrefs("proj-1", storage)).toEqual({
      roleId: "tl-backend",
      lane: "product",
    });
  });
});

describe("CoordinationView", () => {
  it("renders observer counts, mail, and events, and archives with tasks:write", async () => {
    const { calls } = stubCoordinationFetch();
    const onSelectWorkItem = vi.fn();
    const host = mountSolid(() => (
      <CoordinationView
        projectId="proj-1"
        canWriteTasks={true}
        refreshNonce={0}
        onSelectWorkItem={onSelectWorkItem}
      />
    ));

    await vi.waitFor(() => {
      expect(host.textContent).toContain("pm-product received a message");
    });

    expect(host.querySelector('[data-count="ready"]')?.textContent).toBe("55");
    expect(host.querySelector('[data-count="active"]')?.textContent).toBe("52");
    expect(host.querySelector('[data-count="awaiting-external"]')?.textContent).toBe("51");
    expect(host.querySelector('[data-count="gates"]')?.textContent).toBe("1");
    expect(host.querySelector('[data-count="quarantine"]')?.textContent).toBe("2");
    expect(host.querySelector('[data-count="unread"]')?.textContent).toBe("1");
    expect(host.textContent).toContain("Plain body line");
    expect(host.textContent).toContain("Lane is clear");
    expect(host.textContent).toContain("Decide gates in Approval Inbox.");
    expect(host.textContent).toContain("Reset quarantine from the Approval Inbox.");
    expect(host.textContent).not.toContain("No unread role messages");
    expect(host.querySelector("textarea")).toBeNull();

    const bootCall = calls.find((call) => call.url.includes("/boot-report"));
    const eventsCall = calls.find((call) => call.url.includes("/events"));
    expect(bootCall?.url).toContain("markSeen=false");
    expect(bootCall?.url).toContain("roleId=pm-product");
    expect(eventsCall?.url).toContain("advanceCursor=false");
    expect(eventsCall?.url).toContain("includeHandledBus=true");

    const prLink = host.querySelector('a[href="https://github.com/virasak/projectz/pull/81"]');
    expect(prLink?.getAttribute("target")).toBe("_blank");
    expect(prLink?.getAttribute("rel")).toBe("noopener");

    const archive = Array.from(host.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Archive"
    );
    expect(archive).toBeDefined();
    archive?.click();
    flush();

    await vi.waitFor(() => {
      const ack = calls.find((call) => call.url.includes("/ack"));
      expect(ack?.init?.method).toBe("POST");
      expect(JSON.parse(String(ack?.init?.body))).toEqual({ status: "archived" });
    });

    const readyButton = Array.from(host.querySelectorAll("button")).find((button) =>
      (button.textContent ?? "").includes("PROJZ-1")
    );
    readyButton?.click();
    flush();
    expect(onSelectWorkItem).toHaveBeenCalledWith("item-ready");
  });

  it("disables ack without tasks:write and does not call ack", async () => {
    const { calls } = stubCoordinationFetch();
    const host = mountSolid(() => (
      <CoordinationView
        projectId="proj-1"
        canWriteTasks={false}
        refreshNonce={0}
        onSelectWorkItem={vi.fn()}
      />
    ));

    await vi.waitFor(() => {
      expect(host.textContent).toContain("Plain body line");
    });

    const locked = Array.from(host.querySelectorAll("button")).filter(
      (button) => button.getAttribute("aria-label") === "Requires tasks:write"
    );
    expect(locked.length).toBeGreaterThan(0);
    expect(locked.every((button) => button.disabled)).toBe(true);
    for (const button of locked) {
      button.click();
    }
    flush();
    expect(calls.some((call) => call.url.includes("/ack"))).toBe(false);
  });

  it("sends the stored role and lane on the observer requests", async () => {
    writeCoordinationPrefs("proj-1", { roleId: "tl-backend", lane: "product" });
    const { calls } = stubCoordinationFetch();
    const host = mountSolid(() => (
      <CoordinationView
        projectId="proj-1"
        canWriteTasks={true}
        refreshNonce={0}
        onSelectWorkItem={vi.fn()}
      />
    ));

    await vi.waitFor(() => {
      expect(
        calls.some((call) => call.url.includes("/events") && call.url.includes("lane=product"))
      ).toBe(true);
    });

    const roleInput = host.querySelector("input");
    expect(roleInput?.value).toBe("tl-backend");
    expect(
      calls.some((call) => call.url.includes("/boot-report") && call.url.includes("lane=product"))
    ).toBe(true);
    expect(
      calls.some((call) => call.url.includes("/events") && call.url.includes("lane=product"))
    ).toBe(true);
  });
});
