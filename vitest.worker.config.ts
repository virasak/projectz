import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["worker-client/test/**/*.test.ts"],
    environment: "node",
  },
});
