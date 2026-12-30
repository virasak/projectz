import {
  cpSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Marked } from "marked";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GITHUB_BLOB_BASE = "https://github.com/virasak/projectz/blob/main/";

export const MANUAL_STATIC_FILES = ["manual.css", "manual.js"];
export const MANUAL_EXCLUDED_FILES = new Set([
  "seed-manual-demo.mjs",
  "template.html",
  "chapters",
]);

export const MANUAL_PAGES = [
  {
    id: "index",
    kind: "home",
    source: "chapters/index.html",
    output: "index.html",
    num: "",
    title: "Manual Home",
    shortTitle: "Home",
    keywords: "home overview contents chapters guides manual",
  },
  {
    id: "overview",
    kind: "chapter",
    source: "chapters/01-overview.html",
    output: "overview.html",
    num: "01",
    title: "Overview & Architecture",
    shortTitle: "Overview & Architecture",
  },
  {
    id: "app-shell",
    kind: "chapter",
    source: "chapters/02-app-shell.html",
    output: "app-shell.html",
    num: "02",
    title: "App Shell & Get Started",
    shortTitle: "App Shell & Get Started",
  },
  {
    id: "board",
    kind: "chapter",
    source: "chapters/03-board.html",
    output: "board.html",
    num: "03",
    title: "Execution Board, List View & Lanes",
    shortTitle: "Execution Board & Lanes",
  },
  {
    id: "creating-work-items",
    kind: "chapter",
    source: "chapters/04-creating-work-items.html",
    output: "creating-work-items.html",
    num: "04",
    title: "Creating Work Items & Briefs",
    shortTitle: "Creating Work Items & Briefs",
  },
  {
    id: "inspector",
    kind: "chapter",
    source: "chapters/05-inspector.html",
    output: "inspector.html",
    num: "05",
    title: "Work Item Inspector, Ticket Page & Statechart",
    shortTitle: "Inspector, Ticket & Statechart",
  },
  {
    id: "dependency-dag",
    kind: "chapter",
    source: "chapters/06-dependency-dag.html",
    output: "dependency-dag.html",
    num: "06",
    title: "Dependency DAG",
    shortTitle: "Dependency DAG",
  },
  {
    id: "approval-inbox",
    kind: "chapter",
    source: "chapters/07-approval-inbox.html",
    output: "approval-inbox.html",
    num: "07",
    title: "Approval Inbox & Quarantine",
    shortTitle: "Approval Inbox & Quarantine",
  },
  {
    id: "telemetry",
    kind: "chapter",
    source: "chapters/08-telemetry.html",
    output: "telemetry.html",
    num: "08",
    title: "Telemetry & Budgets",
    shortTitle: "Telemetry & Budgets",
  },
  {
    id: "settings",
    kind: "chapter",
    source: "chapters/09-settings.html",
    output: "settings.html",
    num: "09",
    title: "Project Settings & Multi-VCS",
    shortTitle: "Project Settings & Multi-VCS",
  },
  {
    id: "admin",
    kind: "chapter",
    source: "chapters/10-admin.html",
    output: "admin.html",
    num: "10",
    title: "Global Admin & Device Auth",
    shortTitle: "Admin Tokens & Device Auth",
  },
  {
    id: "daemons",
    kind: "chapter",
    source: "chapters/11-daemons.html",
    output: "daemons.html",
    num: "11",
    title: "Builder, Reviewer & PM Daemons",
    shortTitle: "Builder, Reviewer & PM Daemons",
  },
  {
    id: "lifecycle",
    kind: "chapter",
    source: "chapters/12-lifecycle.html",
    output: "lifecycle.html",
    num: "12",
    title: "Agent Lifecycle & Troubleshooting",
    shortTitle: "Agent Lifecycle & Troubleshooting",
  },
  {
    id: "getting-started",
    kind: "guide",
    source: "../getting-started.md",
    output: "getting-started.html",
    num: "G1",
    title: "Getting Started",
    shortTitle: "Getting Started",
    keywords: "getting started install local dev mcp deploy cloudflare",
  },
  {
    id: "onboarding-project",
    kind: "guide",
    source: "../onboarding-project.md",
    output: "onboarding-project.html",
    num: "G2",
    title: "Onboarding a Project",
    shortTitle: "Onboarding a Project",
    keywords: "onboarding project repository webhook token smoke-mcp",
  },
  {
    id: "glossary",
    kind: "guide",
    source: "../glossary.md",
    output: "glossary.html",
    num: "G3",
    title: "Glossary of Terms",
    shortTitle: "Glossary",
    keywords: "glossary terms definitions states fencing token scopes error codes",
  },
];

