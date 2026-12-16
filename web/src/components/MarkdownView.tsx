import { Fragment, type ReactNode } from "react";
import { cx } from "./ui/classes";

interface MarkdownViewProps {
  markdown: string;
  className?: string;
}

type ClassifiedUrl =
  | { kind: "external"; href: string }
  | { kind: "internal"; href: string }
  | { kind: "mailto"; href: string };

const MAX_INLINE_DEPTH = 8;
const ESCAPABLE_PUNCTUATION_RE = /^[\\`*_{}[\]()#+\-.!|>]$/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.+?)\s*$/;
const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})(.*)$/;
const HR_RE = /^\s{0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const BLOCKQUOTE_RE = /^\s{0,3}> ?(.*)$/;
const UNORDERED_LIST_RE = /^(\s*)([-*+])\s+(.*)$/;
const ORDERED_LIST_RE = /^(\s*)(\d+)\.\s+(.*)$/;
const TASK_ITEM_RE = /^\[([ xX])\]\s*(.*)$/;
const TABLE_SEP_CELL_RE = /^:?-{1,}:?$/;

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function classifyMarkdownUrl(rawUrl: string): ClassifiedUrl | null {
  let trimmed = rawUrl.trim();
  if (trimmed.startsWith("<") && trimmed.endsWith(">") && trimmed.length >= 2) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (trimmed.length === 0 || hasControlCharacter(trimmed)) {
    return null;
  }
  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//") || trimmed.startsWith("/\\")) {
      return null;
    }
    return { kind: "internal", href: trimmed };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    return { kind: "external", href: trimmed };
  }
  if (parsed.protocol === "mailto:") {
    return { kind: "mailto", href: trimmed };
  }
  return null;
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9]/.test(ch);
}

function findInlineCodeEnd(text: string, contentStart: number, tickCount: number): number {
  let i = contentStart;
  while (i < text.length) {
    if (text[i] === "`") {
      let run = 0;
      while (i + run < text.length && text[i + run] === "`") {
        run += 1;
      }
      if (run === tickCount) {
        return i;
      }
      i += run;
      continue;
    }
    i += 1;
  }
  return -1;
}

function parseLinkTarget(rawInsideParens: string): string {
  const trimmed = rawInsideParens.trim();
  if (trimmed.startsWith("<")) {
    const closeAngle = trimmed.indexOf(">");
    if (closeAngle !== -1) {
      return trimmed.slice(0, closeAngle + 1);
    }
  }
  const titleMatch = /^(.*?)\s+(?:"[^"]*"|'[^']*')\s*$/.exec(trimmed);
  if (titleMatch?.[1] !== undefined) {
    return titleMatch[1].trim();
  }
  return trimmed;
}

function matchMarkdownLink(
  text: string,
  start: number
): { label: string; rawUrl: string; nextIndex: number } | null {
  if (text[start] !== "[") {
    return null;
  }
  let bracketDepth = 1;
  let i = start + 1;
  while (i < text.length && bracketDepth > 0) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]") {
      bracketDepth -= 1;
      if (bracketDepth === 0) {
        break;
      }
    }
    i += 1;
  }
  if (bracketDepth !== 0 || text[i] !== "]" || text[i + 1] !== "(") {
    return null;
  }
  const label = text.slice(start + 1, i);
  const urlStart = i + 2;
  let parenDepth = 1;
  let j = urlStart;
  while (j < text.length && parenDepth > 0) {
    const ch = text[j];
    if (ch === "\\") {
      j += 2;
      continue;
    }
    if (ch === "\n") {
      return null;
    }
    if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      parenDepth -= 1;
      if (parenDepth === 0) {
        break;
      }
    }
    j += 1;
  }
  if (parenDepth !== 0 || text[j] !== ")") {
    return null;
  }
  const rawUrl = parseLinkTarget(text.slice(urlStart, j));
  return { label, rawUrl, nextIndex: j + 1 };
}

