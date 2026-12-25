import {
  env,
  runDurableObjectAlarm,
  runInDurableObject,
  SELF,
} from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  CheckpointRowSchema,
  McpClaimTaskOutputSchema,
  McpListReadyTasksOutputSchema,
  McpRecordReviewFindingOutputSchema,
  McpSaveCheckpointOutputSchema,
  McpSubmitForReviewOutputSchema,
  McpTaskContextOutputSchema,
} from "../src/domain/schemas";
import type { WorkItemStatus } from "../src/domain/types";
import { dispatchOptionalWebhook } from "../src/services/alerts";
import { reconcileVcsEvent } from "../src/workflows/reconcile";
import {
  applyTestMigrations,
  callMcp,
  parseJsonResponse,
  seedActor,
} from "./helpers";

const ToolCallEnvelopeSchema = z.object({
  isError: z.boolean().optional(),
  content: z.array(
    z.object({
      type: z.string(),
      text: z.string().optional(),
    })
  ),
  structuredContent: z.record(z.string(), z.unknown()).optional(),
});

const ProjectCreatedSchema = z.object({
  project: z.object({
    id: z.string(),
    key: z.string(),
  }),
});

const RepoCreatedSchema = z.object({
  repository: z.object({
    id: z.string(),
  }),
});

const ActorCreatedSchema = z.object({
  actor: z.object({
    id: z.string(),
    role: z.string(),
  }),
  token: z.string(),
});

const WorkItemCreatedSchema = z.object({
  workItem: z.object({
    id: z.string(),
    itemKey: z.string(),
    status: z.string(),
  }),
});

const BoardResponseSchema = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      itemKey: z.string(),
      title: z.string(),
      status: z.string(),
      fixRoundsUsed: z.number(),
      attemptsUsed: z.number(),
      turnsUsed: z.number(),
      costUsdUsed: z.number(),
      activeFencingToken: z.number(),
    })
  ),
  countsByStatus: z.record(z.string(), z.number()),
});

const InboxResponseSchema = z.object({
  projectId: z.string(),
  pendingGates: z.array(
    z.object({
      id: z.string(),
      workItemId: z.string(),
      gateType: z.string(),
      status: z.string(),
      itemKey: z.string(),
    })
  ),
  quarantinedItems: z.array(
    z.object({
      id: z.string(),
      itemKey: z.string(),
      status: z.string(),
    })
  ),
});

const TelemetryResponseSchema = z.object({
  projectId: z.string(),
  totalWorkItems: z.number(),
  countsByStatus: z.record(z.string(), z.number()),
  activeLeases: z.number(),
  pendingApprovals: z.number(),
  openPullRequests: z.number(),
  totals: z.object({
    attemptsUsed: z.number(),
    fixRoundsUsed: z.number(),
    turnsUsed: z.number(),
    costUsdUsed: z.number(),
  }),
});

const DagResponseSchema = z.object({
  projectId: z.string(),
  nodes: z.array(
    z.object({
      id: z.string(),
      itemKey: z.string(),
      status: z.string(),
    })
  ),
  edges: z.array(
    z.object({
      blockerId: z.string(),
      blockedId: z.string(),
    })
  ),
});

const VerificationPacketReadSchema = z.object({
  workItemId: z.string(),
  itemKey: z.string(),
  actorId: z.string(),
  fencingToken: z.number(),
  summary: z.string(),
  testsRun: z.array(
    z.object({
      command: z.string(),
      passed: z.boolean(),
    })
  ),
  filesChanged: z.array(z.string()),
  createdAt: z.string(),
});

interface RecordedCheckpoint {
  id: string;
  workItemId: string;
  actorId: string;
  fencingToken: number;
  turnsUsedDelta: number;
  costUsdDelta: number;
}

interface ClaimAttemptRecord {
  workItemId: string;
  actorId: string;
  succeeded: boolean;
  fencingToken: number | null;
  errorText: string | null;
}

async function callMcpTool<T>(
  toolName: string,
  args: Record<string, unknown>,
  token: string,
  rpcId: number,
  outputSchema: z.ZodType<T>
): Promise<{ ok: true; data: T } | { ok: false; errorText: string }> {
  const response = await callMcp(
    "tools/call",
    {
      name: toolName,
      arguments: args,
    },
    { token, id: rpcId }
  );
  expect(response.status).toBe(200);
  expect(response.body.error).toBeUndefined();

  const envelope = ToolCallEnvelopeSchema.parse(response.body.result);
  if (envelope.isError) {
    return {
      ok: false,
      errorText: envelope.content.map((c) => c.text ?? "").join(" "),
    };
  }
  return {
    ok: true,
    data: outputSchema.parse(envelope.structuredContent),
  };
}