const GUIDE_MAP = new Map([
  ["getting-started.md", "getting-started.html"],
  ["onboarding-project.md", "onboarding-project.html"],
  ["glossary.md", "glossary.html"],
]);

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function decodeHtmlEntities(value) {
  return String(value)
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&#x27;", "'");
}

function stripTags(value) {
  return decodeHtmlEntities(String(value).replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function slugify(value) {
  return stripTags(value)
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-");
}

function rewriteMarkdownHref(rawHref) {
  if (
    !rawHref ||
    rawHref.startsWith("#") ||
    /^(https?:|mailto:|tel:|data:|javascript:)/i.test(rawHref)
  ) {
    return rawHref;
  }

  const hashIdx = rawHref.indexOf("#");
  const pathPart = hashIdx >= 0 ? rawHref.slice(0, hashIdx) : rawHref;
  const hashPart = hashIdx >= 0 ? rawHref.slice(hashIdx) : "";

  if (GUIDE_MAP.has(pathPart)) {
    return `${GUIDE_MAP.get(pathPart)}${hashPart}`;
  }
  if (pathPart.startsWith("./") && GUIDE_MAP.has(pathPart.slice(2))) {
    return `${GUIDE_MAP.get(pathPart.slice(2))}${hashPart}`;
  }
  if (pathPart === "manual/index.html" || pathPart === "manual/" || pathPart === "manual") {
    return `index.html${hashPart}`;
  }
  if (pathPart.startsWith("manual/")) {
    return `${pathPart.slice("manual/".length)}${hashPart}`;
  }
  if (pathPart === "slides/index.html" || pathPart === "slides/" || pathPart === "slides") {
    return `../slides/index.html${hashPart}`;
  }
  if (pathPart.startsWith("../")) {
    return `${GITHUB_BLOB_BASE}${pathPart.slice(3)}${hashPart}`;
  }

  return rawHref;
}

function renderMarkdownGuide(markdownText, pageMeta) {
  const usedSlugs = new Map();
  const sections = [];

  function uniqueSlug(rawText) {
    const base = slugify(rawText) || "section";
    const count = usedSlugs.get(base) || 0;
    usedSlugs.set(base, count + 1);
    return count === 0 ? base : `${base}-${count}`;
  }

  const instance = new Marked({
    gfm: true,
    breaks: false,
  });

  instance.use({
    renderer: {
      heading({ tokens, depth }) {
        const innerHtml = this.parser.parseInline(tokens);
        const plainText = stripTags(innerHtml);
        const id = uniqueSlug(plainText);
        if (depth === 2) {
          sections.push({
            id,
            title: plainText,
            keywords: "",
          });
        }
        return `<h${depth} id="${escapeHtml(id)}">${innerHtml}</h${depth}>\n`;
      },
      link({ href, title, tokens }) {
        const rewritten = rewriteMarkdownHref(href || "");
        const innerHtml = this.parser.parseInline(tokens);
        const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
        return `<a href="${escapeHtml(rewritten)}"${titleAttr}>${innerHtml}</a>`;
      },
      table(token) {
        let headerCells = "";
        for (const cell of token.header) {
          const align = cell.align ? ` style="text-align:${cell.align}"` : "";
          headerCells += `<th${align}>${this.parser.parseInline(cell.tokens)}</th>`;
        }
        let bodyRows = "";
        for (const row of token.rows) {
          let rowCells = "";
          for (const cell of row) {
            const align = cell.align ? ` style="text-align:${cell.align}"` : "";
            rowCells += `<td${align}>${this.parser.parseInline(cell.tokens)}</td>`;
          }
          bodyRows += `<tr>${rowCells}</tr>\n`;
        }
        return `<div class="table-wrap"><table><thead><tr>${headerCells}</tr></thead><tbody>${bodyRows}</tbody></table></div>\n`;
      },
      code({ text, lang }) {
        const langClass = lang ? ` class="language-${escapeHtml(lang)}"` : "";
        return `<pre class="code-block"><code${langClass}>${escapeHtml(text)}</code></pre>\n`;
      },
    },
  });

  const rendered = instance.parse(markdownText);
  const content = [
    `<article class="manual-chapter md-guide" id="guide-${escapeHtml(pageMeta.id)}">`,
    `<div class="guide-eyebrow-row"><span class="chapter-badge">${escapeHtml(pageMeta.num)} · Guide</span><span class="pill pill-neutral">Compiled from docs/${escapeHtml(path.basename(pageMeta.source))}</span></div>`,
    `<div class="md-prose">${rendered}</div>`,
    `</article>`,
  ].join("\n");

  const plainText = stripTags(rendered);
  return { content, sections, plainText };
}

function extractSectionsFromChapterHtml(html) {
  const sections = [];
  const subSectionRe =
    /<(div|section)[^>]*id="([^"]+)"[^>]*data-toc-section[^>]*>([\s\S]*?)<(?:h3)[^>]*>([\s\S]*?)<\/h3>/gi;
  let match = subSectionRe.exec(html);
  while (match !== null) {
    const id = match[2];
    const openTagEnd = html.indexOf(">", match.index);
    const openTag = html.slice(match.index, openTagEnd + 1);
    const kwMatch = openTag.match(/data-keywords="([^"]*)"/i);
    if (id.startsWith("sec-")) {
      sections.push({
        id,
        title: stripTags(match[4]),
        keywords: kwMatch ? decodeHtmlEntities(kwMatch[1]) : "",
      });
    }
    match = subSectionRe.exec(html);
  }

  // Also pick up sec-* elements that use <caption> instead of <h3> (e.g. sec-kanban-columns)
  const capSectionRe = /<div[^>]*id="(sec-[^"]+)"[^>]*data-toc-section[^>]*>/gi;
  let capMatch = capSectionRe.exec(html);
  while (capMatch !== null) {
    const id = capMatch[1];
    if (!sections.some((s) => s.id === id)) {
      const openTagEnd = html.indexOf(">", capMatch.index);
      const openTag = html.slice(capMatch.index, openTagEnd + 1);
      const kwMatch = openTag.match(/data-keywords="([^"]*)"/i);
      const snippet = html.slice(openTagEnd + 1, openTagEnd + 600);
      const hMatch = snippet.match(/<(?:h2|h3|h4|caption)[^>]*>([\s\S]*?)<\/(?:h2|h3|h4|caption)>/i);
      sections.push({
        id,
        title: hMatch ? stripTags(hMatch[1]) : id,
        keywords: kwMatch ? decodeHtmlEntities(kwMatch[1]) : "",
      });
    }
    capMatch = capSectionRe.exec(html);
  }

  // Keep order matching appearance in HTML
  sections.sort((a, b) => html.indexOf(`id="${a.id}"`) - html.indexOf(`id="${b.id}"`));
  return sections;
}

