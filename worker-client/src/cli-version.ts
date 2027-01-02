import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { parseJsonWithSchema } from "../../src/lib/json";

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