async function readResponseStreamAsText(response: Response): Promise<{
  chunkCount: number;
  text: string;
}> {
  if (!response.body) {
    throw new Error("Expected ReadableStream response body");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let chunkCount = 0;
  let text = "";

  while (true) {
    const step = await reader.read();
    if (step.done) {
      break;
    }
    chunkCount += 1;
    text += decoder.decode(step.value, { stream: true });
  }
  text += decoder.decode();
  return { chunkCount, text };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("Phase 3: Guardrails hardening and concurrent multi-agent soak suite", () => {
  beforeEach(async () => {
    await applyTestMigrations();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("executes a 12-item DAG concurrent soak across 3 racing builders, 1 reviewer, and 1 human", async () => {
    const human = await seedActor({
      id: "human-lead",
      displayName: "Human Lead",
      role: "human",
      scopes: ["*"],
    });

    const projectRes = await SELF.fetch("https://example.com/api/v1/projects", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${human.token}`,
      },
      body: JSON.stringify({
        key: "SOAK",
        name: "Phase 3 Soak Project",
        trustBoundaryGlobs: ["src/auth/**", "migrations/*.sql"],
        defaultBudget: {
          maxAttempts: 3,
          maxFixRounds: 3,
          maxAgentTurns: 20,
          maxCostUsd: 5.0,
        },
      }),
    });
    expect(projectRes.status).toBe(201);
    const { project } = await parseJsonResponse(projectRes, ProjectCreatedSchema);

    const repoRes = await SELF.fetch(
      `https://example.com/api/v1/projects/${project.id}/repositories`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${human.token}`,
        },
        body: JSON.stringify({
          owner: "acme",
          repo: "soak-repo",
          installationId: 808,
        }),
      }
    );
    expect(repoRes.status).toBe(201);
    const { repository } = await parseJsonResponse(repoRes, RepoCreatedSchema);

    const vcsRes = await SELF.fetch(`https://example.com/api/v1/projects/${project.id}/vcs`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${human.token}`,
      },
      body: JSON.stringify({
        provider: "github",
        enabled: true,
      }),
    });
    expect(vcsRes.status).toBe(200);

    const builderConfigs = [
      { id: "builder-1", displayName: "Builder One" },
      { id: "builder-2", displayName: "Builder Two" },
      { id: "builder-3", displayName: "Builder Three" },
    ];
    const builders: Array<{ id: string; token: string }> = [];
    for (const cfg of builderConfigs) {
      const res = await SELF.fetch("https://example.com/api/v1/actors", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${human.token}`,
        },
        body: JSON.stringify({
          id: cfg.id,
          displayName: cfg.displayName,
          role: "builder_agent",
          scopes: [
            "tasks:read",
            "tasks:claim",
            "tasks:write",
            "tasks:create",
            "approvals:request",
            "artifacts:read",
          ],
        }),
      });
      expect(res.status).toBe(201);
      const created = await parseJsonResponse(res, ActorCreatedSchema);
      builders.push({ id: created.actor.id, token: created.token });
    }

    const reviewerRes = await SELF.fetch("https://example.com/api/v1/actors", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${human.token}`,
      },
      body: JSON.stringify({
        id: "reviewer-1",
        displayName: "Reviewer One",
        role: "reviewer_agent",
        scopes: ["tasks:read", "reviews:write", "artifacts:read"],
      }),
    });
    expect(reviewerRes.status).toBe(201);
    const reviewer = await parseJsonResponse(reviewerRes, ActorCreatedSchema);

    async function createItem(input: {
      title: string;
      blockerIds?: string[];
      budget?: {
        maxAttempts?: number;
        maxFixRounds?: number;
        maxAgentTurns?: number;
        maxCostUsd?: number;
      };
      priority?: number;
    }): Promise<{ id: string; itemKey: string; status: string }> {
      const res = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/work-items`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${human.token}`,
          },
          body: JSON.stringify({
            type: "feature",
            title: input.title,
            specMarkdown: `Spec for ${input.title}`,
            acceptanceCriteria: [`${input.title} verified`],
            targetRepoId: repository.id,
            blockerIds: input.blockerIds,
            budget: input.budget,
            priority: input.priority ?? 2,
          }),
        }
      );
      expect(res.status).toBe(201);
      const body = await parseJsonResponse(res, WorkItemCreatedSchema);
      return body.workItem;
    }

    const t1 = await createItem({ title: "T1 review-cycle service", priority: 0 });
    const t2 = await createItem({ title: "T2 trust-boundary auth session", priority: 0 });
    const t3 = await createItem({ title: "T3 diamond root module", priority: 0 });
    const t4 = await createItem({
      title: "T4 runaway budget task",
      priority: 1,
      budget: {
        maxAttempts: 3,
        maxFixRounds: 3,
        maxAgentTurns: 3,
        maxCostUsd: 0.5,
      },
    });
    const t5 = await createItem({ title: "T5 downstream of T1", blockerIds: [t1.id] });
    const t6 = await createItem({ title: "T6 diamond left branch", blockerIds: [t3.id] });
    const t7 = await createItem({ title: "T7 diamond right branch", blockerIds: [t3.id] });
    const t8 = await createItem({
      title: "T8 trust-boundary migration",
      blockerIds: [t2.id],
    });
    const t9 = await createItem({
      title: "T9 diamond join",
      blockerIds: [t6.id, t7.id],
    });
    const t10 = await createItem({ title: "T10 downstream of T5", blockerIds: [t5.id] });
    const t11 = await createItem({
      title: "T11 downstream of T8 and T9",
      blockerIds: [t8.id, t9.id],
    });
    const t12 = await createItem({
      title: "T12 final release",
      blockerIds: [t10.id, t11.id],
    });

    const allItems = [t1, t2, t3, t4, t5, t6, t7, t8, t9, t10, t11, t12];
    expect(allItems).toHaveLength(12);
    expect(t5.status).toBe("blocked");
    expect(t6.status).toBe("blocked");
    expect(t7.status).toBe("blocked");
    expect(t8.status).toBe("blocked");
    expect(t9.status).toBe("blocked");
    expect(t10.status).toBe("blocked");
    expect(t11.status).toBe("blocked");
    expect(t12.status).toBe("blocked");

    const fileMap = new Map<string, string[]>([
      [t1.id, ["src/services/review-target.ts"]],
      [t2.id, ["src/auth/session.ts"]],
      [t3.id, ["src/services/diamond-root.ts"]],
      [t4.id, ["src/services/runaway.ts"]],
      [t5.id, ["src/services/t5.ts"]],
      [t6.id, ["src/services/t6.ts"]],
      [t7.id, ["src/services/t7.ts"]],
      [t8.id, ["migrations/0002_add_idx.sql"]],
      [t9.id, ["src/services/t9.ts"]],
      [t10.id, ["src/services/t10.ts"]],
      [t11.id, ["src/services/t11.ts"]],
      [t12.id, ["src/services/t12.ts"]],
    ]);

    const itemKeyById = new Map<string, string>(
      allItems.map((item) => [item.id, item.itemKey])
    );
    const prNumberById = new Map<string, number>(
      allItems.map((item, idx) => [item.id, 1000 + idx + 1])
    );

    const claimAttempts: ClaimAttemptRecord[] = [];
    const acceptedCheckpoints: RecordedCheckpoint[] = [];
    const tokensByWorkItem = new Map<string, number[]>();
    const verificationKeysByWorkItem = new Map<string, string[]>();
    const branchShaByWorkItem = new Map<string, { branch: string; sha: string }>();
    const lastBuilderByItem = new Map<string, { id: string; token: string }>();

    let rpcSeq = 1;
    let soakFinished = false;
    let t4QuarantinedVerified = false;
    let barrierArrived = 0;
    let barrierRelease: (() => void) | null = null;
    const initialBarrier = new Promise<void>((resolve) => {
      barrierRelease = resolve;
    });

    async function runBuilderWorker(builder: { id: string; token: string }, index: number) {
      let syncedFirstRace = false;

      for (let tick = 0; tick < 400 && !soakFinished; tick += 1) {
        const readyRes = await callMcpTool(
          "list_ready_tasks",
          { projectId: project.id, limit: 20 },
          builder.token,
          rpcSeq++,
          McpListReadyTasksOutputSchema
        );
        if (!readyRes.ok) {
          throw new Error(`list_ready_tasks failed: ${readyRes.errorText}`);
        }

        const readyItems = readyRes.data.items;
        if (readyItems.length === 0) {
          if (!syncedFirstRace) {
            syncedFirstRace = true;
            barrierArrived += 1;
            if (barrierArrived === builders.length && barrierRelease) {
              barrierRelease();
            }
          }
          await sleep(15);
          continue;
        }

        if (!syncedFirstRace) {
          syncedFirstRace = true;
          barrierArrived += 1;
          if (barrierArrived === builders.length && barrierRelease) {
            barrierRelease();
          }
          await initialBarrier;
        }

        const targetIndex = tick === 0 ? 0 : index % readyItems.length;
        const candidate = readyItems[targetIndex] ?? readyItems[0];
        if (!candidate) {
          continue;
        }

        const claimRes = await callMcpTool(
          "claim_task",
          { workItemId: candidate.id, ttlSeconds: 600 },
          builder.token,
          rpcSeq++,
          McpClaimTaskOutputSchema
        );

        if (!claimRes.ok) {
          claimAttempts.push({
            workItemId: candidate.id,
            actorId: builder.id,
            succeeded: false,
            fencingToken: null,
            errorText: claimRes.errorText,
          });
          expect(claimRes.errorText).toContain("CONFLICT");
          await sleep(5);
          continue;
        }

        const fencingToken = claimRes.data.fencingToken;
        claimAttempts.push({
          workItemId: candidate.id,
          actorId: builder.id,
          succeeded: true,
          fencingToken,
          errorText: null,
        });

        const existingTokens = tokensByWorkItem.get(candidate.id) ?? [];
        if (existingTokens.length > 0) {
          const prevToken = existingTokens[existingTokens.length - 1] ?? 0;
          expect(fencingToken).toBeGreaterThan(prevToken);
          expect(fencingToken).toBe(prevToken + 1);
        }
        existingTokens.push(fencingToken);
        tokensByWorkItem.set(candidate.id, existingTokens);
        lastBuilderByItem.set(candidate.id, builder);

        const ctxRes = await callMcpTool(
          "get_task_context",
          { workItemId: candidate.id },
          builder.token,
          rpcSeq++,
          McpTaskContextOutputSchema
        );
        expect(ctxRes.ok).toBe(true);

        const touchedFiles = fileMap.get(candidate.id) ?? [`src/services/${candidate.itemKey}.ts`];
        const headSha = `sha-${candidate.itemKey.toLowerCase()}-t${fencingToken}`;

        if (candidate.id === t4.id) {
          const runawayCp1 = await callMcpTool(
            "save_checkpoint",
            {
              workItemId: t4.id,
              fencingToken,
              summary: "Runaway step 1 within budget",
              filesTouched: touchedFiles,
              gitBranch: claimRes.data.recommendedBranch,
              gitHeadSha: headSha,
              nextStep: "Runaway step 2",
              turnsUsedDelta: 2,
              costUsdDelta: 0.25,
            },
            builder.token,
            rpcSeq++,
            McpSaveCheckpointOutputSchema
          );
          expect(runawayCp1.ok).toBe(true);
          if (runawayCp1.ok) {
            expect(runawayCp1.data.budgetExceeded).toBe(false);
            expect(runawayCp1.data.status).toBe("in_progress");
            acceptedCheckpoints.push({
              id: runawayCp1.data.checkpointId,
              workItemId: t4.id,
              actorId: builder.id,
              fencingToken,
              turnsUsedDelta: 2,
              costUsdDelta: 0.25,
            });
          }

          const runawayCp2 = await callMcpTool(
            "save_checkpoint",
            {
              workItemId: t4.id,
              fencingToken,
              summary: "Runaway step 2 exceeds turns and cost",
              filesTouched: touchedFiles,
              gitBranch: claimRes.data.recommendedBranch,
              gitHeadSha: headSha,
              nextStep: "Should quarantine",
              turnsUsedDelta: 2,
              costUsdDelta: 0.3,
            },
            builder.token,
            rpcSeq++,
            McpSaveCheckpointOutputSchema
          );
          expect(runawayCp2.ok).toBe(true);
          if (runawayCp2.ok) {
            expect(runawayCp2.data.budgetExceeded).toBe(true);
            expect(runawayCp2.data.status).toBe("quarantined");
            acceptedCheckpoints.push({
              id: runawayCp2.data.checkpointId,
              workItemId: t4.id,
              actorId: builder.id,
              fencingToken,
              turnsUsedDelta: 2,
              costUsdDelta: 0.3,
            });
          }

          const postQuarantineCp = await callMcpTool(
            "save_checkpoint",
            {
              workItemId: t4.id,
              fencingToken,
              summary: "Post-quarantine write must fail",
              nextStep: "Fail",
            },
            builder.token,
            rpcSeq++,
            McpSaveCheckpointOutputSchema
          );
          expect(postQuarantineCp.ok).toBe(false);

          const otherBuilder = builders[(index + 1) % builders.length];
          if (!otherBuilder) {
            throw new Error("Expected peer builder to exist");
          }
          const postQuarantineClaim = await callMcpTool(
            "claim_task",
            { workItemId: t4.id },
            otherBuilder.token,
            rpcSeq++,
            McpClaimTaskOutputSchema
          );
          expect(postQuarantineClaim.ok).toBe(false);
          if (!postQuarantineClaim.ok) {
            expect(postQuarantineClaim.errorText).toContain("CONFLICT");
          }

          t4QuarantinedVerified = true;
          continue;
        }

        const cp1 = await callMcpTool(
          "save_checkpoint",
          {
            workItemId: candidate.id,
            fencingToken,
            summary: `${candidate.itemKey} checkpoint 1 by ${builder.id}`,
            decisions: [`Implement ${candidate.itemKey}`],
            filesTouched: touchedFiles,
            gitBranch: claimRes.data.recommendedBranch,
            gitHeadSha: headSha,
            nextStep: "Write verification tests",
            turnsUsedDelta: 1,
            costUsdDelta: 0.15,
            artifactPayload: {
              itemKey: candidate.itemKey,
              builderId: builder.id,
              fencingToken,
            },
          },
          builder.token,
          rpcSeq++,
          McpSaveCheckpointOutputSchema
        );
        expect(cp1.ok).toBe(true);
        if (cp1.ok) {
          expect(cp1.data.status).toBe("in_progress");
          expect(cp1.data.budgetExceeded).toBe(false);
          acceptedCheckpoints.push({
            id: cp1.data.checkpointId,
            workItemId: candidate.id,
            actorId: builder.id,
            fencingToken,
            turnsUsedDelta: 1,
            costUsdDelta: 0.15,
          });
        }

        const cp2 = await callMcpTool(
          "save_checkpoint",
          {
            workItemId: candidate.id,
            fencingToken,
            summary: `${candidate.itemKey} checkpoint 2 verified`,
            filesTouched: touchedFiles,
            gitBranch: claimRes.data.recommendedBranch,
            gitHeadSha: headSha,
            nextStep: "Submit for review",
            turnsUsedDelta: 1,
            costUsdDelta: 0.1,
          },
          builder.token,
          rpcSeq++,
          McpSaveCheckpointOutputSchema
        );
        expect(cp2.ok).toBe(true);
        if (cp2.ok) {
          expect(cp2.data.status).toBe("in_progress");
          expect(cp2.data.budgetExceeded).toBe(false);
          acceptedCheckpoints.push({
            id: cp2.data.checkpointId,
            workItemId: candidate.id,
            actorId: builder.id,
            fencingToken,
            turnsUsedDelta: 1,
            costUsdDelta: 0.1,
          });
        }

        const prNumber = prNumberById.get(candidate.id) ?? 1999;
        branchShaByWorkItem.set(candidate.id, {
          branch: claimRes.data.recommendedBranch,
          sha: headSha,
        });

        const submitRes = await callMcpTool(
          "submit_for_review",
          {
            workItemId: candidate.id,
            fencingToken,
            summary: `Completed ${candidate.itemKey} (token ${fencingToken})`,
            filesChanged: touchedFiles,
            verificationPacket: {
              summary: `Verification packet for ${candidate.itemKey}`,
              testsRun: [
                {
                  command: `vitest run ${candidate.itemKey}`,
                  passed: true,
                  outputSummary: "All assertions passed",
                },
              ],
              filesChanged: touchedFiles,
              diffSummary: `Modified ${touchedFiles.join(", ")}`,
            },
            pullRequest: {
              repoId: repository.id,
              prNumber,
              prUrl: `https://github.com/acme/soak-repo/pull/${prNumber}`,
              branchName: claimRes.data.recommendedBranch,
              headSha,
              ciStatus: "success",
            },
          },
          builder.token,
          rpcSeq++,
          McpSubmitForReviewOutputSchema
        );
        expect(submitRes.ok).toBe(true);
        if (submitRes.ok) {
          const r2Key = submitRes.data.verificationR2Key;
          expect(r2Key).not.toBeNull();
          if (r2Key) {
            expect(r2Key).toMatch(
              new RegExp(`^artifacts/${candidate.id}/verification-[0-9A-HJKMNP-TV-Z]{26}\\.json$`)
            );
            const list = verificationKeysByWorkItem.get(candidate.id) ?? [];
            list.push(r2Key);
            verificationKeysByWorkItem.set(candidate.id, list);
          }

          if (candidate.id === t2.id || candidate.id === t8.id) {
            expect(submitRes.data.status).toBe("awaiting_human_approval");
            expect(submitRes.data.approvalGateId).not.toBeNull();
            expect(submitRes.data.matchedTrustBoundaryFiles).toEqual(touchedFiles);
          } else {
            expect(submitRes.data.status).toBe("in_review");
            expect(submitRes.data.approvalGateId).toBeNull();
          }
        }
      }
    }

    let t1RejectedOnce = false;
    let selfReviewChecked = false;
    let diamondPartialChecked = false;
    let diamondConcurrentMerged = false;
    const approvedGateIds = new Set<string>();
    const approvedWorkItems = new Set<string>();
    const mergedWorkItems = new Set<string>();

    async function mergeWorkItemPr(workItemId: string): Promise<void> {
      if (mergedWorkItems.has(workItemId)) {
        return;
      }
      const itemKey = itemKeyById.get(workItemId) ?? "SOAK-0";
      const prNumber = prNumberById.get(workItemId) ?? 1999;
      const gitMeta = branchShaByWorkItem.get(workItemId) ?? {
        branch: `feat/${itemKey.toLowerCase()}`,
        sha: `sha-${itemKey.toLowerCase()}`,
      };
      const merged = await reconcileVcsEvent(env, {
        kind: "pull_request_event",
        projectId: project.id,
        provider: "github",
        deliveryId: `soak-merge-${workItemId}-${prNumber}`,
        installationId: 808,
        owner: "acme",
        repo: "soak-repo",
        prNumber,
        action: "closed",
        merged: true,
        mergedAt: new Date().toISOString(),
        headSha: gitMeta.sha,
        branchName: gitMeta.branch,
        prUrl: `https://github.com/acme/soak-repo/pull/${prNumber}`,
        prState: "merged",
        prBody: `Closes Work-Item: ${itemKey}`,
      });
      expect(merged.handled).toBe(true);
      expect(merged.status).toBe("done");
      mergedWorkItems.add(workItemId);
    }

    async function runReviewerAndHumanLoop() {
      for (let tick = 0; tick < 250; tick += 1) {
        const [boardRes, inboxRes] = await Promise.all([
          SELF.fetch(`https://example.com/api/v1/projects/${project.id}/board`, {
            headers: { Authorization: `Bearer ${human.token}` },
          }),
          SELF.fetch(`https://example.com/api/v1/projects/${project.id}/inbox`, {
            headers: { Authorization: `Bearer ${human.token}` },
          }),
        ]);
        expect(boardRes.status).toBe(200);
        expect(inboxRes.status).toBe(200);

        const board = await parseJsonResponse(boardRes, BoardResponseSchema);
        const inbox = await parseJsonResponse(inboxRes, InboxResponseSchema);

        for (const gate of inbox.pendingGates) {
          if (approvedGateIds.has(gate.id)) {
            continue;
          }
          expect(gate.gateType).toBe("trust_boundary");

          const verifKeys = verificationKeysByWorkItem.get(gate.workItemId) ?? [];
          const latestKey = verifKeys[verifKeys.length - 1];
          expect(latestKey).toBeDefined();
          if (latestKey) {
            const artifactRes = await SELF.fetch(
              `https://example.com/api/v1/artifacts/${latestKey}`,
              { headers: { Authorization: `Bearer ${human.token}` } }
            );
            expect(artifactRes.status).toBe(200);
            expect(artifactRes.headers.get("Content-Type")).toContain("application/json");
            expect(artifactRes.headers.get("ETag")).toBeTruthy();

            const streamed = await readResponseStreamAsText(artifactRes);
            expect(streamed.chunkCount).toBeGreaterThanOrEqual(1);
            const packet = VerificationPacketReadSchema.parse(JSON.parse(streamed.text));
            expect(packet.workItemId).toBe(gate.workItemId);
            expect(packet.testsRun[0]?.passed).toBe(true);
          }

          const reviewerDecisionAttempt = await SELF.fetch(
            `https://example.com/api/v1/approval-gates/${gate.id}/decide`,
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${reviewer.token}`,
              },
              body: JSON.stringify({ decision: "approved" }),
            }
          );
          expect(reviewerDecisionAttempt.status).toBe(403);

          const decideRes = await SELF.fetch(
            `https://example.com/api/v1/approval-gates/${gate.id}/decide`,
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${human.token}`,
              },
              body: JSON.stringify({
                decision: "approved",
                decisionNote: `Approved trust boundary for ${gate.itemKey}`,
              }),
            }
          );
          expect(decideRes.status).toBe(200);
          const decidedBody = await parseJsonResponse(
            decideRes,
            z.object({ status: z.string() })
          );
          expect(decidedBody.status).toBe("in_review");
          approvedGateIds.add(gate.id);
        }

        const inReviewItems = board.items.filter((item) => item.status === "in_review");
        const inReviewIds = new Set(inReviewItems.map((i) => i.id));

        for (const item of inReviewItems) {
          if (item.id === t1.id && !t1RejectedOnce) {
            const builderWhoBuiltT1 = lastBuilderByItem.get(t1.id);
            expect(builderWhoBuiltT1).toBeDefined();
            if (builderWhoBuiltT1) {
              const scopeSelfReview = await callMcpTool(
                "record_review_finding",
                {
                  workItemId: t1.id,
                  verdict: "approved",
                  severity: "info",
                  body: "Builder lacks review scope",
                },
                builderWhoBuiltT1.token,
                rpcSeq++,
                McpRecordReviewFindingOutputSchema
              );
              expect(scopeSelfReview.ok).toBe(false);
              if (!scopeSelfReview.ok) {
                expect(scopeSelfReview.errorText).toContain("FORBIDDEN");
              }
            }

            const stubForT1 = env.PROJECT_COORDINATOR.getByName(project.id);
            const t1Lease = await stubForT1.claimReview({
              workItemId: t1.id,
              actorId: reviewer.actor.id,
              actorRole: "reviewer_agent",
              focus: "code",
              reviewedSha: `soak-${t1.itemKey}-r1`,
            });
            const changesRes = await callMcpTool(
              "record_review_finding",
              {
                workItemId: t1.id,
                verdict: "changes_requested",
                filePath: "src/services/review-target.ts",
                lineNumber: 42,
                severity: "warning",
                body: "Add edge-case guard before merge",
                reviewLeaseId: t1Lease.leaseId,
              },
              reviewer.token,
              rpcSeq++,
              McpRecordReviewFindingOutputSchema
            );
            await stubForT1.releaseReview({
              workItemId: t1.id,
              actorId: reviewer.actor.id,
              actorRole: "reviewer_agent",
              leaseId: t1Lease.leaseId,
              reason: "soak_complete",
            });
            expect(changesRes.ok).toBe(true);
            if (changesRes.ok) {
              expect(changesRes.data.status).toBe("changes_requested");
              expect(changesRes.data.fixRoundsUsed).toBe(1);
            }
            t1RejectedOnce = true;
            continue;
          }

          if (!selfReviewChecked && item.id !== t1.id) {
            const builderWhoBuiltItem = lastBuilderByItem.get(item.id);
            if (builderWhoBuiltItem) {
              const restSelfReview = await SELF.fetch(
                `https://example.com/api/v1/work-items/${item.id}/review-findings`,
                {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${builderWhoBuiltItem.token}`,
                  },
                  body: JSON.stringify({
                    verdict: "approved",
                    severity: "info",
                    body: "Self-review via REST must fail",
                  }),
                }
              );
              expect(restSelfReview.status).toBe(403);

              const stub = env.PROJECT_COORDINATOR.getByName(project.id);
              const snap = await stub.getLeaseSnapshot(item.id);
              expect(snap?.lastBuilderActorId).toBe(builderWhoBuiltItem.id);

              const mcpBuilderSelfCheck = await callMcpTool(
                "record_review_finding",
                {
                  workItemId: item.id,
                  verdict: "approved",
                  severity: "info",
                  body: "Self-review via MCP must fail",
                },
                builderWhoBuiltItem.token,
                rpcSeq++,
                McpRecordReviewFindingOutputSchema
              );
              expect(mcpBuilderSelfCheck.ok).toBe(false);

              selfReviewChecked = true;
            }
          }

          if (item.id === t1.id && item.fixRoundsUsed === 1 && !selfReviewChecked) {
            selfReviewChecked = true;
          }

          if (!approvedWorkItems.has(item.id)) {
            const stubForItem = env.PROJECT_COORDINATOR.getByName(project.id);
            const approveLease = await stubForItem.claimReview({
              workItemId: item.id,
              actorId: reviewer.actor.id,
              actorRole: "reviewer_agent",
              focus: "code",
              reviewedSha: `soak-${item.itemKey}-approve`,
            });
            const approveRes = await callMcpTool(
              "record_review_finding",
              {
                workItemId: item.id,
                verdict: "approved",
                severity: "info",
                body: `Approved ${item.itemKey}`,
                reviewLeaseId: approveLease.leaseId,
              },
              reviewer.token,
              rpcSeq++,
              McpRecordReviewFindingOutputSchema
            );
            await stubForItem.releaseReview({
              workItemId: item.id,
              actorId: reviewer.actor.id,
              actorRole: "reviewer_agent",
              leaseId: approveLease.leaseId,
              reason: "soak_complete",
            });
            expect(approveRes.ok).toBe(true);
            if (approveRes.ok) {
              expect(approveRes.data.status).toBe("in_review");
              approvedWorkItems.add(item.id);
            }
          }

          if (item.id === t6.id || item.id === t7.id) {
            continue;
          }
          if (item.id === t10.id || item.id === t11.id) {
            continue;
          }
          await mergeWorkItemPr(item.id);
        }

        if (
          !diamondPartialChecked &&
          approvedWorkItems.has(t6.id) &&
          !mergedWorkItems.has(t6.id) &&
          !mergedWorkItems.has(t7.id)
        ) {
          await mergeWorkItemPr(t6.id);
          const firstBuilder = builders[0];
          if (!firstBuilder) {
            throw new Error("Expected at least one builder");
          }
          const readyAfterT6 = await callMcpTool(
            "list_ready_tasks",
            { projectId: project.id, limit: 20 },
            firstBuilder.token,
            rpcSeq++,
            McpListReadyTasksOutputSchema
          );
          expect(readyAfterT6.ok).toBe(true);
          if (readyAfterT6.ok) {
            expect(readyAfterT6.data.items.some((i) => i.id === t9.id)).toBe(false);
          }
          const boardAfterT6 = await SELF.fetch(
            `https://example.com/api/v1/projects/${project.id}/board`,
            { headers: { Authorization: `Bearer ${human.token}` } }
          );
          const parsedBoardAfterT6 = await parseJsonResponse(boardAfterT6, BoardResponseSchema);
          const t9Snapshot = parsedBoardAfterT6.items.find((i) => i.id === t9.id);
          expect(t9Snapshot?.status).toBe("blocked");
          diamondPartialChecked = true;
        }

        if (diamondPartialChecked && approvedWorkItems.has(t7.id) && !mergedWorkItems.has(t7.id)) {
          await mergeWorkItemPr(t7.id);
        }

        if (
          !diamondConcurrentMerged &&
          approvedWorkItems.has(t10.id) &&
          approvedWorkItems.has(t11.id) &&
          inReviewIds.has(t10.id) &&
          inReviewIds.has(t11.id)
        ) {
          await Promise.all([mergeWorkItemPr(t10.id), mergeWorkItemPr(t11.id)]);
          diamondConcurrentMerged = true;
        }

        const refreshedBoardRes = await SELF.fetch(
          `https://example.com/api/v1/projects/${project.id}/board`,
          { headers: { Authorization: `Bearer ${human.token}` } }
        );
        const refreshedBoard = await parseJsonResponse(refreshedBoardRes, BoardResponseSchema);
        const doneCount = refreshedBoard.countsByStatus.done ?? 0;
        const quarantinedCount = refreshedBoard.countsByStatus.quarantined ?? 0;
        if (doneCount === 11 && quarantinedCount === 1) {
          soakFinished = true;
          return;
        }

        await sleep(15);
      }

      throw new Error("Soak coordinator timed out before all 12 DAG items reached terminal states");
    }

    await Promise.all([
      ...builders.map((b, idx) => runBuilderWorker(b, idx)),
      runReviewerAndHumanLoop(),
    ]);

    expect(soakFinished).toBe(true);
    expect(t4QuarantinedVerified).toBe(true);
    expect(t1RejectedOnce).toBe(true);
    expect(selfReviewChecked).toBe(true);
    expect(diamondPartialChecked).toBe(true);
    expect(diamondConcurrentMerged).toBe(true);
    expect(approvedGateIds.size).toBe(2);

    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const t1Snap = await stub.getLeaseSnapshot(t1.id);
    expect(t1Snap?.status).toBe("done");
    expect(t1Snap?.lastBuilderActorId).toBeDefined();
    if (t1Snap?.lastBuilderActorId) {
      const builderId = t1Snap.lastBuilderActorId;
      const builderEntry = builders.find((b) => b.id === builderId);
      if (!builderEntry) {
        throw new Error(`Expected builder '${builderId}' to exist`);
      }

      await env.DB.prepare("UPDATE actors SET scopes_json = ? WHERE id = ?")
        .bind(
          JSON.stringify([
            "tasks:read",
            "tasks:claim",
            "tasks:write",
            "reviews:write",
          ]),
          builderId
        )
        .run();

      const actorSepRes = await SELF.fetch(
        `https://example.com/api/v1/work-items/${t1.id}/review-findings`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${builderEntry.token}`,
          },
          body: JSON.stringify({
            verdict: "comment",
            severity: "info",
            body: "Self-review even with reviews:write must fail 403",
          }),
        }
      );
      expect(actorSepRes.status).toBe(403);
      const actorSepErr = await parseJsonResponse(
        actorSepRes,
        z.object({ error: z.object({ code: z.string() }) })
      );
      expect(actorSepErr.error.code).toBe("ACTOR_SEPARATION_VIOLATION");

      const actorSepMcp = await callMcpTool(
        "record_review_finding",
        {
          workItemId: t1.id,
          verdict: "comment",
          severity: "info",
          body: "Self-review via MCP even with reviews:write must fail",
        },
        builderEntry.token,
        rpcSeq++,
        McpRecordReviewFindingOutputSchema
      );
      expect(actorSepMcp.ok).toBe(false);
      if (!actorSepMcp.ok) {
        expect(actorSepMcp.errorText).toContain("ACTOR_SEPARATION_VIOLATION");
      }

      await env.DB.prepare("UPDATE actors SET scopes_json = ? WHERE id = ?")
        .bind(
          JSON.stringify([
            "tasks:read",
            "tasks:claim",
            "tasks:write",
            "tasks:create",
            "approvals:request",
            "artifacts:read",
          ]),
          builderId
        )
        .run();
    }

    expect(claimAttempts.some((c) => !c.succeeded)).toBe(true);
    const claimsByItemAndToken = new Map<string, number>();
    for (const attempt of claimAttempts) {
      if (attempt.succeeded && attempt.fencingToken !== null) {
        const key = `${attempt.workItemId}:${attempt.fencingToken}`;
        claimsByItemAndToken.set(key, (claimsByItemAndToken.get(key) ?? 0) + 1);
      }
    }
    for (const [, count] of claimsByItemAndToken) {
      expect(count).toBe(1);
    }

    expect(tokensByWorkItem.get(t1.id)).toEqual([1, 2]);
    for (const item of allItems) {
      const tokens = tokensByWorkItem.get(item.id) ?? [];
      expect(tokens.length).toBeGreaterThanOrEqual(1);
      for (let i = 1; i < tokens.length; i += 1) {
        expect(tokens[i]).toBeGreaterThan(tokens[i - 1] ?? 0);
      }
    }

    const dbCheckpointsRes = await env.DB.prepare(
      `SELECT c.*
       FROM agent_checkpoints c
       JOIN work_items w ON w.id = c.work_item_id
       WHERE w.project_id = ?`
    )
      .bind(project.id)
      .all();
    const dbCheckpoints = dbCheckpointsRes.results.map((raw) => CheckpointRowSchema.parse(raw));
    expect(dbCheckpoints).toHaveLength(acceptedCheckpoints.length);

    const dbCheckpointById = new Map(dbCheckpoints.map((row) => [row.id, row]));
    for (const expectedCp of acceptedCheckpoints) {
      const persisted = dbCheckpointById.get(expectedCp.id);
      expect(persisted).toBeDefined();
      expect(persisted?.work_item_id).toBe(expectedCp.workItemId);
      expect(persisted?.actor_id).toBe(expectedCp.actorId);
      expect(persisted?.fencing_token).toBe(expectedCp.fencingToken);
      expect(persisted?.turns_used_delta).toBe(expectedCp.turnsUsedDelta);
      expect(persisted?.cost_usd_delta).toBe(expectedCp.costUsdDelta);
    }

    const expectedTurnsTotal = acceptedCheckpoints.reduce(
      (sum, cp) => sum + cp.turnsUsedDelta,
      0
    );
    const expectedCostTotal =
      Math.round(
        acceptedCheckpoints.reduce((sum, cp) => sum + cp.costUsdDelta, 0) * 1_000_000
      ) / 1_000_000;

    const [telemetryRes, inboxRes, dagRes, postSoakReadyRes, t2ContextRes] = await Promise.all([
      SELF.fetch(`https://example.com/api/v1/projects/${project.id}/telemetry`, {
        headers: { Authorization: `Bearer ${human.token}` },
      }),
      SELF.fetch(`https://example.com/api/v1/projects/${project.id}/inbox`, {
        headers: { Authorization: `Bearer ${human.token}` },
      }),
      SELF.fetch(`https://example.com/api/v1/projects/${project.id}/dag`, {
        headers: { Authorization: `Bearer ${human.token}` },
      }),
      SELF.fetch(`https://example.com/api/v1/projects/${project.id}/ready-tasks`, {
        headers: { Authorization: `Bearer ${human.token}` },
      }),
      SELF.fetch(`https://example.com/api/v1/work-items/${t2.id}/context`, {
        headers: { Authorization: `Bearer ${human.token}` },
      }),
    ]);

    expect(telemetryRes.status).toBe(200);
    const telemetry = await parseJsonResponse(telemetryRes, TelemetryResponseSchema);
    expect(telemetry.projectId).toBe(project.id);
    expect(telemetry.totalWorkItems).toBe(12);
    expect(telemetry.countsByStatus.done).toBe(11);
    expect(telemetry.countsByStatus.quarantined).toBe(1);
    expect(telemetry.countsByStatus.blocked).toBe(0);
    expect(telemetry.countsByStatus.ready).toBe(0);
    expect(telemetry.activeLeases).toBe(0);
    expect(telemetry.pendingApprovals).toBe(0);
    expect(telemetry.openPullRequests).toBe(0);
    expect(telemetry.totals.fixRoundsUsed).toBe(1);
    expect(telemetry.totals.turnsUsed).toBe(expectedTurnsTotal);
    expect(telemetry.totals.costUsdUsed).toBe(expectedCostTotal);

    expect(inboxRes.status).toBe(200);
    const inbox = await parseJsonResponse(inboxRes, InboxResponseSchema);
    expect(inbox.pendingGates).toHaveLength(0);
    expect(inbox.quarantinedItems).toHaveLength(1);
    expect(inbox.quarantinedItems[0]?.id).toBe(t4.id);

    expect(dagRes.status).toBe(200);
    const dag = await parseJsonResponse(dagRes, DagResponseSchema);
    expect(dag.nodes).toHaveLength(12);
    expect(dag.edges).toHaveLength(11);

    expect(postSoakReadyRes.status).toBe(200);
    const postSoakReady = await parseJsonResponse(postSoakReadyRes, McpListReadyTasksOutputSchema);
    expect(postSoakReady.items).toHaveLength(0);

    expect(t2ContextRes.status).toBe(200);
    const t2Context = await parseJsonResponse(t2ContextRes, McpTaskContextOutputSchema);
    expect(t2Context.artifactUris.some((uri) =>
      uri.r2Key.startsWith(`artifacts/${t2.id}/verification-`)
    )).toBe(true);
  }, 15_000);

  it("hardens stale-token 409s, orphan R2 prevention, alarm lease expiry, reset-quarantine, and webhook alerts", async () => {
    const human = await seedActor({
      id: "guard-human",
      displayName: "Guard Human",
      role: "human",
      scopes: ["*"],
    });

    const projectRes = await SELF.fetch("https://example.com/api/v1/projects", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${human.token}`,
      },
      body: JSON.stringify({
        key: "GRD",
        name: "Guardrails Hardening Project",
        trustBoundaryGlobs: ["src/auth/**"],
        defaultBudget: {
          maxAttempts: 2,
          maxFixRounds: 2,
          maxAgentTurns: 10,
          maxCostUsd: 2.0,
        },
      }),
    });
    expect(projectRes.status).toBe(201);
    const { project } = await parseJsonResponse(projectRes, ProjectCreatedSchema);

    const builderRes = await SELF.fetch("https://example.com/api/v1/actors", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${human.token}`,
      },
      body: JSON.stringify({
        id: "guard-builder",
        displayName: "Guard Builder",
        role: "builder_agent",
        scopes: ["tasks:read", "tasks:claim", "tasks:write", "artifacts:read"],
      }),
    });
    const builder = await parseJsonResponse(builderRes, ActorCreatedSchema);

    const itemRes = await SELF.fetch(
      `https://example.com/api/v1/projects/${project.id}/work-items`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${human.token}`,
        },
        body: JSON.stringify({
          type: "bug",
          title: "Guardrail check task",
          specMarkdown: "Verify lease alarm and stale fencing",
          acceptanceCriteria: ["Checkpoints preserved across alarm"],
        }),
      }
    );
    expect(itemRes.status).toBe(201);
    const { workItem } = await parseJsonResponse(itemRes, WorkItemCreatedSchema);

    const claim1 = await callMcpTool(
      "claim_task",
      { workItemId: workItem.id, ttlSeconds: 60 },
      builder.token,
      1,
      McpClaimTaskOutputSchema
    );
    expect(claim1.ok).toBe(true);
    if (!claim1.ok) {
      throw new Error("Expected claim1 to succeed");
    }

    const validCp = await SELF.fetch(
      `https://example.com/api/v1/work-items/${workItem.id}/checkpoint`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${builder.token}`,
        },
        body: JSON.stringify({
          fencingToken: claim1.data.fencingToken,
          summary: "Preserved checkpoint before expiry",
          nextStep: "Finish fix",
          turnsUsedDelta: 1,
          costUsdDelta: 0.1,
        }),
      }
    );
    expect(validCp.status).toBe(200);

    const staleCpRes = await SELF.fetch(
      `https://example.com/api/v1/work-items/${workItem.id}/checkpoint`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${builder.token}`,
        },
        body: JSON.stringify({
          fencingToken: claim1.data.fencingToken + 99,
          summary: "Stale checkpoint must not write R2",
          nextStep: "Fail 409",
          artifactPayload: { orphan: true },
        }),
      }
    );
    expect(staleCpRes.status).toBe(409);

    const staleSubmitRes = await SELF.fetch(
      `https://example.com/api/v1/work-items/${workItem.id}/submit-review`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${builder.token}`,
        },
        body: JSON.stringify({
          fencingToken: claim1.data.fencingToken + 99,
          summary: "Stale submit must not write R2",
          filesChanged: ["src/auth/session.ts"],
          verificationPacket: {
            summary: "Should not persist",
            testsRun: [{ command: "vitest", passed: true }],
            filesChanged: ["src/auth/session.ts"],
          },
        }),
      }
    );
    expect(staleSubmitRes.status).toBe(409);

    const r2ObjectsAfterRejects = await env.ARTIFACTS_BUCKET.list({
      prefix: `artifacts/${workItem.id}/`,
    });
    expect(r2ObjectsAfterRejects.objects).toHaveLength(0);

    const badArtifactKeyRes = await SELF.fetch(
      "https://example.com/api/v1/artifacts/%ZZ-bad-encoding",
      {
        headers: { Authorization: `Bearer ${builder.token}` },
      }
    );
    expect(badArtifactKeyRes.status).toBe(400);

    const traversalRes = await SELF.fetch(
      "https://example.com/api/v1/artifacts/..%2Fsecret.json",
      {
        headers: { Authorization: `Bearer ${builder.token}` },
      }
    );
    expect(traversalRes.status).toBe(400);

    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE work_item_state SET lease_expires_at = ? WHERE work_item_id = ?",
        Date.now() - 500,
        workItem.id
      );
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const snapAfterExpiry1 = await stub.getLeaseSnapshot(workItem.id);
    expect(snapAfterExpiry1?.status).toBe("ready");
    expect(snapAfterExpiry1?.attemptsUsed).toBe(1);

    const cpCountAfterAlarm = await env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM agent_checkpoints WHERE work_item_id = ?"
    )
      .bind(workItem.id)
      .first();
    expect(z.object({ cnt: z.number() }).parse(cpCountAfterAlarm).cnt).toBe(1);

    const claim2 = await callMcpTool(
      "claim_task",
      { workItemId: workItem.id, ttlSeconds: 60 },
      builder.token,
      2,
      McpClaimTaskOutputSchema
    );
    expect(claim2.ok).toBe(true);
    if (claim2.ok) {
      expect(claim2.data.fencingToken).toBe(2);
    }

    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE work_item_state SET lease_expires_at = ? WHERE work_item_id = ?",
        Date.now() - 500,
        workItem.id
      );
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const snapAfterExpiry2 = await stub.getLeaseSnapshot(workItem.id);
    expect(snapAfterExpiry2?.status).toBe("quarantined");
    expect(snapAfterExpiry2?.attemptsUsed).toBe(2);

    const resetRes = await SELF.fetch(
      `https://example.com/api/v1/work-items/${workItem.id}/reset-quarantine`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${human.token}`,
        },
        body: JSON.stringify({
          budgetOverride: { maxAttempts: 4 },
        }),
      }
    );
    expect(resetRes.status).toBe(200);
    const resetBody = await parseJsonResponse(
      resetRes,
      z.object({ status: z.custom<WorkItemStatus>() })
    );
    expect(resetBody.status).toBe("ready");

    const reviewerActorRes = await SELF.fetch("https://example.com/api/v1/actors", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${human.token}`,
      },
      body: JSON.stringify({
        id: "guard-reviewer",
        displayName: "Guard Reviewer",
        role: "reviewer_agent",
        scopes: ["tasks:read", "reviews:write"],
      }),
    });
    expect(reviewerActorRes.status).toBe(201);
    const guardReviewer = await parseJsonResponse(reviewerActorRes, ActorCreatedSchema);

    const claim3 = await callMcpTool(
      "claim_task",
      { workItemId: workItem.id, ttlSeconds: 60 },
      builder.token,
      3,
      McpClaimTaskOutputSchema
    );
    expect(claim3.ok).toBe(true);
    if (!claim3.ok) {
      throw new Error("Expected claim3 to succeed");
    }
    expect(claim3.data.fencingToken).toBe(3);

    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE work_item_state SET lease_expires_at = ? WHERE work_item_id = ?",
        Date.now() - 500,
        workItem.id
      );
    });

    const claim4InlineReclaim = await callMcpTool(
      "claim_task",
      { workItemId: workItem.id, ttlSeconds: 60 },
      builder.token,
      4,
      McpClaimTaskOutputSchema
    );
    expect(claim4InlineReclaim.ok).toBe(true);
    if (!claim4InlineReclaim.ok) {
      throw new Error("Expected claim4InlineReclaim to succeed");
    }
    expect(claim4InlineReclaim.data.fencingToken).toBe(4);
    const snapAfterInline = await stub.getLeaseSnapshot(workItem.id);
    expect(snapAfterInline?.attemptsUsed).toBe(3);

    const submitGate1 = await callMcpTool(
      "submit_for_review",
      {
        workItemId: workItem.id,
        fencingToken: claim4InlineReclaim.data.fencingToken,
        summary: "Round 1 trust-boundary submit",
        filesChanged: ["src/auth/login.ts"],
      },
      builder.token,
      5,
      McpSubmitForReviewOutputSchema
    );
    expect(submitGate1.ok).toBe(true);
    if (!submitGate1.ok) {
      throw new Error("Expected submitGate1 to succeed");
    }
    expect(submitGate1.data.status).toBe("awaiting_human_approval");

    const rejectRound1 = await callMcpTool(
      "record_review_finding",
      {
        workItemId: workItem.id,
        verdict: "changes_requested",
        severity: "warning",
        body: "Needs extra validation check",
      },
      guardReviewer.token,
      6,
      McpRecordReviewFindingOutputSchema
    );
    expect(rejectRound1.ok).toBe(true);
    if (rejectRound1.ok) {
      expect(rejectRound1.data.status).toBe("changes_requested");
    }

    const claim5 = await callMcpTool(
      "claim_task",
      { workItemId: workItem.id, ttlSeconds: 60 },
      builder.token,
      7,
      McpClaimTaskOutputSchema
    );
    expect(claim5.ok).toBe(true);
    if (!claim5.ok) {
      throw new Error("Expected claim5 to succeed");
    }
    expect(claim5.data.fencingToken).toBe(5);

    const submitGate2 = await callMcpTool(
      "submit_for_review",
      {
        workItemId: workItem.id,
        fencingToken: claim5.data.fencingToken,
        summary: "Round 2 trust-boundary submit",
        filesChanged: ["src/auth/login.ts"],
      },
      builder.token,
      8,
      McpSubmitForReviewOutputSchema
    );
    expect(submitGate2.ok).toBe(true);
    if (!submitGate2.ok || !submitGate2.data.approvalGateId) {
      throw new Error("Expected submitGate2 approvalGateId");
    }

    const decideGate2 = await SELF.fetch(
      `https://example.com/api/v1/approval-gates/${submitGate2.data.approvalGateId}/decide`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${human.token}`,
        },
        body: JSON.stringify({ decision: "approved" }),
      }
    );
    expect(decideGate2.status).toBe(200);
    const decidedGate2Body = await parseJsonResponse(
      decideGate2,
      z.object({ status: z.string() })
    );
    expect(decidedGate2Body.status).toBe("in_review");

    const webhookPayloads: Array<{ url: string; body: unknown }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      webhookPayloads.push({
        url,
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return new Response("ok", { status: 200 });
    });

    await dispatchOptionalWebhook("https://hooks.example.test/alert", {
      event: "awaiting_human_approval",
      workItemId: workItem.id,
    });
    await dispatchOptionalWebhook("https://hooks.example.test/ready", {
      event: "work_item_ready",
      workItemId: workItem.id,
    });

    expect(webhookPayloads).toEqual([
      {
        url: "https://hooks.example.test/alert",
        body: { event: "awaiting_human_approval", workItemId: workItem.id },
      },
      {
        url: "https://hooks.example.test/ready",
        body: { event: "work_item_ready", workItemId: workItem.id },
      },
    ]);
  });
});
