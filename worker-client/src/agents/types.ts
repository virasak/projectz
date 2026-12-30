import type { ChildProcess } from "node:child_process";
import type { UsageReportInput } from "../../../src/domain/schemas";
import type { WorkerAgentRuntime } from "../../../src/domain/worker-protocol";
import type { WorkerLogger } from "../logger";
import type { UsageStreamParser } from "../usage-parser";

export interface SpawnCommandContext {
  prompt: string;
  workItemId: string;
  itemKey: string;
  projectId: string;
  projectKey: string;
  branch: string;
  repoDir: string;
  mcpServer?: string | null;
  model?: string | null;
  fencingToken: number | null;
  reviewedSha?: string | null;
  baseSha?: string | null;
  frozenDefaultSha?: string | null;
  reviewFocus?: string | null;
}

export interface SpawnCommandSpec {
  bin: string;
  args: string[];
}

export interface ParsedLineResult {
  logLine: string | null;
}

export interface CodingAgentCommandConfig {
  agentBin?: string;
  agentArgs: readonly string[];
  customCmd?: string;
  model?: string;
  effort?: string;
}

export interface CodingAgentConfigInput {
  customCmd?: string;
}

export interface AgentStartupConfig {
  agentBin?: string;
  customCmd?: string;
  model?: string;
  effort?: string;
  dryRun: boolean;
}

export interface AgentExecFileResult {
  stdout: string;
  stderr: string;
}

export interface AgentCommandLookup {
  commandExists(command: string): boolean;
}

export interface AgentProcessAccess extends AgentCommandLookup {
  execFile(
    file: string,
    args: readonly string[],
    options: { timeout: number }
  ): Promise<AgentExecFileResult>;
}

export interface UsageEventSink {
  captureModel(value: unknown, onlyIfUnset?: boolean): void;
  captureEffort(value: unknown, onlyIfUnset?: boolean): void;
  incrementTurns(delta?: number): void;
  applyTurnUsage(usageObj: Record<string, unknown>): boolean;
  applyTurnCost(cost: number | null): void;
  applyFinalSummary(event: Record<string, unknown>): void;
}

export interface AgentSpawnHandle {
  pid: number | null;
  completion: Promise<{
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    error?: Error;
    usage?: UsageReportInput;
  }>;
  terminate: (signal?: NodeJS.Signals) => void;
}

export interface AgentSpawnContext {
  runId: string;
  command: SpawnCommandSpec;
  cwd: string;
  env: NodeJS.ProcessEnv;
  prompt: string;
  workItemId: string;
  itemKey: string;
  mcpServer: string;
  mcpUrl: string;
  authToken?: string;
  devActorId?: string;
  model: string | null;
  effort: string | null;
  reviewFocus: string | null;
  usageParser: UsageStreamParser;
  logger: WorkerLogger;
  signalProcessGroup: (child: Pick<ChildProcess, "pid" | "kill">, signal: NodeJS.Signals) => void;
  attachLineStream: (
    stream: NodeJS.ReadableStream | null,
    onLine: (line: string) => void
  ) => () => void;
}

export interface CodingAgentAdapter<TRuntime extends WorkerAgentRuntime = WorkerAgentRuntime> {
  readonly id: TRuntime;
  readonly supportsEffort: boolean;
  readonly preservesRoleTokenEnv: boolean;
  readonly dryRunPlaceholderBin?: string;
  readonly validateConfig?: (config: CodingAgentConfigInput) => string | null;
  spawnProcess(context: AgentSpawnContext): AgentSpawnHandle;
  collectInspectWarnings(config: AgentStartupConfig, lookup: AgentCommandLookup): string[];
  validateStartup(config: AgentStartupConfig, access: AgentProcessAccess): Promise<void>;
  buildCommand(config: CodingAgentCommandConfig, context: SpawnCommandContext): SpawnCommandSpec;
  handleUsageEvent(
    event: Record<string, unknown>,
    rawLine: string,
    sink: UsageEventSink
  ): ParsedLineResult;
}
