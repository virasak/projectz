import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import readmeRaw from "../README.md?raw";
import {
  CreateActorInputSchema,
  RequiredScopeSchema,
  WorkItemBudgetSchema,
} from "../src/domain/schemas";
import { reconcilePersistedSnapshot } from "../src/domain/state-machine";
import type { AuthenticatedActor } from "../src/domain/types";
import { DomainError } from "../src/lib/errors";
import { parseJsonWithSchema } from "../src/lib/json";
import { handleMcpRequest } from "../src/mcp/server";
import mcpServerSource from "../src/mcp/server.ts?raw";
import wranglerJsoncRaw from "../wrangler.jsonc?raw";

const skillFiles = import.meta.glob<string>("../skills/*/SKILL.md", {
  query: "?raw",
  import: "default",
  eager: true,
});

const SKILL_TOOL_PREFIXES = [
  "get",
  "list",
  "search",
  "create",
  "update",
  "claim",
  "renew",
  "save",
  "pause",
  "resume",
  "declare",
  "submit",
  "record",
  "request",
  "poll",
  "send",
  "ack",
].join("|");

const WranglerConfigSectionSchema = z.object({
  d1_databases: z
    .array(
      z.object({
        binding: z.string(),
        database_name: z.string(),
        database_id: z.string(),
        preview_database_id: z.string().optional(),
      })
    )
    .optional(),
  r2_buckets: z
    .array(
      z.object({
        binding: z.string(),
        bucket_name: z.string(),
      })
    )
    .optional(),
  queues: z
    .object({
      producers: z
        .array(
          z.object({
            binding: z.string(),
            queue: z.string(),
          })
        )
        .optional(),
    })
    .optional(),
  vars: z.record(z.string(), z.unknown()).optional(),
});

const WranglerConfigSchema = WranglerConfigSectionSchema.extend({
  previews: WranglerConfigSectionSchema.optional(),
});

const McpToolErrorResultSchema = z.object({
  result: z.object({
    isError: z.literal(true),
    content: z.array(
      z.object({
        type: z.string(),
        text: z.string(),
      })
    ),
  }),
});

const McpToolErrorBodySchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
  }),
});

function extractRegisteredMcpTools(source: string): string[] {
  const tools: string[] = [];
  for (const match of source.matchAll(/server\.registerTool\(\s*"([^"]+)"/g)) {
    const name = match[1];
    if (name) {
      tools.push(name);
    }
  }
  return tools;
}

function extractReadmeMcpRows(readme: string): Array<{ tool: string; scope: string }> {
  const sectionMatch = /(?:^|\r?\n)## Remote MCP server\r?\n([\s\S]*?)(?=\r?\n## |$)/.exec(readme);
  expect(sectionMatch).not.toBeNull();
  const sectionBody = sectionMatch?.[1] ?? "";
  const rows: Array<{ tool: string; scope: string }> = [];
  for (const match of sectionBody.matchAll(/\|\s*`([a-z_]+)`\s*\|\s*`([a-z]+:[a-z]+)`\s*\|/g)) {
    const tool = match[1];
    const scope = match[2];
    if (tool && scope) {
      rows.push({ tool, scope });
    }
  }
  return rows;
}

function stripJsoncComments(raw: string): string {
  return raw.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (match) =>
    match.startsWith('"') ? match : ""
  );
}

async function parseMcpHttpResponse(
  response: Response
): Promise<{ rawText: string; payload: unknown }> {
  const contentType = response.headers.get("Content-Type") ?? "";
  const rawText = await response.text();
  if (contentType.includes("text/event-stream")) {
    const dataLines: string[] = [];
    for (const line of rawText.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      } else if (line.trim() === "" && dataLines.length > 0) {
        break;
      }
    }
    if (dataLines.length === 0) {
      throw new Error(`No SSE data frame found in MCP response: ${rawText}`);
    }
    return {
      rawText,
      payload: JSON.parse(dataLines.join("\n")),
    };
  }
  return {
    rawText,
    payload: JSON.parse(rawText),
  };
}

