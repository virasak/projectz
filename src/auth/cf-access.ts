import { z } from "zod";
import { DomainError } from "../lib/errors";

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
const JWKS_MIN_REFETCH_INTERVAL_MS = 30 * 1000;

const JwtHeaderSchema = z.object({
  alg: z.literal("RS256"),
  kid: z.string().min(1),
});

const AccessPayloadSchema = z.object({
  aud: z.union([z.string(), z.array(z.string())]),
  iss: z.string().min(1),
  exp: z.number(),
  nbf: z.number().optional(),
  sub: z.string().optional(),
  email: z.string().optional(),
  name: z.string().optional(),
});

const RsaJwkSchema = z.object({
  kty: z.literal("RSA"),
  n: z.string().min(1),
  e: z.string().min(1),
  kid: z.string().min(1).optional(),
  alg: z.string().optional(),
  use: z.string().optional(),
  ext: z.boolean().optional(),
});

const JwksResponseSchema = z.object({
  keys: z.array(z.unknown()),
});

interface CachedJwks {
  expiresAt: number;
  lastFetchedAt: number;
  keys: Map<string, CryptoKey>;
}

const jwksCache = new Map<string, CachedJwks>();

export interface VerifiedAccessClaims {
  sub: string | undefined;
  email: string | undefined;
  name: string | undefined;
}

function normalizeTeamDomain(raw: string): string {
  const trimmed = raw.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "").toLowerCase();
  if (!trimmed || trimmed.includes("/")) {
    throw new DomainError("UNAUTHORIZED", "Invalid Cloudflare Access team domain");
  }
  return trimmed;
}

function assertValidIssuer(issuer: string, domain: string): void {
  if (!issuer || issuer !== issuer.trim() || issuer.includes("@")) {
    throw new DomainError("UNAUTHORIZED", "Cloudflare Access JWT issuer mismatch");
  }
  let parsed: URL;
  try {
    parsed = new URL(issuer);
  } catch {
    // Intentionally not logged: untrusted JWT issuer is rejected as 401 UNAUTHORIZED.
    throw new DomainError("UNAUTHORIZED", "Cloudflare Access JWT issuer mismatch");
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.origin !== `https://${domain}` ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new DomainError("UNAUTHORIZED", "Cloudflare Access JWT issuer mismatch");
  }
}

