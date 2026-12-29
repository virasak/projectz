import solid from "@solidjs/vite-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [solid()],
  resolve: {
    conditions: ["module", "development", "browser"],
    dedupe: ["solid-js", "@solidjs/web", "@xstate/solid"],
  },
  test: {
    environment: "jsdom",
    include: ["test/web-*.test.tsx", "web/src/**/*.test.ts"],
    coverage: {
      provider: "v8",
      enabled: false,
      reportsDirectory: "coverage/web",
      reporter: ["text", "json-summary", "lcov"],
      include: ["web/src/**/*.{ts,tsx}"],
      exclude: ["**/*.d.ts", "**/*.test.{ts,tsx}"],
    },
    server: {
      deps: {
        inline: [/@xstate\/solid/, /@ui-sdk\/solid/, /solid-js/, /@solidjs\/web/],
      },
    },
  },
});