function findDelimitedEnd(text: string, contentStart: number, delimiter: string): number {
  let i = contentStart;
  while (i <= text.length - delimiter.length) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === "`") {
      let tickCount = 0;
      while (i + tickCount < text.length && text[i + tickCount] === "`") {
        tickCount += 1;
      }
      const codeEnd = findInlineCodeEnd(text, i + tickCount, tickCount);
      if (codeEnd !== -1) {
        i = codeEnd + tickCount;
        continue;
      }
    }
    if (text.startsWith(delimiter, i)) {
      if (delimiter.length === 1) {
        const nextChar = text[i + 1];
        if (nextChar === delimiter) {
          // Skip double-marker sequences when scanning for a single emphasis marker.
          i += 2;
          continue;
        }
        if (delimiter === "_" && isWordChar(text[i + 1])) {
          i += 1;
          continue;
        }
      }
      if (delimiter === "__" && isWordChar(text[i + 2])) {
        i += 2;
        continue;
      }
      if (delimiter === "**" && text[i + 2] === "*" && text[i + 3] !== "*") {
        const innerWithItalic = text.slice(contentStart, i + 1);
        if (
          innerWithItalic.length > 0 &&
          !innerWithItalic.startsWith(" ") &&
          !innerWithItalic.endsWith(" ")
        ) {
          return i + 1;
        }
      }
      const inner = text.slice(contentStart, i);
      if (inner.length > 0 && !inner.startsWith(" ") && !inner.endsWith(" ")) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

function renderInline(text: string, keyPrefix: string, depth = 0): ReactNode[] {
  if (depth >= MAX_INLINE_DEPTH) {
    return [text];
  }

  const nodes: ReactNode[] = [];
  let plain = "";
  let tokenIndex = 0;
  let i = 0;

  const flushPlain = () => {
    if (plain.length > 0) {
      nodes.push(plain);
      plain = "";
    }
  };

  while (i < text.length) {
    const ch = text[i];
    if (ch === undefined) {
      break;
    }

    if (ch === "\\" && i + 1 < text.length) {
      const next = text[i + 1];
      if (next !== undefined && ESCAPABLE_PUNCTUATION_RE.test(next)) {
        plain += next;
        i += 2;
        continue;
      }
    }

    if (ch === "`") {
      let tickCount = 0;
      while (i + tickCount < text.length && text[i + tickCount] === "`") {
        tickCount += 1;
      }
      const end = findInlineCodeEnd(text, i + tickCount, tickCount);
      if (end !== -1) {
        flushPlain();
        let code = text.slice(i + tickCount, end);
        if (code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim().length > 0) {
          code = code.slice(1, -1);
        }
        nodes.push(<code key={`${keyPrefix}-code-${tokenIndex++}`}>{code}</code>);
        i = end + tickCount;
        continue;
      }
    }

    if (ch === "[") {
      const link = matchMarkdownLink(text, i);
      if (link) {
        flushPlain();
        const classified = classifyMarkdownUrl(link.rawUrl);
        const labelNodes = renderInline(link.label, `${keyPrefix}-lk-${tokenIndex}`, depth + 1);
        if (classified === null) {
          nodes.push(<Fragment key={`${keyPrefix}-plain-${tokenIndex++}`}>{labelNodes}</Fragment>);
        } else if (classified.kind === "external") {
          nodes.push(
            <a
              key={`${keyPrefix}-a-${tokenIndex++}`}
              href={classified.href}
              target="_blank"
              rel="noopener noreferrer"
            >
              {labelNodes}
            </a>
          );
        } else {
          nodes.push(
            <a key={`${keyPrefix}-a-${tokenIndex++}`} href={classified.href}>
              {labelNodes}
            </a>
          );
        }
        i = link.nextIndex;
        continue;
      }
    }

    if (text.startsWith("***", i)) {
      const end = findDelimitedEnd(text, i + 3, "***");
      if (end !== -1) {
        flushPlain();
        const inner = text.slice(i + 3, end);
        nodes.push(
          <strong key={`${keyPrefix}-bi-${tokenIndex++}`}>
            <em>{renderInline(inner, `${keyPrefix}-bi-${tokenIndex}`, depth + 1)}</em>
          </strong>
        );
        i = end + 3;
        continue;
      }
    }

    if (text.startsWith("**", i)) {
      const end = findDelimitedEnd(text, i + 2, "**");
      if (end !== -1) {
        flushPlain();
        const inner = text.slice(i + 2, end);
        nodes.push(
          <strong key={`${keyPrefix}-b-${tokenIndex++}`}>
            {renderInline(inner, `${keyPrefix}-b-${tokenIndex}`, depth + 1)}
          </strong>
        );
        i = end + 2;
        continue;
      }
    }

    if (text.startsWith("__", i) && !isWordChar(text[i - 1])) {
      const end = findDelimitedEnd(text, i + 2, "__");
      if (end !== -1) {
        flushPlain();
        const inner = text.slice(i + 2, end);
        nodes.push(
          <strong key={`${keyPrefix}-b2-${tokenIndex++}`}>
            {renderInline(inner, `${keyPrefix}-b2-${tokenIndex}`, depth + 1)}
          </strong>
        );
        i = end + 2;
        continue;
      }
    }

    if (ch === "*" && text[i + 1] !== "*") {
      const end = findDelimitedEnd(text, i + 1, "*");
      if (end !== -1) {
        flushPlain();
        const inner = text.slice(i + 1, end);
        nodes.push(
          <em key={`${keyPrefix}-i-${tokenIndex++}`}>
            {renderInline(inner, `${keyPrefix}-i-${tokenIndex}`, depth + 1)}
          </em>
        );
        i = end + 1;
        continue;
      }
    }

    if (ch === "_" && text[i + 1] !== "_" && !isWordChar(text[i - 1])) {
      const end = findDelimitedEnd(text, i + 1, "_");
      if (end !== -1) {
        flushPlain();
        const inner = text.slice(i + 1, end);
        nodes.push(
          <em key={`${keyPrefix}-i2-${tokenIndex++}`}>
            {renderInline(inner, `${keyPrefix}-i2-${tokenIndex}`, depth + 1)}
          </em>
        );
        i = end + 1;
        continue;
      }
    }

    plain += ch;
    i += 1;
  }

  flushPlain();
  return nodes;
}

function renderHeading(level: number, content: string, key: string): ReactNode {
  const mappedLevel = Math.min(6, Math.max(2, level + 1));
  const children = renderInline(content, key);
  switch (mappedLevel) {
    case 2:
      return <h2 key={key}>{children}</h2>;
    case 3:
      return <h3 key={key}>{children}</h3>;
    case 4:
      return <h4 key={key}>{children}</h4>;
    case 5:
      return <h5 key={key}>{children}</h5>;
    default:
      return <h6 key={key}>{children}</h6>;
  }
}

function splitTableRow(line: string): string[] {
  let working = line.trim();
  if (working.startsWith("|")) {
    working = working.slice(1);
  }
  if (working.endsWith("|") && !working.endsWith("\\|")) {
    working = working.slice(0, -1);
  }
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < working.length; i++) {
    const ch = working[i];
    if (ch === "\\" && working[i + 1] === "|") {
      current += "|";
      i += 1;
      continue;
    }
    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch ?? "";
  }
  cells.push(current.trim());
  return cells;
}

