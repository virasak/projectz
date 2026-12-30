import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildDocsSite, buildManual, MANUAL_PAGES, verifyDocsLinks } from "../scripts/build-docs.mjs";
import { copyManual } from "../scripts/copy-manual.mjs";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("buildManual / copyManual / verifyDocsLinks", () => {
  it("builds multi-page manual and copies slides while excluding seed script and source fragments", () => {
    const docsDir = path.resolve(process.cwd(), "docs");
    const rootOut = createTempDir("worker-dist-");
    const destDir = path.join(rootOut, "manual");
    const slidesDestDir = path.join(rootOut, "slides");

    // Pre-populate stale file to verify clean overwrite
    mkdirSync(destDir, { recursive: true });
    writeFileSync(path.join(destDir, "stale.txt"), "old");

    copyManual({ docsDir, destDir, slidesDestDir });

    expect(existsSync(path.join(destDir, "stale.txt"))).toBe(false);
    for (const page of MANUAL_PAGES) {
      expect(existsSync(path.join(destDir, page.output))).toBe(true);
    }
    expect(existsSync(path.join(destDir, "search-index.js"))).toBe(true);
    expect(existsSync(path.join(destDir, "manual.css"))).toBe(true);
    expect(existsSync(path.join(destDir, "manual.js"))).toBe(true);
    expect(existsSync(path.join(destDir, "assets", "board-light.png"))).toBe(true);
    expect(existsSync(path.join(slidesDestDir, "index.html"))).toBe(true);

    // Excluded authoring/dev files
    expect(existsSync(path.join(destDir, "seed-manual-demo.mjs"))).toBe(false);
    expect(existsSync(path.join(destDir, "template.html"))).toBe(false);
    expect(existsSync(path.join(destDir, "chapters"))).toBe(false);

    // Validate every link, anchor, image asset, and statechart node in Worker layout
    const workerCheck = verifyDocsLinks({ rootDir: rootOut });
    expect(workerCheck.errors).toEqual([]);
    expect(workerCheck.ok).toBe(true);
    expect(workerCheck.htmlFilesChecked).toBe(MANUAL_PAGES.length + 1);
  });

  it("builds full GitHub Pages layout into a temp dir with zero broken links or anchors", () => {
    const docsDir = path.resolve(process.cwd(), "docs");
    const outDir = createTempDir("pages-dist-");

    const result = buildDocsSite({ docsDir, outDir });
    expect(result.manual.pagesBuilt).toBe(MANUAL_PAGES.length);
    expect(existsSync(path.join(outDir, "index.html"))).toBe(true);
    expect(existsSync(path.join(outDir, ".nojekyll"))).toBe(true);
    expect(existsSync(path.join(outDir, "assets", "board-light.png"))).toBe(true);
    expect(existsSync(path.join(outDir, "slides", "index.html"))).toBe(true);
    expect(existsSync(path.join(outDir, "manual", "seed-manual-demo.mjs"))).toBe(false);

    const pagesCheck = verifyDocsLinks({ rootDir: outDir });
    expect(pagesCheck.errors).toEqual([]);
    expect(pagesCheck.ok).toBe(true);
  });

  it("rewrites internal Markdown links and repo-root links inside compiled guide HTML", () => {
    const docsDir = path.resolve(process.cwd(), "docs");
    const destDir = createTempDir("manual-guides-");
    buildManual({ docsDir, outDir: destDir });

    const gettingStarted = readFileSync(path.join(destDir, "getting-started.html"), "utf8");
    expect(gettingStarted).toContain('href="glossary.html"');
    expect(gettingStarted).toContain('href="onboarding-project.html"');
    expect(gettingStarted).toContain(
      'href="https://github.com/virasak/projectz/blob/main/templates/orchestrate.md"'
    );
    expect(gettingStarted).not.toContain('href="glossary.md"');

    const onboarding = readFileSync(path.join(destDir, "onboarding-project.html"), "utf8");
    expect(onboarding).toContain(
      'href="https://github.com/virasak/projectz/blob/main/skills/projectz-onboard/SKILL.md"'
    );
    expect(onboarding).not.toContain('href="../skills/');
  });

  it("detects raw .md links, missing anchors, and missing image assets", () => {
    const rootDir = createTempDir("docs-check-bad-");
    mkdirSync(path.join(rootDir, "manual"), { recursive: true });
    writeFileSync(
      path.join(rootDir, "manual", "index.html"),
      '<a href="guide.md">raw</a><a href="other.html#nope">bad</a><img src="missing.png" />'
    );
    writeFileSync(path.join(rootDir, "manual", "other.html"), '<h2 id="real">Real</h2>');

    const check = verifyDocsLinks({ rootDir });
    expect(check.ok).toBe(false);
    expect(check.errors.some((e) => e.includes("raw Markdown link"))).toBe(true);
    expect(check.errors.some((e) => e.includes("missing anchor #nope"))).toBe(true);
    expect(check.errors.some((e) => e.includes("missing asset"))).toBe(true);
  });

  it("throws when source directory or template is missing", () => {
    const missingDir = path.join(createTempDir("manual-missing-"), "does-not-exist");
    const destDir = createTempDir("manual-dst-err-");
    expect(() => buildManual({ docsDir: missingDir, outDir: destDir })).toThrow(/does not exist/);

    const incompleteDocs = createTempDir("manual-incomplete-");
    mkdirSync(path.join(incompleteDocs, "manual"), { recursive: true });
    expect(() => buildManual({ docsDir: incompleteDocs, outDir: destDir })).toThrow(
      /Required manual template is missing/
    );
  });
});

