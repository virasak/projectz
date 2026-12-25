import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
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

describe("copyManual", () => {
  it("copies allowlisted files and assets, excludes seed script and unlisted files, and removes stale output", () => {
    const sourceDir = createTempDir("manual-src-");
    const destDir = createTempDir("manual-dst-");

    mkdirSync(path.join(sourceDir, "assets", "nested"), { recursive: true });
    writeFileSync(path.join(sourceDir, "index.html"), "<html>manual</html>");
    writeFileSync(path.join(sourceDir, "manual.css"), "body {}");
    writeFileSync(path.join(sourceDir, "manual.js"), "console.log('ok');");
    writeFileSync(path.join(sourceDir, "seed-manual-demo.mjs"), "export {};");
    writeFileSync(path.join(sourceDir, "README.tmp"), "ignore me");
    writeFileSync(path.join(sourceDir, "assets", "board-light.png"), "png-data");
    writeFileSync(path.join(sourceDir, "assets", "nested", "diagram.svg"), "<svg/>");
    writeFileSync(path.join(sourceDir, "assets", "seed-manual-demo.mjs"), "export {};");

    writeFileSync(path.join(destDir, "stale.txt"), "old");

    copyManual({ sourceDir, destDir });

    expect(existsSync(path.join(destDir, "stale.txt"))).toBe(false);
    expect(readFileSync(path.join(destDir, "index.html"), "utf8")).toBe("<html>manual</html>");
    expect(readFileSync(path.join(destDir, "manual.css"), "utf8")).toBe("body {}");
    expect(readFileSync(path.join(destDir, "manual.js"), "utf8")).toBe("console.log('ok');");
    expect(readFileSync(path.join(destDir, "assets", "board-light.png"), "utf8")).toBe("png-data");
    expect(readFileSync(path.join(destDir, "assets", "nested", "diagram.svg"), "utf8")).toBe(
      "<svg/>"
    );
    expect(existsSync(path.join(destDir, "seed-manual-demo.mjs"))).toBe(false);
    expect(existsSync(path.join(destDir, "assets", "seed-manual-demo.mjs"))).toBe(false);
    expect(existsSync(path.join(destDir, "README.tmp"))).toBe(false);
  });

  it("copies real docs/manual into a temp destination without seed-manual-demo.mjs", () => {
    const sourceDir = path.resolve(process.cwd(), "docs", "manual");
    const destDir = createTempDir("manual-real-");

    copyManual({ sourceDir, destDir });

    expect(existsSync(path.join(destDir, "index.html"))).toBe(true);
    expect(existsSync(path.join(destDir, "manual.css"))).toBe(true);
    expect(existsSync(path.join(destDir, "manual.js"))).toBe(true);
    expect(existsSync(path.join(destDir, "assets", "board-light.png"))).toBe(true);
    expect(existsSync(path.join(destDir, "seed-manual-demo.mjs"))).toBe(false);
  });

  it("throws when source directory or required files are missing", () => {
    const missingDir = path.join(createTempDir("manual-missing-"), "does-not-exist");
    const destDir = createTempDir("manual-dst-err-");
    expect(() => copyManual({ sourceDir: missingDir, destDir })).toThrow(
      /does not exist/
    );

    const incompleteDir = createTempDir("manual-incomplete-");
    writeFileSync(path.join(incompleteDir, "index.html"), "<html></html>");
    expect(() => copyManual({ sourceDir: incompleteDir, destDir })).toThrow(
      /Required manual file is missing/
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

describe("service worker manual bypass", () => {
  it("uses agent-pm-shell-v3 cache on install", async () => {
    const sw = loadServiceWorker();
    await sw.dispatchInstall();

    expect(sw.cachesOpen).toHaveBeenCalledWith("agent-pm-shell-v3");
    expect(sw.cacheAddAll).toHaveBeenCalledTimes(1);
  });

  it("bypasses /manual and its assets without calling respondWith or caches.open", () => {
    const sw = loadServiceWorker();
    const cases: Array<[string, string]> = [
      ["/manual", "navigate"],
      ["/manual", "cors"],
      ["/manual/", "navigate"],
      ["/manual/", "no-cors"],
      ["/manual/index.html", "navigate"],
      ["/manual/index.html", "cors"],
      ["/manual/manual.css", "no-cors"],
      ["/manual/manual.css", "cors"],
      ["/manual/assets/board-light.png", "no-cors"],
      ["/manual/assets/board-light.png", "navigate"],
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
