export {};

interface AppOptionalEnv {
  SETTINGS_ENCRYPTION_KEY?: string;
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  DEV_BYPASS_AUTH?: string;
  ALERT_WEBHOOK_URL?: string;
  READY_TASK_WEBHOOK_URL?: string;
  R2_PUBLIC_HOST?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  PUSH_ALLOWED_HOSTS?: string;
  TEST_MIGRATIONS?: Array<{ name: string; queries: string[] }>;
}

declare global {
  interface Env extends AppOptionalEnv {}

  namespace Cloudflare {
    interface Env extends AppOptionalEnv {}
  }
}