describe("hardening guardrails", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps registered MCP tools in sync with README.md and skills/*/SKILL.md", () => {
    const registeredTools = extractRegisteredMcpTools(mcpServerSource);
    expect(registeredTools).toHaveLength(26);
    const registeredToolSet = new Set(registeredTools);
    expect(registeredToolSet.size).toBe(registeredTools.length);

    const readmeRows = extractReadmeMcpRows(readmeRaw);
    expect(readmeRows).toHaveLength(registeredTools.length);
    const readmeToolSet = new Set(readmeRows.map((row) => row.tool));
    expect(readmeToolSet).toEqual(registeredToolSet);

    for (const row of readmeRows) {
      expect(
        RequiredScopeSchema.safeParse(row.scope).success,
        `README MCP scope '${row.scope}' for '${row.tool}' must be a valid RequiredScope`
      ).toBe(true);
    }

    const skillEntries = Object.entries(skillFiles);
    expect(skillEntries.length).toBeGreaterThan(0);

    const skillToolRegex = new RegExp(`\`((?:${SKILL_TOOL_PREFIXES})_[a-z0-9_]+)\``, "g");
    const referencedTools: Array<{ file: string; tool: string }> = [];
    for (const [filePath, content] of skillEntries) {
      for (const match of content.matchAll(skillToolRegex)) {
        const tool = match[1];
        if (tool) {
          referencedTools.push({ file: filePath, tool });
        }
      }
    }

    expect(referencedTools.length).toBeGreaterThan(0);
    for (const { file, tool } of referencedTools) {
      expect(
        registeredToolSet.has(tool),
        `${file} references unregistered MCP tool '${tool}'`
      ).toBe(true);
    }
  });

  it("enforces closed actor scope validation and boundary JSON/snapshot parsing", () => {
    expect(
      CreateActorInputSchema.safeParse({
        displayName: "bad",
        role: "builder_agent",
        scopes: ["task:write"],
      }).success
    ).toBe(false);

    expect(
      CreateActorInputSchema.safeParse({
        displayName: "ok",
        role: "builder_agent",
        scopes: ["tasks:write", "tasks:*"],
      }).success
    ).toBe(true);

    let thrown: unknown;
    try {
      parseJsonWithSchema("{broken", WorkItemBudgetSchema, "test");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(DomainError);
    expect(thrown).not.toBeInstanceOf(SyntaxError);
    if (thrown instanceof DomainError) {
      expect(thrown.code).toBe("BAD_REQUEST");
    }

    expect(() => reconcilePersistedSnapshot("{broken", { leaseExpiresAt: null })).toThrow(
      "Invalid persisted work item snapshot"
    );

    expect(() =>
      reconcilePersistedSnapshot(JSON.stringify({ value: "ready", context: { bad: true } }), {
        leaseExpiresAt: null,
      })
    ).toThrow("Invalid persisted work item snapshot");
  });

  it("isolates preview resources and keeps DEV_BYPASS_AUTH disabled in wrangler.jsonc", () => {
    const stripped = stripJsoncComments(wranglerJsoncRaw);
    const parsed = WranglerConfigSchema.parse(JSON.parse(stripped));

    expect(parsed.vars?.APP_BASE_URL).toBe("https://projectz.virasak.com");
    expect(parsed.vars?.DEV_BYPASS_AUTH).toBeUndefined();
    expect(parsed.previews?.vars?.DEV_BYPASS_AUTH).toBeUndefined();
    expect(parsed.previews?.vars?.APP_BASE_URL).not.toBe(parsed.vars?.APP_BASE_URL);

    const prodD1Ids = new Set((parsed.d1_databases ?? []).map((db) => db.database_id));
    const prodD1Names = new Set((parsed.d1_databases ?? []).map((db) => db.database_name));
    const previewD1s = parsed.previews?.d1_databases ?? [];
    expect(previewD1s.length).toBeGreaterThan(0);
    for (const previewDb of previewD1s) {
      expect(prodD1Ids.has(previewDb.database_id)).toBe(false);
      expect(prodD1Names.has(previewDb.database_name)).toBe(false);
    }

    const prodBuckets = new Set((parsed.r2_buckets ?? []).map((bucket) => bucket.bucket_name));
    const previewBuckets = parsed.previews?.r2_buckets ?? [];
    expect(previewBuckets.length).toBeGreaterThan(0);
    for (const previewBucket of previewBuckets) {
      expect(prodBuckets.has(previewBucket.bucket_name)).toBe(false);
    }

    const prodQueues = new Set((parsed.queues?.producers ?? []).map((q) => q.queue));
    const previewQueues = parsed.previews?.queues?.producers ?? [];
    expect(previewQueues.length).toBeGreaterThan(0);
    for (const previewQueue of previewQueues) {
      expect(prodQueues.has(previewQueue.queue)).toBe(false);
    }
  });

  it("redacts unexpected internal errors in MCP tool responses", async () => {
    vi.spyOn(env.DB, "prepare").mockImplementationOnce(() => {
      throw new Error("D1_SECRET_TABLE_LEAK: internal detail");
    });

    const actor: AuthenticatedActor = {
      id: "guardrail-actor",
      displayName: "Guardrail Actor",
      role: "builder_agent",
      scopes: ["tasks:read"],
      authSource: "bearer",
    };

    const request = new Request("https://example.com/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "list_ready_tasks",
          arguments: {
            projectId: "proj-guardrail",
          },
        },
      }),
    });

    const response = await handleMcpRequest(request, env, actor);
    expect(response.status).toBe(200);

    const { rawText, payload } = await parseMcpHttpResponse(response);
    expect(rawText).not.toContain("D1_SECRET_TABLE_LEAK");

    const parsedRpc = McpToolErrorResultSchema.parse(payload);
    expect(parsedRpc.result.isError).toBe(true);
    const firstText = parsedRpc.result.content[0]?.text;
    expect(firstText).toBeDefined();
    if (firstText !== undefined) {
      const errorBody = McpToolErrorBodySchema.parse(JSON.parse(firstText));
      expect(errorBody.error.code).toBe("INTERNAL_ERROR");
      expect(errorBody.error.message).toBe("Internal server error");
    }
  });
});
