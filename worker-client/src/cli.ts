import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { parseWorkerCliArgs } from "./config";
import { createConsoleWorkerLogger } from "./logger";
import { WorkerClientRunner } from "./runner";

const PackageVersionSchema = z.object({
  version: z.string().trim().min(1),
});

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
        const parsed = PackageVersionSchema.safeParse(JSON.parse(readFileSync(pkgFile, "utf8")));
        if (parsed.success) {
          return parsed.data.version.startsWith("v")
            ? parsed.data.version
            : `v${parsed.data.version}`;
        }
      } catch {
        // Ignore malformed fallback package.json
      }
    }
  }

  return "unknown";
}

function isVersionRequest(argv: readonly string[]): boolean {
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) {
      continue;
    }
    if (token === "-h" || token === "--help") {
      return false;
    }
    if (token === "-v" || token === "--version") {
      return true;
    }
    if (
      token.startsWith("--") &&
      !token.includes("=") &&
      token !== "--once" &&
      token !== "--dry-run" &&
      token !== "--advisory"
    ) {
      i += 1;
    }
  }
  return false;
}

export async function runWorkerCli(argv: readonly string[]): Promise<number> {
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
  const runner = new WorkerClientRunner(parsed.config, { logger });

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
    process.stderr.write(`projectz-worker error: ${message}\n`);
    process.exitCode = 1;
  });
