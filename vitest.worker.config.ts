import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["worker-client/test/**/*.test.ts"],
    setupFiles: ["./worker-client/test/setup-agent-process.ts"],
    environment: "node",
    coverage: {
      provider: "v8",
      enabled: false,
      reportsDirectory: "coverage/worker-client",
      reporter: ["text", "json-summary", "lcov"],
      include: ["worker-client/src/**/*.ts"],
      exclude: ["**/*.d.ts", "**/*.test.ts"],
    },
  },
});
