import type { SelectOption } from "../components/ui/Select";

export const PAGE_SIZE_OPTIONS = [10, 25, 50, 100] as const;

export type PageSize = (typeof PAGE_SIZE_OPTIONS)[number];

export const DEFAULT_KANBAN_PAGE_SIZE: PageSize = 10;
export const DEFAULT_TABLE_PAGE_SIZE: PageSize = 25;
export const DEFAULT_INBOX_PAGE_SIZE: PageSize = 25;

export const PAGE_SIZE_SELECT_OPTIONS: readonly SelectOption[] = PAGE_SIZE_OPTIONS.map((size) => ({
  value: String(size),
  label: String(size),
}));

export interface PaginationMeta {
  page: number;
  pageSize: number;
  totalItems: number;
  totalPages: number;
  start: number;
  end: number;
  hasPrev: boolean;
  hasNext: boolean;
}

export interface PaginatedSlice<T> extends PaginationMeta {
  items: T[];
}

export function parsePageSizeOption(value: string | null | undefined): PageSize | null {
  if (value === null || value === undefined) {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  return PAGE_SIZE_OPTIONS.find((option) => String(option) === trimmed) ?? null;
}

export function computeTotalPages(totalItems: number, pageSize: number): number {
  const safeTotal = Number.isFinite(totalItems) ? Math.max(0, Math.floor(totalItems)) : 0;
  const safeSize = Number.isFinite(pageSize) ? Math.max(1, Math.floor(pageSize)) : 1;
  return Math.max(1, Math.ceil(safeTotal / safeSize));
}

export function clampPage(page: number, totalPages: number): number {
  const safeTotalPages = Number.isFinite(totalPages) ? Math.max(1, Math.floor(totalPages)) : 1;
  const safePage = Number.isFinite(page) ? Math.floor(page) : 1;
  return Math.min(safeTotalPages, Math.max(1, safePage));
}

export function getPaginationMeta(
  totalItems: number,
  requestedPage: number,
  requestedPageSize: number
): PaginationMeta {
  const safeTotal = Number.isFinite(totalItems) ? Math.max(0, Math.floor(totalItems)) : 0;
  const pageSize = Number.isFinite(requestedPageSize)
    ? Math.max(1, Math.floor(requestedPageSize))
    : 1;

  if (safeTotal === 0) {
    return {
      page: 1,
      pageSize,
      totalItems: 0,
      totalPages: 1,
      start: 0,
      end: 0,
      hasPrev: false,
      hasNext: false,
    };
  }

  const totalPages = computeTotalPages(safeTotal, pageSize);
  const page = clampPage(requestedPage, totalPages);
  const start = (page - 1) * pageSize + 1;
  const end = Math.min(safeTotal, page * pageSize);

  return {
    page,
    pageSize,
    totalItems: safeTotal,
    totalPages,
    start,
    end,
    hasPrev: page > 1,
    hasNext: page < totalPages,
  };
}

export function paginateItems<T>(
  items: readonly T[],
  requestedPage: number,
  requestedPageSize: number
): PaginatedSlice<T> {
  const meta = getPaginationMeta(items.length, requestedPage, requestedPageSize);
  return {
    ...meta,
    items: meta.totalItems === 0 ? [] : items.slice(meta.start - 1, meta.end),
  };
}

export function formatPaginationRange(
  meta: Pick<PaginationMeta, "start" | "end" | "totalItems">
): string {
  if (meta.totalItems === 0) {
    return "0 of 0";
  }
  return `${meta.start}–${meta.end} of ${meta.totalItems}`;
}

export function shouldShowPagination(
  meta: Pick<PaginationMeta, "totalItems" | "totalPages" | "pageSize">,
  defaultPageSize: number
): boolean {
  return meta.totalItems > 0 && (meta.totalPages > 1 || meta.pageSize !== defaultPageSize);
}