type TableAlign = "left" | "center" | "right" | undefined;

function parseTableAlignments(headerLine: string, sepLine: string): TableAlign[] | null {
  if (!headerLine.includes("|") || !sepLine.includes("|")) {
    return null;
  }
  const headerCells = splitTableRow(headerLine);
  const sepCells = splitTableRow(sepLine);
  if (headerCells.length === 0 || headerCells.length !== sepCells.length) {
    return null;
  }
  const alignments: TableAlign[] = [];
  for (const cell of sepCells) {
    if (!TABLE_SEP_CELL_RE.test(cell)) {
      return null;
    }
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) {
      alignments.push("center");
    } else if (right) {
      alignments.push("right");
    } else if (left) {
      alignments.push("left");
    } else {
      alignments.push(undefined);
    }
  }
  return alignments;
}

interface ParsedListItem {
  text: string;
  taskChecked: boolean | null;
  children: ReactNode[];
}

function matchListMarker(
  line: string
): { kind: "ul" | "ol"; indent: number; start: number; text: string } | null {
  if (HR_RE.test(line)) {
    return null;
  }
  const ulMatch = UNORDERED_LIST_RE.exec(line);
  if (ulMatch?.[1] !== undefined && ulMatch[3] !== undefined) {
    return { kind: "ul", indent: ulMatch[1].length, start: 1, text: ulMatch[3] };
  }
  const olMatch = ORDERED_LIST_RE.exec(line);
  if (olMatch?.[1] !== undefined && olMatch[2] !== undefined && olMatch[3] !== undefined) {
    return {
      kind: "ol",
      indent: olMatch[1].length,
      start: Number.parseInt(olMatch[2], 10),
      text: olMatch[3],
    };
  }
  return null;
}

