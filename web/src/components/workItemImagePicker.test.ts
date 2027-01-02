import { describe, expect, it, vi } from "vitest";
import { MAX_MEDIA_BYTES, MAX_PENDING_MEDIA_ATTACHMENTS, type WorkItemRecord } from "../api";
import {
  deriveMediaLabel,
  extractImageFilesFromClipboard,
  formatByteSize,
  isAllowedMediaContentType,
  makeMediaDedupeKey,
  type PendingMediaAttachment,
  submissionButtonLabel,
  uploadPendingMediaSequentially,
  validateAndQueueMediaFiles,
} from "./workItemImagePicker";

function makeFile(
  name: string,
  size: number,
  type: string,
  lastModified = 1_700_000_000_000
): File {
  const file = new File([new Uint8Array(Math.min(size, 16))], name, {
    type,
    lastModified,
  });
  Object.defineProperty(file, "size", { value: size });
  return file;
}

function makeMediaRecord(id: string) {
  return {
    id,
    workItemId: "wi-1",
    actorId: "actor-1",
    label: `Label ${id}`,
    pairGroup: null,
    pairRole: null,
    r2Key: `media/wi-1/${id}.png`,
    url: `https://example.com/media/wi-1/${id}.png`,
    contentType: "image/png",
    byteSize: 12,
    sha256: "abc123",
    createdAt: "2027-01-01T00:00:00.000Z",
  };
}

function makeAttachment(
  id: string,
  name: string,
  label = `Label ${id}`,
  type = "image/png"
): PendingMediaAttachment {
  return {
    id,
    file: makeFile(name, 12, type),
    previewUrl: `blob:http://localhost/${id}`,
    label,
    error: null,
  };
}

function makeWorkItem(): WorkItemRecord {
  return {
    id: "wi-1",
    projectId: "proj-1",
    itemKey: "CORE-1",
    parentId: null,
    type: "bug",
    title: "Broken button",
    specMarkdown: "Details",
    acceptanceCriteria: [],
    specFeedback: null,
    status: "backlog",
    priority: 2,
    targetRepoId: null,
    labels: [],
    lane: null,
    isBrief: true,
    externalWait: null,
    budget: {
      maxAttempts: 3,
      maxFixRounds: 3,
      maxAgentTurns: 100,
      maxCostUsd: 5,
    },
    attemptsUsed: 0,
    fixRoundsUsed: 0,
    turnsUsed: 0,
    costUsdUsed: 0,
    activeLeaseActorId: null,
    activeFencingToken: 0,
    leaseExpiresAt: null,
    reviewLeases: [],
    createdBy: "actor-1",
    createdAt: "2027-01-01T00:00:00.000Z",
    updatedAt: "2027-01-01T00:00:00.000Z",
  };
}

