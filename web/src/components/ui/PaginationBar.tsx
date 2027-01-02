import type { JSX } from "@solidjs/web";
import { createMemo, createUniqueId, Show } from "solid-js";
import {
  formatPaginationRange,
  getPaginationMeta,
  PAGE_SIZE_SELECT_OPTIONS,
  type PageSize,
  parsePageSizeOption,
  shouldShowPagination,
} from "../../lib/pagination";
import { Button } from "./Button";
import { cx } from "./classes";
import { Label } from "./Field";
import { ChevronLeft, ChevronRight } from "./icons";
import { Select } from "./Select";

export interface PaginationBarProps {
  ariaLabel: string;
  page: number;
  pageSize: number;
  totalItems: number;
  defaultPageSize?: number;
  compact?: boolean;
  showPageSizeSelect?: boolean;
  onPageChange: (page: number) => void;
  onPageSizeChange?: (pageSize: PageSize) => void;
  class?: JSX.ClassValue;
}

export function PaginationBar(props: PaginationBarProps) {
  const pageSizeSelectId = createUniqueId();
  const meta = createMemo(() => getPaginationMeta(props.totalItems, props.page, props.pageSize));
  const defaultSize = () => props.defaultPageSize ?? props.pageSize;

  return (
    <Show when={shouldShowPagination(meta(), defaultSize())}>
      <nav
        aria-label={props.ariaLabel}
        data-pagination="true"
        data-pagination-compact={props.compact ? "true" : undefined}
        class={cx(
          props.compact
            ? "flex min-w-0 items-center justify-between gap-1.5"
            : "flex flex-wrap items-center justify-between gap-2 px-1",
          props.class
        )}
      >
        <div class="flex min-w-0 flex-wrap items-center gap-2">
          <span
            class="text-xs text-text-secondary tabular-nums whitespace-nowrap"
            data-pagination-range="true"
          >
            {formatPaginationRange(meta())}
          </span>
          <Show when={!props.compact && props.showPageSizeSelect && props.onPageSizeChange}>
            <div class="flex items-center gap-1.5">
              <Label for={pageSizeSelectId} class="sr-only sm:not-sr-only sm:text-xs sm:text-text-muted">
                Rows
              </Label>
              <Select
                id={pageSizeSelectId}
                ariaLabel={`${props.ariaLabel} rows per page`}
                class="h-8 w-20 text-xs"
                value={String(meta().pageSize)}
                options={PAGE_SIZE_SELECT_OPTIONS}
                onValueChange={(val) => {
                  const next = parsePageSizeOption(val);
                  if (next !== null) {
                    props.onPageSizeChange?.(next);
                  }
                }}
              />
            </div>
          </Show>
        </div>

        <div class={cx("flex shrink-0 items-center", props.compact ? "gap-1" : "gap-2")}>
          <Show when={!props.compact}>
            <span class="text-xs text-text-secondary tabular-nums whitespace-nowrap">
              Page {meta().page} of {meta().totalPages}
            </span>
          </Show>
          <div class="flex items-center gap-1">
            <Button
              type="button"
              size="sm"
              aria-label="Previous page"
              disabled={!meta().hasPrev}
              class={props.compact ? "h-7 w-7 p-0" : undefined}
              onClick={() => props.onPageChange(meta().page - 1)}
            >
              <ChevronLeft class="size-3.5 shrink-0" aria-hidden="true" />
              <Show when={!props.compact}>
                <span class="hidden sm:inline">Prev</span>
              </Show>
            </Button>
            <Button
              type="button"
              size="sm"
              aria-label="Next page"
              disabled={!meta().hasNext}
              class={props.compact ? "h-7 w-7 p-0" : undefined}
              onClick={() => props.onPageChange(meta().page + 1)}
            >
              <Show when={!props.compact}>
                <span class="hidden sm:inline">Next</span>
              </Show>
              <ChevronRight class="size-3.5 shrink-0" aria-hidden="true" />
            </Button>
          </div>
        </div>
      </nav>
    </Show>
  );
}