function isBlockStarter(lines: readonly string[], index: number): boolean {
  const line = lines[index];
  if (line === undefined || line.trim().length === 0) {
    return true;
  }
  const fenceMatch = FENCE_RE.exec(line);
  if (fenceMatch?.[1] !== undefined) {
    const rest = fenceMatch[2] ?? "";
    if (!(fenceMatch[1].startsWith("`") && rest.includes("`"))) {
      return true;
    }
  }
  if (HEADING_RE.test(line) || HR_RE.test(line) || BLOCKQUOTE_RE.test(line)) {
    return true;
  }
  if (matchListMarker(line) !== null) {
    return true;
  }
  const nextLine = lines[index + 1];
  if (nextLine !== undefined && parseTableAlignments(line, nextLine) !== null) {
    return true;
  }
  return false;
}

function parseListBlock(
  lines: readonly string[],
  startIndex: number,
  keyPrefix: string
): { node: ReactNode; nextIndex: number } {
  const first = matchListMarker(lines[startIndex] ?? "");
  if (!first) {
    return { node: null, nextIndex: startIndex + 1 };
  }

  const listKind = first.kind;
  const baseIndent = first.indent;
  const startNumber = first.start;
  const items: ParsedListItem[] = [];
  let i = startIndex;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (line.trim().length === 0) {
      let probe = i + 1;
      while (probe < lines.length && (lines[probe] ?? "").trim().length === 0) {
        probe += 1;
      }
      const nextMarker = probe < lines.length ? matchListMarker(lines[probe] ?? "") : null;
      if (nextMarker && nextMarker.kind === listKind && nextMarker.indent === baseIndent) {
        i = probe;
        continue;
      }
      break;
    }

    const marker = matchListMarker(line);
    if (!marker) {
      if (items.length > 0 && !isBlockStarter(lines, i)) {
        const lastItem = items[items.length - 1];
        if (lastItem) {
          lastItem.text = `${lastItem.text} ${line.trim()}`;
          i += 1;
          continue;
        }
      }
      break;
    }

    if (marker.indent > baseIndent && items.length > 0) {
      const nested = parseListBlock(lines, i, `${keyPrefix}-sub-${items.length}`);
      items[items.length - 1]?.children.push(nested.node);
      i = nested.nextIndex;
      continue;
    }

    if (marker.indent < baseIndent || marker.kind !== listKind) {
      break;
    }

    const taskMatch = TASK_ITEM_RE.exec(marker.text);
    if (taskMatch?.[1] !== undefined && taskMatch[2] !== undefined) {
      items.push({
        text: taskMatch[2],
        taskChecked: taskMatch[1].toLowerCase() === "x",
        children: [],
      });
    } else {
      items.push({
        text: marker.text,
        taskChecked: null,
        children: [],
      });
    }
    i += 1;
  }

  const hasTaskItems = items.some((item) => item.taskChecked !== null);
  const renderedItems = items.map((item, idx) => {
    const itemKey = `${keyPrefix}-li-${idx}`;
    if (item.taskChecked !== null) {
      return (
        <li
          key={itemKey}
          data-checked={item.taskChecked ? "true" : "false"}
        >
          <input
            type="checkbox"
            checked={item.taskChecked}
            readOnly
            disabled
            aria-label={item.taskChecked ? "Completed task item" : "Incomplete task item"}
          />
          <span>{renderInline(item.text, itemKey)}</span>
          {item.children}
        </li>
      );
    }
    return (
      <li key={itemKey}>
        {renderInline(item.text, itemKey)}
        {item.children}
      </li>
    );
  });

  if (listKind === "ol") {
    return {
      node: (
        <ol key={keyPrefix} start={startNumber !== 1 ? startNumber : undefined}>
          {renderedItems}
        </ol>
      ),
      nextIndex: i,
    };
  }

  return {
    node: (
      <ul key={keyPrefix} data-task-list={hasTaskItems ? "true" : undefined}>
        {renderedItems}
      </ul>
    ),
    nextIndex: i,
  };
}

function renderParagraphLines(paragraphLines: readonly string[], keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  for (let idx = 0; idx < paragraphLines.length; idx++) {
    const rawLine = paragraphLines[idx] ?? "";
    const hasHardBreak = rawLine.endsWith("  ") || rawLine.endsWith("\\");
    const cleaned = rawLine.endsWith("  ")
      ? rawLine.slice(0, -2)
      : rawLine.endsWith("\\")
        ? rawLine.slice(0, -1)
        : rawLine;
    nodes.push(...renderInline(cleaned.trimStart(), `${keyPrefix}-ln-${idx}`));
    if (idx < paragraphLines.length - 1) {
      if (hasHardBreak) {
        nodes.push(<br key={`${keyPrefix}-br-${idx}`} />);
      } else {
        nodes.push(" ");
      }
    }
  }
  return nodes;
}

