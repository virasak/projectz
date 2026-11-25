const CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const TIME_LENGTH = 10;
const RANDOM_LENGTH = 16;

function encodeTimestamp(nowMs: number): string {
  let value = Math.max(0, Math.floor(nowMs));
  const chars = new Array<string>(TIME_LENGTH);
  for (let i = TIME_LENGTH - 1; i >= 0; i--) {
    const mod = value % 32;
    chars[i] = CROCKFORD_ALPHABET[mod] ?? "0";
    value = Math.floor(value / 32);
  }
  return chars.join("");
}

function encodeRandom80(): string {
  const bytes = new Uint8Array(10);
  crypto.getRandomValues(bytes);
  let acc = 0;
  let bits = 0;
  let out = "";
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      const index = (acc >>> bits) & 0x1f;
      out += CROCKFORD_ALPHABET[index] ?? "0";
    }
  }
  return out.slice(0, RANDOM_LENGTH);
}

/** Generates a 26-character Crockford Base32 ULID using Web Crypto randomness. */
export function generateUlid(nowMs: number = Date.now()): string {
  return `${encodeTimestamp(nowMs)}${encodeRandom80()}`;
}
