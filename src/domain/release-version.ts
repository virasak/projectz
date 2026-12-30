export type ReleaseVersionRelation = "behind" | "same" | "ahead" | "incomparable";

const RELEASE_VERSION_PATTERN =
  /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+.*)?$/;

interface ParsedReleaseVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: readonly string[] | null;
}

function isCanonicalNumeric(value: string): boolean {
  return value === "0" || /^[1-9]\d*$/.test(value);
}

function stripLeadingVersionPrefix(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("v") || trimmed.startsWith("V")) {
    return trimmed.slice(1);
  }
  return trimmed;
}

export function normalizeReleaseVersion(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("v") || trimmed.startsWith("V")) {
    return trimmed;
  }
  return `v${trimmed}`;
}

export function formatReleaseVersion(raw: string): string {
  return `v${stripLeadingVersionPrefix(raw)}`;
}

function parseReleaseVersion(raw: string | null | undefined): ParsedReleaseVersion | null {
  if (raw == null) {
    return null;
  }
  const stripped = stripLeadingVersionPrefix(raw);
  if (stripped.length === 0) {
    return null;
  }
  const match = RELEASE_VERSION_PATTERN.exec(stripped);
  if (!match) {
    return null;
  }
  const major = match[1];
  const minor = match[2];
  const patch = match[3];
  if (
    major === undefined ||
    minor === undefined ||
    patch === undefined ||
    !isCanonicalNumeric(major) ||
    !isCanonicalNumeric(minor) ||
    !isCanonicalNumeric(patch)
  ) {
    return null;
  }
  const prereleaseRaw = match[4];
  let prerelease: string[] | null = null;
  if (prereleaseRaw !== undefined) {
    const identifiers = prereleaseRaw.split(".");
    for (const identifier of identifiers) {
      if (/^\d+$/.test(identifier) && !isCanonicalNumeric(identifier)) {
        return null;
      }
    }
    prerelease = identifiers;
  }
  return {
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
    prerelease,
  };
}

function compareNumericIdentifiers(left: string, right: string): number {
  if (left.length !== right.length) {
    return left.length < right.length ? -1 : 1;
  }
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

function comparePrereleaseIdentifiers(left: string, right: string): number {
  const leftNumeric = /^\d+$/.test(left);
  const rightNumeric = /^\d+$/.test(right);
  if (leftNumeric && rightNumeric) {
    return compareNumericIdentifiers(left, right);
  }
  if (leftNumeric) {
    return -1;
  }
  if (rightNumeric) {
    return 1;
  }
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

function compareParsedReleaseVersions(
  left: ParsedReleaseVersion,
  right: ParsedReleaseVersion
): number {
  if (left.major !== right.major) {
    return left.major < right.major ? -1 : 1;
  }
  if (left.minor !== right.minor) {
    return left.minor < right.minor ? -1 : 1;
  }
  if (left.patch !== right.patch) {
    return left.patch < right.patch ? -1 : 1;
  }
  if (left.prerelease === null && right.prerelease === null) {
    return 0;
  }
  if (left.prerelease !== null && right.prerelease === null) {
    return -1;
  }
  if (left.prerelease === null && right.prerelease !== null) {
    return 1;
  }
  const leftIds = left.prerelease ?? [];
  const rightIds = right.prerelease ?? [];
  const shared = Math.min(leftIds.length, rightIds.length);
  for (let index = 0; index < shared; index += 1) {
    const leftId = leftIds[index];
    const rightId = rightIds[index];
    if (leftId === undefined || rightId === undefined) {
      break;
    }
    const compared = comparePrereleaseIdentifiers(leftId, rightId);
    if (compared !== 0) {
      return compared;
    }
  }
  if (leftIds.length === rightIds.length) {
    return 0;
  }
  return leftIds.length < rightIds.length ? -1 : 1;
}

export function compareReleaseVersions(
  client: string | null | undefined,
  controlPlane: string | null | undefined
): ReleaseVersionRelation {
  const parsedClient = parseReleaseVersion(client);
  const parsedControlPlane = parseReleaseVersion(controlPlane);
  if (parsedClient === null || parsedControlPlane === null) {
    return "incomparable";
  }
  const compared = compareParsedReleaseVersions(parsedClient, parsedControlPlane);
  if (compared < 0) {
    return "behind";
  }
  if (compared > 0) {
    return "ahead";
  }
  return "same";
}