function extractAllIds(html) {
  const ids = new Set();
  const re = /\bid="([^"]+)"/g;
  let match = re.exec(html);
  while (match !== null) {
    ids.add(decodeHtmlEntities(match[1]));
    match = re.exec(html);
  }
  return ids;
}

function rewriteCrossPageAnchors(html, currentOutput, anchorToPage) {
  const localIds = extractAllIds(html);
  return html.replace(/href="#([^"]+)"/g, (full, fragment) => {
    const decoded = decodeHtmlEntities(fragment);
    if (localIds.has(decoded)) {
      return full;
    }
    const target = anchorToPage.get(decoded);
    if (target && target !== currentOutput) {
      return `href="${escapeHtml(target)}#${escapeHtml(fragment)}"`;
    }
    return full;
  });
}

function buildNavHtml(pagesMeta, activePageId) {
  const chapterItems = pagesMeta
    .filter((p) => p.kind === "home" || p.kind === "chapter")
    .map((page) => {
      const isCurrent = page.id === activePageId;
      const ariaCurrent = isCurrent ? ' aria-current="page"' : "";
      const activeClass = isCurrent ? " is-active" : "";
      const numHtml = page.num ? `<span class="toc-num">${escapeHtml(page.num)}</span>` : "";
      let subHtml = "";
      if (isCurrent && page.kind !== "home" && page.sections.length > 0) {
        const subItems = page.sections
          .map(
            (sec) =>
              `<li><a class="toc-sublink" href="#${escapeHtml(sec.id)}">${escapeHtml(sec.title)}</a></li>`
          )
          .join("\n");
        subHtml = `\n            <ol class="toc-sublist">\n${subItems}\n            </ol>`;
      }
      return `          <li class="toc-chapter">
            <a class="toc-link${activeClass}" href="${escapeHtml(page.output)}"${ariaCurrent}>${numHtml}<span>${escapeHtml(page.shortTitle)}</span></a>${subHtml}
          </li>`;
    })
    .join("\n");

  const guideItems = pagesMeta
    .filter((p) => p.kind === "guide")
    .map((page) => {
      const isCurrent = page.id === activePageId;
      const ariaCurrent = isCurrent ? ' aria-current="page"' : "";
      const activeClass = isCurrent ? " is-active" : "";
      let subHtml = "";
      if (isCurrent && page.sections.length > 0) {
        const subItems = page.sections
          .map(
            (sec) =>
              `<li><a class="toc-sublink" href="#${escapeHtml(sec.id)}">${escapeHtml(sec.title)}</a></li>`
          )
          .join("\n");
        subHtml = `\n            <ol class="toc-sublist">\n${subItems}\n            </ol>`;
      }
      return `          <li class="toc-chapter">
            <a class="toc-link${activeClass}" href="${escapeHtml(page.output)}"${ariaCurrent}><span class="toc-num">${escapeHtml(page.num)}</span><span>${escapeHtml(page.shortTitle)}</span></a>${subHtml}
          </li>`;
    })
    .join("\n");

  return `        <ol class="toc-list">
${chapterItems}
        </ol>
        <div class="toc-group-label">Guides &amp; Deck</div>
        <ol class="toc-list">
${guideItems}
          <li class="toc-chapter">
            <a class="toc-link" href="../slides/index.html"><span class="toc-num">S1</span><span>Feature Slide Deck</span></a>
          </li>
        </ol>`;
}

