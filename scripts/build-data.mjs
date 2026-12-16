/**
 * Builds `data/guidelines.json` from the vendored Microsoft Pragmatic Rust
 * Guidelines sources under `source/guidelines`.
 *
 * The panel needs three things per rule: the stable ID, the short "why" line,
 * and the rule text as HTML. Rendering Markdown here (instead of in the
 * browser) keeps the Client half small, makes the result testable with plain
 * Node, and guarantees the shipped HTML has no network dependency.
 *
 * Usage: node scripts/build-data.mjs
 */

import { readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const sourceRoot = join(root, 'source', 'guidelines');
const assetsDir = join(root, 'assets');
const outFile = join(root, 'data', 'guidelines.json');

const SITE = 'https://microsoft.github.io/rust-guidelines';
const REPO = 'https://github.com/microsoft/rust-guidelines';

/** Checklist order, display title and source directory of each category. */
const CATEGORIES = [
  { id: 'universal', title: 'Universal', dir: 'universal', path: 'universal', expected: 11 },
  { id: 'interop', title: 'Library / Interoperability', dir: 'libs/interop', path: 'libs/interop', expected: 7 },
  { id: 'ux', title: 'Library / UX', dir: 'libs/ux', path: 'libs/ux', expected: 14 },
  { id: 'resilience', title: 'Library / Resilience', dir: 'libs/resilience', path: 'libs/resilience', expected: 9 },
  { id: 'building', title: 'Library / Building', dir: 'libs/building', path: 'libs/building', expected: 3 },
  { id: 'macros', title: 'Macros', dir: 'macros', path: 'macros', expected: 8 },
  { id: 'apps', title: 'Applications', dir: 'apps', path: 'apps', expected: 3 },
  { id: 'ffi', title: 'FFI', dir: 'ffi', path: 'ffi', expected: 3 },
  { id: 'correctness', title: 'Correctness', dir: 'correctness', path: 'correctness', expected: 7 },
  { id: 'performance', title: 'Performance', dir: 'performance', path: 'performance', expected: 11 },
  { id: 'project', title: 'Project', dir: 'project', path: 'project', expected: 5 },
  { id: 'docs', title: 'Documentation', dir: 'docs', path: 'docs', expected: 4 },
  { id: 'ai', title: 'AI', dir: 'ai', path: 'ai', expected: 5 },
];

const RULE_HEADING = /^## (.+?) \((M-[A-Z0-9-]+)\) \{ #(M-[A-Z0-9-]+) \}\s*$/;
const INCLUDE = /^\{\{#include (M-[A-Z0-9-]+)\.md\}\}\s*$/;
const REF_DEF = /^\[([^\]]+)\]:\s*(\S+)\s*$/;
const WHY = /<why>([\s\S]*?)<\/why>/;

const problems = [];
function fail(message) {
  problems.push(message);
}

/* ------------------------------------------------------------------ */
/* Markdown rendering                                                  */
/* ------------------------------------------------------------------ */

function escapeHtml(text) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const RAW_HTML = [
  [/<tip>\s*<\/tip>/g, '<span class="rg-tag rg-tag-tip">Tip</span>'],
  [/<alert>\s*<\/alert>/g, '<span class="rg-tag rg-tag-alert">Alert</span>'],
  [/<footnotes>/g, '<div class="rg-footnotes">'],
  [/<\/footnotes>/g, '</div>'],
  [/<br\s*\/?>/g, '<br>'],
  [/<sup>/g, '<sup>'],
  [/<\/sup>/g, '</sup>'],
  [/<div[^>]*>/g, ''],
  [/<\/div>/g, ''],
];

function protectRaw(text) {
  const store = [];
  let out = text;
  for (const [pattern, html] of RAW_HTML) {
    out = out.replace(pattern, () => {
      store.push(html);
      return `\u0000${store.length - 1}\u0000`;
    });
  }
  return { text: out, store };
}

function restoreRaw(store, text) {
  return text.replace(/\u0000(\d+)\u0000/g, (_, index) => store[Number(index)] ?? '');
}

/** Resolve a link or reference target against the category page URL. */
function resolveTarget(raw, ctx) {
  // Only schemes that cannot execute are allowed through. `escapeHtml` protects the
  // attribute, not the protocol: `[x](javascript:alert(1))` produced a working
  // `href="javascript:alert(1)"` in the panel, because any `scheme:` was accepted.
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
    const scheme = raw.slice(0, raw.indexOf(':')).toLowerCase();
    if (/^(?:https?|mailto)$/.test(scheme)) return { href: raw, external: true };
    // Anything else is not a link this book needs; keep the text, drop the target.
    return { href: '', external: false, dropped: scheme };
  }
  if (/^\/\//.test(raw)) return { href: `https:${raw}`, external: true };
  let absolute;
  try {
    absolute = new URL(raw, ctx.pageUrl).href;
  } catch {
    return { href: raw, external: false };
  }
  if (absolute.startsWith(`${SITE}/guidelines/`)) {
    const hash = absolute.split('#')[1] ?? '';
    if (/^M-[A-Z0-9-]+$/.test(hash) && ctx.ruleIds.has(hash)) {
      return { href: `#rule:${hash}`, rule: hash };
    }
    return { href: absolute, external: true };
  }
  return { href: absolute, external: true };
}

function anchor({ href, external, rule }, ctx) {
  // A dropped target becomes plain text: the link's words stay, the click does not.
  if (href === '') return '<span class="rg-plain-link">';
  const attrs = [`href="${escapeHtml(href)}"`];
  if (rule) {
    attrs.push(`data-rule="${escapeHtml(rule)}"`, 'class="rg-rule-link"');
  } else if (external) {
    attrs.push('target="_blank"', 'rel="noreferrer noopener"');
  }
  return `<a ${attrs.join(' ')}>`;
}

/** The tag that closes whatever `anchor` opened. */
function closing(resolved) {
  return resolved && resolved.href === '' ? '</span>' : '</a>';
}

function renderImage(alt, file, ctx) {  if (!ctx.assets.has(file)) {
    fail(`missing image asset: ${file}`);
    return `<span class="rg-missing-image">[${escapeHtml(alt || file)}]</span>`;
  }
  return (
    `<figure class="rg-figure"><img src="${escapeHtml(`${ctx.assetPrefix}${file}`)}"` +
    ` alt="${escapeHtml(alt)}" loading="lazy">` +
    (alt && alt !== 'TEXT' ? `<figcaption>${escapeHtml(alt)}</figcaption>` : '') +
    '</figure>'
  );
}

function renderInlineText(text, ctx) {
  const { text: guarded, store } = protectRaw(text);
  return restoreRaw(store, renderEmphasis(escapeHtml(guarded)));
}

function renderEmphasis(text) {
  return text
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])\*([^*\s][^*]*?)\*(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>')
    .replace(/(^|[\s(])_([^_\s][^_]*?)_(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>');
}

const INLINE_TOKEN =
  /(`+)([\s\S]*?)\1|!\[([^\]]*)\]\(([^)\s]+)\)|\[([^\]]+)\]\(([^)\s]+)\)|\[([^\]\n]+)\]\[([^\]]*)\]|\[([^\]\n]+)\](?!\()/g;

function renderInline(text, ctx, depth = 0) {
  if (depth > 8) return escapeHtml(text);
  const token = new RegExp(INLINE_TOKEN.source, 'g');
  let out = '';
  let last = 0;
  let match;
  while ((match = token.exec(text)) !== null) {
    out += renderInlineText(text.slice(last, match.index), ctx);
    if (match[1] !== undefined) {
      out += `<code class="rg-inline-code">${escapeHtml(match[2].trim())}</code>`;
    } else if (match[3] !== undefined) {
      out += renderImage(match[3], match[4], ctx);
    } else if (match[5] !== undefined) {
      const resolved = resolveTarget(match[6], ctx);
      out += `${anchor(resolved, ctx)}${renderInline(match[5], ctx, depth + 1)}${closing(resolved)}`;
    } else if (match[7] !== undefined) {
      const target = ctx.refs[match[8] || match[7]];
      if (!target) out += escapeHtml(match[0]);
      else out += `${anchor(resolveTarget(target, ctx), ctx)}${renderInline(match[7], ctx, depth + 1)}${closing(resolveTarget(target, ctx))}`;
    } else if (match[9] !== undefined) {
      const target = ctx.refs[match[9]];
      if (!target) out += escapeHtml(match[0]);
      else out += `${anchor(resolveTarget(target, ctx), ctx)}${renderInline(match[9], ctx, depth + 1)}${closing(resolveTarget(target, ctx))}`;
    }
    last = match.index + match[0].length;
  }
  out += renderInlineText(text.slice(last), ctx);
  return out;
}

const LIST_MARKER = /^(\s*)([-*+]|\d+\.)\s+(.*)$/;
const FENCE_OPEN = /^```\s*([^`]*?)\s*$/;
const HEADING = /^(#{3,6})\s+(.+?)\s*$/;
const THEMATIC_BREAK = /^\s*(?:---+|___+|\*\*\*+)\s*$/;

function isBlockStart(line) {
  return (
    FENCE_OPEN.test(line) ||
    HEADING.test(line) ||
    /^>\s?/.test(line) ||
    LIST_MARKER.test(line) ||
    THEMATIC_BREAK.test(line)
  );
}

function renderCode(lines, lang) {
  let body = lines;
  if (lang.startsWith('rust')) {
    // mdBook hides `# `-prefixed lines in Rust examples; they are scaffolding.
    body = body.filter((line) => !/^\s*#(?:\s|$)/.test(line));
  }
  const label = lang.split(',')[0] || 'text';
  return (
    `<pre class="rg-code" data-lang="${escapeHtml(label)}">` +
    `<code>${escapeHtml(body.join('\n'))}</code></pre>`
  );
}

function renderTable(rows, ctx) {
  const cells = (row) =>
    row
      .replace(/^\s*\|/, '')
      .replace(/\|\s*$/, '')
      .split('|')
      .map((cell) => renderInline(cell.trim(), ctx));
  const head = cells(rows[0]);
  const body = rows.slice(2).map(cells);
  const headHtml = `<thead><tr>${head.map((cell) => `<th>${cell}</th>`).join('')}</tr></thead>`;
  const bodyHtml = body
    .map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join('')}</tr>`)
    .join('');
  return `<div class="rg-table-wrap"><table class="rg-table">${headHtml}<tbody>${bodyHtml}</tbody></table></div>`;
}

function renderList(lines, start, ctx) {
  const items = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    const marker = line.match(LIST_MARKER);
    if (marker) {
      items.push({ indent: marker[1].length, ordered: /\d/.test(marker[2]), text: [marker[3]] });
      i += 1;
      continue;
    }
    if (!line.trim()) {
      const next = lines[i + 1] ?? '';
      if (LIST_MARKER.test(next) || /^\s{2,}\S/.test(next)) {
        i += 1;
        continue;
      }
      break;
    }
    if (/^\s{2,}\S/.test(line) && items.length > 0) {
      items[items.length - 1].text.push(line.trim());
      i += 1;
      continue;
    }
    break;
  }

  const roots = [];
  const stack = [];
  for (const item of items) {
    while (stack.length > 0 && stack[stack.length - 1].indent >= item.indent) stack.pop();
    const node = { ...item, children: [] };
    if (stack.length > 0) stack[stack.length - 1].children.push(node);
    else roots.push(node);
    stack.push(node);
  }

  const renderItems = (nodes, ordered) => {
    const inner = nodes
      .map((node) => {
        let text = node.text.join(' ');
        let box = '';
        const checkbox = text.match(/^\[( |x|X)\]\s*(.*)$/);
        if (checkbox) {
          box = `<span class="rg-box${checkbox[1] === ' ' ? '' : ' rg-box-checked'}" aria-hidden="true">${checkbox[1] === ' ' ? '' : '✓'}</span>`;
          text = checkbox[2];
        }
        const children = node.children.length > 0 ? renderItems(node.children, node.children[0].ordered) : '';
        return `<li>${box}${renderInline(text, ctx)}${children}</li>`;
      })
      .join('');
    return ordered ? `<ol class="rg-list">${inner}</ol>` : `<ul class="rg-list">${inner}</ul>`;
  };

  return { html: renderItems(roots, roots[0] ? roots[0].ordered : false), next: i };
}

function renderQuote(lines, start, ctx) {
  const inner = [];
  let i = start;
  let continuous = false;
  while (i < lines.length) {
    const line = lines[i];
    if (/^>/.test(line)) {
      inner.push(line.replace(/^>\s?/, ''));
      continuous = true;
      i += 1;
      continue;
    }
    // CommonMark lazy continuation: a wrapped paragraph line without the `>`.
    if (continuous && line.trim() && !isBlockStart(line)) {
      inner.push(line.trim());
      i += 1;
      continue;
    }
    break;
  }
  return { html: `<blockquote class="rg-quote">${renderBlocks(inner, ctx)}</blockquote>`, next: i };
}

function renderBlocks(lines, ctx) {
  let out = '';
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }

    const fence = line.match(FENCE_OPEN);
    if (fence) {
      const body = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        body.push(lines[i]);
        i += 1;
      }
      i += 1;
      out += renderCode(body, fence[1]);
      continue;
    }

    const heading = line.match(HEADING);
    if (heading) {
      const level = Math.min(6, Math.max(4, heading[1].length + 1));
      out += `<h${level} class="rg-heading">${renderInline(heading[2], ctx)}</h${level}>`;
      i += 1;
      continue;
    }

    if (/^>\s?/.test(line)) {
      const quote = renderQuote(lines, i, ctx);
      out += quote.html;
      i = quote.next;
      continue;
    }

    if (
      /^\s*\|/.test(line) &&
      i + 1 < lines.length &&
      /^\s*\|?[\s:|-]*-[\s:|-]*\|[\s:|-]*$/.test(lines[i + 1])
    ) {
      const rows = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) {
        rows.push(lines[i]);
        i += 1;
      }
      out += renderTable(rows, ctx);
      continue;
    }

    if (LIST_MARKER.test(line)) {
      const list = renderList(lines, i, ctx);
      out += list.html;
      i = list.next;
      continue;
    }

    if (THEMATIC_BREAK.test(line)) {
      out += '<hr class="rg-rule">';
      i += 1;
      continue;
    }

    if (/^<div[^>]*>$|^<\/div>$/.test(line.trim())) {
      i += 1;
      continue;
    }

    const paragraph = [];
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) {
      paragraph.push(lines[i].trim());
      i += 1;
    }
    if (i < lines.length && lines[i].trim() === '' ) i += 1;
    const text = paragraph.join(' ');
    if (!text) continue;
    const image = text.match(/^!\[([^\]]*)\]\(([^)\s]+)\)$/);
    if (image) {
      out += renderImage(image[1], image[2], ctx);
    } else {
      out += `<p>${renderInline(text, ctx)}</p>`;
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Source parsing                                                      */
/* ------------------------------------------------------------------ */

function readText(...parts) {
  return readFileSync(join(sourceRoot, ...parts), 'utf8').replace(/\r\n/g, '\n');
}

function parseIncludes(category) {
  const text = readText(category.dir, 'README.md');
  const ids = [];
  for (const line of text.split('\n')) {
    const match = line.match(INCLUDE);
    if (match) ids.push(match[1]);
  }
  return ids;
}

function parseWhyAndBody(text) {
  const whyMatch = text.match(WHY);
  const why = whyMatch ? whyMatch[1].trim() : '';
  let body = whyMatch ? text.replace(WHY, '') : text;
  body = body
    .split('\n')
    .filter((line) => !REF_DEF.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const refs = {};
  for (const line of text.split('\n')) {
    const match = line.match(REF_DEF);
    if (match) refs[match[1]] = match[2];
  }
  return { why, body, refs };
}

function parseChecklist() {
  const text = readText('checklist', 'README.md');
  const groups = new Map();
  let current = null;
  for (const line of text.split('\n')) {
    const group = line.match(/^- \*\*(.+?)\*\*\s*$/);
    if (group) {
      current = group[1];
      groups.set(current, []);
      continue;
    }
    const entry = line.match(/^\s+- \[ \] .*\(\[(M-[A-Z0-9-]+)\]\)\s*$/);
    if (entry && current) groups.get(current).push(entry[1]);
  }
  return groups;
}

const CHECKLIST_TITLES = {
  Universal: 'universal',
  'Library / Interoperability': 'interop',
  'Library / UX': 'ux',
  'Library / Resilience': 'resilience',
  'Library / Building': 'building',
  Macros: 'macros',
  Applications: 'apps',
  FFI: 'ffi',
  Correctness: 'correctness',
  Performance: 'performance',
  Project: 'project',
  Documentation: 'docs',
  AI: 'ai',
};

/* ------------------------------------------------------------------ */
/* Plain text for the agent tool                                       */
/* ------------------------------------------------------------------ */

/** Reduce the rendered HTML to readable Markdown-style text for the tool. */
function htmlToText(html) {
  return html
    .replace(/<pre class="rg-code" data-lang="[^"]*"><code>([\s\S]*?)<\/code><\/pre>/g, (_, code) => `\n\`\`\`\n${code}\n\`\`\`\n`)
    .replace(/<h4 class="rg-heading">([\s\S]*?)<\/h4>/g, (_, text) => `\n\n### ${text}\n`)
    .replace(/<h5 class="rg-heading">([\s\S]*?)<\/h5>/g, (_, text) => `\n\n#### ${text}\n`)
    .replace(/<li>/g, '\n- ')
    .replace(/<\/li>/g, '')
    .replace(/<p>/g, '\n\n')
    .replace(/<\/p>/g, '')
    .replace(/<figure class="rg-figure"><img[^>]*alt="([^"]*)"[^>]*>(?:<figcaption>[^<]*<\/figcaption>)?<\/figure>/g, (_, alt) => `\n\n[image: ${alt}]\n`)
    .replace(/<blockquote class="rg-quote">/g, '\n\n> ')
    .replace(/<\/blockquote>/g, '\n')
    .replace(/<table[^>]*>/g, '\n')
    .replace(/<\/tr>/g, '\n')
    .replace(/<\/t[hd]>/g, ' | ')
    .replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/* ------------------------------------------------------------------ */
/* Build                                                               */
/* ------------------------------------------------------------------ */

const assetFiles = new Set(existsSync(assetsDir) ? readdirSync(assetsDir) : []);

const rules = [];
const categoryCounts = new Map();

// First pass: the included rule IDs are needed while rendering cross-rule links.
const plans = CATEGORIES.map((category) => ({ category, ids: parseIncludes(category) }));
const ruleIds = new Set(plans.flatMap((plan) => plan.ids));

for (const { category, ids } of plans) {
  if (ids.length !== category.expected) {
    fail(`${category.id}: expected ${category.expected} includes, found ${ids.length}`);
  }
  categoryCounts.set(category.id, ids.length);

  for (const id of ids) {
    const file = join(sourceRoot, category.dir, `${id}.md`);
    if (!existsSync(file)) {
      fail(`${category.id}: missing rule file ${id}.md`);
      continue;
    }
    const raw = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    const lines = raw.split('\n');
    const headingIndex = lines.findIndex((line) => RULE_HEADING.test(line));
    if (headingIndex < 0) {
      fail(`${category.id}/${id}: no rule heading`);
      continue;
    }
    const heading = lines[headingIndex].match(RULE_HEADING);
    if (heading[2] !== id) {
      fail(`${category.id}/${id}: heading names ${heading[2]}`);
      continue;
    }
    const bodyText = lines.slice(headingIndex + 1).join('\n');
    const { why, body, refs } = parseWhyAndBody(bodyText);
    if (!why) fail(`${category.id}/${id}: missing <why>`);
    if (!body) fail(`${category.id}/${id}: empty body`);

    const pageUrl = `${SITE}/guidelines/${category.path}/index.html`;
    const ctx = {
      pageUrl,
      refs,
      assets: assetFiles,
      assetPrefix: '/plugins/rust-guidelines/assets/',
      ruleId: id,
      ruleIds,
    };
    const html = renderBlocks(body.split('\n'), ctx);

    rules.push({
      id,
      title: heading[1],
      category: category.id,
      why,
      url: `${pageUrl}#${id}`,
      html,
      text: htmlToText(html),
    });
  }
}

// Cross-check the source tree against the shipped checklist.
const checklist = parseChecklist();
const checklistIds = [];
for (const [title, ids] of checklist) {
  const categoryId = CHECKLIST_TITLES[title];
  if (!categoryId) {
    fail(`checklist: unknown category title "${title}"`);
    continue;
  }
  const built = rules.filter((rule) => rule.category === categoryId).map((rule) => rule.id);
  const expected = new Set(checklist.get(title));
  const missing = built.filter((id) => !expected.has(id));
  const extra = [...expected].filter((id) => !built.includes(id));
  if (missing.length > 0 || extra.length > 0) {
    fail(`checklist mismatch for ${title}: missing [${missing.join(', ')}] extra [${extra.join(', ')}]`);
  }
  checklistIds.push(...ids);
}

if (rules.length !== 90) fail(`expected 90 rules, built ${rules.length}`);
if (new Set(rules.map((rule) => rule.id)).size !== rules.length) fail('duplicate rule IDs');
if (checklistIds.length !== 90) fail(`checklist lists ${checklistIds.length} rules`);

const sourcedIds = new Set(rules.map((rule) => rule.id));
for (const id of checklistIds) {
  if (!sourcedIds.has(id)) fail(`checklist rule ${id} missing from source`);
}

const book = readText('..', 'guidelines', 'README.md');
const version = (book.match(/^Version:\s*(\S+)\s*$/m) ?? [])[1] ?? 'unknown';

const categories = CATEGORIES.map((category) => ({
  id: category.id,
  title: category.title,
  path: category.path,
  count: categoryCounts.get(category.id) ?? 0,
}));

const data = {
  meta: {
    title: 'Pragmatic Rust Guidelines',
    subtitle:
      'A collection of pragmatic design guidelines helping application and library developers to produce idiomatic Rust that scales.',
    version,
    ruleCount: rules.length,
    source: `${SITE}/guidelines/index.html`,
    repository: REPO,
    license: 'MIT (Microsoft Corporation)',
    generatedBy: 'scripts/build-data.mjs from vendored sources in source/guidelines',
  },
  categories,
  rules,
};

if (problems.length > 0) {
  console.error('BUILD FAILED');
  for (const problem of problems) console.error(` - ${problem}`);
  process.exit(1);
}

mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, `${JSON.stringify(data, null, 2)}\n`, 'utf8');

const htmlBytes = rules.reduce((sum, rule) => sum + rule.html.length, 0);
console.log(`built ${rules.length} rules in ${categories.length} categories (${version})`);
for (const category of categories) console.log(`  ${String(category.count).padStart(2)}  ${category.title}`);
console.log(`html bytes: ${htmlBytes}, json bytes: ${JSON.stringify(data).length}`);
