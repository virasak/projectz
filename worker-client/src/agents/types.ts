import type { WorkerAgentRuntime } from "../../../src/domain/worker-protocol";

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

export interface CodingAgentAdapter<TRuntime extends WorkerAgentRuntime = WorkerAgentRuntime> {
  readonly id: TRuntime;
  readonly supportsEffort: boolean;
  readonly preservesRoleTokenEnv: boolean;
  readonly dryRunPlaceholderBin?: string;
  readonly validateConfig?: (config: CodingAgentConfigInput) => string | null;
  collectInspectWarnings(config: AgentStartupConfig, lookup: AgentCommandLookup): string[];
  validateStartup(config: AgentStartupConfig, access: AgentProcessAccess): Promise<void>;
  buildCommand(config: CodingAgentCommandConfig, context: SpawnCommandContext): SpawnCommandSpec;
  handleUsageEvent(
    event: Record<string, unknown>,
    rawLine: string,
    sink: UsageEventSink
  ): ParsedLineResult;
}
