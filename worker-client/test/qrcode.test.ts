import { describe, expect, it } from "vitest";
import { encodeQrMatrix, type QrMatrix, renderQrTerminal } from "../src/qrcode";

interface SpecM {
  version: number;
  totalCodewords: number;
  ecCodewordsPerBlock: number;
  group1Blocks: number;
  group1DataCodewords: number;
  group2Blocks: number;
  group2DataCodewords: number;
  alignmentCenters: readonly number[];
  maxBytes: number;
}

const SPECS_M: readonly SpecM[] = [
  { version: 1, totalCodewords: 26, ecCodewordsPerBlock: 10, group1Blocks: 1, group1DataCodewords: 16, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [], maxBytes: 14 },
  { version: 2, totalCodewords: 44, ecCodewordsPerBlock: 16, group1Blocks: 1, group1DataCodewords: 28, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 18], maxBytes: 26 },
  { version: 3, totalCodewords: 70, ecCodewordsPerBlock: 26, group1Blocks: 1, group1DataCodewords: 44, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 22], maxBytes: 42 },
  { version: 4, totalCodewords: 100, ecCodewordsPerBlock: 18, group1Blocks: 2, group1DataCodewords: 32, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 26], maxBytes: 62 },
  { version: 5, totalCodewords: 134, ecCodewordsPerBlock: 24, group1Blocks: 2, group1DataCodewords: 43, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 30], maxBytes: 84 },
  { version: 6, totalCodewords: 172, ecCodewordsPerBlock: 16, group1Blocks: 4, group1DataCodewords: 27, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 34], maxBytes: 106 },
  { version: 7, totalCodewords: 196, ecCodewordsPerBlock: 18, group1Blocks: 4, group1DataCodewords: 31, group2Blocks: 0, group2DataCodewords: 0, alignmentCenters: [6, 22, 38], maxBytes: 122 },
  { version: 8, totalCodewords: 242, ecCodewordsPerBlock: 22, group1Blocks: 2, group1DataCodewords: 38, group2Blocks: 2, group2DataCodewords: 39, alignmentCenters: [6, 24, 42], maxBytes: 152 },
  { version: 9, totalCodewords: 292, ecCodewordsPerBlock: 22, group1Blocks: 3, group1DataCodewords: 36, group2Blocks: 2, group2DataCodewords: 37, alignmentCenters: [6, 26, 46], maxBytes: 180 },
  { version: 10, totalCodewords: 346, ecCodewordsPerBlock: 26, group1Blocks: 4, group1DataCodewords: 43, group2Blocks: 1, group2DataCodewords: 44, alignmentCenters: [6, 28, 50], maxBytes: 213 },
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let val = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = val;
    GF_LOG[val] = i;
    val <<= 1;
    if (val & 0x100) val ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255] ?? 0;
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[(GF_LOG[a] ?? 0) + (GF_LOG[b] ?? 0)] ?? 0;
}

function gfEvalPoly(coeffs: readonly number[], x: number): number {
  let acc = 0;
  for (const coeff of coeffs) {
    acc = gfMul(acc, x) ^ coeff;
  }
  return acc;
}

