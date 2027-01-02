import { createSignal, createUniqueId, For, onSettled, Show } from "solid-js";
import {
  ALLOWED_MEDIA_CONTENT_TYPES,
  MAX_MEDIA_BYTES,
  MAX_PENDING_MEDIA_ATTACHMENTS,
} from "../api";
import { Button } from "./ui/Button";
import { cx } from "./ui/classes";
import { AlertCircle, ImagePlus, Trash2 } from "./ui/icons";
import {
  extractImageFilesFromClipboard,
  formatByteSize,
  type PendingMediaAttachment,
  validateAndQueueMediaFiles,
} from "./workItemImagePicker";

const ACCEPT_MEDIA_TYPES = ALLOWED_MEDIA_CONTENT_TYPES.join(",");
const MAX_MEDIA_MIB = MAX_MEDIA_BYTES / (1024 * 1024);

function revokeObjectUrl(url: string): void {
  if (!url || !url.startsWith("blob:")) {
    return;
  }
  if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    URL.revokeObjectURL(url);
  }
}

function createObjectUrl(file: File): string {
  if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
    return URL.createObjectURL(file);
  }
  return "";
}

function createAttachmentId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `media-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface PendingMediaController {
  attachments: () => PendingMediaAttachment[];
  errors: () => string[];
  addFiles: (files: readonly File[]) => void;
  handlePaste: (event: ClipboardEvent) => void;
  remove: (id: string) => void;
  updateLabel: (id: string, label: string) => void;
  retainOnlyFailed: (
    uploadedIds: readonly string[],
    failed: readonly PendingMediaAttachment[]
  ) => void;
  clear: () => void;
}

export function createPendingMediaController(): PendingMediaController {
  let currentItems: PendingMediaAttachment[] = [];
  let nextUnnamedIndex = 1;
  const [attachments, setAttachments] = createSignal<PendingMediaAttachment[]>([]);
  const [errors, setErrors] = createSignal<string[]>([]);

  const commitItems = (next: PendingMediaAttachment[]) => {
    currentItems = next;
    setAttachments(next);
  };

  const addFiles = (files: readonly File[]) => {
    if (files.length === 0) {
      return;
    }
    const result = validateAndQueueMediaFiles(files, currentItems, nextUnnamedIndex);
    nextUnnamedIndex = result.nextUnnamedIndex;

    if (result.accepted.length > 0) {
      const additions: PendingMediaAttachment[] = result.accepted.map(({ file, label }) => ({
        id: createAttachmentId(),
        file,
        previewUrl: createObjectUrl(file),
        label,
        error: null,
      }));
      commitItems([...currentItems, ...additions]);
    }

    setErrors(result.errors);
  };

  const handlePaste = (event: ClipboardEvent) => {
    const pastedImages = extractImageFilesFromClipboard(event.clipboardData);
    if (pastedImages.length === 0) {
      return;
    }
    event.preventDefault();
    addFiles(pastedImages);
  };

  const remove = (id: string) => {
    const target = currentItems.find((item) => item.id === id);
    if (!target) {
      return;
    }
    revokeObjectUrl(target.previewUrl);
    commitItems(currentItems.filter((item) => item.id !== id));
  };

  const updateLabel = (id: string, label: string) => {
    commitItems(
      currentItems.map((item) => (item.id === id ? { ...item, label } : item))
    );
  };

  const retainOnlyFailed = (
    uploadedIds: readonly string[],
    failed: readonly PendingMediaAttachment[]
  ) => {
    const uploadedSet = new Set(uploadedIds);
    for (const item of currentItems) {
      if (uploadedSet.has(item.id)) {
        revokeObjectUrl(item.previewUrl);
      }
    }
    commitItems([...failed]);
    setErrors([]);
  };

  const clear = () => {
    for (const item of currentItems) {
      revokeObjectUrl(item.previewUrl);
    }
    commitItems([]);
    setErrors([]);
    nextUnnamedIndex = 1;
  };

  onSettled(() => () => clear());

  return {
    attachments,
    errors,
    addFiles,
    handlePaste,
    remove,
    updateLabel,
    retainOnlyFailed,
    clear,
  };
}

export interface WorkItemImagePickerProps {
  attachments: readonly PendingMediaAttachment[];
  errors: readonly string[];
  onAddFiles: (files: readonly File[]) => void;
  onRemove: (id: string) => void;
  onLabelChange: (id: string, label: string) => void;
  disabled?: boolean;
  allowAdd?: boolean;
  idPrefix?: string;
}

export function WorkItemImagePicker(props: WorkItemImagePickerProps) {
  const generatedId = createUniqueId();
  const [isDragging, setIsDragging] = createSignal(false);
  let dragDepth = 0;
  let fileInputEl: HTMLInputElement | undefined;

  const canAdd = () => props.allowAdd !== false;
  const inputId = () => `${props.idPrefix ?? generatedId}-media-input`;

  const resetDrag = () => {
    dragDepth = 0;
    setIsDragging(false);
  };

  const handleDragEnter = (event: DragEvent) => {
    event.preventDefault();
    if (props.disabled || !canAdd()) {
      return;
    }
    dragDepth += 1;
    setIsDragging(true);
  };

  const handleDragOver = (event: DragEvent) => {
    event.preventDefault();
    if (props.disabled || !canAdd()) {
      return;
    }
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = "copy";
    }
  };

  const handleDragLeave = (event: DragEvent) => {
    event.preventDefault();
    if (props.disabled || !canAdd()) {
      return;
    }
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      setIsDragging(false);
    }
  };

  const handleDrop = (event: DragEvent) => {
    event.preventDefault();
    resetDrag();
    if (props.disabled || !canAdd()) {
      return;
    }
    const droppedFiles = Array.from(event.dataTransfer?.files ?? []);
    if (droppedFiles.length > 0) {
      props.onAddFiles(droppedFiles);
    }
  };

  const handleFileChange = (event: Event & { currentTarget: HTMLInputElement }) => {
    const selected = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = "";
    if (selected.length > 0 && !props.disabled && canAdd()) {
      props.onAddFiles(selected);
    }
  };

  return (
    <div class="flex flex-col gap-2">
      <div class="flex items-center justify-between gap-2">
        <label
          for={canAdd() ? inputId() : undefined}
          class="text-sm font-medium text-text-primary"
        >
          Reference Images <span class="font-normal text-text-muted">(optional)</span>
        </label>
        <span class="font-mono text-xs text-text-muted">
          {props.attachments.length}/{MAX_PENDING_MEDIA_ATTACHMENTS}
        </span>
      </div>

      <Show when={canAdd()}>
        <section
          aria-label="Reference image dropzone"
          class={cx(
            "flex flex-col items-start gap-2 rounded-lg border border-dashed p-3 transition-colors sm:flex-row sm:items-center sm:justify-between",
            isDragging()
              ? "border-accent bg-surface-muted"
              : "border-border-subtle bg-canvas"
          )}
          data-dragging={isDragging() ? "true" : undefined}
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          <input
            ref={(el) => {
              fileInputEl = el;
            }}
            id={inputId()}
            type="file"
            multiple
            accept={ACCEPT_MEDIA_TYPES}
            disabled={props.disabled}
            class="sr-only"
            tabindex={-1}
            onChange={handleFileChange}
          />
          <div class="flex flex-col gap-0.5 text-xs text-text-secondary">
            <span>
              PNG, JPEG, or WebP up to {MAX_MEDIA_MIB} MiB each. Drag &amp; drop, paste, or browse.
            </span>
          </div>
          <Button
            type="button"
            variant="default"
            size="sm"
            disabled={props.disabled}
            onClick={() => fileInputEl?.click()}
          >
            <ImagePlus class="size-3.5" aria-hidden="true" />
            <span>Add Images</span>
          </Button>
        </section>
      </Show>

      <p class="text-xs text-text-muted">
        Uploaded images are publicly readable via <code class="font-mono">/media/*</code> links.
        Do not include secrets or sensitive data.
      </p>

      <Show when={props.errors.length > 0}>
        <div
          role="alert"
          class="flex flex-col gap-1 rounded-lg border border-status-quarantine-fg/35 bg-status-quarantine-bg px-3 py-2 text-xs text-status-quarantine-fg"
        >
          <For each={props.errors}>
            {(err) => (
              <div class="flex items-start gap-1.5">
                <AlertCircle class="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                <span>{err}</span>
              </div>
            )}
          </For>
        </div>
      </Show>

      <Show when={props.attachments.length > 0}>
        <ul class="flex flex-col gap-2">
          <For each={props.attachments}>
            {(item) => (
              <li class="flex items-start gap-3 rounded-lg border border-border-subtle bg-surface p-2.5">
                <img
                  src={item.previewUrl}
                  alt={item.label || item.file.name}
                  class="size-12 shrink-0 rounded-md border border-border-subtle bg-canvas object-cover"
                />
                <div class="flex min-w-0 flex-1 flex-col gap-1">
                  <div class="flex items-center gap-2">
                    <input
                      type="text"
                      aria-label={`Label for ${item.file.name}`}
                      placeholder="Optional label"
                      value={item.label}
                      disabled={props.disabled}
                      onInput={(event) => props.onLabelChange(item.id, event.currentTarget.value)}
                      class="h-8 min-w-0 flex-1 rounded-md border border-border-subtle bg-canvas px-2 text-xs text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none disabled:opacity-50"
                    />
                    <span class="shrink-0 font-mono text-xs text-text-muted">
                      {formatByteSize(item.file.size)}
                    </span>
                  </div>
                  <Show when={item.error}>
                    {(err) => (
                      <p
                        role="alert"
                        class="flex items-center gap-1 text-xs text-status-quarantine-fg"
                      >
                        <AlertCircle class="size-3 shrink-0" aria-hidden="true" />
                        <span>{err()}</span>
                      </p>
                    )}
                  </Show>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={`Remove image: ${item.label || item.file.name}`}
                  disabled={props.disabled}
                  onClick={() => props.onRemove(item.id)}
                  class="size-8 shrink-0 px-0"
                >
                  <Trash2 class="size-3.5" aria-hidden="true" />
                </Button>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </div>
  );
}