function decodeBase64UrlBytes(segment: string): Uint8Array {
  const normalized = segment.replace(/-/g, "+").replace(/_/g, "/");
  const padLength = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + "=".repeat(padLength);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    // Intentionally not logged: untrusted JWT segment is rejected as 401 UNAUTHORIZED.
    throw new DomainError("UNAUTHORIZED", "Malformed JWT base64url segment");
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function decodeJsonSegment(segment: string): unknown {
  const bytes = decodeBase64UrlBytes(segment);
  const text = TEXT_DECODER.decode(bytes);
  try {
    return JSON.parse(text);
  } catch {
    // Intentionally not logged: untrusted JWT payload is rejected as 401 UNAUTHORIZED.
    throw new DomainError("UNAUTHORIZED", "Malformed JWT JSON payload");
  }
}

async function fetchJwksKeys(domain: string): Promise<Map<string, CryptoKey>> {
  const certsUrl = `https://${domain}/cdn-cgi/access/certs`;
  const response = await fetch(certsUrl, {
    headers: { Accept: "application/json" },
  });
  if (!response.ok) {
    throw new DomainError("UNAUTHORIZED", "Unable to fetch Cloudflare Access JWKS");
  }

  const parsedBody = JwksResponseSchema.safeParse(await response.json());
  if (!parsedBody.success) {
    throw new DomainError("UNAUTHORIZED", "Invalid Cloudflare Access JWKS response");
  }

  const keys = new Map<string, CryptoKey>();
  for (const rawKey of parsedBody.data.keys) {
    const parsedJwk = RsaJwkSchema.safeParse(rawKey);
    if (!parsedJwk.success || !parsedJwk.data.kid) {
      continue;
    }
    const cryptoKey = await crypto.subtle.importKey(
      "jwk",
      {
        kty: parsedJwk.data.kty,
        n: parsedJwk.data.n,
        e: parsedJwk.data.e,
        alg: parsedJwk.data.alg ?? "RS256",
        use: parsedJwk.data.use ?? "sig",
        ext: true,
      },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"]
    );
    keys.set(parsedJwk.data.kid, cryptoKey);
  }
  return keys;
}

async function getSigningKey(domain: string, kid: string): Promise<CryptoKey> {
  const now = Date.now();
  const cached = jwksCache.get(domain);
  if (cached && cached.expiresAt > now) {
    const hit = cached.keys.get(kid);
    if (hit) {
      return hit;
    }
    if (now - cached.lastFetchedAt < JWKS_MIN_REFETCH_INTERVAL_MS) {
      throw new DomainError("UNAUTHORIZED", "Unknown Cloudflare Access signing key");
    }
  }

  const freshKeys = await fetchJwksKeys(domain);
  jwksCache.set(domain, {
    expiresAt: now + JWKS_CACHE_TTL_MS,
    lastFetchedAt: now,
    keys: freshKeys,
  });

  const matched = freshKeys.get(kid);
  if (!matched) {
    throw new DomainError("UNAUTHORIZED", "Unknown Cloudflare Access signing key");
  }
  return matched;
}

/** Clears the in-isolate JWKS cache (primarily for deterministic testing). */
export function clearCfAccessJwksCache(): void {
  jwksCache.clear();
}

/** Verifies a Cloudflare Access RS256 JWT assertion against the team's JWKS endpoint. */
export async function verifyCfAccessJwt(
  token: string,
  teamDomain: string,
  expectedAudience: string
): Promise<VerifiedAccessClaims> {
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new DomainError("UNAUTHORIZED", "Malformed Cloudflare Access JWT");
  }
  const [headerPart, payloadPart, signaturePart] = parts;
  if (!headerPart || !payloadPart || !signaturePart) {
    throw new DomainError("UNAUTHORIZED", "Malformed Cloudflare Access JWT");
  }

  const headerParsed = JwtHeaderSchema.safeParse(decodeJsonSegment(headerPart));
  if (!headerParsed.success) {
    throw new DomainError("UNAUTHORIZED", "Unsupported Cloudflare Access JWT header");
  }

  const payloadParsed = AccessPayloadSchema.safeParse(decodeJsonSegment(payloadPart));
  if (!payloadParsed.success) {
    throw new DomainError("UNAUTHORIZED", "Invalid Cloudflare Access JWT claims");
  }

  const domain = normalizeTeamDomain(teamDomain);
  const claims = payloadParsed.data;
  const nowSeconds = Math.floor(Date.now() / 1000);

  if (claims.exp <= nowSeconds) {
    throw new DomainError("UNAUTHORIZED", "Cloudflare Access JWT has expired");
  }
  if (claims.nbf !== undefined && claims.nbf > nowSeconds) {
    throw new DomainError("UNAUTHORIZED", "Cloudflare Access JWT is not yet valid");
  }

  const audList = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audList.includes(expectedAudience)) {
    throw new DomainError("UNAUTHORIZED", "Cloudflare Access JWT audience mismatch");
  }

  assertValidIssuer(claims.iss, domain);

  const key = await getSigningKey(domain, headerParsed.data.kid);
  const signingInput = TEXT_ENCODER.encode(`${headerPart}.${payloadPart}`);
  const signatureBytes = decodeBase64UrlBytes(signaturePart);

  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    signatureBytes,
    signingInput
  );
  if (!valid) {
    throw new DomainError("UNAUTHORIZED", "Invalid Cloudflare Access JWT signature");
  }

  return {
    sub: claims.sub,
    email: claims.email,
    name: claims.name,
  };
}
