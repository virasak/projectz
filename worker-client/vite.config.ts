import { chmodSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const nodeBuiltins = new Set([...builtinModules, ...builtinModules.map((mod) => `node:${mod}`)]);

function executableCliPlugin(): Plugin {
  return {
    name: "worker-cli-executable",
    writeBundle(options) {
      const outDir = options.dir ? path.resolve(options.dir) : path.resolve(__dirname, "dist");
      chmodSync(path.join(outDir, "cli.js"), 0o755);
      const reviewerCliPath = path.join(outDir, "reviewer-cli.js");
      writeFileSync(
        reviewerCliPath,
        [
          "#!/usr/bin/env node",
          'process.env.PROJECTZ_DEFAULT_ROLE ??= "reviewer";',
          'await import("./cli.js");',
          "",
        ].join("\n"),
        "utf8"
      );
      chmodSync(reviewerCliPath, 0o755);
      const triageCliPath = path.join(outDir, "triage-cli.js");
      writeFileSync(
        triageCliPath,
        [
          "#!/usr/bin/env node",
          'process.env.PROJECTZ_DEFAULT_ROLE ??= "triage";',
          'await import("./cli.js");',
          "",
        ].join("\n"),
        "utf8"
      );
      chmodSync(triageCliPath, 0o755);
    },
  };
}

export default defineConfig({
  root: path.resolve(__dirname),
  plugins: [executableCliPlugin()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "node22",
    lib: {
      entry: path.resolve(__dirname, "src/cli.ts"),
      formats: ["es"],
      fileName: () => "cli.js",
    },
    rollupOptions: {
      external: (id) => nodeBuiltins.has(id),
      output: {
        banner: "#!/usr/bin/env node",
        inlineDynamicImports: true,
      },
    },
    minify: false,
    sourcemap: false,
  },
});