function buildPrevNextHtml(pagesMeta, index) {
  if (index < 0) {
    return "";
  }
  const prev = index > 0 ? pagesMeta[index - 1] : null;
  const next = index < pagesMeta.length - 1 ? pagesMeta[index + 1] : null;
  if (!prev && !next) {
    return "";
  }
  const prevHtml = prev
    ? `<a class="prev-next-link is-prev" href="${escapeHtml(prev.output)}"><span class="prev-next-label">&larr; Previous</span><span class="prev-next-title">${prev.num ? `${escapeHtml(prev.num)} · ` : ""}${escapeHtml(prev.shortTitle)}</span></a>`
    : `<span class="prev-next-spacer"></span>`;
  const nextHtml = next
    ? `<a class="prev-next-link is-next" href="${escapeHtml(next.output)}"><span class="prev-next-label">Next &rarr;</span><span class="prev-next-title">${next.num ? `${escapeHtml(next.num)} · ` : ""}${escapeHtml(next.shortTitle)}</span></a>`
    : `<span class="prev-next-spacer"></span>`;
  return `        <nav class="prev-next-nav" aria-label="Chapter navigation">\n          ${prevHtml}\n          ${nextHtml}\n        </nav>`;
}

export function buildManual({
  docsDir = path.join(REPO_ROOT, "docs"),
  outDir = path.join(REPO_ROOT, "docs", "dist", "manual"),
} = {}) {
  const manualDir = path.join(docsDir, "manual");
  if (!existsSync(manualDir)) {
    throw new Error(`Manual source directory does not exist: ${manualDir}`);
  }

  const templatePath = path.join(manualDir, "template.html");
  if (!existsSync(templatePath)) {
    throw new Error(`Required manual template is missing: ${templatePath}`);
  }
  const template = readFileSync(templatePath, "utf8");

  for (const filename of MANUAL_STATIC_FILES) {
    const src = path.join(manualDir, filename);
    if (!existsSync(src)) {
      throw new Error(`Required manual file is missing: ${src}`);
    }
  }

  const assetsDir = path.join(manualDir, "assets");
  if (!existsSync(assetsDir)) {
    throw new Error(`Required manual directory is missing: ${assetsDir}`);
  }

  // First pass: load sources and gather anchors + search entries
  const anchorToPage = new Map();
  const builtPages = [];

  for (const page of MANUAL_PAGES) {
    const srcPath = path.resolve(manualDir, page.source);
    if (!existsSync(srcPath)) {
      throw new Error(`Required manual page source is missing: ${srcPath}`);
    }
    const raw = readFileSync(srcPath, "utf8");

    if (page.kind === "guide") {
      const { content, sections, plainText } = renderMarkdownGuide(raw, page);
      for (const id of extractAllIds(content)) {
        if (!anchorToPage.has(id)) {
          anchorToPage.set(id, page.output);
        }
      }
      builtPages.push({
        ...page,
        content,
        sections,
        keywords: page.keywords || "",
        excerpt: plainText.slice(0, 600),
      });
    } else {
      const sections = extractSectionsFromChapterHtml(raw);
      const kwMatch = raw.match(/data-keywords="([^"]*)"/i);
      const pageKeywords = [page.keywords || "", kwMatch ? decodeHtmlEntities(kwMatch[1]) : ""]
        .filter(Boolean)
        .join(" ");
      for (const id of extractAllIds(raw)) {
        if (!anchorToPage.has(id)) {
          anchorToPage.set(id, page.output);
        }
      }
      builtPages.push({
        ...page,
        content: raw,
        sections,
        keywords: pageKeywords,
        excerpt: stripTags(raw).slice(0, 600),
      });
    }
  }

  // Write clean output directory
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  for (const filename of MANUAL_STATIC_FILES) {
    copyFileSync(path.join(manualDir, filename), path.join(outDir, filename));
  }

  cpSync(assetsDir, path.join(outDir, "assets"), {
    recursive: true,
    filter: (entry) => !MANUAL_EXCLUDED_FILES.has(path.basename(entry)),
  });

  const searchIndex = [];
  const searchStatusText = "12 chapters · 3 guides";

  for (let i = 0; i < builtPages.length; i += 1) {
    const page = builtPages[i];
    const resolvedContent = rewriteCrossPageAnchors(page.content, page.output, anchorToPage);
    const navHtml = buildNavHtml(builtPages, page.id);
    const prevNextHtml = buildPrevNextHtml(builtPages, i);
    const bodyClass = page.kind === "home" ? "page-home" : `page-${page.kind}`;

    const fullHtml = template
      .replaceAll("{{TITLE}}", escapeHtml(page.title))
      .replaceAll("{{BODY_CLASS}}", escapeHtml(bodyClass))
      .replaceAll("{{PAGE_ID}}", escapeHtml(page.id))
      .replaceAll("{{SEARCH_STATUS}}", escapeHtml(searchStatusText))
      .replace("{{NAV_ITEMS}}", navHtml)
      .replace("{{CONTENT}}", resolvedContent)
      .replace("{{PREV_NEXT}}", prevNextHtml);

    writeFileSync(path.join(outDir, page.output), fullHtml, "utf8");

    searchIndex.push({
      id: page.id,
      kind: page.kind,
      num: page.num,
      title: page.title,
      href: page.output,
      keywords: page.keywords,
      text: page.excerpt,
      sections: page.sections.map((sec) => ({
        id: sec.id,
        title: sec.title,
        href: `${page.output}#${sec.id}`,
        keywords: sec.keywords,
      })),
    });
  }

  const searchIndexJs = `window.__MANUAL_SEARCH_INDEX__ = ${JSON.stringify(searchIndex)};\n`;
  writeFileSync(path.join(outDir, "search-index.js"), searchIndexJs, "utf8");

  return {
    outDir,
    pagesBuilt: builtPages.length,
    searchEntries: searchIndex.length,
  };
}

