import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildManual, MANUAL_EXCLUDED_FILES } from "./build-docs.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function copyManual({
  docsDir = path.join(REPO_ROOT, "docs"),
  destDir = path.join(REPO_ROOT, "web", "dist", "manual"),
  slidesDestDir = path.join(path.dirname(destDir), "slides"),
  copySlides = true,
} = {}) {
  const result = buildManual({
    docsDir,
    outDir: destDir,
  });

  if (copySlides) {
    const slidesSourceDir = path.join(docsDir, "slides");
    if (!existsSync(slidesSourceDir)) {
      throw new Error(`Slides source directory does not exist: ${slidesSourceDir}`);
    }
    rmSync(slidesDestDir, { recursive: true, force: true });
    mkdirSync(slidesDestDir, { recursive: true });
    cpSync(slidesSourceDir, slidesDestDir, {
      recursive: true,
      filter: (entry) => !MANUAL_EXCLUDED_FILES.has(path.basename(entry)),
    });
  }

  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const result = copyManual();
  console.log(`Built and copied manual (${result.pagesBuilt} pages) and slides into web/dist/`);
}
