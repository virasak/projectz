import type { WorkerAgentRuntime } from "../../../src/domain/worker-protocol";
import { acpAdapter } from "./acp";
import { agyAdapter } from "./agy";
import { claudeAdapter } from "./claude";
import { codexAdapter } from "./codex";
import { customAdapter } from "./custom";
import { grokAdapter } from "./grok";
import type { CodingAgentAdapter } from "./types";

export type AnyCodingAgentAdapter = {
  [K in WorkerAgentRuntime]: CodingAgentAdapter<K>;
}[WorkerAgentRuntime];

export const AGENT_ADAPTERS: { [K in WorkerAgentRuntime]: CodingAgentAdapter<K> } = {
  agy: agyAdapter,
  claude: claudeAdapter,
  codex: codexAdapter,
  grok: grokAdapter,
  get acp() {
    return acpAdapter;
  },
  custom: customAdapter,
};

export function isWorkerAgentRuntime(runtime: string): runtime is WorkerAgentRuntime {
  return Object.hasOwn(AGENT_ADAPTERS, runtime);
}

export function getCodingAgentAdapter<TRuntime extends WorkerAgentRuntime>(
  runtime: TRuntime
): CodingAgentAdapter<TRuntime>;
export function getCodingAgentAdapter(runtime: string): AnyCodingAgentAdapter | null;
export function getCodingAgentAdapter(runtime: string): AnyCodingAgentAdapter | null {
  return isWorkerAgentRuntime(runtime) ? AGENT_ADAPTERS[runtime] : null;
}

export function listCodingAgentRuntimes(): WorkerAgentRuntime[] {
  return Object.values(AGENT_ADAPTERS).map((adapter) => adapter.id);
}
