import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { pollLaneEvents } from "../src/services/coordination";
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
  const row = await env.DB.prepare(
    "SELECT last_seq FROM role_cursors WHERE project_id = ? AND role_id = ? LIMIT 1"
  )
    .bind(projectId, roleId)
    .first<{ last_seq: number }>();
  return row?.last_seq ?? 0;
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
      const status =
        i % 3 === 1 ? "seen" : i % 3 === 2 ? "archived" : "unread";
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
});
