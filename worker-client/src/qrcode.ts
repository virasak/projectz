export interface QrMatrix {
  size: number;
  version: number;
  mask: number;
  modules: boolean[][];
}

export interface RenderQrTerminalOptions {
  quietZone?: number;
  invert?: boolean;
}

interface QrVersionSpecM {
  version: number;
  totalCodewords: number;
  ecCodewordsPerBlock: number;
  group1Blocks: number;
  group1DataCodewords: number;
  group2Blocks: number;
  group2DataCodewords: number;
  alignmentCenters: readonly number[];
}

// ISO/IEC 18004 EC Level M specifications, Versions 1..10
const VERSION_SPECS_M: readonly QrVersionSpecM[] = [
  {
    version: 1,
    totalCodewords: 26,
    ecCodewordsPerBlock: 10,
    group1Blocks: 1,
    group1DataCodewords: 16,
    group2Blocks: 0,
    group2DataCodewords: 0,
    alignmentCenters: [],
  },
  {
    version: 2,
    totalCodewords: 44,
    ecCodewordsPerBlock: 16,
    group1Blocks: 1,
    group1DataCodewords: 28,
    group2Blocks: 0,
    group2DataCodewords: 0,
    alignmentCenters: [6, 18],
  },
  {
    version: 3,
    totalCodewords: 70,
    ecCodewordsPerBlock: 26,
    group1Blocks: 1,
    group1DataCodewords: 44,
    group2Blocks: 0,
    group2DataCodewords: 0,
    alignmentCenters: [6, 22],
  },
  {
    version: 4,
    totalCodewords: 100,
    ecCodewordsPerBlock: 18,
    group1Blocks: 2,
    group1DataCodewords: 32,
    group2Blocks: 0,
    group2DataCodewords: 0,
    alignmentCenters: [6, 26],
  },
  {
    version: 5,
    totalCodewords: 134,
    ecCodewordsPerBlock: 24,
    group1Blocks: 2,
    group1DataCodewords: 43,
    group2Blocks: 0,
    group2DataCodewords: 0,
    alignmentCenters: [6, 30],
  },
  {
    version: 6,
    totalCodewords: 172,
    ecCodewordsPerBlock: 16,
    group1Blocks: 4,
    group1DataCodewords: 27,
    group2Blocks: 0,
    group2DataCodewords: 0,
    alignmentCenters: [6, 34],
  },
  {
    version: 7,
    totalCodewords: 196,
    ecCodewordsPerBlock: 18,
    group1Blocks: 4,
    group1DataCodewords: 31,
    group2Blocks: 0,
    group2DataCodewords: 0,
    alignmentCenters: [6, 22, 38],
  },
  {
    version: 8,
    totalCodewords: 242,
    ecCodewordsPerBlock: 22,
    group1Blocks: 2,
    group1DataCodewords: 38,
    group2Blocks: 2,
    group2DataCodewords: 39,
    alignmentCenters: [6, 24, 42],
  },
  {
    version: 9,
    totalCodewords: 292,
    ecCodewordsPerBlock: 22,
    group1Blocks: 3,
    group1DataCodewords: 36,
    group2Blocks: 2,
    group2DataCodewords: 37,
    alignmentCenters: [6, 26, 46],
  },
  {
    version: 10,
    totalCodewords: 346,
    ecCodewordsPerBlock: 26,
    group1Blocks: 4,
    group1DataCodewords: 43,
    group2Blocks: 1,
    group2DataCodewords: 44,
    alignmentCenters: [6, 28, 50],
  },
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

(() => {
  let value = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = value;
    GF_LOG[value] = i;
    value <<= 1;
    if (value & 0x100) {
      value ^= 0x11d;
    }
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255] ?? 0;
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) {
    return 0;
  }
  return GF_EXP[(GF_LOG[a] ?? 0) + (GF_LOG[b] ?? 0)] ?? 0;
}

function buildRsGenerator(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i] ?? 1;
    for (let j = 0; j < poly.length; j += 1) {
      const coeff = poly[j] ?? 0;
      next[j] = (next[j] ?? 0) ^ coeff;
      next[j + 1] = (next[j + 1] ?? 0) ^ gfMul(coeff, root);
    }
    poly = next;
  }
  return poly;
}

function computeRsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const generator = buildRsGenerator(ecCount);
  const remainder = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i += 1) {
    const factor = (data[i] ?? 0) ^ (remainder[0] ?? 0);
    remainder.copyWithin(0, 1);
    remainder[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j += 1) {
        remainder[j] = (remainder[j] ?? 0) ^ gfMul(generator[j + 1] ?? 0, factor);
      }
    }
  }
  return remainder;
}

function getTotalDataCodewords(spec: QrVersionSpecM): number {
  return spec.group1Blocks * spec.group1DataCodewords + spec.group2Blocks * spec.group2DataCodewords;
}

function getCharCountBits(version: number): number {
  return version <= 9 ? 8 : 16;
}

function selectVersion(byteLength: number): QrVersionSpecM {
  for (const spec of VERSION_SPECS_M) {
    const totalDataBits = getTotalDataCodewords(spec) * 8;
    const headerBits = 4 + getCharCountBits(spec.version);
    const maxBytes = Math.floor((totalDataBits - headerBits) / 8);
    if (byteLength <= maxBytes) {
      return spec;
    }
  }
  const maxSpec = VERSION_SPECS_M[VERSION_SPECS_M.length - 1] as QrVersionSpecM;
  const maxBytes = Math.floor(
    (getTotalDataCodewords(maxSpec) * 8 - (4 + getCharCountBits(maxSpec.version))) / 8
  );
  throw new Error(
    `QR code payload too long: ${byteLength} UTF-8 bytes exceeds Version 10 EC-M capacity (${maxBytes} bytes)`
  );
}

function appendBits(target: number[], value: number, bitCount: number): void {
  for (let i = bitCount - 1; i >= 0; i -= 1) {
    target.push((value >>> i) & 1);
  }
}

function encodeDataCodewords(payload: Uint8Array, spec: QrVersionSpecM): Uint8Array {
  const totalDataCodewords = getTotalDataCodewords(spec);
  const maxBits = totalDataCodewords * 8;
  const bits: number[] = [];

  appendBits(bits, 0b0100, 4);
  appendBits(bits, payload.length, getCharCountBits(spec.version));
  for (let i = 0; i < payload.length; i += 1) {
    appendBits(bits, payload[i] ?? 0, 8);
  }

  const terminatorBits = Math.min(4, maxBits - bits.length);
  appendBits(bits, 0, terminatorBits);

  while (bits.length % 8 !== 0) {
    bits.push(0);
  }

  const codewords = new Uint8Array(totalDataCodewords);
  let byteIndex = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j += 1) {
      byte = (byte << 1) | (bits[i + j] ?? 0);
    }
    codewords[byteIndex] = byte;
    byteIndex += 1;
  }

  const padBytes = [0xec, 0x11];
  let padIndex = 0;
  while (byteIndex < totalDataCodewords) {
    codewords[byteIndex] = padBytes[padIndex % 2] ?? 0xec;
    byteIndex += 1;
    padIndex += 1;
  }

  return codewords;
}

function interleaveCodewords(dataCodewords: Uint8Array, spec: QrVersionSpecM): Uint8Array {
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;

  for (let i = 0; i < spec.group1Blocks; i += 1) {
    const block = dataCodewords.subarray(offset, offset + spec.group1DataCodewords);
    dataBlocks.push(block);
    ecBlocks.push(computeRsRemainder(block, spec.ecCodewordsPerBlock));
    offset += spec.group1DataCodewords;
  }
  for (let i = 0; i < spec.group2Blocks; i += 1) {
    const block = dataCodewords.subarray(offset, offset + spec.group2DataCodewords);
    dataBlocks.push(block);
    ecBlocks.push(computeRsRemainder(block, spec.ecCodewordsPerBlock));
    offset += spec.group2DataCodewords;
  }

  const maxDataLen = Math.max(spec.group1DataCodewords, spec.group2DataCodewords);
  const result = new Uint8Array(spec.totalCodewords);
  let writeIndex = 0;

  for (let i = 0; i < maxDataLen; i += 1) {
    for (const block of dataBlocks) {
      if (i < block.length) {
        result[writeIndex] = block[i] ?? 0;
        writeIndex += 1;
      }
    }
  }
  for (let i = 0; i < spec.ecCodewordsPerBlock; i += 1) {
    for (const block of ecBlocks) {
      result[writeIndex] = block[i] ?? 0;
      writeIndex += 1;
    }
  }

  return result;
}

