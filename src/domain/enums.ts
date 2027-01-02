import { z } from "zod";

export const WorkItemStatusSchema = z.enum([
  "backlog",
  "specifying",
  "awaiting_spec_approval",
  "ready",
  "leased",
  "in_progress",
  "awaiting_external",
  "in_review",
  "changes_requested",
  "awaiting_human_approval",
  "blocked",
  "done",
  "quarantined",
  "canceled",
]);
export type WorkItemStatus = z.infer<typeof WorkItemStatusSchema>;

export const VcsProviderIdSchema = z.enum(["none", "github", "gitlab", "gitea", "forgejo"]);
export type VcsProviderId = z.infer<typeof VcsProviderIdSchema>;

export const ActiveVcsProviderIdSchema = z.enum(["github", "gitlab", "gitea", "forgejo"]);
export type ActiveVcsProviderId = z.infer<typeof ActiveVcsProviderIdSchema>;

export const VcsMergeMethodSchema = z.enum(["MERGE", "SQUASH", "REBASE"]);
export type VcsMergeMethod = z.infer<typeof VcsMergeMethodSchema>;
