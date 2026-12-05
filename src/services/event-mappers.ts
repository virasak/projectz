import { ProjectEventRowSchema, RoleMessageRowSchema } from "../domain/schemas";
import type { ProjectEventRecord, RoleMessageRecord } from "../domain/types";

export function mapRoleMessageRow(rawRow: unknown): RoleMessageRecord {
  const row = RoleMessageRowSchema.parse(rawRow);
  return {
    id: row.id,
    projectId: row.project_id,
    fromRole: row.from_role,
    toRole: row.to_role,
    lane: row.lane,
    workItemId: row.work_item_id,
    subject: row.subject,
    body: row.body,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapProjectEventRow(rawRow: unknown): ProjectEventRecord {
  const row = ProjectEventRowSchema.parse(rawRow);
  let payload: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.payload_json);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    payload = {};
  }
  return {
    projectId: row.project_id,
    seq: row.seq,
    lane: row.lane,
    source: row.source,
    workItemId: row.work_item_id,
    eventType: row.event_type,
    eventLine: row.event_line,
    payload,
    createdAt: row.created_at,
  };
}