export function buildDocsSite({
  docsDir = path.join(REPO_ROOT, "docs"),
  outDir = path.join(REPO_ROOT, "docs", "dist"),
} = {}) {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const staticFiles = ["index.html", ".nojekyll"];
  for (const filename of staticFiles) {
    const src = path.join(docsDir, filename);
    if (existsSync(src)) {
      copyFileSync(src, path.join(outDir, filename));
    }
  }

  const staticDirs = ["assets", "slides"];
  for (const dirname of staticDirs) {
    const src = path.join(docsDir, dirname);
    if (existsSync(src)) {
      cpSync(src, path.join(outDir, dirname), {
        recursive: true,
        filter: (entry) => !MANUAL_EXCLUDED_FILES.has(path.basename(entry)),
      });
    }
  }

  const manualResult = buildManual({
    docsDir,
    outDir: path.join(outDir, "manual"),
  });

  return {
    outDir,
    manual: manualResult,
  };
}

function collectHtmlFiles(dir, results = []) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      collectHtmlFiles(full, results);
    } else if (entry.endsWith(".html")) {
      results.push(full);
    }
  }
  return results;
}

function isExternalUrl(value) {
  return /^(https?:|mailto:|tel:|data:|javascript:|\/\/)/i.test(value);
}

function extractAttrValues(html, attrName) {
  const values = [];
  const re = new RegExp(`\\b${attrName}="([^"]*)"`, "gi");
  let match = re.exec(html);
  while (match !== null) {
    values.push(decodeHtmlEntities(match[1]));
    match = re.exec(html);
  }
  return values;
}