function shouldFlipByMask(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0:
      return (x + y) % 2 === 0;
    case 1:
      return y % 2 === 0;
    case 2:
      return x % 3 === 0;
    case 3:
      return (x + y) % 3 === 0;
    case 4:
      return (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0;
    case 5:
      return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6:
      return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    case 7:
      return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function bchRemainder(val: number, generator: number, dataBits: number, totalBits: number): number {
  const polyBits = totalBits - dataBits;
  let rem = val;
  for (let bit = totalBits - 1; bit >= polyBits; bit -= 1) {
    if ((rem >>> bit) & 1) {
      rem ^= generator << (bit - polyBits);
    }
  }
  return rem;
}

function buildFunctionMask(spec: SpecM): boolean[][] {
  const size = spec.version * 4 + 17;
  const fn = Array.from({ length: size }, () => Array.from({ length: size }, () => false));
  const mark = (x: number, y: number): void => {
    const row = fn[y];
    if (row && x >= 0 && x < size) row[x] = true;
  };
  const markFinder = (ox: number, oy: number): void => {
    for (let dy = -1; dy <= 7; dy += 1) {
      for (let dx = -1; dx <= 7; dx += 1) {
        mark(ox + dx, oy + dy);
      }
    }
  };
  markFinder(0, 0);
  markFinder(size - 7, 0);
  markFinder(0, size - 7);
  for (let i = 8; i < size - 8; i += 1) {
    mark(i, 6);
    mark(6, i);
  }
  for (const cy of spec.alignmentCenters) {
    for (const cx of spec.alignmentCenters) {
      if ((cx === 6 && cy === 6) || (cx === size - 7 && cy === 6) || (cx === 6 && cy === size - 7)) {
        continue;
      }
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          mark(cx + dx, cy + dy);
        }
      }
    }
  }
  mark(8, 4 * spec.version + 9);
  for (let i = 0; i <= 8; i += 1) {
    mark(i, 8);
    mark(8, i);
  }
  for (let i = 0; i <= 6; i += 1) mark(8, size - 1 - i);
  for (let i = 0; i <= 7; i += 1) mark(size - 8 + i, 8);
  if (spec.version >= 7) {
    for (let i = 0; i < 18; i += 1) {
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      mark(b, a);
      mark(a, b);
    }
  }
  return fn;
}

function readFormatBits(qr: QrMatrix): { copy1: number; copy2: number } {
  const s = qr.size;
  const bit = (x: number, y: number): number => (qr.modules[y]?.[x] ? 1 : 0);

  let copy1 = 0;
  const coords1: Array<[number, number]> = [
    [0, 8], [1, 8], [2, 8], [3, 8], [4, 8], [5, 8], [7, 8], [8, 8],
    [8, 7], [8, 5], [8, 4], [8, 3], [8, 2], [8, 1], [8, 0],
  ];
  for (const [x, y] of coords1) {
    copy1 = (copy1 << 1) | bit(x, y);
  }

  let copy2 = 0;
  const coords2: Array<[number, number]> = [
    [8, s - 1], [8, s - 2], [8, s - 3], [8, s - 4], [8, s - 5], [8, s - 6], [8, s - 7],
    [s - 8, 8], [s - 7, 8], [s - 6, 8], [s - 5, 8], [s - 4, 8], [s - 3, 8], [s - 2, 8], [s - 1, 8],
  ];
  for (const [x, y] of coords2) {
    copy2 = (copy2 << 1) | bit(x, y);
  }
  return { copy1, copy2 };
}

function readVersionBits(qr: QrMatrix): { copy1: number; copy2: number } {
  const s = qr.size;
  let copy1 = 0;
  let copy2 = 0;
  for (let i = 0; i < 18; i += 1) {
    const a = s - 11 + (i % 3);
    const b = Math.floor(i / 3);
    if (qr.modules[a]?.[b]) copy1 |= 1 << i;
    if (qr.modules[b]?.[a]) copy2 |= 1 << i;
  }
  return { copy1, copy2 };
}

