import { parseWorkerCliArgs } from "./config";
import { createConsoleWorkerLogger } from "./logger";
import { WorkerClientRunner } from "./runner";

export async function runWorkerCli(argv: readonly string[]): Promise<number> {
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