function computeBch(value: number, dataBits: number, generator: number, totalBits: number): number {
  const polyBits = totalBits - dataBits;
  let rem = value << polyBits;
  for (let bit = totalBits - 1; bit >= polyBits; bit -= 1) {
    if ((rem >>> bit) & 1) {
      rem ^= generator << (bit - polyBits);
    }
  }
  return (value << polyBits) | rem;
}

function computeFormatInfoBits(mask: number): number {
  // EC Level M indicator is 00 (binary)
  const formatData = (0b00 << 3) | (mask & 0x07);
  return computeBch(formatData, 5, 0x537, 15) ^ 0x5412;
}

function computeVersionInfoBits(version: number): number {
  return computeBch(version, 6, 0x1f25, 18);
}

function createGrid(size: number): boolean[][] {
  return Array.from({ length: size }, () => Array.from({ length: size }, () => false));
}

function cloneGrid(grid: boolean[][]): boolean[][] {
  return grid.map((row) => row.slice());
}

function setFunctionModule(
  modules: boolean[][],
  isFunction: boolean[][],
  x: number,
  y: number,
  isDark: boolean
): void {
  const moduleRow = modules[y];
  const fnRow = isFunction[y];
  if (moduleRow && fnRow && x >= 0 && x < moduleRow.length) {
    moduleRow[x] = isDark;
    fnRow[x] = true;
  }
}

function placeFinderPattern(
  modules: boolean[][],
  isFunction: boolean[][],
  originX: number,
  originY: number,
  size: number
): void {
  for (let dy = -1; dy <= 7; dy += 1) {
    for (let dx = -1; dx <= 7; dx += 1) {
      const x = originX + dx;
      const y = originY + dy;
      if (x < 0 || x >= size || y < 0 || y >= size) {
        continue;
      }
      const inOuter = dx >= 0 && dx <= 6 && dy >= 0 && dy <= 6;
      const onBorder = dx === 0 || dx === 6 || dy === 0 || dy === 6;
      const inCenter = dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4;
      setFunctionModule(modules, isFunction, x, y, inOuter && (onBorder || inCenter));
    }
  }
}

function placeAlignmentPattern(
  modules: boolean[][],
  isFunction: boolean[][],
  centerX: number,
  centerY: number
): void {
  for (let dy = -2; dy <= 2; dy += 1) {
    for (let dx = -2; dx <= 2; dx += 1) {
      const dist = Math.max(Math.abs(dx), Math.abs(dy));
      setFunctionModule(modules, isFunction, centerX + dx, centerY + dy, dist !== 1);
    }
  }
}

function placeFormatInfo(modules: boolean[][], isFunction: boolean[][], mask: number): void {
  const size = modules.length;
  const bits = computeFormatInfoBits(mask);
  const bitAt = (pos: number): boolean => ((bits >>> pos) & 1) === 1;

  for (let i = 0; i <= 5; i += 1) {
    setFunctionModule(modules, isFunction, i, 8, bitAt(14 - i));
  }
  setFunctionModule(modules, isFunction, 7, 8, bitAt(8));
  setFunctionModule(modules, isFunction, 8, 8, bitAt(7));
  setFunctionModule(modules, isFunction, 8, 7, bitAt(6));
  for (let i = 0; i <= 5; i += 1) {
    setFunctionModule(modules, isFunction, 8, 5 - i, bitAt(5 - i));
  }

  for (let i = 0; i <= 6; i += 1) {
    setFunctionModule(modules, isFunction, 8, size - 1 - i, bitAt(14 - i));
  }
  for (let i = 0; i <= 7; i += 1) {
    setFunctionModule(modules, isFunction, size - 8 + i, 8, bitAt(7 - i));
  }
}

