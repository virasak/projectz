import { describe, expect, it } from "vitest";
import {
  clampPage,
  computeTotalPages,
  DEFAULT_INBOX_PAGE_SIZE,
  DEFAULT_KANBAN_PAGE_SIZE,
  DEFAULT_TABLE_PAGE_SIZE,
  formatPaginationRange,
  getPaginationMeta,
  PAGE_SIZE_OPTIONS,
  PAGE_SIZE_SELECT_OPTIONS,
  paginateItems,
  parsePageSizeOption,
  shouldShowPagination,
} from "./pagination";

describe("pagination helper", () => {
  it("exports expected defaults and select options", () => {
    expect(PAGE_SIZE_OPTIONS).toEqual([10, 25, 50, 100]);
    expect(DEFAULT_KANBAN_PAGE_SIZE).toBe(10);
    expect(DEFAULT_TABLE_PAGE_SIZE).toBe(25);
    expect(DEFAULT_INBOX_PAGE_SIZE).toBe(25);
    expect(PAGE_SIZE_SELECT_OPTIONS).toEqual([
      { value: "10", label: "10" },
      { value: "25", label: "25" },
      { value: "50", label: "50" },
      { value: "100", label: "100" },
    ]);
  });

  it("parses valid page size options and rejects invalid values", () => {
    expect(parsePageSizeOption("10")).toBe(10);
    expect(parsePageSizeOption("25")).toBe(25);
    expect(parsePageSizeOption(" 50 ")).toBe(50);
    expect(parsePageSizeOption("100")).toBe(100);

    expect(parsePageSizeOption(null)).toBeNull();
    expect(parsePageSizeOption(undefined)).toBeNull();
    expect(parsePageSizeOption("")).toBeNull();
    expect(parsePageSizeOption("   ")).toBeNull();
    expect(parsePageSizeOption("15")).toBeNull();
    expect(parsePageSizeOption("25.0")).toBeNull();
    expect(parsePageSizeOption("1e1")).toBeNull();
    expect(parsePageSizeOption("025")).toBeNull();
    expect(parsePageSizeOption("abc")).toBeNull();
  });

  it("computes total pages safely including non-finite inputs", () => {
    expect(computeTotalPages(0, 10)).toBe(1);
    expect(computeTotalPages(-5, 10)).toBe(1);
    expect(computeTotalPages(1, 10)).toBe(1);
    expect(computeTotalPages(10, 10)).toBe(1);
    expect(computeTotalPages(11, 10)).toBe(2);
    expect(computeTotalPages(50, 25)).toBe(2);
    expect(computeTotalPages(51, 25)).toBe(3);
    expect(computeTotalPages(Number.NaN, 10)).toBe(1);
    expect(computeTotalPages(Number.POSITIVE_INFINITY, 10)).toBe(1);
    expect(computeTotalPages(10, Number.NaN)).toBe(10);
    expect(computeTotalPages(10, 0)).toBe(10);
    expect(computeTotalPages(10, -5)).toBe(10);
  });

  it("clamps pages into [1, totalPages] and falls back to 1 on non-finite values", () => {
    expect(clampPage(0, 5)).toBe(1);
    expect(clampPage(-10, 5)).toBe(1);
    expect(clampPage(1, 5)).toBe(1);
    expect(clampPage(3.9, 5)).toBe(3);
    expect(clampPage(5, 5)).toBe(5);
    expect(clampPage(6, 5)).toBe(5);
    expect(clampPage(Number.NaN, 5)).toBe(1);
    expect(clampPage(Number.POSITIVE_INFINITY, 5)).toBe(1);
    expect(clampPage(2, 0)).toBe(1);
    expect(clampPage(2, Number.NaN)).toBe(1);
  });

  it("returns empty metadata cleanly", () => {
    expect(getPaginationMeta(0, 3, 25)).toEqual({
      page: 1,
      pageSize: 25,
      totalItems: 0,
      totalPages: 1,
      start: 0,
      end: 0,
      hasPrev: false,
      hasNext: false,
    });
    expect(paginateItems([], 2, 10)).toEqual({
      items: [],
      page: 1,
      pageSize: 10,
      totalItems: 0,
      totalPages: 1,
      start: 0,
      end: 0,
      hasPrev: false,
      hasNext: false,
    });
  });

  it("paginates single page, exact multiples, partial last page, and clamps out-of-range pages", () => {
    const sample = Array.from({ length: 25 }, (_, i) => i + 1);

    expect(paginateItems(sample.slice(0, 5), 1, 10)).toMatchObject({
      items: [1, 2, 3, 4, 5],
      page: 1,
      totalPages: 1,
      start: 1,
      end: 5,
      hasPrev: false,
      hasNext: false,
    });

    expect(paginateItems(sample.slice(0, 20), 2, 10)).toMatchObject({
      items: [11, 12, 13, 14, 15, 16, 17, 18, 19, 20],
      page: 2,
      totalPages: 2,
      start: 11,
      end: 20,
      hasPrev: true,
      hasNext: false,
    });

    expect(paginateItems(sample, 1, 10)).toMatchObject({
      items: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      page: 1,
      totalPages: 3,
      start: 1,
      end: 10,
      hasPrev: false,
      hasNext: true,
    });

    expect(paginateItems(sample, 3, 10)).toMatchObject({
      items: [21, 22, 23, 24, 25],
      page: 3,
      totalPages: 3,
      start: 21,
      end: 25,
      hasPrev: true,
      hasNext: false,
    });

    expect(paginateItems(sample, 99, 10)).toMatchObject({
      items: [21, 22, 23, 24, 25],
      page: 3,
      totalPages: 3,
      start: 21,
      end: 25,
      hasPrev: true,
      hasNext: false,
    });

    expect(paginateItems(sample, -2, 10)).toMatchObject({
      items: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      page: 1,
      start: 1,
      end: 10,
      hasPrev: false,
      hasNext: true,
    });

    expect(paginateItems(sample, Number.NaN, 10)).toMatchObject({
      page: 1,
      start: 1,
      end: 10,
    });

    expect(paginateItems(sample.slice(0, 12), 3, 10)).toMatchObject({
      items: [11, 12],
      page: 2,
      totalPages: 2,
      start: 11,
      end: 12,
      hasPrev: true,
      hasNext: false,
    });
  });

  it("formats ranges with en-dash", () => {
    expect(formatPaginationRange({ start: 0, end: 0, totalItems: 0 })).toBe("0 of 0");
    expect(formatPaginationRange({ start: 1, end: 10, totalItems: 25 })).toBe("1–10 of 25");
    expect(formatPaginationRange({ start: 21, end: 25, totalItems: 25 })).toBe("21–25 of 25");
  });

  it("controls progressive disclosure via shouldShowPagination", () => {
    expect(shouldShowPagination({ totalItems: 0, totalPages: 1, pageSize: 25 }, 25)).toBe(false);
    expect(shouldShowPagination({ totalItems: 0, totalPages: 1, pageSize: 50 }, 25)).toBe(false);
    expect(shouldShowPagination({ totalItems: 25, totalPages: 1, pageSize: 25 }, 25)).toBe(false);
    expect(shouldShowPagination({ totalItems: 26, totalPages: 2, pageSize: 25 }, 25)).toBe(true);
    expect(shouldShowPagination({ totalItems: 30, totalPages: 1, pageSize: 50 }, 25)).toBe(true);
    expect(shouldShowPagination({ totalItems: 10, totalPages: 1, pageSize: 10 }, 25)).toBe(true);
  });
});
