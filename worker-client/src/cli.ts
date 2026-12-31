import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { WorkerClientRole } from "../../src/domain/worker-protocol";
import { parseJsonWithSchema } from "../../src/lib/json";
import { ProjectzApiError } from "./api-client";
import {
  formatInspectedWorkerConfig,
  isVersionRequest,
  parseWorkerCliArgs,
  parseWorkerConfigArgs,
  parseWorkerSetupArgs,
  resolveSetupConnectConfig,
} from "./config";
import { runDeviceAuthSetup } from "./device-auth";
import { createConsoleWorkerLogger } from "./logger";
import { WorkerClientRunner } from "./runner";

const PackageVersionSchema = z.object({
  version: z.string().trim().min(1),
});

function roleCliName(role: WorkerClientRole | undefined): string {
  if (role === "pm") {
    return "projectz-pm";
  }
  if (role === "reviewer") {
    return "projectz-reviewer";
  }
  return "projectz-builder";
}

export function resolveCliVersion(entryPath: string = fileURLToPath(import.meta.url)): string {
  let cliDir: string;
  try {
    cliDir = path.dirname(realpathSync(entryPath));
  } catch {
    cliDir = path.dirname(path.resolve(entryPath));
  }

  const versionCandidates = [
    path.resolve(cliDir, "..", "VERSION"),
    path.resolve(cliDir, "VERSION"),
  ];
  for (const versionFile of versionCandidates) {
    if (existsSync(versionFile)) {
      const raw = readFileSync(versionFile, "utf8").trim();
      if (raw.length > 0) {
        return raw;
      }
    }
  }

  const pkgCandidates = [
    path.resolve(cliDir, "..", "..", "package.json"),
    path.resolve(cliDir, "..", "package.json"),
  ];
  for (const pkgFile of pkgCandidates) {
    if (existsSync(pkgFile)) {
      try {
        const parsed = parseJsonWithSchema(
          readFileSync(pkgFile, "utf8"),
          PackageVersionSchema,
          pkgFile
        );
        return parsed.version.startsWith("v") ? parsed.version : `v${parsed.version}`;
      } catch {
        // Ignore malformed fallback package.json
      }
    }
  }

  return "unknown";
}

export async function runWorkerSetupCli(argv: readonly string[]): Promise<number> {
  if (isVersionRequest(argv)) {
    process.stdout.write(`${resolveCliVersion()}\n`);
    return 0;
  }

  const parsed = parseWorkerSetupArgs(argv, process.env);
  if (parsed.help) {
    process.stdout.write(`${parsed.usage}\n`);
    return 0;
  }

  const { config } = parsed;
  const abortController = new AbortController();
  const handleSignal = (): void => {
    if (!abortController.signal.aborted) {
      abortController.abort();
    }
  };

  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);

  let result: Awaited<ReturnType<typeof runDeviceAuthSetup>>;
  try {
    result = await runDeviceAuthSetup({
      configDir: config.configDir,
      serverUrl: config.url,
      slug: config.slug,
      project: config.project,
      role: config.role,
      deviceName: config.name,
      hostname: config.hostname,
      lane: config.lane,
      runtime: config.runtime,
      reviewFocus: config.reviewFocus,
      isAdvisory: config.isAdvisory,
      clientVersion: resolveCliVersion(),
      expiresIn: config.expiresIn,
      forceNewKey: config.newKey,
      noQr: config.noQr,
      noWait: config.noWait,
      resume: config.resume,
      signal: abortController.signal,
    });
  } finally {
    process.off("SIGINT", handleSignal);
    process.off("SIGTERM", handleSignal);
  }

  if (result.status === "pending") {
    const cliName = roleCliName(config.role);
    process.stdout.write(
      `Pending session saved to: ${result.pendingFilePath}\nResume later with: ${cliName} setup --resume\n`
    );
    return 0;
  }

  if (!config.connect) {
    return 0;
  }

  const targetProject = result.tokenData.projectId ?? result.tokenData.projectKey ?? config.project;
  if (!targetProject) {
    process.stderr.write(
      `${roleCliName(config.role)} error: --connect requires a project (none was specified or assigned on approval).\n`
    );
    return 1;
  }

  const runnerConfig = resolveSetupConnectConfig(
    {
      setupConfig: config,
      serverUrl: result.serverUrl,
      project: targetProject,
      token: result.tokenData.token,
      slug: result.slug,
    },
    process.env
  );

  const logger = createConsoleWorkerLogger();
  const runner = new WorkerClientRunner(runnerConfig, {
    logger,
    version: resolveCliVersion(),
  });

  let shuttingDown = false;
  const handleRunnerSignal = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info("worker_signal_received", {
      clientId: runnerConfig.clientId,
      signal,
    });
    void runner.stop(`signal:${signal}`);
  };

  process.on("SIGINT", handleRunnerSignal);
  process.on("SIGTERM", handleRunnerSignal);

  try {
    const summary = await runner.start();
    logger.info("worker_shutdown_complete", {
      clientId: runnerConfig.clientId,
      completedCount: summary.completedCount,
      failedCount: summary.failedCount,
    });
    return summary.failedCount > 0 && summary.completedCount === 0 ? 1 : 0;
  } finally {
    process.off("SIGINT", handleRunnerSignal);
    process.off("SIGTERM", handleRunnerSignal);
  }
}