function placeVersionInfo(modules: boolean[][], isFunction: boolean[][], version: number): void {
  if (version < 7) {
    return;
  }
  const size = modules.length;
  const bits = computeVersionInfoBits(version);
  for (let i = 0; i < 18; i += 1) {
    const isDark = ((bits >>> i) & 1) === 1;
    const a = size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    setFunctionModule(modules, isFunction, b, a, isDark);
    setFunctionModule(modules, isFunction, a, b, isDark);
  }
}

function buildBaseMatrix(spec: QrVersionSpecM): { modules: boolean[][]; isFunction: boolean[][] } {
  const size = 4 * spec.version + 17;
  const modules = createGrid(size);
  const isFunction = createGrid(size);

  placeFinderPattern(modules, isFunction, 0, 0, size);
  placeFinderPattern(modules, isFunction, size - 7, 0, size);
  placeFinderPattern(modules, isFunction, 0, size - 7, size);

  for (let i = 8; i < size - 8; i += 1) {
    const isDark = i % 2 === 0;
    setFunctionModule(modules, isFunction, i, 6, isDark);
    setFunctionModule(modules, isFunction, 6, i, isDark);
  }

  const centers = spec.alignmentCenters;
  for (const cy of centers) {
    for (const cx of centers) {
      if (
        (cx === 6 && cy === 6) ||
        (cx === size - 7 && cy === 6) ||
        (cx === 6 && cy === size - 7)
      ) {
        continue;
      }
      placeAlignmentPattern(modules, isFunction, cx, cy);
    }
  }

  setFunctionModule(modules, isFunction, 8, 4 * spec.version + 9, true);

  placeFormatInfo(modules, isFunction, 0);
  placeVersionInfo(modules, isFunction, spec.version);

  return { modules, isFunction };
}

function placeDataCodewords(
  modules: boolean[][],
  isFunction: boolean[][],
  codewords: Uint8Array
): void {
  const size = modules.length;
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  let upward = true;

  for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
    if (rightCol === 6) {
      rightCol -= 1;
    }
    for (let step = 0; step < size; step += 1) {
      const y = upward ? size - 1 - step : step;
      for (let colOffset = 0; colOffset < 2; colOffset += 1) {
        const x = rightCol - colOffset;
        if (isFunction[y]?.[x]) {
          continue;
        }
        let isDark = false;
        if (bitIndex < totalBits) {
          const byte = codewords[bitIndex >>> 3] ?? 0;
          isDark = ((byte >>> (7 - (bitIndex & 7))) & 1) === 1;
          bitIndex += 1;
        }
        const row = modules[y];
        if (row) {
          row[x] = isDark;
        }
      }
    }
    upward = !upward;
  }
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

function applyMask(modules: boolean[][], isFunction: boolean[][], mask: number): void {
  const size = modules.length;
  for (let y = 0; y < size; y += 1) {
    const row = modules[y];
    const fnRow = isFunction[y];
    if (!row || !fnRow) {
      continue;
    }
    for (let x = 0; x < size; x += 1) {
      if (!fnRow[x] && shouldFlipByMask(mask, x, y)) {
        row[x] = !row[x];
      }
    }
  }
}

function countFinderPatternPenalty(line: readonly boolean[]): number {
  let penalty = 0;
  for (let i = 0; i <= line.length - 11; i += 1) {
    const matchesForward =
      line[i] === true &&
      line[i + 1] === false &&
      line[i + 2] === true &&
      line[i + 3] === true &&
      line[i + 4] === true &&
      line[i + 5] === false &&
      line[i + 6] === true &&
      line[i + 7] === false &&
      line[i + 8] === false &&
      line[i + 9] === false &&
      line[i + 10] === false;
    const matchesBackward =
      line[i] === false &&
      line[i + 1] === false &&
      line[i + 2] === false &&
      line[i + 3] === false &&
      line[i + 4] === true &&
      line[i + 5] === false &&
      line[i + 6] === true &&
      line[i + 7] === true &&
      line[i + 8] === true &&
      line[i + 9] === false &&
      line[i + 10] === true;
    if (matchesForward || matchesBackward) {
      penalty += 40;
    }
  }
  return penalty;
}

