import { chmodSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const nodeBuiltins = new Set([...builtinModules, ...builtinModules.map((mod) => `node:${mod}`)]);

function executableWorkerCliPlugin(): Plugin {
  return {
    name: "projectz-worker-cli-executable",
    writeBundle(options) {
      const outDir = options.dir ? path.resolve(options.dir) : path.resolve(__dirname, "dist");
      chmodSync(path.join(outDir, "worker-cli.js"), 0o755);
    },
  };
}

export default defineConfig({
  root: path.resolve(__dirname),
  plugins: [executableWorkerCliPlugin()],
  build: {
    outDir: "dist",
    emptyOutDir: false,
    target: "node22",
    lib: {
      entry: path.resolve(__dirname, "src/worker-cli.ts"),
      formats: ["es"],
      fileName: () => "worker-cli.js",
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