function decodeQrMatrix(qr: QrMatrix): string {
  const spec = SPECS_M[qr.version - 1] as SpecM;
  const fn = buildFunctionMask(spec);
  const bits: number[] = [];
  let upward = true;

  for (let rightCol = qr.size - 1; rightCol >= 1; rightCol -= 2) {
    if (rightCol === 6) rightCol -= 1;
    for (let step = 0; step < qr.size; step += 1) {
      const y = upward ? qr.size - 1 - step : step;
      for (let colOffset = 0; colOffset < 2; colOffset += 1) {
        const x = rightCol - colOffset;
        if (fn[y]?.[x]) continue;
        const masked = qr.modules[y]?.[x] ?? false;
        const unmasked = shouldFlipByMask(qr.mask, x, y) ? !masked : masked;
        bits.push(unmasked ? 1 : 0);
      }
    }
    upward = !upward;
  }

  expect(Math.floor(bits.length / 8)).toBe(spec.totalCodewords);

  const codewords: number[] = [];
  for (let i = 0; i < spec.totalCodewords; i += 1) {
    let byte = 0;
    for (let j = 0; j < 8; j += 1) {
      byte = (byte << 1) | (bits[i * 8 + j] ?? 0);
    }
    codewords.push(byte);
  }

  const blockSizes = [
    ...Array.from({ length: spec.group1Blocks }, () => spec.group1DataCodewords),
    ...Array.from({ length: spec.group2Blocks }, () => spec.group2DataCodewords),
  ];
  const dataBlocks: number[][] = blockSizes.map(() => []);
  const ecBlocks: number[][] = blockSizes.map(() => []);

  let cursor = 0;
  const maxData = Math.max(spec.group1DataCodewords, spec.group2DataCodewords);
  for (let i = 0; i < maxData; i += 1) {
    for (let b = 0; b < blockSizes.length; b += 1) {
      if (i < (blockSizes[b] ?? 0)) {
        dataBlocks[b]?.push(codewords[cursor] ?? 0);
        cursor += 1;
      }
    }
  }
  for (let i = 0; i < spec.ecCodewordsPerBlock; i += 1) {
    for (let b = 0; b < blockSizes.length; b += 1) {
      ecBlocks[b]?.push(codewords[cursor] ?? 0);
      cursor += 1;
    }
  }
  expect(cursor).toBe(spec.totalCodewords);

  for (let b = 0; b < blockSizes.length; b += 1) {
    const poly = [...(dataBlocks[b] ?? []), ...(ecBlocks[b] ?? [])];
    for (let i = 0; i < spec.ecCodewordsPerBlock; i += 1) {
      const root = GF_EXP[i] ?? 1;
      expect(gfEvalPoly(poly, root)).toBe(0);
    }
  }

  const streamBits: number[] = [];
  for (const byte of dataBlocks.flat()) {
    for (let j = 7; j >= 0; j -= 1) {
      streamBits.push((byte >>> j) & 1);
    }
  }

  const readBits = (offset: number, count: number): number => {
    let val = 0;
    for (let i = 0; i < count; i += 1) {
      val = (val << 1) | (streamBits[offset + i] ?? 0);
    }
    return val;
  };

  expect(readBits(0, 4)).toBe(0b0100);
  const countBits = qr.version <= 9 ? 8 : 16;
  const length = readBits(4, countBits);
  const payload = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) {
    payload[i] = readBits(4 + countBits + i * 8, 8);
  }
  return new TextDecoder().decode(payload);
}

function assertFinderAt(qr: QrMatrix, ox: number, oy: number): void {
  for (let dy = 0; dy < 7; dy += 1) {
    for (let dx = 0; dx < 7; dx += 1) {
      const onBorder = dx === 0 || dx === 6 || dy === 0 || dy === 6;
      const inCenter = dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4;
      expect(qr.modules[oy + dy]?.[ox + dx]).toBe(onBorder || inCenter);
    }
  }
}