function countLineRunPenalty(line: readonly boolean[]): number {
  let penalty = 0;
  let runColor = line[0] ?? false;
  let runLength = 1;
  for (let i = 1; i < line.length; i += 1) {
    const value = line[i] ?? false;
    if (value === runColor) {
      runLength += 1;
    } else {
      if (runLength >= 5) {
        penalty += 3 + (runLength - 5);
      }
      runColor = value;
      runLength = 1;
    }
  }
  if (runLength >= 5) {
    penalty += 3 + (runLength - 5);
  }
  return penalty;
}

function computePenaltyScore(modules: boolean[][]): number {
  const size = modules.length;
  let penalty = 0;
  let darkCount = 0;

  for (let y = 0; y < size; y += 1) {
    const row = modules[y] ?? [];
    penalty += countLineRunPenalty(row);
    penalty += countFinderPatternPenalty(row);
    for (let x = 0; x < size; x += 1) {
      if (row[x]) {
        darkCount += 1;
      }
    }
  }

  const col = new Array<boolean>(size);
  for (let x = 0; x < size; x += 1) {
    for (let y = 0; y < size; y += 1) {
      col[y] = modules[y]?.[x] ?? false;
    }
    penalty += countLineRunPenalty(col);
    penalty += countFinderPatternPenalty(col);
  }

  for (let y = 0; y < size - 1; y += 1) {
    const rowA = modules[y];
    const rowB = modules[y + 1];
    if (!rowA || !rowB) {
      continue;
    }
    for (let x = 0; x < size - 1; x += 1) {
      const value = rowA[x];
      if (value === rowA[x + 1] && value === rowB[x] && value === rowB[x + 1]) {
        penalty += 3;
      }
    }
  }

  const totalModules = size * size;
  const percentDark = (darkCount * 100) / totalModules;
  const prevMultiple = Math.floor(percentDark / 5) * 5;
  const nextMultiple = Math.ceil(percentDark / 5) * 5;
  const k = Math.min(Math.abs(prevMultiple - 50), Math.abs(nextMultiple - 50)) / 5;
  penalty += k * 10;

  return penalty;
}

export function encodeQrMatrix(text: string): QrMatrix {
  const payload = new TextEncoder().encode(text);
  const spec = selectVersion(payload.length);
  const dataCodewords = encodeDataCodewords(payload, spec);
  const interleaved = interleaveCodewords(dataCodewords, spec);

  const { modules: baseModules, isFunction } = buildBaseMatrix(spec);
  placeDataCodewords(baseModules, isFunction, interleaved);

  let bestMask = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;
  let bestMatrix: boolean[][] = baseModules;

  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = cloneGrid(baseModules);
    applyMask(candidate, isFunction, mask);
    placeFormatInfo(candidate, isFunction, mask);
    const score = computePenaltyScore(candidate);
    if (score < bestPenalty) {
      bestPenalty = score;
      bestMask = mask;
      bestMatrix = candidate;
    }
  }

  return {
    size: bestMatrix.length,
    version: spec.version,
    mask: bestMask,
    modules: bestMatrix,
  };
}

export function renderQrTerminal(text: string, options?: RenderQrTerminalOptions): string {
  const quietZone = options?.quietZone ?? 2;
  if (!Number.isInteger(quietZone) || quietZone < 0) {
    throw new Error(`Invalid quietZone: ${quietZone}. Must be a non-negative integer.`);
  }
  const invert = options?.invert ?? true;
  const { modules, size } = encodeQrMatrix(text);
  const total = size + quietZone * 2;

  const isCellFilled = (x: number, y: number): boolean => {
    const mx = x - quietZone;
    const my = y - quietZone;
    const isDark = mx >= 0 && mx < size && my >= 0 && my < size ? (modules[my]?.[mx] ?? false) : false;
    return invert ? !isDark : isDark;
  };

  const lines: string[] = [];
  for (let y = 0; y < total; y += 2) {
    let line = "";
    for (let x = 0; x < total; x += 1) {
      const top = isCellFilled(x, y);
      const bottom = y + 1 < total ? isCellFilled(x, y + 1) : invert;
      if (top && bottom) {
        line += "█";
      } else if (top && !bottom) {
        line += "▀";
      } else if (!top && bottom) {
        line += "▄";
      } else {
        line += " ";
      }
    }
    lines.push(line);
  }
  return lines.join("\n");
}
