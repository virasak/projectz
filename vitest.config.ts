import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrationsPath = path.join(__dirname, "migrations");
  const migrations = await readD1Migrations(migrationsPath);

  return {
    test: {
      include: ["test/**/*.test.ts"],
      coverage: {
        provider: "v8",
        enabled: false,
        reportsDirectory: "coverage/worker",
        reporter: ["text", "json-summary", "lcov"],
        include: ["src/**/*.ts"],
        exclude: ["**/*.d.ts", "**/*.test.ts"],
        thresholds: {
          "src/domain/**": {
            statements: 87,
            branches: 79,
            functions: 92,
            lines: 87,
          },
          "src/services/**": {
            statements: 84,
            branches: 71,
            functions: 89,
            lines: 84,
          },
        },
      },
    },
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            DEV_BYPASS_AUTH: "true",
            SETTINGS_ENCRYPTION_KEY: "test-settings-encryption-key-32bytes!",
          },
        },
      }),
    ],
  };
});
