export {};

declare global {
  interface Env {
    GITHUB_APP_ID?: string;
    GITHUB_APP_PRIVATE_KEY?: string;
    GITHUB_WEBHOOK_SECRET?: string;
    CF_ACCESS_TEAM_DOMAIN?: string;
    CF_ACCESS_AUD?: string;
    DEV_BYPASS_AUTH?: string;
    ALERT_WEBHOOK_URL?: string;
    READY_TASK_WEBHOOK_URL?: string;
    APP_BASE_URL?: string;
  }
}
