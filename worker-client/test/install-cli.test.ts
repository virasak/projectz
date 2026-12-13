import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { detectSkillPath, parseWorkerCliArgs } from "../src/index";

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const PACKAGE_SCRIPT = path.join(REPO_ROOT, "scripts/package-cli.sh");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "scripts/install.sh");
const EXPECTED_SKILLS = [
  "projectz-onboard",
  "projectz-pm",
  "projectz-review-gate",
  "projectz-upload-screenshot",
  "projectz-worker",
] as const;

interface StaticServerHandle {
  baseUrl: string;
  close: () => Promise<void>;
}

async function startStaticDirServer(rootDir: string): Promise<StaticServerHandle> {
  const server = http.createServer(async (req, res) => {
    const reqPath = (req.url ?? "/").split("?")[0] ?? "/";
    const safeName = path.basename(reqPath);
    if (!safeName || safeName === "." || safeName === ".." || `/${safeName}` !== reqPath) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    const filePath = path.join(rootDir, safeName);
    try {
      const content = await readFile(filePath);
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(content);
    } catch {
      res.writeHead(404);
      res.end("Not found");
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected numeric listen port");
  }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function runBashWithStdin(
  scriptContent: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; cwd: string }
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", ["-s", "--", ...args], {
      env: options.env,
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
    child.stdin.write(scriptContent);
    child.stdin.end();
  });
}

async function sha256File(filePath: string): Promise<string> {
  const bytes = await readFile(filePath);
  return createHash("sha256").update(bytes).digest("hex");
}