function resolveLocalTarget(rootDir, fromFile, rawPath) {
  const clean = rawPath.split("?")[0];
  if (!clean) {
    return fromFile;
  }
  if (clean.startsWith("/")) {
    return path.resolve(rootDir, clean.slice(1));
  }
  return path.resolve(path.dirname(fromFile), clean);
}

function extractStatechartKeysFromManualJs(manualJsContent) {
  const match = manualJsContent.match(/var\s+STATECHART_DATA\s*=\s*\{([\s\S]*?)\n\s*\};/);
  if (!match) {
    return [];
  }
  const keys = [];
  const keyRe = /^\s{4}([a-z_]+)\s*:\s*\{/gm;
  let m = keyRe.exec(match[1]);
  while (m !== null) {
    keys.push(m[1]);
    m = keyRe.exec(match[1]);
  }
  return keys;
}

function extractSvgDataStates(overviewHtml) {
  const states = [];
  const re = /class="sc-node[^"]*"[^>]*data-state="([^"]+)"/g;
  let m = re.exec(overviewHtml);
  while (m !== null) {
    states.push(m[1]);
    m = re.exec(overviewHtml);
  }
  return states;
}

function extractAllWorkItemStatuses(stateMachinePath) {
  if (!existsSync(stateMachinePath)) {
    return null;
  }
  const src = readFileSync(stateMachinePath, "utf8");
  const match = src.match(/ALL_WORK_ITEM_STATUSES[^=]*=\s*\[([\s\S]*?)\];/);
  if (!match) {
    return null;
  }
  const statuses = [];
  const itemRe = /"([a-z_]+)"/g;
  let m = itemRe.exec(match[1]);
  while (m !== null) {
    statuses.push(m[1]);
    m = itemRe.exec(match[1]);
  }
  return statuses;
}

export function verifyDocsLinks({
  rootDir = path.join(REPO_ROOT, "docs", "dist"),
  stateMachinePath = path.join(REPO_ROOT, "src", "domain", "state-machine.ts"),
} = {}) {
  const errors = [];
  if (!existsSync(rootDir)) {
    return { ok: false, errors: [`Docs root does not exist: ${rootDir}`], htmlFilesChecked: 0 };
  }

  const htmlFiles = collectHtmlFiles(rootDir);
  const idCache = new Map();

  function getIds(filePath) {
    if (!idCache.has(filePath)) {
      const content = readFileSync(filePath, "utf8");
      const ids = extractAllIds(content);
      const nameRe = /\bname="([^"]+)"/g;
      let m = nameRe.exec(content);
      while (m !== null) {
        ids.add(decodeHtmlEntities(m[1]));
        m = nameRe.exec(content);
      }
      idCache.set(filePath, ids);
    }
    return idCache.get(filePath);
  }

  for (const file of htmlFiles) {
    const relFile = path.relative(rootDir, file);
    const html = readFileSync(file, "utf8");

    // Check href links
    for (const href of extractAttrValues(html, "href")) {
      if (!href || isExternalUrl(href)) {
        continue;
      }

      const hashIdx = href.indexOf("#");
      const pathPart = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
      const rawFragment = hashIdx >= 0 ? href.slice(hashIdx + 1) : "";
      const cleanPath = pathPart.split("?")[0];

      if (/\.md$/i.test(cleanPath)) {
        errors.push(`${relFile}: raw Markdown link forbidden in HTML -> href="${href}"`);
        continue;
      }

      let target = resolveLocalTarget(rootDir, file, pathPart);
      if (existsSync(target) && statSync(target).isDirectory()) {
        target = path.join(target, "index.html");
      }

      if (!existsSync(target)) {
        errors.push(`${relFile}: broken link -> href="${href}" (missing ${path.relative(rootDir, target)})`);
        continue;
      }

      if (rawFragment && target.endsWith(".html")) {
        let decoded = rawFragment;
        try {
          decoded = decodeURIComponent(rawFragment);
        } catch {
          // keep raw
        }
        const ids = getIds(target);
        if (!ids.has(decoded)) {
          errors.push(
            `${relFile}: missing anchor #${decoded} in ${path.relative(rootDir, target)} (from href="${href}")`
          );
        }
      }
    }

    // Check src / data-light / data-dark / srcset
    for (const attr of ["src", "data-light", "data-dark", "srcset"]) {
      for (const rawVal of extractAttrValues(html, attr)) {
        if (!rawVal) {
          continue;
        }
        const candidates =
          attr === "srcset"
            ? rawVal
                .split(",")
                .map((part) => part.trim().split(/\s+/)[0])
                .filter(Boolean)
            : [rawVal];

        for (const val of candidates) {
          if (!val || isExternalUrl(val)) {
            continue;
          }
          const target = resolveLocalTarget(rootDir, file, val);
          if (!existsSync(target)) {
            errors.push(
              `${relFile}: missing asset -> ${attr}="${val}" (expected ${path.relative(rootDir, target)})`
            );
          }
        }
      }
    }
  }

  // Statechart 1-to-1 parity check when manual is present
  const overviewPath = path.join(rootDir, "manual", "overview.html");
  const manualJsPath = path.join(rootDir, "manual", "manual.js");
  if (existsSync(overviewPath) && existsSync(manualJsPath)) {
    const svgStates = extractSvgDataStates(readFileSync(overviewPath, "utf8")).sort();
    const jsKeys = extractStatechartKeysFromManualJs(readFileSync(manualJsPath, "utf8")).sort();
    const tsStatuses = extractAllWorkItemStatuses(stateMachinePath);

    if (JSON.stringify(svgStates) !== JSON.stringify(jsKeys)) {
      errors.push(
        `Statechart parity mismatch between overview.html SVG (${svgStates.join(",")}) and manual.js STATECHART_DATA (${jsKeys.join(",")})`
      );
    }
    if (tsStatuses) {
      const sortedTs = [...tsStatuses].sort();
      if (JSON.stringify(svgStates) !== JSON.stringify(sortedTs)) {
        errors.push(
          `Statechart parity mismatch between overview.html SVG (${svgStates.join(",")}) and ALL_WORK_ITEM_STATUSES (${sortedTs.join(",")})`
        );
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    htmlFilesChecked: htmlFiles.length,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = new Set(process.argv.slice(2));
  if (args.has("--check")) {
    const docsDist = path.join(REPO_ROOT, "docs", "dist");
    const docsCheck = verifyDocsLinks({ rootDir: docsDist });
    if (!docsCheck.ok) {
      console.error(`Docs link check FAILED for ${docsDist}:`);
      for (const err of docsCheck.errors) {
        console.error(`  - ${err}`);
      }
      process.exit(1);
    }
    console.log(`Docs link check PASSED for ${docsDist} (${docsCheck.htmlFilesChecked} HTML files)`);

    const webDistManual = path.join(REPO_ROOT, "web", "dist", "manual");
    if (existsSync(webDistManual)) {
      const webDist = path.join(REPO_ROOT, "web", "dist");
      const webCheck = verifyDocsLinks({ rootDir: webDist });
      if (!webCheck.ok) {
        console.error(`Docs link check FAILED for ${webDist}:`);
        for (const err of webCheck.errors) {
          console.error(`  - ${err}`);
        }
        process.exit(1);
      }
      console.log(`Docs link check PASSED for ${webDist} (${webCheck.htmlFilesChecked} HTML files)`);
    }
  } else {
    const result = buildDocsSite();
    console.log(
      `Built docs site into ${result.outDir} (${result.manual.pagesBuilt} manual/guide pages)`
    );
  }
}
