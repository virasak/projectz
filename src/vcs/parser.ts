const BODY_WORK_ITEM_RE = /Work-Item:\s*([A-Z][A-Z0-9]+-\d+)/i;
const BRANCH_WORK_ITEM_RE = /^work\/([A-Z][A-Z0-9]+-\d+)(?:[-/]|$)/i;

/** Extracts and uppercases a work item key from a PR description or branch name. */
export function extractWorkItemKey(
  prBody: string | null | undefined,
  branchName: string | null | undefined
): string | null {
  if (prBody) {
    const bodyMatch = BODY_WORK_ITEM_RE.exec(prBody);
    const key = bodyMatch?.[1];
    if (key) {
      return key.toUpperCase();
    }
  }

  if (branchName) {
    const branchMatch = BRANCH_WORK_ITEM_RE.exec(branchName.trim());
    const key = branchMatch?.[1];
    if (key) {
      return key.toUpperCase();
    }
  }

  return null;
}
