export {};

interface AppOptionalEnv {
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_WEBHOOK_SECRET?: string;
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  DEV_BYPASS_AUTH?: string;
  ALERT_WEBHOOK_URL?: string;
  READY_TASK_WEBHOOK_URL?: string;
  R2_PUBLIC_HOST?: string;
  TEST_MIGRATIONS?: Array<{ name: string; queries: string[] }>;
}

declare global {
  interface Env extends AppOptionalEnv {}

  namespace Cloudflare {
    interface Env extends AppOptionalEnv {}
  }
}
