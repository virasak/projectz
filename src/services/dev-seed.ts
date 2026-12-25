import { z } from "zod";
import type { ActorRole, ActorScope } from "../domain/types";
import { upsertProjectVcsSettings } from "../vcs/settings";
import {
  addProjectRepository,
  createActor,
  createProject,
} from "./work-items";

const ExistingIdRowSchema = z.object({
  id: z.string(),
});

interface SeedActorSpec {
  id: string;
  displayName: string;
  role: ActorRole;
  scopes: ActorScope[];
}

const DEMO_ACTORS: readonly SeedActorSpec[] = [
  {
    id: "human-admin",
    displayName: "Human Admin",
    role: "human",
    scopes: ["*"],
  },
  {
    id: "builder-alpha",
    displayName: "Builder Alpha",
    role: "builder_agent",
    scopes: [
      "projects:read",
      "tasks:read",
      "tasks:create",
      "tasks:claim",
      "tasks:write",
      "artifacts:read",
      "approvals:request",
    ],
  },
  {
    id: "builder-beta",
    displayName: "Builder Beta",
    role: "builder_agent",
    scopes: [
      "projects:read",
      "tasks:read",
      "tasks:create",
      "tasks:claim",
      "tasks:write",
      "artifacts:read",
      "approvals:request",
    ],
  },
  {
    id: "reviewer-omega",
    displayName: "Reviewer Omega",
    role: "reviewer_agent",
    scopes: ["projects:read", "tasks:read", "reviews:write", "artifacts:read"],
  },
  {
    id: "triage-bot",
    displayName: "Triage Bot",
    role: "triage_agent",
    scopes: [
      "projects:read",
      "tasks:read",
      "tasks:create",
      "tasks:write",
      "reviews:write",
      "artifacts:read",
    ],
  },
];

async function ensureActor(db: D1Database, spec: SeedActorSpec): Promise<void> {
  const existing = await db
    .prepare("SELECT id FROM actors WHERE id = ? LIMIT 1")
    .bind(spec.id)
    .first();
  if (existing) {
    return;
  }
  await createActor(db, {
    id: spec.id,
    displayName: spec.displayName,
    role: spec.role,
    scopes: spec.scopes,
  });
}

export interface DevSeedResult {
  ok: true;
  seeded: boolean;
  projectId: string;
}