export async function runWorkerConfigCli(argv: readonly string[]): Promise<number> {
  if (isVersionRequest(argv)) {
    process.stdout.write(`${resolveCliVersion()}\n`);
    return 0;
  }

  const parsed = parseWorkerConfigArgs(argv, process.env);
  if (parsed.help) {
    process.stdout.write(`${parsed.usage}\n`);
    return 0;
  }

  const output = parsed.json
    ? JSON.stringify(parsed.config, null, 2)
    : formatInspectedWorkerConfig(parsed.config);
  process.stdout.write(`${output}\n`);
  return 0;
}

export async function runWorkerCli(argv: readonly string[]): Promise<number> {
  if (argv[0] === "setup") {
    return runWorkerSetupCli(argv.slice(1));
  }
  if (argv[0] === "config") {
    return runWorkerConfigCli(argv.slice(1));
  }

  if (isVersionRequest(argv)) {
    process.stdout.write(`${resolveCliVersion()}\n`);
    return 0;
  }

  const parsed = parseWorkerCliArgs(argv, process.env);
  if (parsed.help) {
    process.stdout.write(`${parsed.usage}\n`);
    return 0;
  }

  const logger = createConsoleWorkerLogger();
  const runner = new WorkerClientRunner(parsed.config, {
    logger,
    version: resolveCliVersion(),
  });

  let shuttingDown = false;
  const handleSignal = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info("worker_signal_received", {
      clientId: parsed.config.clientId,
      signal,
    });
    void runner.stop(`signal:${signal}`);
  };

  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);

  try {
    const summary = await runner.start();
    logger.info("worker_shutdown_complete", {
      clientId: parsed.config.clientId,
      completedCount: summary.completedCount,
      failedCount: summary.failedCount,
    });
    return summary.failedCount > 0 && summary.completedCount === 0 ? 1 : 0;
  } catch (error) {
    if (
      error instanceof ProjectzApiError &&
      error.status === 401 &&
      !parsed.config.token &&
      !parsed.config.devActorId
    ) {
      const cliName = roleCliName(parsed.config.role);
      process.stderr.write(
        `Hint: authorize this machine with: ${cliName} setup --url ${parsed.config.url}\n`
      );
    }
    throw error;
  } finally {
    process.off("SIGINT", handleSignal);
    process.off("SIGTERM", handleSignal);
  }
}

runWorkerCli(process.argv.slice(2))
  .then((exitCode) => {
    process.exitCode = exitCode;
  })
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`projectz-builder error: ${message}\n`);
    process.exitCode = 1;
  });
