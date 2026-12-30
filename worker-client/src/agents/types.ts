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
  buildCommand(config: CodingAgentCommandConfig, context: SpawnCommandContext): SpawnCommandSpec;
  handleUsageEvent(
    event: Record<string, unknown>,
    rawLine: string,
    sink: UsageEventSink
  ): ParsedLineResult;
}
