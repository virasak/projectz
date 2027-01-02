import {
  ALLOWED_MEDIA_CONTENT_TYPES,
  type AllowedMediaContentType,
  MAX_MEDIA_BYTES,
  MAX_PENDING_MEDIA_ATTACHMENTS,
  uploadWorkItemMedia,
  type WorkItemRecord,
} from "../api";

export interface PendingMediaAttachment {
  id: string;
  file: File;
  previewUrl: string;
  label: string;
  error: string | null;
}

export type CreateSubmissionPhase =
  | { kind: "editing" }
  | { kind: "creating" }
  | { kind: "uploading"; createdItem: WorkItemRecord; current: number; total: number }
  | { kind: "retry_uploads"; createdItem: WorkItemRecord };

const MAX_MEDIA_LABEL_LENGTH = 120;
const GENERIC_MEDIA_NAMES = new Set(["image", "blob", "paste", "clipboard"]);

function normalizeContentType(contentType: string): string {
  return contentType.split(";")[0]?.trim().toLowerCase() ?? "";
}

export function isAllowedMediaContentType(
  contentType: string
): contentType is AllowedMediaContentType {
  const normalized = normalizeContentType(contentType);
  return (ALLOWED_MEDIA_CONTENT_TYPES as readonly string[]).includes(normalized);
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  const kb = bytes / 1024;
  if (kb < 1024) {
    return `${kb.toFixed(1)} KB`;
  }
  const mb = kb / 1024;
  return `${mb.toFixed(1)} MB`;
}

function deriveLabelWithMeta(
  file: Pick<File, "name" | "type">,
  fallbackIndex: number
): { label: string; usedFallback: boolean } {
  const rawName = file.name.trim();
  const withoutExt = rawName.replace(/\.[^./\\]+$/, "");
  const cleaned = withoutExt
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (cleaned.length === 0 || GENERIC_MEDIA_NAMES.has(cleaned.toLowerCase())) {
    return {
      label: `Reference image ${fallbackIndex}`,
      usedFallback: true,
    };
  }

  return {
    label:
      cleaned.length > MAX_MEDIA_LABEL_LENGTH
        ? cleaned.slice(0, MAX_MEDIA_LABEL_LENGTH).trimEnd()
        : cleaned,
    usedFallback: false,
  };
}

export function deriveMediaLabel(
  file: Pick<File, "name" | "type">,
  fallbackIndex: number
): string {
  return deriveLabelWithMeta(file, fallbackIndex).label;
}

export function makeMediaDedupeKey(
  file: Pick<File, "name" | "size" | "type" | "lastModified">
): string {
  return `${file.name}\0${file.size}\0${normalizeContentType(file.type)}\0${file.lastModified}`;
}

export interface ValidateAndQueueMediaResult {
  accepted: Array<{ file: File; label: string }>;
  errors: string[];
  nextUnnamedIndex: number;
}

export function validateAndQueueMediaFiles(
  files: readonly File[],
  existing: readonly Pick<PendingMediaAttachment, "file">[],
  nextUnnamedIndex = 1
): ValidateAndQueueMediaResult {
  const seenKeys = new Set(existing.map((entry) => makeMediaDedupeKey(entry.file)));
  const accepted: Array<{ file: File; label: string }> = [];
  const errors: string[] = [];
  let unnamedCursor = nextUnnamedIndex;
  const maxMiB = MAX_MEDIA_BYTES / (1024 * 1024);

  for (const file of files) {
    const displayName = file.name.trim() || "Pasted image";

    if (file.size <= 0) {
      errors.push(`${displayName}: File is empty.`);
      continue;
    }

    if (!isAllowedMediaContentType(file.type)) {
      errors.push(
        `${displayName}: Unsupported type (${file.type || "unknown"}). Allowed: ${ALLOWED_MEDIA_CONTENT_TYPES.join(", ")}.`
      );
      continue;
    }

    if (file.size > MAX_MEDIA_BYTES) {
      errors.push(
        `${displayName}: Exceeds ${maxMiB} MiB limit (${formatByteSize(file.size)}).`
      );
      continue;
    }

    const dedupeKey = makeMediaDedupeKey(file);
    if (seenKeys.has(dedupeKey)) {
      errors.push(`${displayName}: Duplicate image skipped.`);
      continue;
    }

    if (existing.length + accepted.length >= MAX_PENDING_MEDIA_ATTACHMENTS) {
      errors.push(
        `${displayName}: Maximum of ${MAX_PENDING_MEDIA_ATTACHMENTS} reference images reached.`
      );
      continue;
    }

    seenKeys.add(dedupeKey);
    const { label, usedFallback } = deriveLabelWithMeta(file, unnamedCursor);
    if (usedFallback) {
      unnamedCursor += 1;
    }
    accepted.push({ file, label });
  }

  return {
    accepted,
    errors,
    nextUnnamedIndex: unnamedCursor,
  };
}

export function extractImageFilesFromClipboard(
  clipboardData: DataTransfer | null | undefined
): File[] {
  if (!clipboardData) {
    return [];
  }

  const items = clipboardData.items;
  if (items && items.length > 0) {
    const extracted: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === "file" && item.type.toLowerCase().startsWith("image/")) {
        const file = item.getAsFile();
        if (file) {
          extracted.push(file);
        }
      }
    }
    return extracted;
  }

  const files = clipboardData.files;
  if (!files || files.length === 0) {
    return [];
  }

  return Array.from(files).filter((file) => file.type.toLowerCase().startsWith("image/"));
}

export interface UploadPendingMediaOptions {
  workItemId: string;
  attachments: readonly PendingMediaAttachment[];
  upload?: typeof uploadWorkItemMedia;
  onProgress?: (current: number, total: number) => void;
}

export interface UploadPendingMediaResult {
  uploadedIds: string[];
  failed: PendingMediaAttachment[];
}

export async function uploadPendingMediaSequentially(
  options: UploadPendingMediaOptions
): Promise<UploadPendingMediaResult> {
  const uploadFn = options.upload ?? uploadWorkItemMedia;
  const total = options.attachments.length;
  const uploadedIds: string[] = [];
  const failed: PendingMediaAttachment[] = [];

  for (let index = 0; index < total; index += 1) {
    const item = options.attachments[index];
    if (!item) {
      continue;
    }
    options.onProgress?.(index + 1, total);
    try {
      const trimmedLabel = item.label.trim();
      await uploadFn(options.workItemId, {
        file: item.file,
        label: trimmedLabel || undefined,
      });
      uploadedIds.push(item.id);
    } catch (err: unknown) {
      failed.push({
        ...item,
        error: err instanceof Error ? err.message : "Upload failed",
      });
    }
  }

  return { uploadedIds, failed };
}

export function submissionButtonLabel(
  phase: CreateSubmissionPhase,
  idleLabel: string
): string {
  switch (phase.kind) {
    case "editing":
      return idleLabel;
    case "creating":
      return "Creating…";
    case "uploading":
      return `Uploading ${phase.current}/${phase.total}…`;
    case "retry_uploads":
      return "Retry Failed Uploads";
  }
}
