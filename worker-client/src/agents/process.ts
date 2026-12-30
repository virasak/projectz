import { execFile as execFileCallback, spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { redactSecretText } from "../logger";
import type {
  AgentCommandLookup,
  AgentExecFileResult,
  AgentProcessAccess,
  AgentSpawnContext,
  AgentSpawnHandle,
  AgentStartupConfig,
  CodingAgentAdapter,
} from "./types";

const execFileAsync = promisify(execFileCallback);

export const MODEL_CATALOG_PROBE_TIMEOUT_MS = 20_000;

let defaultAgentProcessFactory: (() => AgentProcessAccess) | null = null;

export function redactExecutableToken(bin: string): string {
  return redactSecretText(bin);
}

export function missingExecutableMessage(bin: string, runtime: string): string {
  return `Runtime executable '${redactExecutableToken(bin)}' for runtime '${runtime}' was not found.`;
}

export function describeExecFailure(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  const stderr = "stderr" in error && typeof error.stderr === "string" ? error.stderr.trim() : "";
  const message = error.message.trim();
  if (stderr.length > 0 && !message.includes(stderr)) {
    return message.length > 0 ? `${message}: ${stderr}` : stderr;
  }
  return message.length > 0 ? message : "unknown error";
}

function isExecutableFile(filePath: string): boolean {
  try {
    if (!statSync(filePath).isFile()) {
      return false;
    }
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function commandExists(command: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (command.length === 0) {
    return false;
  }
  if (path.isAbsolute(command) || command.includes("/") || command.includes("\\")) {
    return isExecutableFile(command);
  }

  const pathValue = env.PATH ?? "";
  const seen = new Set<string>();
  for (const dir of pathValue.split(path.delimiter)) {
    if (dir.length === 0 || seen.has(dir)) {
      continue;
    }
    seen.add(dir);
    if (isExecutableFile(path.join(dir, command))) {
      return true;
    }
  }
  return false;
}

export async function execFileText(
  file: string,
  args: readonly string[],
  options: { timeout: number }
): Promise<AgentExecFileResult> {
  const result = await execFileAsync(file, [...args], {
    timeout: options.timeout,
    encoding: "utf8",
    maxBuffer: 1_048_576,
    windowsHide: true,
  });
  return {
    stdout: typeof result.stdout === "string" ? result.stdout : "",
    stderr: typeof result.stderr === "string" ? result.stderr : "",
  };
}

export function runtimeExecutable(
  config: Pick<AgentStartupConfig, "agentBin">,
  defaultBin: string
): string {
  return config.agentBin ?? defaultBin;
}

export function executableWarnings(
  runtime: string,
  bin: string,
  lookup: AgentCommandLookup
): string[] {
  return lookup.commandExists(bin) ? [] : [missingExecutableMessage(bin, runtime)];
}

export function executableStartupMethods(
  runtime: string,
  defaultBin: string
): {
  collectInspectWarnings: CodingAgentAdapter["collectInspectWarnings"];
  validateStartup: CodingAgentAdapter["validateStartup"];
} {
  return {
    collectInspectWarnings(config, lookup) {
      return executableWarnings(runtime, runtimeExecutable(config, defaultBin), lookup);
    },
    async validateStartup(config, access) {
      await assertRuntimeExecutable(runtime, runtimeExecutable(config, defaultBin), access);
    },
  };
}

export async function assertRuntimeExecutable(
  runtime: string,
  bin: string,
  lookup: AgentCommandLookup
): Promise<void> {
  const warning = executableWarnings(runtime, bin, lookup)[0];
  if (warning) {
    throw new Error(warning);
  }
}

export function createRealAgentProcess(): AgentProcessAccess {
  return {
    commandExists: (command) => commandExists(command),
    execFile: (file, args, options) => execFileText(file, args, options),
  };
}

/** Test suites replace the runner default so existing tests do not need agent binaries. */
export function setDefaultAgentProcessFactoryForTests(
  factory: (() => AgentProcessAccess) | null
): void {
  defaultAgentProcessFactory = factory;
}

export function createDefaultAgentProcess(): AgentProcessAccess {
  return (defaultAgentProcessFactory ?? createRealAgentProcess)();
}

export function spawnCliAgentProcess(context: AgentSpawnContext): AgentSpawnHandle {
  const child = spawn(context.command.bin, context.command.args, {
    cwd: context.cwd,
    env: context.env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });

  const flushStdout = context.attachLineStream(child.stdout, (line) => {
    const parsed = context.usageParser.handleLine(line);
    if (parsed.logLine !== null && parsed.logLine.length > 0) {
      context.logger.info("agent_stdout", {
        runId: context.runId,
        workItemId: context.workItemId,
        itemKey: context.itemKey,
        line: parsed.logLine,
      });
    }
  });

  const flushStderr = context.attachLineStream(child.stderr, (line) => {
    context.logger.warn("agent_stderr", {
      runId: context.runId,
      workItemId: context.workItemId,
      itemKey: context.itemKey,
      line,
    });
  });

  let settled = false;

  const completion: AgentSpawnHandle["completion"] = new Promise((resolve) => {
    const settle = (result: {
      exitCode: number | null;
      signal: NodeJS.Signals | null;
      error?: Error;
    }): void => {
      if (settled) {
        return;
      }
      settled = true;
      flushStdout();
      flushStderr();
      resolve({
        ...result,
        usage: context.usageParser.finalize(),
      });
    };

    child.once("error", (error) => {
      settle({ exitCode: null, signal: null, error });
    });

    child.once("close", (exitCode, signal) => {
      settle({ exitCode, signal });
    });
  });

  return {
    pid: child.pid ?? null,
    completion,
    terminate(signal = "SIGTERM") {
      if (!settled) {
        context.signalProcessGroup(child, signal);
      }
    },
  };
}
