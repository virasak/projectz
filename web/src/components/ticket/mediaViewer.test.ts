import { describe, expect, it } from "vitest";
import type { WorkItemMediaRecord } from "../../api";
import { resolveActiveMediaIndex, resolveSafeMedia, stepMediaIndex } from "./mediaViewer";

function makeMedia(id: string, url: string, label = id): WorkItemMediaRecord {
  return {
    id,
    workItemId: "wi-1",
    actorId: "builder-1",
    label,
    pairGroup: null,
    pairRole: null,
    r2Key: `media/${id}.png`,
    url,
    contentType: "image/png",
    byteSize: 128,
    sha256: `sha-${id}`,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("resolveSafeMedia", () => {
  it("returns an empty array for empty input", () => {
    expect(resolveSafeMedia([])).toEqual([]);
  });

  it("keeps relative /media paths and http/https URLs while filtering unsafe values", () => {
    const items = [
      makeMedia("rel", "/media/a.png"),
      makeMedia("http", "http://example.com/b.png"),
      makeMedia("https", "https://example.com/c.png"),
      makeMedia("js", "javascript:alert(1)"),
      makeMedia("data", "data:image/png;base64,abc"),
      makeMedia("proto-rel", "//evil.example/d.png"),
      makeMedia("empty", ""),
      makeMedia("ctrl", "/media/e.png\n"),
    ];

    expect(resolveSafeMedia(items).map((item) => item.id)).toEqual(["rel", "http", "https"]);
  });
});

describe("resolveActiveMediaIndex", () => {
  const list = [
    makeMedia("m-1", "/media/1.png"),
    makeMedia("m-2", "/media/2.png"),
    makeMedia("m-3", "/media/3.png"),
  ];

  it("returns -1 when selection is null or safe media is empty", () => {
    expect(resolveActiveMediaIndex(list, null, 1)).toBe(-1);
    expect(resolveActiveMediaIndex([], "m-1", 0)).toBe(-1);
    expect(resolveActiveMediaIndex([], null, 0)).toBe(-1);
  });

  it("tracks the matching id across reorders and insertions", () => {
    expect(resolveActiveMediaIndex(list, "m-2", 0)).toBe(1);
    const reordered = [makeMedia("m-0", "/media/0.png"), ...list].reverse();
    expect(resolveActiveMediaIndex(reordered, "m-2", 0)).toBe(1);
    expect(resolveActiveMediaIndex(reordered, "m-0", 0)).toBe(3);
  });

  it("clamps lastKnownIndex when the active id is removed", () => {
    expect(resolveActiveMediaIndex(list, "removed", 0)).toBe(0);
    expect(resolveActiveMediaIndex(list, "removed", 1)).toBe(1);
    expect(resolveActiveMediaIndex(list, "removed", 99)).toBe(2);
    expect(resolveActiveMediaIndex(list, "removed", -4)).toBe(0);
    expect(resolveActiveMediaIndex(list, "removed", 1.9)).toBe(1);
  });
});

describe("stepMediaIndex", () => {
  it("returns -1 when total is zero or negative", () => {
    expect(stepMediaIndex(0, 0, "next")).toBe(-1);
    expect(stepMediaIndex(0, -2, "prev")).toBe(-1);
  });

  it("bounds prev and next navigation at the ends of the list", () => {
    expect(stepMediaIndex(0, 3, "prev")).toBe(0);
    expect(stepMediaIndex(2, 3, "next")).toBe(2);
    expect(stepMediaIndex(1, 3, "prev")).toBe(0);
    expect(stepMediaIndex(1, 3, "next")).toBe(2);
  });

  it("supports home and end navigation and single-item lists", () => {
    expect(stepMediaIndex(2, 4, "home")).toBe(0);
    expect(stepMediaIndex(0, 4, "end")).toBe(3);
    expect(stepMediaIndex(0, 1, "prev")).toBe(0);
    expect(stepMediaIndex(0, 1, "next")).toBe(0);
    expect(stepMediaIndex(0, 1, "home")).toBe(0);
    expect(stepMediaIndex(0, 1, "end")).toBe(0);
  });

  it("clamps out-of-bounds currentIndex before stepping", () => {
    expect(stepMediaIndex(-5, 3, "next")).toBe(1);
    expect(stepMediaIndex(10, 3, "prev")).toBe(1);
    expect(stepMediaIndex(1.8, 4, "next")).toBe(2);
  });
});