describe("workItemImagePicker helpers", () => {
  it("normalizes and checks allowed media MIME types", () => {
    expect(isAllowedMediaContentType("image/png")).toBe(true);
    expect(isAllowedMediaContentType("IMAGE/JPEG; charset=binary")).toBe(true);
    expect(isAllowedMediaContentType(" image/webp ")).toBe(true);
    expect(isAllowedMediaContentType("image/gif")).toBe(false);
    expect(isAllowedMediaContentType("image/svg+xml")).toBe(false);
    expect(isAllowedMediaContentType("text/plain")).toBe(false);
    expect(isAllowedMediaContentType("")).toBe(false);
  });

  it("formats byte sizes cleanly", () => {
    expect(formatByteSize(0)).toBe("0 B");
    expect(formatByteSize(-10)).toBe("0 B");
    expect(formatByteSize(512)).toBe("512 B");
    expect(formatByteSize(1024)).toBe("1.0 KB");
    expect(formatByteSize(12_700)).toBe("12.4 KB");
    expect(formatByteSize(2.1 * 1024 * 1024)).toBe("2.1 MB");
  });

  it("derives readable labels from filenames and falls back for unnamed paste names", () => {
    expect(deriveMediaLabel({ name: "login_button-broken.png", type: "image/png" }, 1)).toBe(
      "login button broken"
    );
    expect(deriveMediaLabel({ name: "  my--hero___shot.webp ", type: "image/webp" }, 2)).toBe(
      "my hero shot"
    );
    expect(deriveMediaLabel({ name: "image.png", type: "image/png" }, 1)).toBe("Reference image 1");
    expect(deriveMediaLabel({ name: "BLOB.JPG", type: "image/jpeg" }, 3)).toBe("Reference image 3");
    expect(deriveMediaLabel({ name: "paste.webp", type: "image/webp" }, 4)).toBe(
      "Reference image 4"
    );
    expect(deriveMediaLabel({ name: "clipboard.png", type: "image/png" }, 5)).toBe(
      "Reference image 5"
    );
    expect(deriveMediaLabel({ name: "", type: "image/png" }, 6)).toBe("Reference image 6");
    const longName = `${"a".repeat(150)}.png`;
    expect(deriveMediaLabel({ name: longName, type: "image/png" }, 1).length).toBe(120);
  });

  it("builds normalized dedupe keys", () => {
    const a = makeFile("shot.png", 42, "IMAGE/PNG; charset=utf-8", 123);
    const b = makeFile("shot.png", 42, "image/png", 123);
    const c = makeFile("shot.png", 43, "image/png", 123);
    expect(makeMediaDedupeKey(a)).toBe(makeMediaDedupeKey(b));
    expect(makeMediaDedupeKey(a)).not.toBe(makeMediaDedupeKey(c));
  });

  it("validates empty, invalid MIME, oversized, exact limit, duplicate, cap, and mixed batches", () => {
    const empty = makeFile("empty.png", 0, "image/png");
    const gif = makeFile("anim.gif", 100, "image/gif");
    const tooLarge = makeFile("huge.png", MAX_MEDIA_BYTES + 1, "image/png");
    const exactLimit = makeFile("exact.webp", MAX_MEDIA_BYTES, "image/webp");
    const valid1 = makeFile("first_shot.png", 100, "image/png", 1);
    const dupOfValid1 = makeFile("first_shot.png", 100, "image/png", 1);
    const existing = [makeAttachment("ex-1", "existing.jpg", "Existing", "image/jpeg")];
    const dupOfExisting = makeFile("existing.jpg", 12, "image/jpeg");
    const unnamed1 = makeFile("image.png", 100, "image/png", 2);
    const unnamed2 = makeFile("blob.png", 100, "image/png", 3);

    const mixed = validateAndQueueMediaFiles(
      [empty, gif, tooLarge, exactLimit, valid1, dupOfValid1, dupOfExisting, unnamed1, unnamed2],
      existing,
      1
    );

    expect(mixed.accepted.map((item) => item.file)).toEqual([
      exactLimit,
      valid1,
      unnamed1,
      unnamed2,
    ]);
    expect(mixed.accepted.map((item) => item.label)).toEqual([
      "exact",
      "first shot",
      "Reference image 1",
      "Reference image 2",
    ]);
    expect(mixed.nextUnnamedIndex).toBe(3);
    expect(mixed.errors).toHaveLength(5);
    expect(mixed.errors[0]).toContain("empty.png");
    expect(mixed.errors[1]).toContain("anim.gif");
    expect(mixed.errors[2]).toContain("huge.png");
    expect(mixed.errors[3]).toContain("first_shot.png");
    expect(mixed.errors[4]).toContain("existing.jpg");

    // Enforce MAX_PENDING_MEDIA_ATTACHMENTS cap across existing + new
    const alreadyMax = Array.from({ length: MAX_PENDING_MEDIA_ATTACHMENTS - 1 }, (_, i) =>
      makeAttachment(`cap-${i}`, `cap-${i}.png`)
    );
    const capResult = validateAndQueueMediaFiles(
      [
        makeFile("fits.png", 50, "image/png", 10),
        makeFile("overflow.png", 50, "image/png", 11),
      ],
      alreadyMax,
      1
    );
    expect(capResult.accepted).toHaveLength(1);
    expect(capResult.accepted[0]?.file.name).toBe("fits.png");
    expect(capResult.errors).toHaveLength(1);
    expect(capResult.errors[0]).toContain("overflow.png");
    expect(capResult.errors[0]).toContain(String(MAX_PENDING_MEDIA_ATTACHMENTS));
  });

  it("extracts image files from clipboard items, ignores plain text, and falls back to files", () => {
    const pngFile = makeFile("clip.png", 100, "image/png");
    const gifFile = makeFile("clip.gif", 100, "image/gif");

    const textOnlyTransfer = {
      items: [{ kind: "string", type: "text/plain", getAsFile: () => null }],
      files: [],
    } as unknown as DataTransfer;
    expect(extractImageFilesFromClipboard(textOnlyTransfer)).toEqual([]);

    const mixedTransfer = {
      items: [
        { kind: "string", type: "text/plain", getAsFile: () => null },
        { kind: "file", type: "image/png", getAsFile: () => pngFile },
        { kind: "file", type: "image/gif", getAsFile: () => gifFile },
        { kind: "file", type: "application/pdf", getAsFile: () => makeFile("doc.pdf", 10, "application/pdf") },
      ],
      files: [],
    } as unknown as DataTransfer;
    expect(extractImageFilesFromClipboard(mixedTransfer)).toEqual([pngFile, gifFile]);

    const fallbackTransfer = {
      items: [],
      files: [pngFile, makeFile("note.txt", 10, "text/plain")],
    } as unknown as DataTransfer;
    expect(extractImageFilesFromClipboard(fallbackTransfer)).toEqual([pngFile]);

    expect(extractImageFilesFromClipboard(null)).toEqual([]);
    expect(extractImageFilesFromClipboard(undefined)).toEqual([]);
  });

  it("uploads sequentially with progress and handles partial failures", async () => {
    const a1 = makeAttachment("a1", "one.png", "  First  ");
    const a2 = makeAttachment("a2", "two.png", "   ");
    const a3 = makeAttachment("a3", "three.png", "Third");
    const calls: string[] = [];
    const progress: Array<[number, number]> = [];

    const upload = vi.fn(async (_workItemId: string, input: { file: File; label?: string }) => {
      calls.push(input.file.name);
      if (input.file.name === "two.png") {
        throw new Error("Network timeout");
      }
      return makeMediaRecord(input.file.name);
    });

    const result = await uploadPendingMediaSequentially({
      workItemId: "wi-1",
      attachments: [a1, a2, a3],
      upload,
      onProgress: (current, total) => progress.push([current, total]),
    });

    expect(calls).toEqual(["one.png", "two.png", "three.png"]);
    expect(progress).toEqual([
      [1, 3],
      [2, 3],
      [3, 3],
    ]);
    expect(upload).toHaveBeenNthCalledWith(1, "wi-1", { file: a1.file, label: "First" });
    expect(upload).toHaveBeenNthCalledWith(2, "wi-1", { file: a2.file, label: undefined });
    expect(upload).toHaveBeenNthCalledWith(3, "wi-1", { file: a3.file, label: "Third" });
    expect(result.uploadedIds).toEqual(["a1", "a3"]);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]).toMatchObject({
      id: "a2",
      error: "Network timeout",
      previewUrl: a2.previewUrl,
    });
  });

  it("formats submission button labels for each phase", () => {
    const item = makeWorkItem();
    expect(submissionButtonLabel({ kind: "editing" }, "Create Bug")).toBe("Create Bug");
    expect(submissionButtonLabel({ kind: "creating" }, "Create Bug")).toBe("Creating…");
    expect(
      submissionButtonLabel(
        { kind: "uploading", createdItem: item, current: 2, total: 3 },
        "Create Bug"
      )
    ).toBe("Uploading 2/3…");
    expect(
      submissionButtonLabel({ kind: "retry_uploads", createdItem: item }, "Create Bug")
    ).toBe("Retry Failed Uploads");
  });
});
