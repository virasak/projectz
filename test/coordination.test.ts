import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { DEFAULT_WORK_ITEM_BUDGET } from "../src/domain/schemas";
import type { WorkItemStatus } from "../src/domain/types";
import { buildBootReport, pollLaneEvents } from "../src/services/coordination";
import { addProjectRepository } from "../src/services/work-items";
import { applyTestMigrations, seedProject } from "./helpers";

async function insertProjectEvent(input: {
  projectId: string;
  seq: number;
  lane: string | null;
  source?: string;
  eventType?: string;
  eventLine?: string;
  payload?: Record<string, unknown>;
  createdAt?: string;
}) {
  const createdAt = input.createdAt ?? "2026-01-01T00:00:00.000Z";
  await env.DB.prepare(
    `INSERT INTO project_events (
      project_id, seq, lane, source, work_item_id, event_type, event_line, payload_json, created_at
    ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)`
  )
    .bind(
      input.projectId,
      input.seq,
      input.lane,
      input.source ?? "task",
      input.eventType ?? "work_item_updated",
      input.eventLine ?? `event ${input.seq} (${input.lane ?? "global"})`,
      JSON.stringify(input.payload ?? {}),
      createdAt
    )
    .run();
}

async function insertRoleMessage(input: {
  id: string;
  projectId: string;
  lane?: string | null;
  status?: "unread" | "seen" | "archived";
  createdAt?: string;
}) {
  const createdAt = input.createdAt ?? "2026-01-01T00:00:00.000Z";
  await env.DB.prepare(
    `INSERT INTO role_messages (
      id, project_id, from_role, to_role, lane, work_item_id,
      subject, body, status, created_at, updated_at
    ) VALUES (?, ?, 'triage', 'pm', ?, NULL, ?, 'Body', ?, ?, ?)`
  )
    .bind(
      input.id,
      input.projectId,
      input.lane ?? null,
      `Subject ${input.id}`,
      input.status ?? "unread",
      createdAt,
      createdAt
    )
    .run();
}

async function readCursor(projectId: string, roleId: string): Promise<number> {
  const row = await readCursorRow(projectId, roleId);
  return row?.last_seq ?? 0;
}

async function readCursorRow(
  projectId: string,
  roleId: string
): Promise<{ last_seq: number; updated_at: string } | null> {
  const row = await env.DB.prepare(
    "SELECT last_seq, updated_at FROM role_cursors WHERE project_id = ? AND role_id = ? LIMIT 1"
  )
    .bind(projectId, roleId)
    .first<{ last_seq: number; updated_at: string }>();
  return row ?? null;
}

function bindMethod<T extends object>(target: T, value: unknown): unknown {
  return typeof value === "function" ? value.bind(target) : value;
}

/** Runs `beforeRun` once, immediately before the first role_cursors upsert. */
function withCursorInsertHook(db: D1Database, beforeRun: () => Promise<void>): D1Database {
  let hooked = false;
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop !== "prepare") {
        return bindMethod(target, Reflect.get(target, prop, receiver));
      }
      return (query: string) => {
        const statement = target.prepare(query);
        if (!query.includes("INSERT INTO role_cursors")) {
          return statement;
        }
        return new Proxy(statement, {
          get(stmtTarget, stmtProp, stmtReceiver) {
            if (stmtProp !== "bind") {
              return bindMethod(stmtTarget, Reflect.get(stmtTarget, stmtProp, stmtReceiver));
            }
            return (...bindArgs: Parameters<typeof statement.bind>) => {
              const bound = stmtTarget.bind(...bindArgs);
              return new Proxy(bound, {
                get(boundTarget, boundProp, boundReceiver) {
                  if (boundProp !== "run") {
                    return bindMethod(
                      boundTarget,
                      Reflect.get(boundTarget, boundProp, boundReceiver)
                    );
                  }
                  return async () => {
                    if (!hooked) {
                      hooked = true;
                      await beforeRun();
                    }
                    return boundTarget.run();
                  };
                },
              });
            };
          },
        });
      };
    },
  });
}