describe("projectz CLI packaging and GitHub Release installer", () => {
  const cleanupDirs: string[] = [];
  const activeServers: StaticServerHandle[] = [];
  let sharedDistRoot = "";
  let releaseV1Dir = "";
  let releaseV2Dir = "";
  let installScriptContent = "";

  beforeAll(async () => {
    sharedDistRoot = await mkdtemp(path.join(os.tmpdir(), "projectz-pkg-suite-"));
    releaseV1Dir = path.join(sharedDistRoot, "v1");
    releaseV2Dir = path.join(sharedDistRoot, "v2");
    installScriptContent = await readFile(INSTALL_SCRIPT, "utf8");

    await execFileAsync(
      "bash",
      [PACKAGE_SCRIPT, "--version", "v0.1.0-test.1", "--out-dir", releaseV1Dir],
      { cwd: REPO_ROOT }
    );
    await execFileAsync("bash", [PACKAGE_SCRIPT, "v0.1.0-test.2", "--out-dir", releaseV2Dir], {
      cwd: REPO_ROOT,
    });
  }, 60_000);

  afterEach(async () => {
    while (activeServers.length > 0) {
      const server = activeServers.pop();
      if (server) {
        await server.close();
      }
    }
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  afterAll(async () => {
    if (sharedDistRoot) {
      await rm(sharedDistRoot, { recursive: true, force: true });
    }
  });

  it("packages standalone CLI bundles, all 5 portable skills with executable bits, VERSION, and SHA256SUMS.txt", async () => {
    const tarballName = "projectz-cli-v0.1.0-test.1.tar.gz";
    const tarballPath = path.join(releaseV1Dir, tarballName);
    const sumsPath = path.join(releaseV1Dir, "SHA256SUMS.txt");

    expect(existsSync(tarballPath)).toBe(true);
    expect(existsSync(sumsPath)).toBe(true);

    const sumsText = (await readFile(sumsPath, "utf8")).trim();
    const expectedHash = await sha256File(tarballPath);
    expect(sumsText).toMatch(new RegExp(`^${expectedHash}\\s+${tarballName}$`));

    const inspectDir = await mkdtemp(path.join(os.tmpdir(), "projectz-inspect-"));
    cleanupDirs.push(inspectDir);
    await execFileAsync("tar", ["-xzf", tarballPath, "-C", inspectDir]);

    expect((await readFile(path.join(inspectDir, "VERSION"), "utf8")).trim()).toBe("v0.1.0-test.1");

    const cliMode = (await stat(path.join(inspectDir, "bin/cli.js"))).mode & 0o777;
    const reviewerMode = (await stat(path.join(inspectDir, "bin/reviewer-cli.js"))).mode & 0o777;
    expect(cliMode & 0o111).toBe(0o111);
    expect(reviewerMode & 0o111).toBe(0o111);

    for (const skill of EXPECTED_SKILLS) {
      expect(existsSync(path.join(inspectDir, "skills", skill, "SKILL.md"))).toBe(true);
    }

    const onboardHelperMode =
      (await stat(path.join(inspectDir, "skills/projectz-onboard/onboard-helper.sh"))).mode & 0o777;
    const uploadHelperMode =
      (await stat(path.join(inspectDir, "skills/projectz-upload-screenshot/upload-screenshot.sh")))
        .mode & 0o777;
    expect(onboardHelperMode & 0o111).toBe(0o111);
    expect(uploadHelperMode & 0o111).toBe(0o111);
  });

  it("installs via piped bash -s -- over local HTTP, runs all 3 binaries outside the repo, upgrades idempotently, and uninstalls safely", async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "projectz-install-e2e-"));
    cleanupDirs.push(sandbox);

    const fakeHome = path.join(sandbox, "home");
    const binDir = path.join(sandbox, "bin");
    const installDir = path.join(sandbox, "share/projectz");
    const outsideCwd = path.join(sandbox, "outside-repo");
    await mkdir(fakeHome, { recursive: true });
    await mkdir(outsideCwd, { recursive: true });

    // Seed persistent user config that --uninstall must never touch.
    const configDir = path.join(fakeHome, ".config/projectz");
    await mkdir(configDir, { recursive: true });
    const tokenFile = path.join(configDir, "demo-tokens.json");
    await writeFile(tokenFile, JSON.stringify({ baseUrl: "https://example.com" }), "utf8");

    // Seed an unrelated binary and unrelated skill symlink to confirm --uninstall leaves them intact.
    await mkdir(binDir, { recursive: true });
    const unrelatedBin = path.join(binDir, "unrelated-tool");
    await writeFile(unrelatedBin, "#!/usr/bin/env bash\necho ok\n", { mode: 0o755 });
    const claudeSkillsDir = path.join(fakeHome, ".claude/skills");
    await mkdir(claudeSkillsDir, { recursive: true });
    const unrelatedSkillTarget = path.join(sandbox, "other-skill");
    await mkdir(unrelatedSkillTarget, { recursive: true });
    const unrelatedSkillLink = path.join(claudeSkillsDir, "other-skill");
    await symlink(unrelatedSkillTarget, unrelatedSkillLink);

    const v1Server = await startStaticDirServer(releaseV1Dir);
    activeServers.push(v1Server);

    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: fakeHome,
      PATH: process.env.PATH ?? "/usr/bin:/bin",
    };

    // 1. Install v1 through stdin pipe (simulating curl -fsSL ... | bash -s -- ...)
    const installV1 = await runBashWithStdin(
      installScriptContent,
      [
        "--version",
        "v0.1.0-test.1",
        "--base-url",
        v1Server.baseUrl,
        "--bin-dir",
        binDir,
        "--install-dir",
        installDir,
        "--harness",
        "all",
      ],
      { env: baseEnv, cwd: outsideCwd }
    );
    expect(installV1.code, installV1.stderr).toBe(0);
    expect(installV1.stdout).toContain("v0.1.0-test.1");
    expect(installV1.stdout).toContain("not on your PATH");

    // Verify executable symlinks exist and point into installDir
    for (const binName of ["projectz-worker", "projectz-reviewer", "projectz-onboard"]) {
      const linkPath = path.join(binDir, binName);
      expect((await lstat(linkPath)).isSymbolicLink()).toBe(true);
      expect(await readlink(linkPath)).toContain(installDir);
    }

    // Verify all 5 portable skills linked into antigravity, claude, and codex
    const harnessDirs = [
      path.join(fakeHome, ".gemini/config/skills"),
      path.join(fakeHome, ".claude/skills"),
      path.join(fakeHome, ".codex/skills"),
    ];
    for (const hdir of harnessDirs) {
      for (const skill of EXPECTED_SKILLS) {
        const dest = path.join(hdir, skill);
        expect((await lstat(dest)).isSymbolicLink()).toBe(true);
        expect(await readlink(dest)).toBe(path.join(installDir, "skills", skill));
      }
    }

    // 2. Run installed binaries outside the repo (--help and --version / -v)
    const workerHelp = await execFileAsync(path.join(binDir, "projectz-worker"), ["--help"], {
      cwd: outsideCwd,
      env: baseEnv,
    });
    expect(workerHelp.stdout).toContain("Usage: projectz-worker");
    expect(workerHelp.stdout).toContain("-v, --version");

    const workerVersion = await execFileAsync(path.join(binDir, "projectz-worker"), ["--version"], {
      cwd: outsideCwd,
      env: baseEnv,
    });
    expect(workerVersion.stdout.trim()).toBe("v0.1.0-test.1");

    const workerShortVersion = await execFileAsync(path.join(binDir, "projectz-worker"), ["-v"], {
      cwd: outsideCwd,
      env: baseEnv,
    });
    expect(workerShortVersion.stdout.trim()).toBe("v0.1.0-test.1");

    const reviewerHelp = await execFileAsync(path.join(binDir, "projectz-reviewer"), ["--help"], {
      cwd: outsideCwd,
      env: baseEnv,
    });
    expect(reviewerHelp.stdout).toContain("projectz-reviewer");

    const reviewerVersion = await execFileAsync(
      path.join(binDir, "projectz-reviewer"),
      ["--version"],
      { cwd: outsideCwd, env: baseEnv }
    );
    expect(reviewerVersion.stdout.trim()).toBe("v0.1.0-test.1");

    const onboardHelp = await execFileAsync(path.join(binDir, "projectz-onboard"), ["--help"], {
      cwd: outsideCwd,
      env: baseEnv,
    });
    expect(onboardHelp.stdout).toContain("link-skills");

    const onboardVersion = await execFileAsync(
      path.join(binDir, "projectz-onboard"),
      ["--version"],
      { cwd: outsideCwd, env: baseEnv }
    );
    expect(onboardVersion.stdout.trim()).toBe("v0.1.0-test.1");

    // 3. Idempotent re-install of v1 with binDir on PATH (no PATH warning)
    const reinstallV1 = await execFileAsync(
      "bash",
      [
        INSTALL_SCRIPT,
        "--version",
        "v0.1.0-test.1",
        "--base-url",
        v1Server.baseUrl,
        "--bin-dir",
        binDir,
        "--install-dir",
        installDir,
        "--harness",
        "all",
      ],
      {
        cwd: outsideCwd,
        env: { ...baseEnv, PATH: `${binDir}:${baseEnv.PATH ?? ""}` },
      }
    );
    expect(reinstallV1.stdout).not.toContain("not on your PATH");

    // 4. Upgrade in-place from v1 to v2 and verify symlinks + version update
    const v2Server = await startStaticDirServer(releaseV2Dir);
    activeServers.push(v2Server);

    const upgradeV2 = await execFileAsync(
      "bash",
      [
        INSTALL_SCRIPT,
        "--version",
        "v0.1.0-test.2",
        "--base-url",
        v2Server.baseUrl,
        "--bin-dir",
        binDir,
        "--install-dir",
        installDir,
        "--harness",
        "all",
      ],
      { cwd: outsideCwd, env: baseEnv }
    );
    expect(upgradeV2.stdout).toContain("v0.1.0-test.2");

    const workerV2 = await execFileAsync(path.join(binDir, "projectz-worker"), ["--version"], {
      cwd: outsideCwd,
      env: baseEnv,
    });
    expect(workerV2.stdout.trim()).toBe("v0.1.0-test.2");

    const reviewerV2 = await execFileAsync(path.join(binDir, "projectz-reviewer"), ["--version"], {
      cwd: outsideCwd,
      env: baseEnv,
    });
    expect(reviewerV2.stdout.trim()).toBe("v0.1.0-test.2");

    const onboardV2 = await execFileAsync(path.join(binDir, "projectz-onboard"), ["--version"], {
      cwd: outsideCwd,
      env: baseEnv,
    });
    expect(onboardV2.stdout.trim()).toBe("v0.1.0-test.2");

    for (const hdir of harnessDirs) {
      for (const skill of EXPECTED_SKILLS) {
        const dest = path.join(hdir, skill);
        expect(existsSync(path.join(dest, "SKILL.md"))).toBe(true);
      }
    }

    // 5. Uninstall and verify cleanup + preservation of ~/.config/projectz/ and unrelated files
    const uninstallRes = await execFileAsync(
      "bash",
      [INSTALL_SCRIPT, "--uninstall", "--bin-dir", binDir, "--install-dir", installDir],
      { cwd: outsideCwd, env: baseEnv }
    );
    expect(uninstallRes.stdout).toContain("bin links removed:   3");
    expect(uninstallRes.stdout).toContain("skill links removed: 15");
    expect(uninstallRes.stdout).toContain("install dir removed: yes");

    expect(existsSync(installDir)).toBe(false);
    expect(existsSync(path.join(binDir, "projectz-worker"))).toBe(false);
    expect(existsSync(path.join(binDir, "projectz-reviewer"))).toBe(false);
    expect(existsSync(path.join(binDir, "projectz-onboard"))).toBe(false);
    expect(existsSync(unrelatedBin)).toBe(true);
    expect(existsSync(unrelatedSkillLink)).toBe(true);
    expect(existsSync(tokenFile)).toBe(true);

    for (const hdir of harnessDirs) {
      for (const skill of EXPECTED_SKILLS) {
        expect(existsSync(path.join(hdir, skill))).toBe(false);
      }
    }
  }, 60_000);

  it("rejects tampered tarballs, missing checksum entries, and invalid flags before mutating install dir", async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "projectz-tamper-"));
    cleanupDirs.push(sandbox);

    const tamperedDir = path.join(sandbox, "tampered-release");
    const fakeHome = path.join(sandbox, "home");
    const binDir = path.join(sandbox, "bin");
    const installDir = path.join(sandbox, "share/projectz");
    await mkdir(tamperedDir, { recursive: true });
    await mkdir(fakeHome, { recursive: true });

    const tarballName = "projectz-cli-v0.1.0-test.1.tar.gz";
    const validTarball = await readFile(path.join(releaseV1Dir, tarballName));
    const validSums = await readFile(path.join(releaseV1Dir, "SHA256SUMS.txt"), "utf8");

    // Flip last byte of tarball while keeping original SHA256SUMS.txt
    const corrupted = Buffer.from(validTarball);
    const lastIdx = corrupted.length - 1;
    corrupted[lastIdx] = (corrupted[lastIdx] ?? 0) ^ 0xff;
    await writeFile(path.join(tamperedDir, tarballName), corrupted);
    await writeFile(path.join(tamperedDir, "SHA256SUMS.txt"), validSums, "utf8");

    const tamperServer = await startStaticDirServer(tamperedDir);
    activeServers.push(tamperServer);

    const env: NodeJS.ProcessEnv = { ...process.env, HOME: fakeHome };

    const mismatch = await runBashWithStdin(
      installScriptContent,
      [
        "--version",
        "v0.1.0-test.1",
        "--base-url",
        tamperServer.baseUrl,
        "--bin-dir",
        binDir,
        "--install-dir",
        installDir,
      ],
      { env, cwd: sandbox }
    );
    expect(mismatch.code).not.toBe(0);
    expect(mismatch.stderr).toContain("SHA-256 checksum mismatch");
    expect(existsSync(installDir)).toBe(false);
    expect(existsSync(path.join(binDir, "projectz-worker"))).toBe(false);

    // Replace SHA256SUMS.txt with unrelated filename
    await writeFile(path.join(tamperedDir, tarballName), validTarball);
    await writeFile(
      path.join(tamperedDir, "SHA256SUMS.txt"),
      `${"a".repeat(64)}  some-other-file.tar.gz\n`,
      "utf8"
    );

    const missingEntry = await runBashWithStdin(
      installScriptContent,
      [
        "--version",
        "v0.1.0-test.1",
        "--base-url",
        tamperServer.baseUrl,
        "--bin-dir",
        binDir,
        "--install-dir",
        installDir,
      ],
      { env, cwd: sandbox }
    );
    expect(missingEntry.code).not.toBe(0);
    expect(missingEntry.stderr).toContain("not found in SHA256SUMS.txt");
    expect(existsSync(installDir)).toBe(false);

    // Reject path traversal and unsafe install-dir values
    const badVersion = await runBashWithStdin(
      installScriptContent,
      ["--version", "../v1.0.0", "--bin-dir", binDir, "--install-dir", installDir],
      { env, cwd: sandbox }
    );
    expect(badVersion.code).not.toBe(0);
    expect(badVersion.stderr).toContain("invalid --version");

    const badRepo = await runBashWithStdin(
      installScriptContent,
      ["--repo", "org/../evil", "--bin-dir", binDir, "--install-dir", installDir],
      { env, cwd: sandbox }
    );
    expect(badRepo.code).not.toBe(0);
    expect(badRepo.stderr).toContain("invalid --repo");

    const unsafeUninstallHome = await runBashWithStdin(
      installScriptContent,
      ["--uninstall", "--bin-dir", binDir, "--install-dir", fakeHome],
      { env, cwd: sandbox }
    );
    expect(unsafeUninstallHome.code).not.toBe(0);
    expect(unsafeUninstallHome.stderr).toContain("unsafe --install-dir");

    const unsafeUninstallRoot = await runBashWithStdin(
      installScriptContent,
      ["--uninstall", "--bin-dir", binDir, "--install-dir", "/"],
      { env, cwd: sandbox }
    );
    expect(unsafeUninstallRoot.code).not.toBe(0);
    expect(unsafeUninstallRoot.stderr).toContain("unsafe --install-dir");
  });

  it("supports --harness none without creating harness skill symlinks", async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "projectz-no-harness-"));
    cleanupDirs.push(sandbox);

    const fakeHome = path.join(sandbox, "home");
    const binDir = path.join(sandbox, "bin");
    const installDir = path.join(sandbox, "share/projectz");
    await mkdir(fakeHome, { recursive: true });

    const server = await startStaticDirServer(releaseV1Dir);
    activeServers.push(server);

    const res = await execFileAsync(
      "bash",
      [
        INSTALL_SCRIPT,
        "--version",
        "v0.1.0-test.1",
        "--base-url",
        server.baseUrl,
        "--bin-dir",
        binDir,
        "--install-dir",
        installDir,
        "--harness",
        "none",
      ],
      { cwd: sandbox, env: { ...process.env, HOME: fakeHome } }
    );
    expect(res.stdout).toContain("skipped (--harness none)");
    expect(existsSync(path.join(fakeHome, ".claude/skills"))).toBe(false);
    expect(existsSync(path.join(fakeHome, ".codex/skills"))).toBe(false);
    expect(existsSync(path.join(fakeHome, ".gemini/config/skills"))).toBe(false);
  });

  it("resolves detectSkillPath fallback chain (repoDir -> CLI realpath sibling -> PROJECTZ_INSTALL_DIR / HOME) and repo CLI --version fallback", async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "projectz-skill-fallback-"));
    cleanupDirs.push(sandbox);

    const emptyRepo = path.join(sandbox, "empty-repo");
    const fakeInstall = path.join(sandbox, "installed");
    const fakeBinDir = path.join(sandbox, "bin");
    const fakeHome = path.join(sandbox, "home");
    await mkdir(emptyRepo, { recursive: true });
    await mkdir(path.join(fakeInstall, "bin"), { recursive: true });
    await mkdir(path.join(fakeInstall, "skills/projectz-worker"), { recursive: true });
    await mkdir(path.join(fakeInstall, "skills/projectz-review-gate"), { recursive: true });
    await mkdir(fakeBinDir, { recursive: true });
    await mkdir(path.join(fakeHome, ".local/share/projectz/skills/projectz-worker"), {
      recursive: true,
    });

    const realEntry = path.join(fakeInstall, "bin/cli.js");
    await writeFile(realEntry, "// cli\n", "utf8");
    const symlinkedEntry = path.join(fakeBinDir, "projectz-worker");
    await symlink(realEntry, symlinkedEntry);

    const siblingSkillFile = path.join(fakeInstall, "skills/projectz-worker/SKILL.md");
    await writeFile(siblingSkillFile, "# Worker skill\n", "utf8");
    const siblingReviewFile = path.join(fakeInstall, "skills/projectz-review-gate/SKILL.md");
    await writeFile(siblingReviewFile, "# Review skill\n", "utf8");
    const homeSkillFile = path.join(
      fakeHome,
      ".local/share/projectz/skills/projectz-worker/SKILL.md"
    );
    await writeFile(homeSkillFile, "# Home worker skill\n", "utf8");

    // 1. Sibling skills resolved via symlinked CLI bundle realpath
    expect(
      detectSkillPath(emptyRepo, "projectz-worker", {
        entryPath: symlinkedEntry,
        env: {},
      })
    ).toBe(siblingSkillFile);
    expect(
      detectSkillPath(emptyRepo, "projectz-review-gate", {
        entryPath: symlinkedEntry,
        env: {},
      })
    ).toBe(siblingReviewFile);

    // 2. Fallback to PROJECTZ_INSTALL_DIR when repoDir and CLI sibling lack skills
    const orphanEntry = path.join(sandbox, "orphan/cli.js");
    await mkdir(path.dirname(orphanEntry), { recursive: true });
    await writeFile(orphanEntry, "// orphan\n", "utf8");

    expect(
      detectSkillPath(emptyRepo, "projectz-worker", {
        entryPath: orphanEntry,
        env: { PROJECTZ_INSTALL_DIR: fakeInstall },
      })
    ).toBe(siblingSkillFile);

    // 3. Fallback to ${HOME}/.local/share/projectz when PROJECTZ_INSTALL_DIR is unset
    expect(
      detectSkillPath(emptyRepo, "projectz-worker", {
        entryPath: orphanEntry,
        env: { HOME: fakeHome },
      })
    ).toBe(homeSkillFile);

    // 4. parseWorkerCliArgs respects env PROJECTZ_INSTALL_DIR / HOME fallback
    const parsed = parseWorkerCliArgs(
      ["--url", "https://projectz.example.com", "--project", "PROJ", "--repo-dir", emptyRepo],
      { PROJECTZ_INSTALL_DIR: fakeInstall }
    );
    expect(parsed.help).toBe(false);
    if (!parsed.help) {
      expect(parsed.config.skillPath).toBe(siblingSkillFile);
    }

    // 5. Built repo bundle falls back to package.json version when sibling VERSION does not exist
    const pkg = z
      .object({ version: z.string() })
      .parse(JSON.parse(await readFile(path.join(REPO_ROOT, "package.json"), "utf8")));
    const repoCliVersion = await execFileAsync(
      process.execPath,
      [path.join(REPO_ROOT, "worker-client/dist/cli.js"), "--version"],
      { cwd: emptyRepo }
    );
    expect(repoCliVersion.stdout.trim()).toBe(`v${pkg.version}`);
  });
});