interface SwEventStub {
  waitUntil: (promise: Promise<unknown>) => void;
}

interface SwFetchEventStub {
  request: {
    url: string;
    method: string;
    mode: string;
  };
  respondWith: ReturnType<typeof vi.fn>;
}

function loadServiceWorker() {
  const swPath = path.resolve(process.cwd(), "web", "public", "sw.js");
  const code = readFileSync(swPath, "utf8");

  const listeners = new Map<string, (event: unknown) => void>();
  const cachePut = vi.fn(() => Promise.resolve());
  const cacheAddAll = vi.fn(() => Promise.resolve());
  const cachesOpen = vi.fn(() => Promise.resolve({ addAll: cacheAddAll, put: cachePut }));
  const cachesMatch = vi.fn(() => Promise.resolve(undefined));
  const cachesKeys = vi.fn(() => Promise.resolve([]));
  const cachesDelete = vi.fn(() => Promise.resolve(true));
  const fetchMock = vi.fn(() =>
    Promise.resolve({
      ok: true,
      clone() {
        return this;
      },
    })
  );

  const selfStub = {
    location: { origin: "https://pm.example.com" },
    skipWaiting: vi.fn(),
    clients: { claim: vi.fn(() => Promise.resolve()) },
    addEventListener: (type: string, handler: (event: unknown) => void) => {
      listeners.set(type, handler);
    },
  };

  const context = vm.createContext({
    self: selfStub,
    caches: {
      open: cachesOpen,
      match: cachesMatch,
      keys: cachesKeys,
      delete: cachesDelete,
    },
    fetch: fetchMock,
    URL,
    Response,
  });

  vm.runInContext(code, context, { filename: "sw.js" });

  return {
    listeners,
    cachesOpen,
    cacheAddAll,
    fetchMock,
    dispatchInstall() {
      const pending: Promise<unknown>[] = [];
      const event: SwEventStub = {
        waitUntil: (p) => {
          pending.push(p);
        },
      };
      const install = listeners.get("install");
      if (!install) {
        throw new Error("install listener not registered");
      }
      install(event);
      return Promise.all(pending);
    },
    dispatchFetch(pathname: string, mode: string) {
      const event: SwFetchEventStub = {
        request: {
          url: `https://pm.example.com${pathname}`,
          method: "GET",
          mode,
        },
        respondWith: vi.fn(),
      };
      const fetchHandler = listeners.get("fetch");
      if (!fetchHandler) {
        throw new Error("fetch listener not registered");
      }
      fetchHandler(event);
      return event;
    },
  };
}

describe("service worker manual and slides bypass", () => {
  it("uses agent-pm-shell-v5 cache on install", async () => {
    const sw = loadServiceWorker();
    await sw.dispatchInstall();

    expect(sw.cachesOpen).toHaveBeenCalledWith("agent-pm-shell-v5");
    expect(sw.cacheAddAll).toHaveBeenCalledTimes(1);
  });

  it("bypasses /manual, /slides, and their assets without calling respondWith or caches.open", () => {
    const sw = loadServiceWorker();
    const cases: Array<[string, string]> = [
      ["/manual", "navigate"],
      ["/manual", "cors"],
      ["/manual/", "navigate"],
      ["/manual/", "no-cors"],
      ["/manual/index.html", "navigate"],
      ["/manual/overview.html", "navigate"],
      ["/manual/getting-started.html", "navigate"],
      ["/manual/manual.css", "no-cors"],
      ["/manual/search-index.js", "no-cors"],
      ["/manual/assets/board-light.png", "no-cors"],
      ["/slides", "navigate"],
      ["/slides/", "navigate"],
      ["/slides/index.html", "navigate"],
      ["/slides/assets/board-light.png", "no-cors"],
    ];

    for (const [pathname, mode] of cases) {
      const event = sw.dispatchFetch(pathname, mode);
      expect(event.respondWith).not.toHaveBeenCalled();
    }

    expect(sw.cachesOpen).not.toHaveBeenCalled();
  });

  it("still intercepts non-manual SPA navigation routes including /manually", () => {
    const sw = loadServiceWorker();
    const routes = ["/", "/tickets/PROJZ-8", "/manually"];

    for (const pathname of routes) {
      const event = sw.dispatchFetch(pathname, "navigate");
      expect(event.respondWith).toHaveBeenCalledTimes(1);
    }
  });
});
