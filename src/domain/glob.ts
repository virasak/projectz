function normalizeGlobInput(value: string): string {
  let normalized = value.replace(/\\/g, "/");
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  while (normalized.startsWith("/")) {
    normalized = normalized.slice(1);
  }
  return normalized;
}

function escapeRegexChar(ch: string): string {
  return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

function globToRegExp(pattern: string): RegExp {
  const normalized = normalizeGlobInput(pattern);
  let regexSource = "^";
  let index = 0;

  while (index < normalized.length) {
    if (normalized.slice(index, index + 3) === "**/") {
      regexSource += "(?:.+/)?";
      index += 3;
      continue;
    }
    if (normalized.slice(index, index + 2) === "**") {
      regexSource += ".*";
      index += 2;
      continue;
    }
    const ch = normalized[index] ?? "";
    if (ch === "*") {
      regexSource += "[^/]*";
      index += 1;
      continue;
    }
    if (ch === "?") {
      regexSource += "[^/]";
      index += 1;
      continue;
    }
    regexSource += escapeRegexChar(ch);
    index += 1;
  }

  regexSource += "$";
  return new RegExp(regexSource);
}

/** Matches a file path against a glob pattern supporting `**`, `*`, and `?`. */
export function matchGlob(filePath: string, pattern: string): boolean {
  const normalizedPath = normalizeGlobInput(filePath);
  const regex = globToRegExp(pattern);
  return regex.test(normalizedPath);
}

/** Returns normalized file paths that match at least one trust-boundary glob. */
export function getTrustBoundaryMatches(
  files: readonly string[],
  globs: readonly string[]
): string[] {
  if (files.length === 0 || globs.length === 0) {
    return [];
  }
  const compiled = globs.map((glob) => globToRegExp(glob));
  const matched: string[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    const normalizedPath = normalizeGlobInput(file);
    if (!seen.has(normalizedPath) && compiled.some((re) => re.test(normalizedPath))) {
      seen.add(normalizedPath);
      matched.push(normalizedPath);
    }
  }
  return matched;
}

/** Returns true if any file path matches at least one trust-boundary glob. */
export function matchesTrustBoundary(
  files: readonly string[],
  globs: readonly string[]
): boolean {
  return getTrustBoundaryMatches(files, globs).length > 0;
}