function renderMarkdownBlocks(lines: readonly string[], keyPrefix: string): ReactNode[] {
  const blocks: ReactNode[] = [];
  let blockIndex = 0;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (line.trim().length === 0) {
      i += 1;
      continue;
    }

    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch?.[1] !== undefined) {
      const fence = fenceMatch[1];
      const rest = fenceMatch[2] ?? "";
      const fenceChar = fence[0] ?? "`";
      if (!(fenceChar === "`" && rest.includes("`"))) {
        const lang = rest.trim().split(/\s+/)[0] ?? "";
        const closeRe = new RegExp(`^\\s{0,3}${fenceChar}{${fence.length},}\\s*$`);
        const codeLines: string[] = [];
        let j = i + 1;
        while (j < lines.length && !closeRe.test(lines[j] ?? "")) {
          codeLines.push(lines[j] ?? "");
          j += 1;
        }
        const blockKey = `${keyPrefix}-pre-${blockIndex++}`;
        blocks.push(
          <pre key={blockKey} data-language={lang || undefined}>
            <code className={lang ? `language-${lang}` : undefined}>{codeLines.join("\n")}</code>
          </pre>
        );
        i = j < lines.length ? j + 1 : j;
        continue;
      }
    }

    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch?.[1] !== undefined && headingMatch[2] !== undefined) {
      const level = headingMatch[1].length;
      const content = headingMatch[2].replace(/\s+#+\s*$/, "").trim();
      blocks.push(renderHeading(level, content, `${keyPrefix}-h-${blockIndex++}`));
      i += 1;
      continue;
    }

    if (HR_RE.test(line)) {
      blocks.push(<hr key={`${keyPrefix}-hr-${blockIndex++}`} />);
      i += 1;
      continue;
    }

    if (BLOCKQUOTE_RE.test(line)) {
      const quoteLines: string[] = [];
      let j = i;
      while (j < lines.length) {
        const qMatch = BLOCKQUOTE_RE.exec(lines[j] ?? "");
        if (!qMatch) {
          break;
        }
        quoteLines.push(qMatch[1] ?? "");
        j += 1;
      }
      const blockKey = `${keyPrefix}-bq-${blockIndex++}`;
      blocks.push(
        <blockquote key={blockKey}>{renderMarkdownBlocks(quoteLines, blockKey)}</blockquote>
      );
      i = j;
      continue;
    }

    const nextLine = lines[i + 1];
    if (nextLine !== undefined) {
      const alignments = parseTableAlignments(line, nextLine);
      if (alignments !== null) {
        const headers = splitTableRow(line);
        const bodyRows: string[][] = [];
        let j = i + 2;
        while (j < lines.length) {
          const rowLine = lines[j] ?? "";
          if (rowLine.trim().length === 0 || !rowLine.includes("|")) {
            break;
          }
          if (FENCE_RE.test(rowLine) || HEADING_RE.test(rowLine) || HR_RE.test(rowLine)) {
            break;
          }
          bodyRows.push(splitTableRow(rowLine));
          j += 1;
        }
        const blockKey = `${keyPrefix}-tbl-${blockIndex++}`;
        blocks.push(
          <div
            key={blockKey}
            className="my-2.5 overflow-x-auto rounded-lg border border-border-subtle"
            tabIndex={0}
          >
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr>
                  {headers.map((cell, colIdx) => (
                    <th
                      key={`${blockKey}-th-${colIdx}`}
                      scope="col"
                      className="border-b border-border-subtle bg-surface-muted px-3 py-2 font-semibold text-text-secondary"
                      style={alignments[colIdx] ? { textAlign: alignments[colIdx] } : undefined}
                    >
                      {renderInline(cell, `${blockKey}-th-${colIdx}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              {bodyRows.length > 0 ? (
                <tbody>
                  {bodyRows.map((row, rowIdx) => (
                    <tr key={`${blockKey}-tr-${rowIdx}`} className="border-b border-border-subtle last:border-b-0">
                      {headers.map((_, colIdx) => (
                        <td
                          key={`${blockKey}-td-${rowIdx}-${colIdx}`}
                          className="px-3 py-2 text-text-primary"
                          style={alignments[colIdx] ? { textAlign: alignments[colIdx] } : undefined}
                        >
                          {renderInline(row[colIdx] ?? "", `${blockKey}-td-${rowIdx}-${colIdx}`)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              ) : null}
            </table>
          </div>
        );
        i = j;
        continue;
      }
    }

    if (matchListMarker(line) !== null) {
      const parsedList = parseListBlock(lines, i, `${keyPrefix}-list-${blockIndex++}`);
      blocks.push(parsedList.node);
      i = parsedList.nextIndex;
      continue;
    }

    const paragraphLines: string[] = [line];
    let j = i + 1;
    while (j < lines.length && !isBlockStarter(lines, j)) {
      paragraphLines.push(lines[j] ?? "");
      j += 1;
    }
    const blockKey = `${keyPrefix}-p-${blockIndex++}`;
    blocks.push(<p key={blockKey}>{renderParagraphLines(paragraphLines, blockKey)}</p>);
    i = j;
  }

  return blocks;
}

const MARKDOWN_ROOT_CLASSES = [
  "text-sm leading-relaxed text-text-primary [&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
  "[&_h2]:mt-5 [&_h2]:mb-2 [&_h2]:border-b [&_h2]:border-border-subtle [&_h2]:pb-1.5 [&_h2]:text-base [&_h2]:font-semibold [&_h2]:tracking-tight [&_h2]:text-text-primary",
  "[&_h3]:mt-4 [&_h3]:mb-1.5 [&_h3]:text-sm [&_h3]:font-semibold [&_h3]:text-text-primary",
  "[&_h4]:mt-3 [&_h4]:mb-1 [&_h4]:text-sm [&_h4]:font-semibold [&_h4]:text-text-secondary",
  "[&_h5]:mt-3 [&_h5]:mb-1 [&_h5]:text-xs [&_h5]:font-semibold [&_h5]:uppercase [&_h5]:tracking-wide [&_h5]:text-text-secondary",
  "[&_h6]:mt-3 [&_h6]:mb-1 [&_h6]:text-xs [&_h6]:font-semibold [&_h6]:text-text-muted",
  "[&_p]:my-2 [&_p]:leading-relaxed",
  "[&_ul]:my-2 [&_ul]:list-disc [&_ul]:space-y-1 [&_ul]:pl-5",
  "[&_ol]:my-2 [&_ol]:list-decimal [&_ol]:space-y-1 [&_ol]:pl-5",
  "[&_ul[data-task-list=true]]:list-none [&_ul[data-task-list=true]]:pl-0",
  "[&_li[data-checked]]:flex [&_li[data-checked]]:list-none [&_li[data-checked]]:items-start [&_li[data-checked]]:gap-2",
  "[&_li[data-checked]_input]:mt-1 [&_li[data-checked]_input]:size-3.5 [&_li[data-checked]_input]:shrink-0 [&_li[data-checked]_input]:accent-accent",
  "[&_li[data-checked=true]>span]:text-text-muted [&_li[data-checked=true]>span]:line-through",
  "[&_a]:font-medium [&_a]:text-accent [&_a]:underline [&_a]:underline-offset-2 hover:[&_a]:opacity-85",
  "[&_:not(pre)>code]:rounded [&_:not(pre)>code]:border [&_:not(pre)>code]:border-border-subtle [&_:not(pre)>code]:bg-surface-muted [&_:not(pre)>code]:px-1.5 [&_:not(pre)>code]:py-0.5 [&_:not(pre)>code]:font-mono [&_:not(pre)>code]:text-[0.84em] [&_:not(pre)>code]:text-text-primary",
  "[&_pre]:my-2.5 [&_pre]:overflow-x-auto [&_pre]:rounded-lg [&_pre]:border [&_pre]:border-border-subtle [&_pre]:bg-canvas [&_pre]:p-3 [&_pre]:font-mono [&_pre]:text-xs [&_pre]:leading-relaxed [&_pre]:text-text-primary",
  "[&_blockquote]:my-2.5 [&_blockquote]:rounded-r-md [&_blockquote]:border-l-3 [&_blockquote]:border-accent [&_blockquote]:bg-surface-muted/60 [&_blockquote]:px-3.5 [&_blockquote]:py-2 [&_blockquote]:text-text-secondary [&_blockquote>*:first-child]:mt-0 [&_blockquote>*:last-child]:mb-0",
  "[&_hr]:my-4 [&_hr]:border-0 [&_hr]:border-t [&_hr]:border-border-subtle",
].join(" ");

export function MarkdownView({ markdown, className }: MarkdownViewProps) {
  const normalized = markdown.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  return <div className={cx(MARKDOWN_ROOT_CLASSES, className)}>{renderMarkdownBlocks(lines, "md")}</div>;
}