describe("qrcode", () => {
  it("encodes and round-trips every version 1..10 with valid RS syndromes, BCH format/version, and structural patterns", () => {
    for (const spec of SPECS_M) {
      const input = "A".repeat(spec.maxBytes);
      const qr = encodeQrMatrix(input);

      expect(qr.version).toBe(spec.version);
      expect(qr.size).toBe(4 * spec.version + 17);
      expect(qr.modules).toHaveLength(qr.size);

      assertFinderAt(qr, 0, 0);
      assertFinderAt(qr, qr.size - 7, 0);
      assertFinderAt(qr, 0, qr.size - 7);

      expect(qr.modules[4 * spec.version + 9]?.[8]).toBe(true);

      for (let i = 8; i < qr.size - 8; i += 1) {
        expect(qr.modules[6]?.[i]).toBe(i % 2 === 0);
        expect(qr.modules[i]?.[6]).toBe(i % 2 === 0);
      }

      for (const cy of spec.alignmentCenters) {
        for (const cx of spec.alignmentCenters) {
          if ((cx === 6 && cy === 6) || (cx === qr.size - 7 && cy === 6) || (cx === 6 && cy === qr.size - 7)) {
            continue;
          }
          expect(qr.modules[cy]?.[cx]).toBe(true);
          expect(qr.modules[cy - 1]?.[cx]).toBe(false);
          expect(qr.modules[cy - 2]?.[cx]).toBe(true);
        }
      }

      const { copy1, copy2 } = readFormatBits(qr);
      expect(copy1).toBe(copy2);
      const unmaskedFormat = copy1 ^ 0x5412;
      expect(bchRemainder(unmaskedFormat, 0x537, 5, 15)).toBe(0);
      expect((unmaskedFormat >>> 13) & 0x03).toBe(0b00);
      expect((unmaskedFormat >>> 10) & 0x07).toBe(qr.mask);

      if (spec.version >= 7) {
        const vBits = readVersionBits(qr);
        expect(vBits.copy1).toBe(vBits.copy2);
        expect(bchRemainder(vBits.copy1, 0x1f25, 6, 18)).toBe(0);
        expect((vBits.copy1 >>> 12) & 0x3f).toBe(spec.version);
      }

      expect(decodeQrMatrix(qr)).toBe(input);
    }
  });

  it("round-trips short and ~120-byte UTF-8 URLs identically", () => {
    const urls = [
      "https://a.co/device?code=ABCD-EFGH",
      "https://projectz.example.com/device?code=WXYZ-2345&source=cli&label=devbox-primary-node-01&note=caf%C3%A9-build-agent",
      "https://example.com/d?u=λ-worker-🚀&c=2345-6789",
    ];
    for (const url of urls) {
      const qr = encodeQrMatrix(url);
      expect(decodeQrMatrix(qr)).toBe(url);
    }
  });

  it("throws a clear error when UTF-8 payload exceeds Version 10 EC-M capacity", () => {
    expect(() => encodeQrMatrix("x".repeat(214))).toThrow(/Version 10 EC-M capacity \(213 bytes\)/);
    expect(() => encodeQrMatrix("é".repeat(107))).toThrow(/214 UTF-8 bytes/);
  });

  it("renders equal-width terminal output with quiet zone and invert modes", () => {
    const url = "https://a.co/device?code=ABCD-EFGH";
    const qr = encodeQrMatrix(url);

    const inverted = renderQrTerminal(url, { quietZone: 2, invert: true });
    const invLines = inverted.split("\n");
    const expectedWidth = qr.size + 4;
    expect(invLines.length).toBe(Math.ceil(expectedWidth / 2));
    for (const line of invLines) {
      expect(line.length).toBe(expectedWidth);
    }
    expect(invLines[0]).toBe("█".repeat(expectedWidth));
    expect(invLines[invLines.length - 1]).toBe("█".repeat(expectedWidth));

    const normal = renderQrTerminal(url, { quietZone: 2, invert: false });
    const normLines = normal.split("\n");
    expect(normLines.length).toBe(invLines.length);
    for (const line of normLines) {
      expect(line.length).toBe(expectedWidth);
    }
    expect(normLines[0]).toBe(" ".repeat(expectedWidth));
    expect(normLines[normLines.length - 1]).toBe(" ".repeat(expectedWidth));

    expect(() => renderQrTerminal(url, { quietZone: -1 })).toThrow(/Invalid quietZone/);
  });
});
