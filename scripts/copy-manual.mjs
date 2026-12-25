import { cpSync, copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const MANUAL_FILES = ["index.html", "manual.css", "manual.js"];
export const MANUAL_DIRS = ["assets"];
export const EXCLUDED_FILES = new Set(["seed-manual-demo.mjs"]);

export function copyManual({
  sourceDir = path.join(REPO_ROOT, "docs", "manual"),
  destDir = path.join(REPO_ROOT, "web", "dist", "manual"),
} = {}) {
  if (!existsSync(sourceDir)) {
    throw new Error(`Manual source directory does not exist: ${sourceDir}`);
  }

  rmSync(destDir, { recursive: true, force: true });
  mkdirSync(destDir, { recursive: true });

  for (const filename of MANUAL_FILES) {
    if (EXCLUDED_FILES.has(filename)) {
      continue;
    }
    const src = path.join(sourceDir, filename);
    if (!existsSync(src)) {
      throw new Error(`Required manual file is missing: ${src}`);
    }
    copyFileSync(src, path.join(destDir, filename));
  }

  for (const dirname of MANUAL_DIRS) {
    const src = path.join(sourceDir, dirname);
    if (!existsSync(src)) {
      throw new Error(`Required manual directory is missing: ${src}`);
    }
    cpSync(src, path.join(destDir, dirname), {
      recursive: true,
      filter: (entry) => !EXCLUDED_FILES.has(path.basename(entry)),
    });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  copyManual();
}
