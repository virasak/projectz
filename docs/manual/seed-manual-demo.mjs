import { deflateSync } from "node:zlib";

const baseUrl = (process.argv[2] || "http://127.0.0.1:8787").replace(/\/+$/, "");

const LANE_ASSIGNMENTS = {
  "CORE-1": "infra",
  "CORE-2": "auth",
  "CORE-3": "mcp",
  "CORE-4": "github",
  "CORE-5": "dag",
  "CORE-6": "ui",
  "CORE-7": "qa",
  "CORE-8": "webhooks",
};

const BRIEF_TITLE = "Add keyboard shortcut legend to Board toolbar";
const EXTERNAL_TITLE = "Run staging Cloudflare Access smoke verification";

async function requestJson(path, options = {}) {
  const headers = new Headers(options.headers || {});
  let body = options.body;
  if (body !== undefined && !(body instanceof FormData) && typeof body !== "string") {
    body = JSON.stringify(body);
    if (!headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
  }

  const res = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers,
    body,
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${options.method || "GET"} ${path} failed (${res.status}): ${text}`);
  }
  return text ? JSON.parse(text) : null;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, "ascii");
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  typeBytes.copy(chunk, 4);
  data.copy(chunk, 8);
  const crcInput = chunk.subarray(4, 8 + data.length);
  chunk.writeUInt32BE(crc32(crcInput), 8 + data.length);
  return chunk;
}

function encodePngRgb(width, height, fillCanvas) {
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0;
  }

  const rect = (x, y, w, h, [r, g, b]) => {
    const x0 = Math.max(0, x);
    const y0 = Math.max(0, y);
    const x1 = Math.min(width, x + w);
    const y1 = Math.min(height, y + h);
    for (let py = y0; py < y1; py += 1) {
      const rowOffset = py * stride + 1;
      for (let px = x0; px < x1; px += 1) {
        const idx = rowOffset + px * 3;
        raw[idx] = r;
        raw[idx + 1] = g;
        raw[idx + 2] = b;
      }
    }
  };

  fillCanvas(rect, width, height);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function buildComparisonPng(variant) {
  return encodePngRgb(480, 270, (rect, w, h) => {
    rect(0, 0, w, h, [241, 245, 249]);
    rect(24, 20, 432, 230, [203, 213, 225]);
    rect(26, 22, 428, 226, [255, 255, 255]);

    if (variant === "before") {
      rect(26, 22, 428, 42, [226, 232, 240]);
      rect(42, 36, 140, 14, [148, 163, 184]);
      rect(354, 34, 82, 18, [148, 163, 184]);

      rect(42, 82, 260, 16, [203, 213, 225]);
      rect(42, 108, 190, 12, [226, 232, 240]);
      rect(42, 138, 396, 44, [254, 243, 199]);
      rect(54, 152, 180, 14, [217, 119, 6]);
      rect(42, 198, 120, 28, [226, 232, 240]);
      rect(176, 198, 150, 28, [226, 232, 240]);
      return;
    }

    rect(26, 22, 428, 44, [30, 41, 59]);
    rect(42, 37, 168, 14, [248, 250, 252]);
    rect(348, 33, 88, 22, [16, 185, 129]);
    rect(364, 41, 56, 6, [236, 253, 245]);

    rect(42, 82, 188, 70, [238, 242, 255]);
    rect(54, 96, 92, 10, [79, 70, 229]);
    rect(54, 116, 152, 8, [129, 140, 248]);
    rect(54, 132, 116, 8, [165, 180, 252]);

    rect(246, 82, 192, 70, [240, 253, 244]);
    rect(258, 96, 104, 10, [5, 150, 105]);
    rect(258, 116, 156, 8, [52, 211, 153]);
    rect(258, 132, 130, 8, [110, 231, 183]);

    rect(42, 168, 396, 60, [248, 250, 252]);
    rect(56, 182, 110, 10, [51, 65, 85]);
    rect(56, 202, 368, 12, [226, 232, 240]);
    rect(56, 202, 276, 12, [99, 102, 241]);
  });
}

async function uploadMediaPair(workItemId, pngBuffer, { label, pairGroup, pairRole, filename }) {
  const form = new FormData();
  form.set("file", new Blob([pngBuffer], { type: "image/png" }), filename);
  form.set("label", label);
  form.set("pairGroup", pairGroup);
  form.set("pairRole", pairRole);

  return requestJson(`/api/v1/work-items/${workItemId}/media`, {
    method: "POST",
    body: form,
  });
}

async function main() {
  await requestJson("/api/v1/dev/seed", { method: "POST" });

  const { projects } = await requestJson("/api/v1/projects");
  const project = projects.find((entry) => entry.key === "CORE");
  if (!project) {
    throw new Error("Project with key 'CORE' not found after /api/v1/dev/seed");
  }

  const vcsSettings = await requestJson(`/api/v1/projects/${project.id}/vcs`);
  if (vcsSettings?.provider === "none") {
    await requestJson(`/api/v1/projects/${project.id}/vcs`, {
      method: "PUT",
      body: {
        provider: "github",
        enabled: true,
        config: {
          apiBaseUrl: "https://api.github.com",
          appId: "942180",
          defaultInstallationId: 58102412,
        },
        generateWebhookSecret: true,
      },
    });
  }

  const { repositories } = await requestJson(`/api/v1/projects/${project.id}/repositories`);
  const repoId = repositories?.[0]?.id ?? null;

  const initialBoard = await requestJson(`/api/v1/projects/${project.id}/board`);
  const items = initialBoard.items || [];

  for (const [itemKey, desiredLane] of Object.entries(LANE_ASSIGNMENTS)) {
    const item = items.find((entry) => entry.itemKey === itemKey);
    if (!item) {
      throw new Error(`Expected seeded work item ${itemKey} not found`);
    }
    if (item.lane !== desiredLane) {
      await requestJson(`/api/v1/work-items/${item.id}`, {
        method: "PATCH",
        body: { lane: desiredLane },
      });
    }
  }

  if (!items.some((entry) => entry.title === BRIEF_TITLE)) {
    await requestJson(`/api/v1/projects/${project.id}/work-items`, {
      method: "POST",
      body: {
        type: "feature",
        title: BRIEF_TITLE,
        specMarkdown:
          "Show a compact `?` popover in the Execution Board toolbar listing filter and dialog shortcuts.",
        acceptanceCriteria: [
          "Pressing ? toggles the shortcut legend",
          "Escape closes the popover",
        ],
        status: "ready",
        priority: 2,
        targetRepoId: repoId,
        lane: "ui",
        isBrief: true,
        labels: ["ui", "a11y"],
      },
    });
  }

  let extItem = items.find((entry) => entry.title === EXTERNAL_TITLE);
  if (!extItem) {
    const created = await requestJson(`/api/v1/projects/${project.id}/work-items`, {
      method: "POST",
      body: {
        type: "chore",
        title: EXTERNAL_TITLE,
        specMarkdown:
          "Wait for the external staging smoke pipeline to validate Access JWT headers and report results.",
        acceptanceCriteria: [
          "Staging healthcheck returns 200",
          "Access JWT audience verification passes",
        ],
        status: "ready",
        priority: 1,
        targetRepoId: repoId,
        lane: "qa",
        labels: ["staging", "ci"],
      },
    });
    extItem = created.workItem;
  }

  if (extItem.status === "ready") {
    const lease = await requestJson(`/api/v1/work-items/${extItem.id}/claim`, {
      method: "POST",
      body: { ttlSeconds: 1800 },
    });
    await requestJson(`/api/v1/work-items/${extItem.id}/pause-external`, {
      method: "POST",
      body: {
        fencingToken: lease.fencingToken,
        externalRef: "gh-actions://acme/agent-pm/runs/91482011",
        checkCommand: "gh run watch 91482011 --exit-status",
        remainingWork: "Inspect staging smoke report and attach final verification packet.",
        gitHeadSha: "a91f402c88d1e7a2b5c3d4e5f6a7b8c9d0e1f2a3",
      },
    });
  }

  const core3 = items.find((entry) => entry.itemKey === "CORE-3");
  if (!core3) {
    throw new Error("Expected seeded work item CORE-3 not found");
  }

  const initialDetail = await requestJson(`/api/v1/work-items/${core3.id}`);
  if ((initialDetail.reviewVerdicts || []).length === 0) {
    await requestJson(`/api/v1/work-items/${core3.id}/review-verdicts`, {
      method: "POST",
      body: {
        focus: "security",
        isAdvisory: true,
        verdict: "block",
        reviewedSha: "9d4c210e",
        baseSha: "8a1b004c",
        provider: "openai",
        model: "gpt-5.2",
        summary: "Verify bearer scope guard rejects read-only tokens on write tools.",
        findings: [
          {
            filePath: "src/mcp/server.ts",
            lineNumber: 142,
            severity: "warning",
            ruleName: "mcp-scope-guard",
            body: "Ensure claim_task validates tasks:claim before invoking DO lease.",
          },
        ],
      },
    });

    await requestJson(`/api/v1/work-items/${core3.id}/review-verdicts`, {
      method: "POST",
      body: {
        focus: "correctness",
        isAdvisory: false,
        verdict: "pass",
        reviewedSha: "f38b12a4",
        baseSha: "8a1b004c",
        provider: "anthropic",
        model: "claude-sonnet-4",
        summary: "All 21 MCP tool schemas, scope checks, and unit tests pass.",
      },
    });
  }

  if ((initialDetail.media || []).length === 0) {
    await uploadMediaPair(core3.id, buildComparisonPng("before"), {
      label: "MCP context card (before)",
      pairGroup: "mcp-inspector-ui",
      pairRole: "before",
      filename: "mcp-context-before.png",
    });
    await uploadMediaPair(core3.id, buildComparisonPng("after"), {
      label: "MCP context card (after)",
      pairGroup: "mcp-inspector-ui",
      pairRole: "after",
      filename: "mcp-context-after.png",
    });
  }

  const [finalBoard, finalDetail] = await Promise.all([
    requestJson(`/api/v1/projects/${project.id}/board`),
    requestJson(`/api/v1/work-items/${core3.id}`),
  ]);

  const itemsByKey = {};
  for (const item of finalBoard.items || []) {
    itemsByKey[item.itemKey] = {
      id: item.id,
      status: item.status,
      lane: item.lane,
      title: item.title,
    };
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        baseUrl,
        projectId: project.id,
        itemsByKey,
        core3ReviewVerdicts: (finalDetail.reviewVerdicts || []).length,
        core3MediaCount: (finalDetail.media || []).length,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack || err.message : String(err));
  process.exit(1);
});
