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
    include: ["test/web-components.test.tsx"],
    server: {
      deps: {
        inline: [/@xstate\/solid/, /@ui-sdk\/solid/, /solid-js/, /@solidjs\/web/],
      },
    },
  },
});
