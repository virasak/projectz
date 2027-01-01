import { resolveInitialStatechartStatus } from "../../src/domain/statechart-graph";
import type { WorkItemStatus } from "../../src/domain/types";
import type { ActiveTab } from "./machines/workspaceMachine";

export type BoardViewMode = "board" | "list";

export type AppRoute =
  | {
      kind: "workspace";
      projectKey: string | null;
      tab: ActiveTab | null;
      view: BoardViewMode | null;
    }
  | { kind: "ticket"; idOrKey: string }
  | { kind: "admin" }
  | { kind: "device"; code: string | null }
  | { kind: "statechart"; status: WorkItemStatus | null };

const TICKET_PATH_RE = /^\/tickets\/([^/]+)\/?$/;
const ADMIN_PATH_RE = /^\/admin(?:\/tokens)?\/?$/;
const DEVICE_PATH_RE = /^\/(?:device|setup\/worker)\/?$/;
const STATECHART_PATH_RE = /^\/statechart\/?$/;

function parseTab(value: string | null): ActiveTab | null {
  switch (value) {
    case "get-started":
    case "board":
    case "dag":
    case "inbox":
    case "coordination":
    case "telemetry":
    case "settings":
      return value;
    default:
      return null;
  }
}

function parseBoardView(value: string | null): BoardViewMode | null {
  switch (value) {
    case "board":
    case "list":
      return value;
    default:
      return null;
  }
}

export function parseLocation(pathname: string, search: string): AppRoute {
  const match = TICKET_PATH_RE.exec(pathname);
  const rawSegment = match?.[1];
  if (rawSegment !== undefined) {
    let idOrKey = rawSegment;
    try {
      idOrKey = decodeURIComponent(rawSegment);
    } catch {
      idOrKey = rawSegment;
    }
    return { kind: "ticket", idOrKey };
  }

  const params = new URLSearchParams(search);
  if (DEVICE_PATH_RE.test(pathname)) {
    const rawCode = params.get("code")?.trim() ?? "";
    return { kind: "device", code: rawCode.length > 0 ? rawCode : null };
  }
  if (STATECHART_PATH_RE.test(pathname)) {
    return {
      kind: "statechart",
      status: resolveInitialStatechartStatus(params.get("status")),
    };
  }
  if (ADMIN_PATH_RE.test(pathname) || params.get("tab") === "admin") {
    return { kind: "admin" };
  }
  const rawProject = params.get("project")?.trim() ?? "";
  const projectKey = rawProject.length > 0 ? rawProject : null;
  const tab = parseTab(params.get("tab"));
  const view = parseBoardView(params.get("view"));
  return { kind: "workspace", projectKey, tab, view };
}

export function buildAdminPath(): string {
  return "/admin";
}

export function buildManualPath(): string {
  return "/manual/";
}

export function buildStatechartPath(status?: WorkItemStatus | null): string {
  return status ? `/statechart?status=${encodeURIComponent(status)}` : "/statechart";
}

export function buildDevicePath(code?: string | null): string {
  const trimmed = code?.trim() ?? "";
  return trimmed.length > 0 ? `/device?code=${encodeURIComponent(trimmed)}` : "/device";
}

export function buildTicketPath(itemKey: string): string {
  return `/tickets/${encodeURIComponent(itemKey)}`;
}

export function buildTicketPermalink(itemKey: string, origin?: string): string {
  const base =
    origin !== undefined
      ? origin.replace(/\/+$/, "")
      : typeof window !== "undefined"
        ? window.location.origin
        : "";
  return `${base}${buildTicketPath(itemKey)}`;
}

export function buildWorkspaceUrl(options: {
  projectKey?: string | null;
  tab?: ActiveTab | null;
  view?: BoardViewMode | null;
}): string {
  const params = new URLSearchParams();
  const projectKey = options.projectKey?.trim();
  if (projectKey) {
    params.set("project", projectKey);
  }
  if (options.tab) {
    params.set("tab", options.tab);
  }
  if (options.view === "list" && (!options.tab || options.tab === "board")) {
    params.set("view", "list");
  }
  const query = params.toString();
  return query.length > 0 ? `/?${query}` : "/";
}

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function isSafeHttpUrl(url: string): boolean {
  if (hasControlCharacter(url)) {
    return false;
  }
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function isSafeLinkUrl(url: string): boolean {
  if (hasControlCharacter(url)) {
    return false;
  }
  const trimmed = url.trim();
  if (trimmed.length === 0) {
    return false;
  }
  if (trimmed.startsWith("/")) {
    return /^\/(?![/\\])/.test(trimmed);
  }
  return isSafeHttpUrl(trimmed);
}

export function toArtifactHref(r2Key: string): string {
  const withoutPrefix = r2Key.startsWith("artifacts/") ? r2Key.slice("artifacts/".length) : r2Key;
  const normalized = withoutPrefix.replace(/^\/+/, "");
  const encoded = normalized
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `/api/v1/artifacts/${encoded}`;
}

export function isPlainLeftClick(event: {
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}
