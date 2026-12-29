import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const METRICS = ["statements", "branches", "functions", "lines"];

export const SUITES = [
  {
    label: "Worker (src/)",
    config: "vitest.config.ts",
    summaryPath: "coverage/worker/coverage-summary.json",
    mode: "Enforced (src/domain/, src/services/)",
  },
  {
    label: "Worker Client (worker-client/src/)",
    config: "vitest.worker.config.ts",
    summaryPath: "coverage/worker-client/coverage-summary.json",
    mode: "Report-only",
  },
  {
    label: "Web SPA (web/src/)",
    config: "vitest.web.config.ts",
    summaryPath: "coverage/web/coverage-summary.json",
    mode: "Report-only",
  },
];

export const ENFORCED_SCOPES = [
  {
    label: "src/domain/**",
    prefix: "src/domain/",
  },
  {
    label: "src/services/**",
    prefix: "src/services/",
  },
];

export function normalizePosixPath(filePath) {
  return filePath.replaceAll("\\", "/");
}

export function matchesScopePrefix(filePath, prefix) {
  const normalized = normalizePosixPath(filePath);
  return normalized.startsWith(prefix) || normalized.includes(`/${prefix}`);
}

export function emptyTotals() {
  return {
    statements: { total: 0, covered: 0, skipped: 0, pct: 0 },
    branches: { total: 0, covered: 0, skipped: 0, pct: 0 },
    functions: { total: 0, covered: 0, skipped: 0, pct: 0 },
    lines: { total: 0, covered: 0, skipped: 0, pct: 0 },
  };
}

export function aggregateScopeTotals(summary, prefix) {
  const totals = emptyTotals();
  let matchedFiles = 0;

  for (const [key, entry] of Object.entries(summary)) {
    if (key === "total" || !entry || typeof entry !== "object") {
      continue;
    }
    if (!matchesScopePrefix(key, prefix)) {
      continue;
    }
    matchedFiles += 1;
    for (const metric of METRICS) {
      const m = entry[metric];
      if (!m || typeof m !== "object") {
        continue;
      }
      totals[metric].total += Number(m.total ?? 0);
      totals[metric].covered += Number(m.covered ?? 0);
      totals[metric].skipped += Number(m.skipped ?? 0);
    }
  }

  for (const metric of METRICS) {
    const { total, covered } = totals[metric];
    totals[metric].pct = total === 0 ? 0 : (covered / total) * 100;
  }

  return { matchedFiles, totals };
}

export function formatMetric(metric) {
  if (!metric || metric.total === 0) {
    return "n/a";
  }
  const pct = ((metric.covered / metric.total) * 100).toFixed(2);
  return `${pct}% (${metric.covered}/${metric.total})`;
}

export function readSummaryJson(filePath) {
  if (!existsSync(filePath)) {
    return null;
  }
  return JSON.parse(readFileSync(filePath, "utf8"));
}

export function buildCoverageSummaryMarkdown({ rootDir = REPO_ROOT } = {}) {
  const lines = [
    "### Test Coverage Summary",
    "",
    "| Suite | Config | Statements | Branches | Functions | Lines | Mode |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];

  let workerSummary = null;

  for (const suite of SUITES) {
    const fullPath = path.join(rootDir, suite.summaryPath);
    const summary = readSummaryJson(fullPath);
    if (suite.config === "vitest.config.ts") {
      workerSummary = summary;
    }

    if (!summary?.total) {
      lines.push(
        `| ${suite.label} | \`${suite.config}\` | _report not found_ | _report not found_ | _report not found_ | _report not found_ | ${suite.mode} |`
      );
      continue;
    }

    const row = METRICS.map((metric) => formatMetric(summary.total[metric])).join(" | ");
    lines.push(`| ${suite.label} | \`${suite.config}\` | ${row} | ${suite.mode} |`);
  }

  lines.push(
    "",
    "| Enforced Scope | Statements | Branches | Functions | Lines |",
    "| --- | --- | --- | --- | --- |"
  );

  for (const scope of ENFORCED_SCOPES) {
    if (!workerSummary) {
      lines.push(
        `| \`${scope.label}\` | _report not found_ | _report not found_ | _report not found_ | _report not found_ |`
      );
      continue;
    }

    const { matchedFiles, totals } = aggregateScopeTotals(workerSummary, scope.prefix);
    if (matchedFiles === 0) {
      lines.push(`| \`${scope.label}\` | n/a | n/a | n/a | n/a |`);
      continue;
    }

    const row = METRICS.map((metric) => formatMetric(totals[metric])).join(" | ");
    lines.push(`| \`${scope.label}\` | ${row} |`);
  }

  return `${lines.join("\n")}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.stdout.write(buildCoverageSummaryMarkdown());
}
