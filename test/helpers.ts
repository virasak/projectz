import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { z } from "zod";
import type { ActorRole, ActorScope, WorkItemBudget } from "../src/domain/types";
import { createActor, createProject } from "../src/services/work-items";

export async function applyTestMigrations(): Promise<void> {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS ?? []);
}

export async function seedProject(options?: {
  key?: string;
  name?: string;
  defaultBudget?: Partial<WorkItemBudget>;
  trustBoundaryGlobs?: string[];
}) {
  return createProject(env.DB, {
    key: options?.key ?? "PROJ",
    name: options?.name ?? "Agent PM Test Project",
    description: "Integration test project",
    defaultBudget: options?.defaultBudget,
    trustBoundaryGlobs: options?.trustBoundaryGlobs ?? ["src/auth/**", "migrations/*.sql"],
  });
}

export async function seedActor(options: {
  id?: string;
  displayName: string;
  role: ActorRole;
  scopes: ActorScope[];
}) {
  return createActor(env.DB, options);
}

const JsonRpcResponseSchema = z.object({
  jsonrpc: z.string(),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  result: z.unknown().optional(),
  error: z
    .object({
      code: z.number(),
      message: z.string(),
      data: z.unknown().optional(),
    })
    .optional(),
});

export type JsonRpcEnvelope = z.infer<typeof JsonRpcResponseSchema>;

export async function parseJsonResponse<T>(
  response: Response,
  schema: z.ZodType<T>
): Promise<T> {
  const raw: unknown = await response.json();
  return schema.parse(raw);
}

function extractFirstSseDataPayload(sseText: string): unknown {
  const lines = sseText.split(/\r?\n/);
  const dataLines: string[] = [];
  for (const line of lines) {
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    } else if (line.trim() === "" && dataLines.length > 0) {
      break;
    }
  }
  if (dataLines.length === 0) {
    throw new Error(`No SSE data frame found in MCP response: ${sseText}`);
  }
  return JSON.parse(dataLines.join("\n"));
}

export async function callMcp(
  method: string,
  params: Record<string, unknown>,
  options?: {
    token?: string;
    devActorId?: string;
    id?: number | string;
    protocolVersion?: string;
  }
): Promise<{ status: number; body: JsonRpcEnvelope }> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (options?.protocolVersion) {
    headers["MCP-Protocol-Version"] = options.protocolVersion;
  }
  if (options?.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  if (options?.devActorId) {
    headers["X-Dev-Actor-Id"] = options.devActorId;
  }

  const response = await SELF.fetch("https://example.com/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: options?.id ?? 1,
      method,
      params,
    }),
  });

  const contentType = response.headers.get("Content-Type") ?? "";
  if (contentType.includes("text/event-stream")) {
    const text = await response.text();
    const raw = extractFirstSseDataPayload(text);
    return {
      status: response.status,
      body: JsonRpcResponseSchema.parse(raw),
    };
  }

  if (response.status >= 400 && !contentType.includes("application/json")) {
    const text = await response.text();
    throw new Error(`Unexpected MCP HTTP ${response.status}: ${text}`);
  }

  const raw: unknown = await response.json();
  return {
    status: response.status,
    body: JsonRpcResponseSchema.parse(raw),
  };
}
