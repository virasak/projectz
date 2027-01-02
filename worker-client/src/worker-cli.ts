import { resolveCliVersion } from "./cli-version";
import { runSupervisorCli } from "./supervisor";

runSupervisorCli(process.argv.slice(2), { version: resolveCliVersion() })
  .then((exitCode) => {
    process.exitCode = exitCode;
  })
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`projectz-worker error: ${message}\n`);
    process.exitCode = 1;
  });