/** Idempotently seeds the CORE demo project, actors, and 8-item DAG across all lifecycle states. */
export async function seedDemoData(env: Env): Promise<DevSeedResult> {
  const existingCore = await env.DB.prepare(
    "SELECT id FROM projects WHERE key = 'CORE' LIMIT 1"
  ).first();
  if (existingCore) {
    const parsed = ExistingIdRowSchema.parse(existingCore);
    return {
      ok: true,
      seeded: false,
      projectId: parsed.id,
    };
  }

  const project = await createProject(env.DB, {
    key: "CORE",
    name: "Agent PM Core",
    description:
      "Multi-agent control plane with DO lease coordination, trust-boundary human approval gates, and GitHub reconciliation.",
    defaultBudget: {
      maxAttempts: 3,
      maxFixRounds: 3,
      maxAgentTurns: 100,
      maxCostUsd: 5.0,
    },
    trustBoundaryGlobs: ["src/auth/**", "migrations/**"],
  });

  const repository = await addProjectRepository(env.DB, project.id, {
    provider: "github",
    owner: "acme",
    repo: "agent-pm",
    defaultBranch: "main",
    installationId: 42001,
    autoMergeEnabled: true,
  });

  await upsertProjectVcsSettings(env, project.id, {
    provider: "github",
    enabled: true,
    config: {
      apiBaseUrl: "https://api.github.com",
      appId: "123456",
      defaultInstallationId: 42001,
    },
    secrets: {
      webhookSecret: "dev-webhook-secret",
    },
  });

  for (const actorSpec of DEMO_ACTORS) {
    await ensureActor(env.DB, actorSpec);
  }

  const stub = env.PROJECT_COORDINATOR.getByName(project.id);

  const item1 = await stub.registerWorkItem({
    projectId: project.id,
    projectKey: project.key,
    type: "feature",
    title: "Bootstrap D1 schema & ULID domain primitives",
    specMarkdown: [
      "Create the foundational D1 relational schema in `migrations/0001_initial.sql` and monotonic ULID identity helpers.",
      "",
      "- Enforce foreign keys and composite ready-task index `(project_id, status, priority, created_at)`.",
      "- Guarantee strict lexicographic sortability for monotonic ULID generation.",
    ].join("\n"),
    acceptanceCriteria: [
      "D1 migration applies cleanly with all 9 core tables and indexes",
      "Monotonic ULID generator passes strict ordering and entropy tests",
      "Work item dependency check prevents self-referential cycles",
    ],
    priority: 1,
    targetRepoId: repository.id,
    labels: ["infra", "d1"],
    budget: project.defaultBudget,
    trustBoundaryGlobs: project.trustBoundaryGlobs,
    createdBy: "human-admin",
  });

  const lease1 = await stub.claimTask({
    workItemId: item1.id,
    actorId: "builder-alpha",
    ttlSeconds: 1200,
  });
  await stub.saveCheckpoint({
    workItemId: item1.id,
    actorId: "builder-alpha",
    fencingToken: lease1.fencingToken,
    summary: "Authored D1 relational schema and monotonic ULID domain helper",
    decisions: [
      "Store budget and trust boundary globs as validated JSON columns",
      "Add covering index on work_items(project_id, status, priority, created_at)",
    ],
    filesTouched: ["migrations/0001_initial.sql", "src/domain/ulid.ts"],
    gitBranch: "feat/core-1",
    gitHeadSha: "a100c0re10000001",
    nextStep: "Submit schema migration and PR #100 for review",
    turnsUsedDelta: 14,
    costUsdDelta: 0.42,
  });
  const submit1 = await stub.submitForReview({
    workItemId: item1.id,
    actorId: "builder-alpha",
    fencingToken: lease1.fencingToken,
    summary: "Initial D1 schema, indexes, and ULID primitives verified",
    filesChanged: ["migrations/0001_initial.sql", "src/domain/ulid.ts"],
    verificationPacket: {
      summary: "All schema migration and domain primitive unit tests passed",
      testsRun: [
        {
          command: "npm run typecheck",
          passed: true,
          outputSummary: "0 TypeScript errors",
        },
        {
          command: "npx vitest run test/domain.test.ts",
          passed: true,
          outputSummary: "12/12 assertions passed",
        },
      ],
      filesChanged: ["migrations/0001_initial.sql", "src/domain/ulid.ts"],
      diffSummary: "+214 lines across D1 migration and ULID utilities",
    },
    pullRequest: {
      repoId: repository.id,
      prNumber: 100,
      prUrl: "https://github.com/acme/agent-pm/pull/100",
      branchName: "feat/core-1",
      headSha: "a100c0re10000001",
      ciStatus: "success",
    },
  });
  if (submit1.approvalGateId) {
    await stub.decideApprovalGate({
      gateId: submit1.approvalGateId,
      actorId: "human-admin",
      actorRole: "human",
      decision: "approved",
      decisionNote: "Schema foreign keys and composite ready index verified.",
    });
  }
  const reviewLease1 = await stub.claimReview({
    workItemId: item1.id,
    actorId: "reviewer-omega",
    actorRole: "reviewer_agent",
    focus: "code",
    reviewedSha: "a100c0re10000001",
  });
  await stub.recordReviewFinding({
    workItemId: item1.id,
    actorId: "reviewer-omega",
    actorRole: "reviewer_agent",
    verdict: "approved",
    filePath: "migrations/0001_initial.sql",
    lineNumber: 23,
    severity: "info",
    body: "Work item table indexes and cascade constraints match coordination invariants.",
    reviewLeaseId: reviewLease1.leaseId,
  });
  await stub.releaseReview({
    workItemId: item1.id,
    actorId: "reviewer-omega",
    actorRole: "reviewer_agent",
    leaseId: reviewLease1.leaseId,
    reason: "seed_complete",
  });
  await stub.markMergedAndUnlock({
    workItemId: item1.id,
    prNumber: 100,
    mergedAt: new Date().toISOString(),
  });

  const item2 = await stub.registerWorkItem({
    projectId: project.id,
    projectKey: project.key,
    type: "feature",
    title: "Enforce RS256 Cloudflare Access JWT verification",
    specMarkdown: [
      "Verify `Cf-Access-Jwt-Assertion` headers using RS256 JWKS signatures fetched from Cloudflare Access.",
      "",
      "- Validate `iss`, `aud`, and `exp` claims strictly.",
      "- Cache JWKS keys in memory and fall back cleanly when `DEV_BYPASS_AUTH` is disabled.",
    ].join("\n"),
    acceptanceCriteria: [
      "Verify RS256 signatures against Cloudflare Access JWKS endpoint",
      "Reject expired or mismatched-audience JWT assertions with 401 UNAUTHORIZED",
      "Map verified email/sub claims to active D1 actor records when present",
    ],
    priority: 0,
    targetRepoId: repository.id,
    labels: ["security", "auth"],
    budget: project.defaultBudget,
    trustBoundaryGlobs: project.trustBoundaryGlobs,
    blockerIds: [item1.id],
    createdBy: "human-admin",
  });

  const lease2 = await stub.claimTask({
    workItemId: item2.id,
    actorId: "builder-alpha",
    ttlSeconds: 1200,
  });
  await stub.saveCheckpoint({
    workItemId: item2.id,
    actorId: "builder-alpha",
    fencingToken: lease2.fencingToken,
    summary: "Implemented WebCrypto RS256 verifier and Access JWKS fetcher",
    decisions: [
      "Use crypto.subtle.verify with RSASSA-PKCS1-v1_5 SHA-256",
      "Enforce 30-second clock skew limit on exp and nbf claims",
    ],
    filesTouched: ["src/auth/jwt.ts", "src/auth/cf-access.ts", "src/auth/middleware.ts"],
    gitBranch: "feat/core-2",
    gitHeadSha: "b200c0re20000002",
    nextStep: "Attach verification packet and request human trust-boundary sign-off",
    turnsUsedDelta: 18,
    costUsdDelta: 0.68,
  });
  await stub.submitForReview({
    workItemId: item2.id,
    actorId: "builder-alpha",
    fencingToken: lease2.fencingToken,
    summary: "Cloudflare Access RS256 JWT verification wired into request auth middleware",
    filesChanged: [
      "src/auth/jwt.ts",
      "src/auth/cf-access.ts",
      "src/auth/middleware.ts",
      "test/api.test.ts",
    ],
    verificationPacket: {
      summary:
        "RS256 JWKS signature verification, audience validation, and expiry checks verified against RSA-2048 keys",
      testsRun: [
        {
          command: "npm run typecheck",
          passed: true,
          outputSummary: "0 TypeScript errors across Worker and web bundles",
        },
        {
          command: "npx vitest run test/api.test.ts",
          passed: true,
          outputSummary: "14/14 assertions passed including RS256 JWKS verification",
        },
        {
          command: "npx vitest run test/soak.test.ts",
          passed: true,
          outputSummary: "Multi-agent guardrails passed with zero regressions",
        },
      ],
      filesChanged: [
        "src/auth/jwt.ts",
        "src/auth/cf-access.ts",
        "src/auth/middleware.ts",
        "test/api.test.ts",
      ],
      diffSummary: "+184 -12 across auth middleware and RS256 verifier",
    },
    pullRequest: {
      repoId: repository.id,
      prNumber: 101,
      prUrl: "https://github.com/acme/agent-pm/pull/101",
      branchName: "feat/core-2",
      headSha: "b200c0re20000002",
      ciStatus: "success",
    },
  });
  await stub.recordReviewFinding({
    workItemId: item2.id,
    actorId: "reviewer-omega",
    actorRole: "reviewer_agent",
    verdict: "comment",
    filePath: "src/auth/jwt.ts",
    lineNumber: 48,
    severity: "warning",
    body: "Confirm JWKS cache invalidates and re-fetches once when an unknown kid arrives during Access key rotation.",
  });

  const item3 = await stub.registerWorkItem({
    projectId: project.id,
    projectKey: project.key,
    type: "feature",
    title: "Implement Streamable HTTP MCP server tools",
    specMarkdown: [
      "Expose the 11 agent lifecycle tools over Streamable HTTP `/mcp` with strict Zod input/output schemas.",
      "",
      "- Enforce actor scopes per tool invocation.",
      "- Bound `get_task_context` output size under 10,000 characters.",
    ].join("\n"),
    acceptanceCriteria: [
      "All 11 MCP tools validate inputs and return structuredContent",
      "Actor separation rejects self-reviews with 403 error envelope",
      "Unauthenticated /mcp requests fail with 401 UNAUTHORIZED",
    ],
    priority: 1,
    targetRepoId: repository.id,
    labels: ["mcp", "protocol"],
    budget: project.defaultBudget,
    trustBoundaryGlobs: project.trustBoundaryGlobs,
    blockerIds: [item1.id],
    createdBy: "triage-bot",
  });

  const lease3 = await stub.claimTask({
    workItemId: item3.id,
    actorId: "builder-beta",
    ttlSeconds: 1200,
  });
  await stub.saveCheckpoint({
    workItemId: item3.id,
    actorId: "builder-beta",
    fencingToken: lease3.fencingToken,
    summary: "Registered MCP server tools and wired Streamable HTTP transport",
    decisions: [
      "Keep tool handler stateless per request using WebStandardStreamableHTTPServerTransport",
    ],
    filesTouched: ["src/mcp/server.ts", "test/mcp.test.ts"],
    gitBranch: "feat/core-3",
    gitHeadSha: "c300c0re30000003",
    nextStep: "Open PR #102 and run full MCP integration test suite",
    turnsUsedDelta: 22,
    costUsdDelta: 0.91,
  });
  await stub.submitForReview({
    workItemId: item3.id,
    actorId: "builder-beta",
    fencingToken: lease3.fencingToken,
    summary: "Streamable HTTP MCP server tools ready for merge after CI pass",
    filesChanged: ["src/mcp/server.ts", "test/mcp.test.ts"],
    verificationPacket: {
      summary: "MCP lifecycle integration suite passed with scoped bearer tokens",
      testsRun: [
        {
          command: "npx vitest run test/mcp.test.ts",
          passed: true,
          outputSummary: "All MCP tool invocation tests passed",
        },
      ],
      filesChanged: ["src/mcp/server.ts", "test/mcp.test.ts"],
      diffSummary: "+312 lines across MCP server and tests",
    },
    pullRequest: {
      repoId: repository.id,
      prNumber: 102,
      prUrl: "https://github.com/acme/agent-pm/pull/102",
      branchName: "feat/core-3",
      headSha: "c300c0re30000003",
      ciStatus: "success",
    },
  });
  const reviewLease3 = await stub.claimReview({
    workItemId: item3.id,
    actorId: "reviewer-omega",
    actorRole: "reviewer_agent",
    focus: "code",
    reviewedSha: "c300c0re30000003",
  });
  await stub.recordReviewFinding({
    workItemId: item3.id,
    actorId: "reviewer-omega",
    actorRole: "reviewer_agent",
    verdict: "approved",
    filePath: "src/mcp/server.ts",
    lineNumber: 112,
    severity: "info",
    body: "All MCP tool handlers enforce actor scopes and validate structured payloads cleanly.",
    reviewLeaseId: reviewLease3.leaseId,
  });
  await stub.releaseReview({
    workItemId: item3.id,
    actorId: "reviewer-omega",
    actorRole: "reviewer_agent",
    leaseId: reviewLease3.leaseId,
    reason: "seed_complete",
  });

  const item4 = await stub.registerWorkItem({
    projectId: project.id,
    projectKey: project.key,
    type: "feature",
    title: "Add ETag conditional caching to GitHub REST client",
    specMarkdown: [
      "Support `If-None-Match` ETag headers in the GitHub App REST client to preserve installation API rate limits.",
    ].join("\n"),
    acceptanceCriteria: [
      "Cache response payloads keyed by URL and installation ID",
      "Return cached body on 304 Not Modified without consuming rate limit",
    ],
    priority: 1,
    targetRepoId: repository.id,
    labels: ["github", "perf"],
    budget: project.defaultBudget,
    trustBoundaryGlobs: project.trustBoundaryGlobs,
    createdBy: "human-admin",
  });
  const lease4 = await stub.claimTask({
    workItemId: item4.id,
    actorId: "builder-alpha",
    ttlSeconds: 1200,
  });
  await stub.saveCheckpoint({
    workItemId: item4.id,
    actorId: "builder-alpha",
    fencingToken: lease4.fencingToken,
    summary: "Added conditional If-None-Match header injection and ETag cache table",
    decisions: ["Key ETag entries by installationId + request path"],
    filesTouched: ["src/vcs/providers/github/client.ts"],
    gitBranch: "feat/core-4",
    gitHeadSha: "d400c0re40000004",
    nextStep: "Handle 304 response hydration and add unit tests",
    turnsUsedDelta: 12,
    costUsdDelta: 0.38,
  });
  await stub.saveCheckpoint({
    workItemId: item4.id,
    actorId: "builder-alpha",
    fencingToken: lease4.fencingToken,
    summary: "Implemented 304 cache hit path and rate-limit header logging",
    decisions: ["Skip cache write on non-GET mutations"],
    filesTouched: ["src/vcs/providers/github/client.ts", "test/github.test.ts"],
    gitBranch: "feat/core-4",
    gitHeadSha: "d400c0re40000005",
    nextStep: "Run github.test.ts suite and open PR",
    turnsUsedDelta: 16,
    costUsdDelta: 0.54,
  });

  const item5 = await stub.registerWorkItem({
    projectId: project.id,
    projectKey: project.key,
    type: "bug",
    title: "Fix diamond DAG unlock ordering under concurrent merge",
    specMarkdown: [
      "Ensure downstream items in a diamond dependency graph only transition to `ready` once all parent blockers are `done`.",
    ].join("\n"),
    acceptanceCriteria: [
      "Downstream node stays blocked when only one of two parents merges",
      "Final parent merge atomically unlocks downstream node inside DO transactionSync",
    ],
    priority: 1,
    targetRepoId: repository.id,
    labels: ["dag", "do"],
    budget: project.defaultBudget,
    trustBoundaryGlobs: project.trustBoundaryGlobs,
    createdBy: "triage-bot",
  });
  await stub.claimTask({
    workItemId: item5.id,
    actorId: "builder-beta",
    ttlSeconds: 1200,
  });

  const item6 = await stub.registerWorkItem({
    projectId: project.id,
    projectKey: project.key,
    type: "feature",
    title: "Wire WebSocket live board push notifications",
    specMarkdown: [
      "Broadcast work item transitions, lease heartbeats, and gate decisions over hibernatable Durable Object WebSockets.",
    ].join("\n"),
    acceptanceCriteria: [
      "DO broadcasts typed BoardEvent JSON frames on every state mutation",
      "UI reconnects cleanly with exponential backoff on transient socket drops",
    ],
    priority: 1,
    targetRepoId: repository.id,
    labels: ["realtime", "ws"],
    budget: project.defaultBudget,
    trustBoundaryGlobs: project.trustBoundaryGlobs,
    blockerIds: [item2.id],
    createdBy: "human-admin",
  });

  await stub.registerWorkItem({
    projectId: project.id,
    projectKey: project.key,
    type: "chore",
    title: "Run multi-agent soak verification suite",
    specMarkdown: [
      "Execute end-to-end 12-item multi-agent soak harness validating zero split-brain leases and full D1/DO parity.",
    ].join("\n"),
    acceptanceCriteria: [
      "Zero duplicate active leases under concurrent claim races",
      "D1 telemetry totals match exact sum of accepted agent checkpoints",
    ],
    priority: 2,
    targetRepoId: repository.id,
    labels: ["qa", "soak"],
    budget: project.defaultBudget,
    trustBoundaryGlobs: project.trustBoundaryGlobs,
    blockerIds: [item3.id, item6.id],
    createdBy: "triage-bot",
  });

  const item8 = await stub.registerWorkItem({
    projectId: project.id,
    projectKey: project.key,
    type: "bug",
    title: "Investigate flaky webhook signature retry loop",
    specMarkdown: [
      "Diagnose intermittent HMAC-SHA256 webhook verification failures causing queue retries and repeated workflow triggers.",
    ].join("\n"),
    acceptanceCriteria: [
      "Verify raw request ArrayBuffer bytes are hashed prior to JSON parsing",
      "Prevent duplicate delivery retries from creating divergent state",
    ],
    priority: 0,
    targetRepoId: repository.id,
    labels: ["webhooks", "incident"],
    budget: {
      maxAttempts: 3,
      maxFixRounds: 3,
      maxAgentTurns: 30,
      maxCostUsd: 2.0,
    },
    trustBoundaryGlobs: project.trustBoundaryGlobs,
    createdBy: "triage-bot",
  });
  const lease8 = await stub.claimTask({
    workItemId: item8.id,
    actorId: "builder-alpha",
    ttlSeconds: 1200,
  });
  await stub.saveCheckpoint({
    workItemId: item8.id,
    actorId: "builder-alpha",
    fencingToken: lease8.fencingToken,
    summary: "Captured raw UTF-8 payload byte lengths around X-Hub-Signature-256 verifier",
    decisions: ["Preserve raw body ArrayBuffer before parsing webhook envelope"],
    filesTouched: ["src/vcs/providers/github/webhook.ts"],
    gitBranch: "fix/core-8",
    gitHeadSha: "e800c0re80000008",
    nextStep: "Replay failing delivery fixture against queue consumer",
    turnsUsedDelta: 14,
    costUsdDelta: 0.85,
  });
  await stub.saveCheckpoint({
    workItemId: item8.id,
    actorId: "builder-alpha",
    fencingToken: lease8.fencingToken,
    summary:
      "Retry storm consumed remaining turn and USD budget while replaying non-normalized line endings",
    decisions: [
      "Identified CRLF payload re-serialization in test harness causing signature drift",
    ],
    filesTouched: ["src/vcs/providers/github/webhook.ts", "src/workflows/reconcile.ts"],
    gitBranch: "fix/core-8",
    gitHeadSha: "e800c0re80000009",
    nextStep: "Human review needed to reset quarantine budget and finish regression test",
    turnsUsedDelta: 19,
    costUsdDelta: 1.45,
  });

  return {
    ok: true,
    seeded: true,
    projectId: project.id,
  };
}