describe("pollLaneEvents", () => {
  beforeEach(async () => {
    await applyTestMigrations();
  });

  it("does not advance the shared cursor past unseen events in other lanes", async () => {
    const project = await seedProject({ key: "LANE1" });
    await insertProjectEvent({ projectId: project.id, seq: 1, lane: "lane-a" });
    await insertProjectEvent({ projectId: project.id, seq: 2, lane: "lane-b" });
    await insertProjectEvent({ projectId: project.id, seq: 3, lane: "lane-a" });

    const firstA = await pollLaneEvents(env.DB, {
      projectId: project.id,
      roleId: "pm",
      lane: "lane-a",
      advanceCursor: true,
    });
    expect(firstA.events.map((ev) => ev.seq)).toEqual([1, 3]);
    expect(firstA.cursor).toBe(1);
    expect(await readCursor(project.id, "pm")).toBe(1);

    const firstB = await pollLaneEvents(env.DB, {
      projectId: project.id,
      roleId: "pm",
      lane: "lane-b",
      advanceCursor: true,
    });
    expect(firstB.events.map((ev) => ev.seq)).toEqual([2]);
    expect(firstB.cursor).toBe(2);
    expect(await readCursor(project.id, "pm")).toBe(2);

    const secondA = await pollLaneEvents(env.DB, {
      projectId: project.id,
      roleId: "pm",
      lane: "lane-a",
      advanceCursor: true,
    });
    expect(secondA.events.map((ev) => ev.seq)).toEqual([3]);
    expect(secondA.cursor).toBe(3);
    expect(await readCursor(project.id, "pm")).toBe(3);
  });

  it("keeps the shared cursor unchanged when another lane owns the earliest unseen seq", async () => {
    const project = await seedProject({ key: "LANE2" });
    await insertProjectEvent({ projectId: project.id, seq: 1, lane: "lane-b" });
    await insertProjectEvent({ projectId: project.id, seq: 2, lane: "lane-a" });

    const pollA = await pollLaneEvents(env.DB, {
      projectId: project.id,
      roleId: "pm",
      lane: "lane-a",
      advanceCursor: true,
    });
    expect(pollA.events.map((ev) => ev.seq)).toEqual([2]);
    expect(pollA.cursor).toBe(0);
    expect(await readCursor(project.id, "pm")).toBe(0);

    const pollB = await pollLaneEvents(env.DB, {
      projectId: project.id,
      roleId: "pm",
      lane: "lane-b",
      advanceCursor: true,
    });
    expect(pollB.events.map((ev) => ev.seq)).toEqual([1]);
    expect(pollB.cursor).toBe(1);
    expect(await readCursor(project.id, "pm")).toBe(1);
  });

  it("does not jump cursor when filtered poll returns zero events or includes global events", async () => {
    const project = await seedProject({ key: "LANE3" });
    await insertProjectEvent({ projectId: project.id, seq: 1, lane: "lane-b" });

    const emptyA = await pollLaneEvents(env.DB, {
      projectId: project.id,
      roleId: "pm",
      lane: "lane-a",
      advanceCursor: true,
    });
    expect(emptyA.events).toEqual([]);
    expect(emptyA.cursor).toBe(0);
    expect(await readCursor(project.id, "pm")).toBe(0);

    const project2 = await seedProject({ key: "LANE4" });
    await insertProjectEvent({ projectId: project2.id, seq: 1, lane: "lane-a" });
    await insertProjectEvent({ projectId: project2.id, seq: 2, lane: null });
    await insertProjectEvent({ projectId: project2.id, seq: 3, lane: "lane-b" });
    await insertProjectEvent({ projectId: project2.id, seq: 4, lane: "lane-a" });

    const pollGlobalA = await pollLaneEvents(env.DB, {
      projectId: project2.id,
      roleId: "pm",
      lane: "lane-a",
      advanceCursor: true,
    });
    expect(pollGlobalA.events.map((ev) => ev.seq)).toEqual([1, 2, 4]);
    expect(pollGlobalA.cursor).toBe(2);
    expect(await readCursor(project2.id, "pm")).toBe(2);
  });

  it("does not advance shared cursor past unseen gap when lane poll supplies afterSeq ahead of cursor", async () => {
    const project = await seedProject({ key: "LANE5" });
    await insertProjectEvent({ projectId: project.id, seq: 1, lane: "lane-a" });
    await insertProjectEvent({ projectId: project.id, seq: 2, lane: "lane-b" });
    await insertProjectEvent({ projectId: project.id, seq: 3, lane: "lane-a" });

    const pollAhead = await pollLaneEvents(env.DB, {
      projectId: project.id,
      roleId: "pm",
      lane: "lane-a",
      afterSeq: 2,
      advanceCursor: true,
    });
    expect(pollAhead.events.map((ev) => ev.seq)).toEqual([3]);
    expect(pollAhead.cursor).toBe(0);
    expect(await readCursor(project.id, "pm")).toBe(0);
  });

  it("does not persist cursor when advanceCursor is false", async () => {
    const project = await seedProject({ key: "LANE6" });
    await insertProjectEvent({ projectId: project.id, seq: 1, lane: "lane-a" });
    await insertProjectEvent({ projectId: project.id, seq: 2, lane: "lane-b" });
    await insertProjectEvent({ projectId: project.id, seq: 3, lane: "lane-a" });

    const peek = await pollLaneEvents(env.DB, {
      projectId: project.id,
      roleId: "pm",
      lane: "lane-a",
      advanceCursor: false,
    });
    expect(peek.events.map((ev) => ev.seq)).toEqual([1, 3]);
    expect(peek.cursor).toBe(3);
    expect(await readCursor(project.id, "pm")).toBe(0);
  });

  it("returns seen bus events only when includeHandledBus is true and does not write the cursor", async () => {
    const project = await seedProject({ key: "BUSOBS" });
    await insertRoleMessage({
      id: "seen-bus",
      projectId: project.id,
      status: "seen",
    });
    await insertProjectEvent({
      projectId: project.id,
      seq: 4,
      lane: null,
      source: "bus",
      eventType: "role_message_created",
      eventLine: "handled bus line",
      payload: { messageId: "seen-bus" },
    });

    const observed = await pollLaneEvents(env.DB, {
      projectId: project.id,
      roleId: "pm-product",
      includeHandledBus: true,
      advanceCursor: false,
    });
    expect(observed.events.map((event) => event.eventLine)).toEqual(["handled bus line"]);
    expect(observed.cursor).toBe(4);
    expect(await readCursor(project.id, "pm-product")).toBe(0);

    const consumed = await pollLaneEvents(env.DB, {
      projectId: project.id,
      roleId: "pm-product",
    });
    expect(consumed.events).toEqual([]);
    expect(await readCursor(project.id, "pm-product")).toBe(4);
  });

  it("advances cursor normally on unfiltered polls and respects limit ordering", async () => {
    const project = await seedProject({ key: "UNFLT" });
    await insertProjectEvent({ projectId: project.id, seq: 1, lane: "lane-a" });
    await insertProjectEvent({ projectId: project.id, seq: 2, lane: "lane-b" });
    await insertProjectEvent({ projectId: project.id, seq: 3, lane: null });

    const page1 = await pollLaneEvents(env.DB, {
      projectId: project.id,
      roleId: "pm",
      limit: 2,
    });
    expect(page1.events.map((ev) => ev.seq)).toEqual([1, 2]);
    expect(page1.cursor).toBe(2);
    expect(await readCursor(project.id, "pm")).toBe(2);

    const page2 = await pollLaneEvents(env.DB, {
      projectId: project.id,
      roleId: "pm",
      limit: 10,
    });
    expect(page2.events.map((ev) => ev.seq)).toEqual([3]);
    expect(page2.cursor).toBe(3);
    expect(await readCursor(project.id, "pm")).toBe(3);
  });

  it("chunks >100 bus message IDs safely within D1 bind-parameter limits", async () => {
    const project = await seedProject({ key: "BUSCH" });
    const expectedUnreadSeqs: number[] = [];

    for (let i = 0; i < 125; i += 1) {
      const id = `msg-${String(i).padStart(3, "0")}`;
      const status = i % 3 === 1 ? "seen" : i % 3 === 2 ? "archived" : "unread";
      if (status === "unread") {
        expectedUnreadSeqs.push(i + 1);
      }
      await insertRoleMessage({
        id,
        projectId: project.id,
        lane: "platform",
        status,
      });
      await insertProjectEvent({
        projectId: project.id,
        seq: i + 1,
        lane: "platform",
        source: "bus",
        eventType: "role_message_created",
        eventLine: `bus ${id}`,
        payload: { messageId: id },
      });
    }

    const result = await pollLaneEvents(env.DB, {
      projectId: project.id,
      roleId: "pm",
      lane: "platform",
      limit: 200,
    });

    expect(result.events.map((ev) => ev.seq)).toEqual(expectedUnreadSeqs);
    expect(result.cursor).toBe(125);
    expect(await readCursor(project.id, "pm")).toBe(125);
  });

  it("keeps a higher last_seq when a stale cursor upsert commits later, then advances on a newer seq", async () => {
    const earlier = new Date("2026-06-01T00:00:00.000Z");
    const staleWriteAt = new Date("2026-06-01T00:00:05.000Z");
    const advancedAt = new Date("2026-06-01T00:00:10.000Z");
    const project = await seedProject({ key: "RACE1" });
    for (const seq of [1, 2, 3, 4]) {
      await insertProjectEvent({ projectId: project.id, seq, lane: null });
    }

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(staleWriteAt);
      const racedDb = withCursorInsertHook(env.DB, async () => {
        vi.setSystemTime(earlier);
        const ahead = await pollLaneEvents(env.DB, {
          projectId: project.id,
          roleId: "pm",
        });
        expect(ahead.cursor).toBe(4);
        expect(await readCursorRow(project.id, "pm")).toEqual({
          last_seq: 4,
          updated_at: earlier.toISOString(),
        });
        vi.setSystemTime(staleWriteAt);
      });

      const stale = await pollLaneEvents(racedDb, {
        projectId: project.id,
        roleId: "pm",
        limit: 2,
      });
      expect(stale.events.map((ev) => ev.seq)).toEqual([1, 2]);
      expect(stale.cursor).toBe(2);

      expect(await readCursorRow(project.id, "pm")).toEqual({
        last_seq: 4,
        updated_at: earlier.toISOString(),
      });

      const replay = await pollLaneEvents(env.DB, {
        projectId: project.id,
        roleId: "pm",
      });
      expect(replay.events).toEqual([]);
      expect(replay.cursor).toBe(4);

      await insertProjectEvent({ projectId: project.id, seq: 5, lane: null });
      vi.setSystemTime(advancedAt);
      const advanced = await pollLaneEvents(env.DB, {
        projectId: project.id,
        roleId: "pm",
      });
      expect(advanced.events.map((ev) => ev.seq)).toEqual([5]);
      expect(advanced.cursor).toBe(5);
      expect(await readCursorRow(project.id, "pm")).toEqual({
        last_seq: 5,
        updated_at: advancedAt.toISOString(),
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

const MessageStatusSchema = z.object({
  id: z.string(),
  status: z.string(),
});

function buildWorkItemInsert(input: {
  id: string;
  projectId: string;
  itemKey: string;
  status: WorkItemStatus;
  priority: number;
  lane: string | null;
  specMarkdown: string;
  createdAt: string;
}) {
  return env.DB.prepare(
    `INSERT INTO work_items (
      id, project_id, item_key, type, title, spec_markdown,
      acceptance_criteria_json, status, priority, labels_json, lane,
      budget_json, created_by, created_at, updated_at
    ) VALUES (?, ?, ?, 'chore', ?, ?, '[]', ?, ?, '[]', ?, ?, 'human-1', ?, ?)`
  ).bind(
    input.id,
    input.projectId,
    input.itemKey,
    `Title ${input.itemKey}`,
    input.specMarkdown,
    input.status,
    input.priority,
    input.lane,
    JSON.stringify(DEFAULT_WORK_ITEM_BUDGET),
    input.createdAt,
    input.createdAt
  );
}

describe("buildBootReport", () => {
  beforeEach(async () => {
    await applyTestMigrations();
  });

  it("computes SQL counts, caps buckets at 50, prioritizes lane, omits spec_markdown, and preserves inbox metadata", async () => {
    const project = await seedProject({ key: "BOOT" });
    const repo = await addProjectRepository(env.DB, project.id, {
      owner: "acme",
      repo: "widget",
    });

    const largeSpec = "x".repeat(4096);
    const statements: D1PreparedStatement[] = [];
    let keyNum = 1;
    const nextKey = () => `BOOT-${keyNum++}`;
    const ts = (offsetSeconds: number) =>
      new Date(Date.UTC(2026, 0, 1, 0, 0, offsetSeconds)).toISOString();

    for (let i = 0; i < 53; i += 1) {
      const status: WorkItemStatus = i < 40 ? "ready" : "changes_requested";
      const lane = i < 25 ? "other" : i < 50 ? null : "lane-a";
      const priority = lane === "lane-a" ? 5 : 1;
      statements.push(
        buildWorkItemInsert({
          id: `ready-${String(i).padStart(2, "0")}`,
          projectId: project.id,
          itemKey: nextKey(),
          status,
          priority,
          lane,
          specMarkdown: largeSpec,
          createdAt: ts(i),
        })
      );
    }
    statements.push(
      buildWorkItemInsert({
        id: "ready-lane-a-late",
        projectId: project.id,
        itemKey: nextKey(),
        status: "ready",
        priority: 4,
        lane: "lane-a",
        specMarkdown: largeSpec,
        createdAt: ts(200),
      }),
      buildWorkItemInsert({
        id: "ready-lane-a-early",
        projectId: project.id,
        itemKey: nextKey(),
        status: "changes_requested",
        priority: 4,
        lane: "lane-a",
        specMarkdown: largeSpec,
        createdAt: ts(100),
      })
    );

    const activeStatuses: WorkItemStatus[] = [
      "leased",
      "in_progress",
      "in_review",
      "awaiting_human_approval",
    ];
    for (let i = 0; i < 52; i += 1) {
      const status = activeStatuses[i % activeStatuses.length] ?? "leased";
      const lane = i === 51 ? "lane-a" : "other";
      statements.push(
        buildWorkItemInsert({
          id: `active-${String(i).padStart(2, "0")}`,
          projectId: project.id,
          itemKey: nextKey(),
          status,
          priority: i === 51 ? 5 : 1,
          lane,
          specMarkdown: largeSpec,
          createdAt: ts(300 + i),
        })
      );
    }

    for (let i = 0; i < 51; i += 1) {
      const lane = i === 50 ? "lane-a" : null;
      statements.push(
        buildWorkItemInsert({
          id: `wait-${String(i).padStart(2, "0")}`,
          projectId: project.id,
          itemKey: nextKey(),
          status: "awaiting_external",
          priority: i === 50 ? 5 : 1,
          lane,
          specMarkdown: largeSpec,
          createdAt: ts(600 + i),
        })
      );
    }

    statements.push(
      buildWorkItemInsert({
        id: "backlog-1",
        projectId: project.id,
        itemKey: nextKey(),
        status: "backlog",
        priority: 2,
        lane: null,
        specMarkdown: largeSpec,
        createdAt: ts(900),
      }),
      buildWorkItemInsert({
        id: "done-1",
        projectId: project.id,
        itemKey: nextKey(),
        status: "done",
        priority: 2,
        lane: null,
        specMarkdown: largeSpec,
        createdAt: ts(901),
      }),
      buildWorkItemInsert({
        id: "quar-other",
        projectId: project.id,
        itemKey: nextKey(),
        status: "quarantined",
        priority: 1,
        lane: "other",
        specMarkdown: largeSpec,
        createdAt: ts(902),
      }),
      buildWorkItemInsert({
        id: "quar-lane-a",
        projectId: project.id,
        itemKey: nextKey(),
        status: "quarantined",
        priority: 3,
        lane: "lane-a",
        specMarkdown: largeSpec,
        createdAt: ts(901),
      })
    );

    await env.DB.batch(statements);

    await env.DB.prepare(
      `INSERT INTO pull_request_links (
        id, work_item_id, repo_id, pr_number, pr_url, branch_name, head_sha,
        pr_state, ci_status, last_synced_at
      ) VALUES (?, ?, ?, 42, 'https://github.com/acme/widget/pull/42', 'feat/x', 'sha1', 'open', 'pending', ?)`
    )
      .bind("pr-1", "active-00", repo.id, ts(950))
      .run();

    await env.DB.prepare(
      `INSERT INTO approval_gates (
        id, work_item_id, gate_type, reason, requested_by, status, created_at
      ) VALUES (?, ?, 'trust_boundary', 'Needs approval', 'builder-1', 'pending', ?)`
    )
      .bind("gate-1", "active-03", ts(951))
      .run();

    await insertProjectEvent({ projectId: project.id, seq: 7, lane: "lane-a" });
    await insertRoleMessage({ id: "unread-1", projectId: project.id, lane: "lane-a" });

    const prepareSpy = vi.spyOn(env.DB, "prepare");
    const report = await buildBootReport(env.DB, {
      projectId: project.id,
      roleId: "pm",
      lane: "lane-a",
    });
    const queries = prepareSpy.mock.calls.map(([sql]) => sql);
    prepareSpy.mockRestore();

    expect(queries.some((sql) => /GROUP BY status/i.test(sql))).toBe(true);
    expect(queries.some((sql) => /LIMIT \?/i.test(sql))).toBe(true);
    expect(queries.some((sql) => /spec_markdown/i.test(sql))).toBe(false);
    expect(
      queries.some((sql) => /SELECT \* FROM work_items WHERE project_id = \? ORDER BY/i.test(sql))
    ).toBe(false);

    expect(report.countsByStatus).toEqual({
      backlog: 1,
      specifying: 0,
      awaiting_spec_approval: 0,
      ready: 41,
      leased: 13,
      in_progress: 13,
      awaiting_external: 51,
      in_review: 13,
      changes_requested: 14,
      awaiting_human_approval: 13,
      blocked: 0,
      done: 1,
      quarantined: 2,
      canceled: 0,
    });

    expect(report.readyItems).toHaveLength(50);
    expect(report.activeItems).toHaveLength(50);
    expect(report.awaitingExternalItems).toHaveLength(50);

    expect(report.readyItems.slice(0, 5).map((item) => item.id)).toEqual([
      "ready-lane-a-early",
      "ready-lane-a-late",
      "ready-50",
      "ready-51",
      "ready-52",
    ]);
    expect(report.activeItems[0]?.id).toBe("active-51");
    expect(report.awaitingExternalItems[0]?.id).toBe("wait-50");

    for (const item of [
      ...report.readyItems,
      ...report.activeItems,
      ...report.awaitingExternalItems,
    ]) {
      expect(item.specMarkdown).toBe("");
    }

    expect(report.latestEventSeq).toBe(7);
    expect(report.openPullRequests.map((pr) => pr.id)).toEqual(["pr-1"]);
    expect(report.pendingGates.map((gate) => gate.id)).toEqual(["gate-1"]);
    expect(report.quarantinedItems.map((item) => item.id)).toEqual(["quar-lane-a", "quar-other"]);
    expect(report.unreadMessages.map((msg) => msg.id)).toEqual(["unread-1"]);

    const msgAfterRaw = await env.DB.prepare(
      "SELECT id, status FROM role_messages WHERE id = 'unread-1'"
    ).first();
    expect(MessageStatusSchema.parse(msgAfterRaw)).toEqual({
      id: "unread-1",
      status: "seen",
    });
  });

  it("keeps unread mail unread when markSeen is false and still returns the row", async () => {
    const project = await seedProject({ key: "BOOTOBS" });
    await insertRoleMessage({ id: "unread-obs", projectId: project.id });

    const report = await buildBootReport(env.DB, {
      projectId: project.id,
      roleId: "pm",
      markSeen: false,
    });
    expect(report.unreadMessages.map((message) => message.id)).toEqual(["unread-obs"]);

    const msgAfterRaw = await env.DB.prepare(
      "SELECT id, status FROM role_messages WHERE id = 'unread-obs'"
    ).first();
    expect(MessageStatusSchema.parse(msgAfterRaw)).toEqual({
      id: "unread-obs",
      status: "unread",
    });
  });
});
