export function buildWorkItemPermalink(
  env: { APP_BASE_URL?: string },
  itemKey: string
): string {
  const appBase = env.APP_BASE_URL?.trim().replace(/\/+$/, "");
  const encodedKey = encodeURIComponent(itemKey);
  return appBase ? `${appBase}/tickets/${encodedKey}` : `/tickets/${encodedKey}`;
}
