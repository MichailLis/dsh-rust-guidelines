/**
 * Host half of the Rust Guidelines bundle.
 *
 * Three jobs:
 *  1. Make the Microsoft Pragmatic Rust Guidelines part of how the agent works:
 *     a system-prompt policy section plus the `rust_guidelines` lookup tool.
 *  2. Enforce them instead of advising: a gate denies a Rust write until the
 *     session consulted the guidelines, and an audit blocks a write that lands a
 *     mechanically detectable violation.
 *  3. Serve the rendered data and the book's images to the Client half, which
 *     browses the same rules in a sidebar panel.
 *
 * The bundle adds no session events and no model calls of its own: every
 * enforcement fact is derived from committed tool calls and results, so a
 * resumed session keeps its state and the log stays the only source of truth.
 */

import { readFile, readdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { defineTool } from '@deepseek-ai/dsh-tools';
import Schema from '@deepseek-ai/schemastery';

const here = dirname(fileURLToPath(import.meta.url));
const DATA_FILE = join(here, 'data', 'guidelines.json');
const ASSETS_DIR = join(here, 'assets');

/** A prefix route without a trailing slash matches `/data` and `/assets/...`. */
const ROUTE_PREFIX = '/plugins/rust-guidelines';
const HEADER = 'x-dsh-rust-guidelines';
const TOOL_NAME = 'rust_guidelines';
const SECTION_NAME = 'rust-guidelines:policy';
const MAX_GET_IDS = 10;
const MAX_RESULT_CHARS = 48000;
const MAX_GATE_IDS = 6;

const MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

let dataPromise;
let assetsPromise;

let dataCache;

/** Drop every cache the route holds. Exported so a check can start cold. */
export function clearCaches() {
  dataPromise = undefined;
  assetsPromise = undefined;
  dataCache = undefined;
}

function loadData() {
  // A rejected promise must not be cached. `??=` kept the failure forever, so one
  // transient read error left the data route answering 500 until the host restarted,
  // and a cached promise cannot be retried by a later caller.
  dataPromise ??= readFile(DATA_FILE, 'utf8').then(
    (text) => JSON.parse(text),
    (error) => {
      dataPromise = undefined;
      throw error;
    },
  );
  return dataPromise;
}

/** The prompt section needs the book version at activation time. */
function loadMetaSync() {
  try {
    return JSON.parse(readFileSync(DATA_FILE, 'utf8')).meta;
  } catch {
    // Nothing is known in this case, so the count is zero rather than a guess: a
    // wrong number in the tool description is worse than no number.
    return { version: 'unknown', ruleCount: 0 };
  }
}

/** The dataset, read once for callers that cannot await — the projection fold. */
function loadDataSync() {
  // The empty fallback is returned but not cached: caching it made one unreadable
  // moment permanent, and every later fold would have seen an empty book.
  if (dataCache !== undefined) return dataCache;
  try {
    dataCache = JSON.parse(readFileSync(DATA_FILE, 'utf8'));
  } catch {
    return { rules: [], categories: [], meta: { ruleCount: 0 } };
  }
  return dataCache;
}

function loadAssets() {
  // Same rule as `loadData`: a failed listing is retried next time rather than kept.
  assetsPromise ??= readdir(ASSETS_DIR).then(
    (names) => new Map(names.filter((name) => MIME[name.slice(name.lastIndexOf('.'))]).map((name) => [name, join(ASSETS_DIR, name)])),
    (error) => {
      assetsPromise = undefined;
      throw error;
    },
  );
  return assetsPromise;
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function isTrustedOrigin(origin) {
  if (!origin) return true;
  if (origin === 'dsh-app://app') return true;
  try {
    const url = new URL(origin);
    // `URL.hostname` keeps the brackets on an IPv6 literal — it reports `[::1]`, not
    // `::1` — so comparing against `::1` rejected every loopback origin expressed that
    // way. The brackets are part of the serialisation, not of the address.
    const host = String(url.hostname).replace(/^\[|\]$/g, '').toLowerCase();
    return (host === '127.0.0.1' || host === 'localhost' || host === '::1') && (url.protocol === 'http:' || url.protocol === 'https:');
  } catch {
    return false;
  }
}

async function handle(req, res) {
  // A malformed request must be answered, not thrown: the host turns an exception
  // here into a dropped connection, and `req.url` is attacker-controlled enough
  // that `new URL` can reject it.
  const headers = req?.headers ?? {};
  if (!isTrustedOrigin(headers.origin)) return sendJson(res, 403, { error: 'origin' });

  let pathname;
  try {
    pathname = new URL(String(req?.url ?? '/'), 'http://127.0.0.1').pathname;
  } catch {
    return sendJson(res, 400, { error: 'bad-request' });
  }
  // The host hands this function only paths under its prefix, but the handler must not
  // rely on that: `slice` by length turns `/xxxxxxxxxxxxxxxxxxxxxxx/data` into `data` and
  // serves it. A path that does not start with the prefix is not ours.
  if (!pathname.startsWith(`${ROUTE_PREFIX}/`)) {
    return sendJson(res, 404, { error: 'not-found' });
  }
  const rest = pathname.slice(ROUTE_PREFIX.length).replace(/^\/+/, '');

  if (rest === 'data') {
    // Read-only and same-origin, but the custom header keeps a cross-site
    // caller from using it without a CORS preflight.
    if (headers[HEADER] !== '1') return sendJson(res, 403, { error: 'header' });
    if (req?.method !== 'GET') return sendJson(res, 405, { error: 'method' });
    try {
      return sendJson(res, 200, await loadData());
    } catch (error) {
      return sendJson(res, 500, { error: 'data-failed', message: String(error?.message ?? error) });
    }
  }

  const asset = rest.match(/^assets\/([A-Za-z0-9._-]+)$/);
  if (asset && req?.method === 'GET') {
    // The listing itself can fail — a packaged install without the directory, a
    // permission problem — and that used to reject out of the handler, which the host
    // turns into a dropped connection. A failed listing is a 500 like any other.
    let files;
    try {
      files = await loadAssets();
    } catch (error) {
      return sendJson(res, 500, { error: 'asset-failed', message: String(error?.message ?? error) });
    }
    const file = files.get(asset[1]);
    if (file === undefined) return sendJson(res, 404, { error: 'not-found' });
    try {
      const body = await readFile(file);
      res.writeHead(200, {
        'content-type': MIME[file.slice(file.lastIndexOf('.'))],
        'content-length': body.length,
        'cache-control': 'public, max-age=3600',
      });
      res.end(body);
    } catch (error) {
      return sendJson(res, 500, { error: 'asset-failed', message: String(error?.message ?? error) });
    }
    return;
  }

  return sendJson(res, 404, { error: 'not-found' });
}

/* ------------------------------------------------------------------ */
/* Configuration                                                       */
/* ------------------------------------------------------------------ */

/**
 * The row's configuration. The Plugins page builds its Configure form from the
 * JSON Schema projection of this export, so every field carries a description.
 */
export const Config = Schema.object({
  mode: Schema.union(['gate', 'warn', 'off'])
    .default('gate')
    .description(
      'gate denies a Rust write until this session consulted the guidelines; warn only reminds; off leaves the gates silent. The audit below is independent.',
    ),
  gateKinds: Schema.array(Schema.union(['new', 'edit', 'cargo', 'build', 'test', 'ci']))
    .default(['new', 'cargo'])
    .description(
      'Change kinds the gate refuses. The default refuses a new .rs module and a Cargo.toml change; edits of existing code are audited and reminded about but not gated. Kinds: new, edit, cargo, build, test, ci.',
    ),
  audit: Schema.union(['block', 'warn', 'off'])
    .default('block')
    .description(
      'block refuses a write whose rule is listed in blockingRules; warn only appends a reminder; off disables the rule audit and leaves the parse check alone. Everything else the audit finds is advisory.',
    ),
  blockingRules: Schema.array(Schema.string())
    .default(['M-WEASEL-WORDS', 'M-LATEST-EDITION'])
    .description(
      'Rule IDs allowed to refuse a write. Everything else the audit finds is advisory, with one exception: a file that does not parse is refused whatever this list says, because it cannot be reviewed at all. Adding a rule the guideline permits in some cases, such as M-PANIC-ON-BUG, will refuse that permitted code, and the row logs a warning saying so.',
    ),
  maxFindings: Schema.natural()
    .min(1)
    .max(10)
    .default(3)
    .description('How many violations one audit report names. The rest are counted, not quoted.'),
  reminders: Schema.union(['short', 'full', 'off'])
    .default('short')
    .description(
      'After a Rust write, append a self-check reminder. short names the deciding rule IDs only; full restates them; off appends nothing.',
    ),
  citations: Schema.union(['block', 'warn', 'off'])
    .default('block')
    .description(
      'When a turn that changed Rust consulted rules but cited none of them in their final answer, ask for one more step stating the citation. warn phrases it as a reminder; off disables the check.',
    ),
  syntax: Schema.union(['check', 'off'])
    .default('check')
    .description(
      'Parse each written Rust file with the toolchain and refuse it when it does not parse. Costs about 50 ms per write and proves something no text check can; off skips it.',
    ),
  syntaxTool: Schema.string()
    .default('rustfmt')
    .description(
      'Parser used for the check, which must accept `--edition <id> --check <file>` the way rustfmt does. rustc is not a drop-in: it rejects `--check` and needs the whole crate.',
    ),
});

const KNOWN_MODES = ['gate', 'warn', 'off'];
const KNOWN_AUDITS = ['block', 'warn', 'off'];
const KNOWN_REMINDERS = ['short', 'full', 'off'];
const KNOWN_CITATIONS = ['block', 'warn', 'off'];
const TRIGGER_KINDS = ['new', 'edit', 'cargo', 'ci', 'build', 'test'];

const DEFAULTS = {
  mode: 'gate',
  gateKinds: ['new', 'cargo'],
  audit: 'block',
  blockingRules: ['M-WEASEL-WORDS', 'M-LATEST-EDITION'],
  maxFindings: 3,
  reminders: 'short',
  citations: 'block',
  syntax: 'check',
  syntaxTool: 'rustfmt',
};

const AUDIT_RULES = ['M-WEASEL-WORDS', 'M-LATEST-EDITION', 'M-PANIC-ON-BUG', 'M-PANIC-IS-STOP', 'M-LINT-OVERRIDE-EXPECT', 'M-UNSAFE', 'M-CANONICAL-DOCS'];
/** Exported so the checker can hold this list against the audit's own sources. */
export { AUDIT_RULES };

/** Accept a hand-edited YAML row: substitute unknown values and report each. */
export function normalizeConfig(input) {
  const cfg = input && typeof input === 'object' ? input : {};
  const warnings = [];
  const pick = (value, known, fallback, name) => {
    if (value === undefined) return fallback;
    if (known.includes(value)) return value;
    warnings.push(`unknown ${name} "${String(value)}"; using "${fallback}"`);
    return fallback;
  };
  const kinds = Array.isArray(cfg.gateKinds)
    ? cfg.gateKinds.filter((kind) => {
        if (TRIGGER_KINDS.includes(kind)) return true;
        warnings.push(`unknown gate kind "${String(kind)}" dropped`);
        return false;
      })
    : DEFAULTS.gateKinds;
  if (cfg.gateKinds !== undefined && !Array.isArray(cfg.gateKinds)) {
    warnings.push(`gateKinds must be a list; using ${JSON.stringify(DEFAULTS.gateKinds)}`);
  }
  if (Array.isArray(cfg.gateKinds) && kinds.length === 0) {
    // Silently restoring the default would re-arm a gate the author meant to
    // empty out; say so instead.
    warnings.push(`gateKinds is empty; using ${JSON.stringify(DEFAULTS.gateKinds)} — set mode: off to disable the gate`);
  }
  if (cfg.blockingRules !== undefined && !Array.isArray(cfg.blockingRules)) {
    warnings.push(`blockingRules must be a list; using ${JSON.stringify(DEFAULTS.blockingRules)}`);
  }
  if (Array.isArray(cfg.blockingRules)) {
    // A rule the plugin never emits would silently do nothing, and a rule the
    // guidelines permit in some cases will refuse that permitted code — both
    // are worth saying out loud.
    for (const raw of cfg.blockingRules) {
      const id = String(raw).trim();
      if (id === '') continue;
      if (id === 'M-SYNTAX') {
        // Saying "not a rule this audit emits, it can never refuse" here would be
        // wrong twice over: the audit does emit it, and it refuses regardless.
        warnings.push('blockingRules entry "M-SYNTAX" is refused unconditionally already; listing it changes nothing');
      } else if (!AUDIT_RULES.includes(id)) {
        warnings.push(`blockingRules entry "${id}" is not a rule this audit emits; it can never refuse a write`);
      } else if (!DEFAULTS.blockingRules.includes(id)) {
        warnings.push(`blockingRules entry "${id}" may refuse code the guideline permits; that is now intended`);
      }
    }
  }
  const maxFindings = Number(cfg.maxFindings);
  if (cfg.maxFindings !== undefined && !Number.isFinite(maxFindings)) {
    warnings.push(`maxFindings is not a number; using ${DEFAULTS.maxFindings}`);
  }
  if (cfg.syntaxTool !== undefined && (typeof cfg.syntaxTool !== 'string' || cfg.syntaxTool.trim() === '')) {
    warnings.push(`syntaxTool must be a non-empty string; using "${DEFAULTS.syntaxTool}"`);
  }
  return {
    mode: pick(cfg.mode, KNOWN_MODES, DEFAULTS.mode, 'mode'),
    gateKinds: kinds.length > 0 ? kinds : DEFAULTS.gateKinds,
    audit: pick(cfg.audit, KNOWN_AUDITS, DEFAULTS.audit, 'audit'),
    blockingRules: Array.isArray(cfg.blockingRules)
      ? cfg.blockingRules.map((id) => String(id).trim()).filter(Boolean)
      : DEFAULTS.blockingRules,
    maxFindings:
      Number.isFinite(maxFindings) && maxFindings >= 1 ? Math.min(10, Math.floor(maxFindings)) : DEFAULTS.maxFindings,
    reminders: pick(cfg.reminders, KNOWN_REMINDERS, DEFAULTS.reminders, 'reminders'),
    citations: pick(cfg.citations, KNOWN_CITATIONS, DEFAULTS.citations, 'citations'),
    syntax: pick(cfg.syntax, ['check', 'off'], DEFAULTS.syntax, 'syntax'),
    syntaxTool: typeof cfg.syntaxTool === 'string' && cfg.syntaxTool.trim() !== '' ? cfg.syntaxTool.trim() : DEFAULTS.syntaxTool,
    warnings,
  };
}

/* ------------------------------------------------------------------ */
/* Agent-facing surface                                                */
/* ------------------------------------------------------------------ */

const POLICY_RULES = [
  '- Errors: one canonical `Debug + Display + Error` struct per situation; convert with `From`/`?` rather than repeating `map_err` at each call site (`M-ERRORS-CANONICAL-STRUCTS`, `M-FROM-ERROR`).',
  '- Panics: panic only for programming bugs, and say what went wrong; expected failures return `Result`; `unwrap`/`expect` belong only where failure cannot happen (`M-PANIC-IS-STOP`, `M-PANIC-ON-BUG`, `M-PANIC-MESSAGE`).',
  '- Unsafe: safe Rust by default; every `unsafe` block carries plain-text reasoning about its safety, conventionally a `// SAFETY:` comment (`M-UNSAFE`, `M-UNSOUND`).',
  '- Docs: first sentence one line of about 15 words; canonical `# Examples`, `# Errors`, `# Panics`, `# Safety` sections (`M-CANONICAL-DOCS`, `M-FIRST-DOC-SENTENCE`).',
  '- Lints: never weaken the lint configuration to pass; suppress with `#[expect(lint, reason = "...")]` (`M-LINT-OVERRIDE-EXPECT`).',
  '- Tests: assert behaviour or properties, not constants restated from the code (`M-TAUTOLOGICAL-TESTS`).',
  '- API shape: concrete types over generics over `dyn`; no `Arc`/`Box` in signatures unless ownership requires it (`M-DI-HIERARCHY`, `M-AVOID-WRAPPERS`).',
  '- Naming: short concrete names; the rule names `Manager`, `Service`, and `Factory` as offenders (`M-WEASEL-WORDS`, `M-SHORT-NAMES`).',
  '- Project: the workspace `Cargo.toml` owns shared lints and dependency versions; MSRV updated conservatively (`M-CARGO-WORKSPACE`, `M-MSRV`).',
  '- Exceptions: when the task itself requires what a rule forbids, record it in the file as `// rust-guidelines: allow <ID> <reason>` and cite it in your summary. That covers a name an upstream API fixes or an edition a toolchain pins. A file that does not parse is never excused.',
];

/** The indefinite article a phrase takes, so "a edit" never reaches the model. */
function article(word) {
  return /^[aeiou]/i.test(String(word)) ? 'an' : 'a';
}

/**
 * What the row actually enforces, described to the model.
 *
 * The text is built from the live configuration: telling a model that "a Rust
 * write is refused" when only new modules are gated would be a promise the
 * plugin does not keep, and a model reasonning about its own constraints
 * deserves the true ones.
 */
function enforcementText(config) {
  const parts = [];
  if (config.mode === 'gate' && config.gateKinds.length > 0) {
    parts.push(`${article(config.gateKinds[0])} ${config.gateKinds.join(' or ')} Rust change is refused until this session has consulted the guidelines`);
  } else if (config.mode === 'warn' && config.gateKinds.length > 0) {
    parts.push(`${article(config.gateKinds[0])} ${config.gateKinds.join(' or ')} Rust change gets a reminder when this session has not consulted the guidelines`);
  }
  if (config.syntax !== 'off') {
    // The sentence has to match the environment: with the parser absent the check
    // never runs, and telling the model it is "always refused" would describe a
    // guarantee nothing can keep.
    if (parserAvailable(config.syntaxTool)) {
      parts.push('a written Rust file that the compiler cannot parse is always refused, because it cannot be reviewed at all');
    } else {
      parts.push(`the parse check is not running because \`${config.syntaxTool}\` is not installed, so a file that does not parse will not be caught`);
    }
  }
  if (config.audit === 'block' && config.blockingRules.length > 0) {
    parts.push(`a write that lands ${config.blockingRules.join(' or ')} comes back as an error naming the rule`);
  } else if (config.audit === 'block') {
    // An empty blocking list means nothing can refuse a write; promising an
    // error here would describe enforcement that cannot happen.
    parts.push('audit findings are advisory only: no rule is configured to refuse a write');
  } else if (config.audit === 'warn') {
    parts.push('a write that lands a detectable violation comes back as a reminder naming the rule');
  }
  if (config.citations !== 'off') {
    parts.push('a turn that changed Rust and cited none of the rules it consulted is asked to state the citation before it closes');
  }
  if (parts.length === 0) return 'Nothing is enforced in this profile: follow the guidelines and cite the rule IDs in your summary.';
  const text = `Enforcement: ${parts.join('; ')}.`;
  return `${text} Cite the rule IDs or explain why none apply.`;
}

/**
 * What to tell the operator when the parse tool fails in a shape nothing recognises.
 *
 * A timeout and a wrong binary are different problems with different fixes, and the
 * first line of output is empty in the timeout case, so reporting both with one
 * sentence would point the reader at the wrong thing.
 */
export function unknownParseMessage({ tool, timedOut, text, timeoutMs }) {
  if (timedOut === true) {
    return `"${tool}" did not finish within ${timeoutMs} ms, so written files are not parse-checked (a very large file or a slow machine)`;
  }
  const first = String(text ?? '').split('\n')[0].slice(0, 120);
  return `"${tool}" exited non-zero without a parse diagnostic or a formatting diff, so written files are not parse-checked (${first})`;
}

/**
 * The operator message for a parse run, or null when the run needs none.
 *
 * Null means "nothing to report": the tool succeeded, reported a formatting diff, or
 * produced a real parse diagnostic that the caller handles as a finding. Everything
 * else is a tool problem, and the timeout case is separated from the wrong-binary case
 * because the two need different advice.
 */
export function parseRunMessage(output, tool, timeoutMs) {
  if (output?.failed !== true) return null;
  if (/^error(?:\[[A-Z]?\d+\])?:/m.test(String(output.text ?? ''))) return null;
  if (/Diff in/.test(String(output.text ?? ''))) return null;
  return unknownParseMessage({ tool, timedOut: output.timedOut === true, text: output.text, timeoutMs });
}

/**
 * Whether the configured parser answers, probed once per tool name.
 *
 * Synchronous because the prompt section is built at activation and has to say the
 * truth about what is running. One `--version` costs about as much as the config
 * read that already happens there.
 */
const parserProbes = new Map();

function parserAvailable(tool) {
  const name = String(tool ?? '');
  if (name === '') return false;
  if (parserProbes.has(name)) return parserProbes.get(name);
  let present = true;
  try {
    execFileSync(name, ['--version'], { timeout: SYNTAX_TIMEOUT_MS, stdio: 'ignore', windowsHide: true });
  } catch (error) {
    // Only a missing binary means "not installed"; a tool that exists but dislikes
    // `--version` is still there and will answer the real check.
    present = error?.code !== 'ENOENT';
  }
  parserProbes.set(name, present);
  return present;
}

function policyText(config) {
  const meta = loadMetaSync();
  return [
    '## Rust guidelines',
    `This profile ships the Microsoft Pragmatic Rust Guidelines (${meta.ruleCount} rules, book version ${meta.version}) and the \`${TOOL_NAME}\` tool to read them. They apply whenever you write, change, or review Rust code, Cargo manifests, or Rust public APIs.`,
    'Before a non-trivial Rust change:',
    `1. Call \`${TOOL_NAME}\` with action \`gate\` and the paths you are about to change: it returns the rule IDs that decide that change.`,
    `2. Call \`${TOOL_NAME}\` with action \`get\` for the IDs you are unsure about, and follow their letter and their spirit.`,
    '3. When you review or summarize the change, cite the rule IDs you applied, for example "M-ERRORS-CANONICAL-STRUCTS".',
    enforcementText(config),
    'Rules that decide most work:',
    ...POLICY_RULES,
    `The tool text is authoritative: if this summary and a rule's own text differ, follow the rule text. Skip this section when the task has no Rust component.`,
  ].join('\n');
}

function categoryTitle(data, id) {
  const category = data.categories.find((entry) => entry.id === id);
  return category ? category.title : id;
}

function formatChecklist(data, categoryId) {
  // An unknown category used to be ignored, so asking for one returned the whole
  // checklist with nothing to say the filter had been dropped.
  const wanted = String(categoryId ?? '').trim().toLowerCase();
  const only = wanted ? data.categories.find((entry) => entry.id === wanted || entry.title.toLowerCase() === wanted) : undefined;
  if (wanted && !only) {
    return `Unknown category "${categoryId}". Categories: ${data.categories.map((entry) => `${entry.id} (${entry.title})`).join(', ')}.`;
  }
  const lines = [
    `# Microsoft Pragmatic Rust Guidelines — checklist (v${data.meta.version})`,
    '',
    `Source: ${data.meta.source}`,
    'Format: `- [ ] M-ID: title`. Read a rule with action `get`.',
  ];
  for (const category of data.categories) {
    if (only && category.id !== only.id) continue;
    const rules = data.rules.filter((rule) => rule.category === category.id);
    if (rules.length === 0) continue;
    lines.push('', `## ${category.title}`, '');
    for (const rule of rules) lines.push(`- [ ] ${rule.id}: ${rule.title}`);
  }
  return lines.join('\n');
}

function formatSearch(data, query) {
  const needle = query.trim().toLowerCase();
  if (needle === '') return 'Give a search query, for example "error handling" or "unsafe".';
  const words = needle.split(/\s+/).filter(Boolean);
  const scored = [];
  for (const rule of data.rules) {
    const id = rule.id.toLowerCase();
    const title = rule.title.toLowerCase();
    const why = rule.why.toLowerCase();
    const text = rule.text.toLowerCase();
    let score = 0;
    for (const word of words) {
      if (id.includes(word) || id === `m-${word}`) score += 6;
      if (title.includes(word)) score += 4;
      if (why.includes(word)) score += 2;
      if (text.includes(word)) score += 1;
    }
    if (score > 0) scored.push({ rule, score });
  }
  scored.sort((a, b) => b.score - a.score || a.rule.id.localeCompare(b.rule.id));
  if (scored.length === 0) {
    // `M-SYNTAX` is the plugin's own check, so a search for it cannot find a book
    // rule; saying so is better than pointing at `checklist`, which lacks it too.
    if (/(^|[^a-z])m-syntax($|[^a-z])/i.test(query)) {
      return `M-SYNTAX is the plugin's own parse check, not one of the ${data.rules.length} book rules: the finding names the line and the compiler's diagnostic. Fix the syntax and write the file again; \`syntax: off\` stops the check.`;
    }
    return `No rule matches "${query}". Try a broader word; action \`checklist\` lists every rule ID.`;
  }
  const top = scored.slice(0, 12);
  const lines = [
    `${scored.length} rule(s) match "${query}". Top ${top.length}:`,
    '',
    ...top.map(
      ({ rule }) => `- ${rule.id} — ${rule.title}\n  Why: ${rule.why}\n  Category: ${categoryTitle(data, rule.category)}`,
    ),
    '',
    'Read the full text of the relevant ones with action `get`.',
  ];
  return lines.join('\n');
}

/** Drop the worked examples: `brief` keeps the rule statement, not the worked example. */
function briefText(text) {
  const fence = text.indexOf('```');
  let body = (fence > 0 ? text.slice(0, fence) : text).trim();
  if (body.length > 900) body = `${body.slice(0, 900).trimEnd()}\n…`;
  return body;
}

/**
 * Cut a tool result at the cap and say so.
 *
 * With the shipped book and the ten-rule request cap this never fires — the ten
 * largest rules together are about 31 000 characters against a 48 000 cap — so the
 * mechanism is exported and tested on its own rather than left as an unexercised
 * branch that claims to protect something.
 */
export function clampResult(body, max) {
  if (body.length <= max) return body;
  return `${body.slice(0, max)}\n\n[truncated — read the rest with a narrower rule list or the official page]`;
}

function formatGet(data, ids, depth) {
  // A non-string entry is a malformed argument, not a rule named "null". Dropping it
  // into the unknown list made the tool sound certain about a name it invented.
  const raw = Array.isArray(ids) ? ids : [];
  const malformed = raw.filter((id) => typeof id !== 'string' && typeof id !== 'number');
  const wanted = [...new Set(raw.filter((id) => typeof id === 'string' || typeof id === 'number').map((id) => String(id).trim()).filter(Boolean))];
  if (wanted.length === 0 && malformed.length === 0) return 'Pass `ids`, for example ["M-UNSAFE", "M-ERRORS-CANONICAL-STRUCTS"].';
  if (wanted.length > MAX_GET_IDS) return `Ask for at most ${MAX_GET_IDS} rules per call; split the list.`;
  const brief = depth !== 'full';
  const chunks = [];
  const unknown = malformed.map((id) => `(${typeof id} argument)`);
  // `M-SYNTAX` is this plugin's own parse check, not one of the book rules, and
  // it is the ID a refusal most often names. Answering "unknown rule" would send
  // the agent to `checklist` and `search`, which do not know it either.
  const syntaxRequested = wanted.some((id) => id.toUpperCase() === 'M-SYNTAX');
  for (const id of wanted) {
    if (id.toUpperCase() === 'M-SYNTAX') continue;
    const rule = data.rules.find((entry) => entry.id.toLowerCase() === id.toLowerCase());
    if (!rule) {
      unknown.push(id);
      continue;
    }
    chunks.push(
      `## ${rule.id} — ${rule.title}`,
      `Category: ${categoryTitle(data, rule.category)} · Why: ${rule.why}`,
      `Official page: ${rule.url}`,
      '',
      brief ? briefText(rule.text) : rule.text,
    );
  }
  if (syntaxRequested) {
    chunks.unshift(
      [
        '## M-SYNTAX — the file does not parse',
        `Not one of the ${data.rules.length} book rules: this is the plugin's own check, and the finding already names the line and the compiler's diagnostic.`,
        'Fix the syntax the compiler described and write the file again. No comment, opt-out, or setting excuses a file that does not parse; `syntax: off` is the profile switch that stops the check entirely.',
      ].join('\n\n'),
    );
  }
  let body = clampResult(chunks.join('\n\n'), MAX_RESULT_CHARS);
  // Only a real rule has examples to skip; the parse note has none.
  if (brief && chunks.length > (syntaxRequested ? 1 : 0)) {
    body = `${body}\n\n[Statement only. Pass \`depth: "full"\` for the worked examples.]`;
  }
  if (unknown.length > 0) {
    body = `${body}\n\nUnknown rule ID(s): ${unknown.join(', ')}. Use action \`checklist\` or \`search\` to find the right IDs.`;
  }
  return body.trim();
}

function formatList(data, categoryId) {
  const wanted = String(categoryId ?? '').trim().toLowerCase();
  const category = wanted ? data.categories.find((entry) => entry.id === wanted || entry.title.toLowerCase() === wanted) : undefined;
  if (wanted && !category) {
    return (
      `Unknown category "${categoryId}". Categories: ${data.categories.map((entry) => `${entry.id} (${entry.title})`).join(', ')}.`
    );
  }
  const categories = category ? [category] : data.categories;
  const lines = [`# Microsoft Pragmatic Rust Guidelines — v${data.meta.version}`];
  for (const entry of categories) {
    lines.push('', `## ${entry.title}`, '');
    for (const rule of data.rules.filter((item) => item.category === entry.id)) {
      lines.push(`- ${rule.id}: ${rule.title} — ${rule.why}`);
    }
  }
  lines.push('', 'Read a rule with action `get`.');
  return lines.join('\n');
}

/** The rule IDs that decide each kind of change, in reading order. */
const GATE_RULES = {
  new: ['M-CANONICAL-DOCS', 'M-FIRST-DOC-SENTENCE', 'M-ERRORS-CANONICAL-STRUCTS', 'M-PANIC-ON-BUG', 'M-WEASEL-WORDS', 'M-TAUTOLOGICAL-TESTS'],
  edit: ['M-PANIC-ON-BUG', 'M-UNSAFE', 'M-LINT-OVERRIDE-EXPECT', 'M-ERRORS-CANONICAL-STRUCTS'],
  cargo: ['M-CARGO-WORKSPACE', 'M-LATEST-EDITION', 'M-MSRV', 'M-FEATURES-ADDITIVE'],
  build: ['M-OOBE', 'M-SYS-CRATES', 'M-FEATURES-ADDITIVE'],
  test: ['M-INTEGRATION-TESTS', 'M-TAUTOLOGICAL-TESTS', 'M-TEST-UTIL', 'M-MOCKABLE-SYSCALLS'],
  ci: ['M-STATIC-VERIFICATION', 'M-LINT-OVERRIDE-EXPECT', 'M-MSRV', 'M-CARGO-WORKSPACE'],
};
/** Exported so the checker can hold the reminder list against it. */
export { GATE_RULES };

/**
 * The change kinds and rule IDs a gate call resolves to.
 *
 * One source of truth for three places that must agree about what a consultation
 * is: the answer itself, the count that opens the gate, and the closing citation
 * check. They did not agree — a gate call recorded nothing for the citation while
 * `get ["M-NOTREAL"]` recorded a rule that does not exist.
 */
function gateSelection(data, input) {
  const kinds = new Set();
  const explicit = Array.isArray(input?.kind) ? input.kind : input?.kind ? [input.kind] : [];
  const invalid = [];
  for (const kind of explicit) {
    const name = String(kind).trim().toLowerCase();
    if (GATE_RULES[name]) kinds.add(name);
    else if (name !== '') invalid.push(String(kind));
  }
  const paths = Array.isArray(input?.paths) ? input.paths : input?.paths ? [input.paths] : [];
  for (const path of paths) {
    const name = String(path);
    const kind = kindOfPath(name);
    if (kind === null) continue;
    // A `.rs` path that does not exist yet is a new module, which is the change
    // that needs the documentation and naming rules. Relative paths cannot be
    // resolved here, so they stay an edit.
    if (kind === 'edit' && isAbsolute(name) && !existsSync(name)) kinds.add('new');
    else kinds.add(kind);
  }
  const wanted = [];
  for (const kind of TRIGGER_KINDS) {
    if (!kinds.has(kind)) continue;
    for (const id of GATE_RULES[kind]) if (!wanted.includes(id)) wanted.push(id);
  }
  const known = wanted.filter((id) => data.rules.some((rule) => rule.id === id));
  return { kinds, invalid, paths, wanted, known };
}

function formatGate(data, input) {
  const { kinds, invalid, paths, wanted } = gateSelection(data, input);
  // A mistyped kind used to be dropped on the floor, and the answer then talked
  // about paths — so `kind: "tests"` returned no rules while the call still
  // counted as a consultation, opening the gate without reading anything.
  if (invalid.length > 0) {
    return `Unknown change kind: ${invalid.join(', ')}. Use one of: ${Object.keys(GATE_RULES).join(', ')}.`;
  }
  if (kinds.size === 0) {
    // "You did not pass paths" is the wrong answer when the paths were passed and
    // simply do not touch Rust, which is a normal outcome for a mixed change.
    const named = paths
      .map((path) => (typeof path === 'string' ? path.trim() : `(${typeof path} argument)`))
      .filter((path) => path !== '');
    if (named.length > 0) {
      const shown = named.slice(0, 5).join(', ');
      const more = named.length > 5 ? ` and ${named.length - 5} more` : '';
      return `None of these paths is Rust: ${shown}${more}. Nothing to read; no rule in this book decides a change to them.`;
    }
    return 'Pass `paths` (the files you are about to change) or `kind` (one of: new, edit, cargo, build, test, ci).';
  }

  const byId = new Map(data.rules.map((rule) => [rule.id, rule]));
  const lines = [`# Rust guidelines — gate for ${[...kinds].join(', ')}`, ''];
  let shown = 0;
  for (const id of wanted) {
    const rule = byId.get(id);
    if (!rule) continue;
    if (shown >= MAX_GATE_IDS) {
      lines.push(`- ${id}: ${rule.title}`);
      shown += 1;
      continue;
    }
    lines.push(`- ${id}: ${rule.title} — ${rule.why}`);
    shown += 1;
  }
  lines.push('', 'Read the ones that decide your change with action `get` (pass `depth: "full"` for examples). Cite the rule IDs in your summary.');
  return lines.join('\n');
}

/** Agent-facing tool: read the shipped guideline set without touching the disk. */
function buildTool(config) {
  // The last sentence states what this row actually enforces. A model that
  // knows the true constraint calls `gate` once and moves on; one told that
  // every write is gated calls it defensively for edits that are never refused.
  const gateKinds = config?.mode === 'gate' ? config.gateKinds : [];
  const enforcement = gateKinds.length > 0
    ? `Calling \`gate\` before ${article(gateKinds[0])} ${gateKinds.join(' or ')} Rust change is the cheapest compliant path: that change is refused until this session has consulted the guidelines.`
    : 'Reading the rules before a non-trivial Rust change is expected even when nothing refuses the write.';
  // The count comes from the shipped data, not from prose: a new book version
  // would otherwise leave four copies of the old number behind.
  const ruleCount = loadMetaSync().ruleCount;
  const corpus = ruleCount > 0 ? `(${ruleCount} rules)` : '';
  return defineTool({
    name: TOOL_NAME,
    description:
      `Read the Microsoft Pragmatic Rust Guidelines ${corpus} shipped with this profile. `
      + 'Use it whenever a task writes, changes, or reviews Rust code. '
      + 'Actions: `gate` (paths or kind -> the rule IDs that decide that change; call this before editing Rust), '
      + '`get` (full rule text by ID), `checklist` (all rule IDs), `list` (one category), `search` (words -> rules). '
      + enforcement,
    parameters: {
      action: {
        type: 'string',
        required: true,
        description: 'gate = deciding IDs for a change; checklist = all IDs; list = one category; search = find by words; get = full rule text.',
      },
      paths: {
        type: 'array',
        items: { type: 'string' },
        description: 'For gate: the files you are about to create or change.',
      },
      kind: {
        type: 'string',
        description: 'For gate: the change kind when you know it without paths: new, edit, cargo, ci, build, or test.',
      },
      category: {
        type: 'string',
        description: 'For list: category id such as universal, interop, ux, resilience, building, macros, apps, ffi, correctness, performance, project, docs, ai.',
      },
      query: {
        type: 'string',
        description: 'For search: words matched against rule ID, title, rationale, and text.',
      },
      ids: {
        type: 'array',
        items: { type: 'string' },
        description: `For get: exact rule IDs, for example ["M-UNSAFE", "M-ERRORS-CANONICAL-STRUCTS"]. At most ${MAX_GET_IDS}.`,
      },
      depth: {
        type: 'string',
        enum: ['brief', 'full'],
        description: 'For get: brief returns the rule statement without worked examples (default); full includes them.',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    guidance: {
      section: SECTION_NAME,
      // The named slot resolves to the historical numeric placement (500).
      order: 'PLAN_POLICY',
      text: policyText(config),
      retirement: 'The Rust Guidelines policy no longer applies to this session.',
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const action = String((args && args.action) || '').trim().toLowerCase();
      let data;
      try {
        data = await loadData();
      } catch (error) {
        return `Rust Guidelines data could not be read: ${String((error && error.message) || error)}`;
      }
      if (action === 'checklist') return formatChecklist(data, args.category ? String(args.category) : '');
      if (action === 'list') return formatList(data, args.category);
      if (action === 'search') return formatSearch(data, String((args && args.query) || ''));
      if (action === 'get') return formatGet(data, args.ids, args.depth);
      if (action === 'gate') return formatGate(data, args ?? {});
      return 'Unknown action. Use one of: gate, checklist, list, search, get.';
    },
  });
}

/* ------------------------------------------------------------------ */
/* Path classification                                                 */
/* ------------------------------------------------------------------ */

const RUST_FILE = /\.rs$/i;
const CARGO_FILE = /(^|[\\/])Cargo\.toml$/i;
const CI_FILE = /(^|[\\/])\.github[\\/]workflows[\\/][^\\/]+\.ya?ml$/i;
/** `tests/` anchors at the path start too: tool arguments are usually relative. */
const TEST_FILE = /(^|[\\/])tests?[\\/][^\\/]+\.rs$/i;
const BENCH_FILE = /(^|[\\/])benches[\\/][^\\/]+\.rs$/i;
const BUILD_FILE = /(^|[\\/])build\.rs$/i;

/** Tools that change file contents; `read` and search tools are deliberately absent. */
/**
 * Tools that can land a file on disk.
 *
 * `str_replace_editor` is the fourth, and it was missing: it creates, replaces
 * and inserts, so an agent using it wrote Rust with no gate, no audit and no
 * reminder at all. `multi_edit` was listed and does not exist in this Harness.
 * Only three of the four editor commands write; `view` reads.
 */
const WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor']);
/** Exported so the checker can verify the list against the installed Harness. */
export { WRITE_TOOLS };
const STR_REPLACE_WRITES = new Set(['create', 'str_replace', 'insert']);

/** Whether this call, not just its tool, lands a file. */
function isWriteCall(name, args) {
  if (!WRITE_TOOLS.has(String(name ?? ''))) return false;
  if (name === 'str_replace_editor') return STR_REPLACE_WRITES.has(String(args?.command ?? ''));
  return true;
}

/** A `str_replace_editor` call that creates a file, which is new by definition. */
function createsFile(name, args) {
  return name === 'str_replace_editor' && String(args?.command ?? '') === 'create';
}

function isRustPath(path) {
  return RUST_FILE.test(path);
}

function isHandledPath(path) {
  return isRustPath(path) || CARGO_FILE.test(path) || CI_FILE.test(path);
}

/** The checklist a path belongs to, without knowing whether it exists yet. */
function kindOfPath(path) {
  if (CARGO_FILE.test(path)) return 'cargo';
  if (CI_FILE.test(path)) return 'ci';
  if (BUILD_FILE.test(path)) return 'build';
  if (TEST_FILE.test(path) || BENCH_FILE.test(path)) return 'test';
  if (!isRustPath(path)) return null;
  return 'edit';
}

/**
 * The operations one patch declares, with the file each of them lands on.
 *
 * Mirrors the shipped parser (`dsh-fs-patch`) rather than a guess: the markers
 * are `*** Add File: `, `*** Update File: `, `*** Delete File: ` and
 * `*** Move to: ` (no `File:` word), and a move is a line *inside* an update
 * that renames the file that update writes to. Inside an update body only
 * trailing space is stripped, so an indented line is content rather than a
 * header. A heredoc wrapper is skipped because it never matches a header.
 */
function patchOperations(args) {
  if (!args || typeof args !== 'object') return [];
  const value = args.input ?? args.patch;
  if (typeof value !== 'string' || !value.includes('***')) return [];
  const operations = [];
  let current = null;
  for (const raw of value.split('\n')) {
    const line = raw.replace(/\r$/, '');
    const header = current?.kind === 'update' ? line.replace(/\s+$/, '') : line.trim();
    if (header === '*** End Patch') {
      current = null;
      continue;
    }
    if (header.startsWith('*** Add File: ')) {
      current = { path: header.slice(14), kind: 'add', lines: [], moved: false };
      operations.push(current);
      continue;
    }
    if (header.startsWith('*** Delete File: ')) {
      current = null;
      continue;
    }
    if (header.startsWith('*** Update File: ')) {
      current = { path: header.slice(17), kind: 'update', lines: [], moved: false };
      operations.push(current);
      continue;
    }
    if (header.startsWith('*** Move to: ') && current !== null) {
      current.path = header.slice(13);
      current.moved = true;
      continue;
    }
    if (current === null) continue;
    if (line.startsWith('+') && !line.startsWith('+++')) current.lines.push(line.slice(1));
  }
  return operations;
}

/** Direct path arguments a write-like tool call carries. */
function directPaths(args) {
  const found = [];
  for (const key of ['file_path', 'path', 'target', 'file']) {
    const value = args[key];
    if (typeof value === 'string') found.push({ path: value, created: false });
  }
  return found;
}

/** Rust sources, manifests, CI workflows and build scripts touched by one call. */
function pathsFor(exec) {
  const args = exec && exec.arguments;
  if (!args || typeof args !== 'object') return [];
  const entries = [...directPaths(args)];
  // Only the patch tool declares per-file operations, including a rename target.
  // Reading a generic `text` argument as a patch would invent paths for tools
  // that merely carry prose.
  if (exec?.name === 'apply_patch') {
    for (const operation of patchOperations(args)) {
      entries.push({ path: operation.path, created: operation.kind === 'add' && !operation.moved });
    }
  }
  const unique = new Map();
  for (const entry of entries) {
    if (!isHandledPath(entry.path)) continue;
    const previous = unique.get(entry.path);
    unique.set(entry.path, { path: entry.path, created: entry.created || previous?.created === true });
  }
  return [...unique.values()];
}

/* ------------------------------------------------------------------ */
/* Session state                                                       */
/* ------------------------------------------------------------------ */

/**
 * Durable per-session guidance state, folded from committed tool events.
 *
 * Host-only (no `wire`): the Client never reads it, and it stays out of the
 * projection summary. Every field is plain JSON because the projection cache
 * checkpoints it by value.
 */
const GUIDANCE_KEY = 'rust-guidance';
const GUIDANCE_VERSION = 3;

const guidanceSchema = z.object({
  /**
   * Consultations that returned rules, not calls made: a mistyped `kind` or an
   * ID that does not exist reads nothing and is not counted.
   */
  consulted: z.number(),
});

/** An empty state: one shared frozen object, which is also the fold's no-change answer. */
const EMPTY_GUIDANCE = Object.freeze({ consulted: 0 });

/**
 * Whether a tool call could have returned rules.
 *
 * The gate exists so that writing follows reading, so a call that reads nothing
 * must not satisfy it. Every action is checked here, not just the gate: fixing
 * the gate alone left `get ["M-NOTREAL"]`, `search "zzz"` and even an unknown
 * action opening it just as well.
 */
function consultationCounts(parsed, data) {
  const action = String(parsed?.action ?? '').trim().toLowerCase();
  if (action === 'gate') return gateSelection(data, parsed).known.length > 0;
  if (action === 'get') {
    const ids = Array.isArray(parsed.ids) ? parsed.ids : [];
    return ids.some((id) => {
      const wanted = String(id).trim().toUpperCase();
      if (wanted === 'M-SYNTAX') return true;
      return data.rules.some((rule) => rule.id === wanted);
    });
  }
  if (action === 'search') {
    const query = String(parsed.query ?? '').trim().toLowerCase();
    if (query === '') return false;
    if (/(^|[^a-z])m-syntax($|[^a-z])/i.test(query)) return true;
    const words = query.split(/\s+/).filter(Boolean);
    return data.rules.some((rule) => {
      const id = rule.id.toLowerCase();
      const title = rule.title.toLowerCase();
      const why = rule.why.toLowerCase();
      const text = rule.text.toLowerCase();
      return words.some((word) => id.includes(word) || title.includes(word) || why.includes(word) || text.includes(word));
    });
  }
  // These two always answer with the list itself — unless the category they were
  // asked for does not exist, in which case they answer with an error.
  if (action !== 'checklist' && action !== 'list') return false;
  const category = String(parsed?.category ?? '').trim().toLowerCase();
  if (category === '' || category === 'all') return true;
  return data.categories.some((entry) => entry.id.toLowerCase() === category);
}

const guidanceDefinition = {
  key: GUIDANCE_KEY,
  stateSchema: guidanceSchema,
  stateVersion: GUIDANCE_VERSION,
  init() {
    return EMPTY_GUIDANCE;
  },
  apply(state, event) {
    // The projection holds exactly what a reader uses: the gate asks one question —
    // has this session consulted the rules — and that is the only field. It used to
    // accumulate the IDs a session asked for and the paths it wrote, and nothing
    // read any of them; the ID list was the last to go.
    if (event.type !== 'tool/call') return state;
    const data = event.data;
    if (data.name !== TOOL_NAME) return state;
    let parsed;
    try {
      parsed = JSON.parse(data.arguments);
    } catch {
      parsed = undefined;
    }
    // Only a call that could have returned rules counts as a consultation.
    if (!consultationCounts(parsed, loadDataSync())) return state;
    return { consulted: state.consulted + 1 };
  },
};

/* ------------------------------------------------------------------ */
/* Enforcement                                                         */
/* ------------------------------------------------------------------ */

const VIOLATION_CODE = 'RUST_GUIDELINE_VIOLATION';
const GATE_CODE = 'RUST_GUIDELINES_NOT_READ';
const MAX_DENIALS_PER_TURN = 2;
const MAX_BLOCKS_PER_TURN = 2;
/**
 * Editions newest-first. A file that parses under any of them is syntactically
 * sound: the check asks "is this Rust?", not "is this the edition I guessed?".
 * 2015 is included because a manifest that declares no edition means 2015, and
 * code such as `try!(..)` is still valid there.
 */
const SYNTAX_EDITIONS = ['2024', '2021', '2018', '2015'];
/** A parse check that takes longer than this is abandoned rather than stalling a write. */
const SYNTAX_TIMEOUT_MS = 5000;
/**
 * Files above this size are not parsed.
 *
 * Parsing is linear but a generated 240 KB file already costs ~1.4 s, which is
 * a noticeable pause on every write to it; generated code is also the least
 * useful thing to hand-check.
 */
const SYNTAX_MAX_BYTES = 64 * 1024;
/**
 * How many files of one patch are parsed.
 *
 * Each parse costs ~60 ms, so a whole-crate patch would stall the call for
 * seconds; the first files of a patch are the ones a person reads.
 */
const SYNTAX_MAX_FILES = 8;

/**
 * One mechanical check: a rule ID, a line test, and the fix to name.
 *
 * Which findings may refuse a write is decided by `blockingRules`, not by the
 * check: the default list holds the rules that are unambiguous from the text,
 * and a user who adds `M-PANIC-ON-BUG` gets refusals there too. That rule
 * *requires* a panic when a programming error is detected and names
 * `x.expect("must never happen")`, `const { foo.unwrap() }`, and `unwrap()` on a
 * poisoned lock as valid, so blocking on it by default would refuse most real
 * Rust; configuration reports that cost instead of silently ignoring the entry.
 */
const LINE_CHECKS = [
  {
    id: 'M-PANIC-ON-BUG',
    // No leading `\b`: the author's character before `.` is `)`, and two
    // non-word characters share no boundary.
    test: /\.(?:unwrap|expect)\s*\(/,
    problem: 'panics on a fallible path — or checks a contract, which the rule allows',
    fix: 'if the failure is reachable from caller input, return it with `?`; a detected programming bug may panic',
    skipInTest: true,
  },
  {
    id: 'M-PANIC-IS-STOP',
    test: /\b(?:todo|unimplemented)!\(/,
    problem: 'stops the program instead of reporting the failure',
    fix: 'return `Err` with the canonical error type until the branch can be implemented',
    skipInTest: true,
  },
  {
    id: 'M-LINT-OVERRIDE-EXPECT',
    test: /#\[allow\(/,
    problem: 'silences a lint instead of expecting it',
    fix: 'use `#[expect(lint, reason = "...")]`; generated code and macros may keep `#[allow]`',
    skipInTest: true,
  },
];

const WEASEL_WORDS = ['manager', 'service', 'factory'];
const DECLARATION = /\b(?:fn|struct|enum|trait|union)\s+([A-Za-z_][A-Za-z0-9_]*)/;
/**
 * True when a name is built from the word, so `DataManager` matches `Manager`
 * while `Management` does not.
 */
function hasNameWord(name, word) {
  const lower = name.toLowerCase();
  if (lower === word) return true;
  return name.split(/_|(?=[A-Z])/).some((part) => part.toLowerCase() === word);
}
/**
 * A public item at module level; nested ones inherit their parent's docs.
 *
 * Two exclusions keep this from accusing code that owes no documentation:
 * `pub use` re-exports an item whose docs live on the original (the rule about
 * re-exports is M-DOC-INLINE, not this one), and a `pub mod name;` declaration
 * carries its documentation inside the file it names.
 */
const PUBLIC_ITEM = /^pub\s+(?:fn|struct|enum|trait|type|const|static|union)\s+[A-Za-z_]/;
/** An inline module: the only `pub mod` form that can hold its own doc comment. */
const INLINE_MODULE = /^pub\s+mod\s+[A-Za-z_][A-Za-z0-9_]*\s*\{/;
/** An attribute line, which may sit between a doc comment and its item. */
const ATTRIBUTE = /^\s*#\[/;

/**
 * Every line with comments and string literals blanked out.
 *
 * The whole text is scanned at once because a block comment is not a line: it opens
 * on one and closes on another, and treating each line alone let `/* … .unwrap() … *\/`
 * read as code. Line comments, nested block comments and string literals are tracked
 * together; a lifetime (`'a`) is left alone because it is not a char literal. Length is
 * preserved per line so column positions still line up for the caller.
 */
function blankedLines(lines) {
  const text = lines.join('\n');
  const out = [...text];
  const blank = (at) => {
    if (out[at] !== undefined && out[at] !== '\n') out[at] = ' ';
  };
  let mode = 'code';
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];
    if (mode === 'line') {
      if (char === '\n') mode = 'code';
      else blank(index);
      continue;
    }
    if (mode === 'block') {
      if (char === '/' && next === '*') {
        depth += 1;
        blank(index);
        blank(index + 1);
        index += 1;
        continue;
      }
      if (char === '*' && next === '/') {
        depth -= 1;
        blank(index);
        blank(index + 1);
        index += 1;
        if (depth === 0) mode = 'code';
        continue;
      }
      blank(index);
      continue;
    }
    if (mode === 'string') {
      if (char === '\\') {
        blank(index);
        blank(index + 1);
        index += 1;
        continue;
      }
      if (char === '"') {
        blank(index);
        mode = 'code';
        continue;
      }
      blank(index);
      continue;
    }
    if (char === '/' && next === '/') {
      mode = 'line';
      blank(index);
      blank(index + 1);
      index += 1;
      continue;
    }
    if (char === '/' && next === '*') {
      mode = 'block';
      depth = 1;
      blank(index);
      blank(index + 1);
      index += 1;
      continue;
    }
    if (char === '"') {
      mode = 'string';
      blank(index);
      continue;
    }
    if (char === "'") {
      // A char literal closes within a few characters; a lifetime never does, and
      // treating `'a` as an opening quote blanked the rest of the line.
      const closesAt = text[index + 2] === "'" ? 2 : text[index + 3] === "'" ? 3 : -1;
      if (closesAt > 0) {
        for (let step = 0; step <= closesAt; step += 1) blank(index + step);
        index += closesAt;
      }
      continue;
    }
  }
  return out.join('').split('\n');
}

/** Line numbers a `#[cfg(test)]` module starts at, so tests keep their unwraps. */
function testRegionStart(lines) {
  for (let index = 0; index < lines.length; index++) {
    if (/#\[cfg\(test\)\]/.test(lines[index])) return index;
  }
  return lines.length;
}

/**
 * Whether a public item carries a doc comment.
 *
 * Attributes between the comment and the item are skipped, and so are blank
 * lines: crates commonly separate a doc block from its `#[derive]` and item, so
 * a blank line above the attributes does not cancel the comment.
 */
function hasDocComment(lines, index) {
  // A doc comment attaches to the next item across blank lines, ordinary comments
  // and attributes — `rustc --deny missing_docs` counts all three as documented, so
  // this has to read them the same way. Stopping at the first plain comment or
  // blank line accused documented code.
  for (let at = index - 1; at >= 0 && index - at <= 30; at -= 1) {
    const line = lines[at];
    if (line.trim() === '') continue;
    if (ATTRIBUTE.test(line)) continue;
    if (/^\s*\/\/[\/!]/.test(line)) return true;
    if (/^\s*\/\//.test(line)) continue;
    // A block comment documents the item when it ends here and opens with `/**`,
    // which is the same thing as `///` spelled differently. A plain one is skipped
    // over — it does not detach the doc comment above it, and `rustc` agrees.
    if (/\*\/\s*$/.test(line)) {
      let opener = null;
      let up = at;
      for (; up >= 0 && at - up <= 40; up -= 1) {
        if (/\/\*/.test(lines[up])) {
          opener = lines[up];
          break;
        }
      }
      if (opener !== null && /\/\*\*(?!\*)/.test(opener)) return true;
      at = up;
      continue;
    }
    return false;
  }
  return false;
}

/** Mechanically detectable violations in one Rust text. */
function auditRust(text, options = {}) {
  // A byte-order mark is common in files an editor on Windows saved, and it sits
  // at the start of the first line, where it defeats every pattern anchored with
  // `^`. Without this, an undocumented `pub fn` on line 1 is invisible and the
  // rest of the file is audited normally — the worst kind of miss, because it
  // looks like the file was checked.
  const lines = text.replace(/^\uFEFF/, '').split('\n');
  const blanked = blankedLines(lines);
  const testStart = testRegionStart(lines);
  const findings = [];
  // A build script panics on purpose: M-OOBE wants a loud build failure, so the
  // panic rules do not apply there.
  const buildScript = options.buildScript === true;
  // `edit` and `apply_patch` hand over a fragment, and a fragment has no file
  // context: the doc comment or the `// SAFETY:` line it belongs to may sit
  // above the replaced region. Rules that read the surroundings are therefore
  // skipped there rather than accused.
  const fragment = options.fragment === true;
  let macroDepth = 0;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (line.trim().startsWith('//')) continue;
    const code = blanked[index];
    // `macro_rules!` bodies legitimately use `#[allow]`; the rule allows it.
    if (/^\s*macro_rules!\s*\w+\s*\{/.test(code)) macroDepth += 1;
    if (macroDepth > 0 && /^\}\s*$/.test(code)) macroDepth -= 1;
    const inTest = index >= testStart;
    for (const check of LINE_CHECKS) {
      if (inTest && check.skipInTest) continue;
      if (buildScript && check.id !== 'M-LINT-OVERRIDE-EXPECT') continue;
      if (check.id === 'M-LINT-OVERRIDE-EXPECT' && macroDepth > 0) continue;
      if (!check.test.test(code)) continue;
      findings.push({
        ruleId: check.id,
        line: index + 1,
        text: line.trim(),
        problem: check.problem,
        fix: check.fix,
      });
    }
    const declaration = code.match(DECLARATION);
    if (declaration) {
      const weasel = WEASEL_WORDS.find((word) => hasNameWord(declaration[1], word));
      if (weasel) {
        findings.push({
          ruleId: 'M-WEASEL-WORDS',
          line: index + 1,
          text: line.trim(),
          problem: `name contains the weasel word "${weasel}"`,
          fix: 'give the item a short concrete name that says what it is for',
        });
      }
    }
    if ((PUBLIC_ITEM.test(code) || INLINE_MODULE.test(code)) && !inTest && !fragment && !hasDocComment(lines, index)) {
      findings.push({
        ruleId: 'M-CANONICAL-DOCS',
        line: index + 1,
        text: line.trim(),
        problem: 'the public item has no documentation',
        fix: 'add a `///` summary line, then `# Errors`/`# Panics`/`# Safety` where they apply',
      });
    }
    // An `unsafe` block carries a SAFETY invariant; `unsafe fn` and
    // `type F = unsafe fn(..)` declare a contract, which belongs in the item's
    // `# Safety` doc section instead, so they are not this check's business.
    // A fragment is skipped because the `// SAFETY:` line it belongs to may sit
    // just above the replaced region, outside the text being examined.
    if (!fragment && /\bunsafe\s*\{/.test(code)) {
      // The invariant is documented in a comment block directly above the block, and
      // such a block may be several lines long. Looking only two lines up flagged
      // the most idiomatic spelling of a correct safety comment.
      const above = lines.slice(Math.max(0, index - 10), index);
      const block = [];
      for (let cursor = above.length - 1; cursor >= 0; cursor -= 1) {
        const text = above[cursor].trim();
        if (text === '' || text.startsWith('//')) {
          block.unshift(above[cursor]);
          continue;
        }
        break;
      }
      if (!/\/\/\s*SAFETY:/.test(block.join('\n'))) {
        findings.push({
          ruleId: 'M-UNSAFE',
          line: index + 1,
          text: line.trim(),
          problem: 'the unsafe block states no safety invariant',
          fix: 'state the invariant the caller must uphold in a `// SAFETY:` comment immediately above it',
        });
      }
    }
  }
  return findings;
}

/** Edition and MSRV facts a manifest states about itself. */
/**
 * Edition facts a manifest states about itself.
 *
 * M-LATEST-EDITION is scoped by its own text to *new* crates, so an existing
 * manifest that keeps an older edition is reported but not refused: the author
 * did not introduce that value, and refusing it would make every legacy crate
 * untouchable — adding one dependency would be refused for a line nobody wrote.
 */
function auditCargo(text, isNew) {
  const findings = [];
  // Same reason as in `auditRust`: a leading mark must not change what the first
  // line means.
  const body = text.replace(/^\uFEFF/, '');
  // `edition.workspace = true` inherits a valid edition; only a literal counts.
  // A fragment that does not mention the edition simply yields no finding,
  // which is right whether it is a whole file or a replaced region.
  const edition = body.match(/^\s*edition\s*=\s*"([^"]+)"/m);
  // The rule asks for "the latest stable edition (at least 2024 at the time of
  // writing)". Refusing anything but the literal 2024 would reject edition 2027 the
  // day it ships — a false accusation aimed at the choice the rule prefers. Only a
  // manifest below what the book names is a finding.
  const year = edition ? Number(edition[1]) : NaN;
  if (edition && !(Number.isFinite(year) && year >= 2024)) {
    // The line is wherever `edition` actually sits, not the first line: pointing a
    // reader at `Cargo.toml:1` for a key on line 4 is a confident wrong answer. The
    // match may begin on an earlier line because `\s*` can swallow newlines, so the
    // keyword's own offset inside the match is what counts.
    const at = edition.index + edition[0].lastIndexOf('edition');
    const line = body.slice(0, at).split('\n').length;
    findings.push({
      ruleId: 'M-LATEST-EDITION',
      line,
      text: `edition = "${edition[1]}"`,
      problem: isNew
        ? 'a new crate targets the latest edition'
        : 'this existing crate keeps an older edition, which may well be deliberate',
      fix: isNew
        ? 'set `edition` to the latest stable edition, at least `2024`'
        : 'leave it, or bump it if the crate can absorb the migration',
      blockable: isNew,
    });
  }
  return findings;
}

/** The text a write-like call lands, per tool shape. */
function landedText(name, args) {
  if (!args || typeof args !== 'object') return '';
  if (name === 'write' && typeof args.content === 'string') return args.content;
  if (name === 'edit') {
    return [args.new_string, args.newString, args.content].filter((value) => typeof value === 'string').join('\n');
  }
  if (name === 'multi_edit' && Array.isArray(args.edits)) {
    return args.edits
      .map((entry) => [entry?.new_string, entry?.newString].filter((value) => typeof value === 'string').join('\n'))
      .join('\n');
  }
  // `str_replace_editor` lands `file_text` on create and `new_str` on the two
  // editing commands; `view` lands nothing and never reaches here.
  if (name === 'str_replace_editor') {
    return String(args.file_text ?? args.new_str ?? '');
  }
  // A patch is handled per file in `auditCall`, never as one blob here.
  return '';
}

/**
 * Rules a file explicitly opts out of.
 *
 * A live run made the need concrete: a task that says "name this type
 * `DataManager`" or "keep `edition = "2021"`" was refused for obeying its own
 * instructions, leaving the agent to choose between the user and the plugin.
 * An inline comment settles it, in the same spirit as `#[expect(.., reason)]`:
 *
 *     // rust-guidelines: allow M-WEASEL-WORDS the upstream API fixes this name
 *
 * The opt-out is per rule and per file, travels with the code, and is visible in
 * review. A parse failure (`M-SYNTAX`) is never covered: a file that does not
 * parse cannot be excused by a comment inside it.
 */
const PRAGMA = /rust-guidelines:\s*allow\s+((?:M-[A-Z0-9-]+[\s,]*)+)/gi;

function waivedRules(text) {
  const waived = new Set();
  for (const match of text.matchAll(PRAGMA)) {
    for (const id of match[1].split(/[\s,]+/)) {
      const rule = id.trim().toUpperCase();
      if (rule.startsWith('M-')) waived.add(rule);
    }
  }
  return waived;
}

/** Audit one path/text pair and push whatever it yields. */
function collectFindings(findings, path, text, fragment, created, waived) {
  if (text.trim() === '') return;
  const first = findings.length;
  // A pragma waives a judgement call, never a fact: a file that does not parse is
  // still refused, so `M-SYNTAX` is dropped from the waiver set rather than the
  // waiver being applied to the whole audit.
  //
  // The waiver is per file. A patch can carry several, and an opt-out written for
  // one of them must not excuse a name introduced in another.
  const skip = new Set([...(waived?.get(path) ?? []), ...waivedRules(text)]);
  skip.delete('M-SYNTAX');
  const keep = (item) => !skip.has(item.ruleId);
  if (CARGO_FILE.test(path)) findings.push(...auditCargo(text, created === true).filter(keep).map((item) => ({ ...item, path })));
  else if (isRustPath(path) && !TEST_FILE.test(path) && !BENCH_FILE.test(path)) {
    findings.push(
      ...auditRust(text, { buildScript: BUILD_FILE.test(path), fragment })
        .filter(keep)
        .map((item) => ({ ...item, path })),
    );
  }
  // For an `edit` the audit saw only the replaced region, so its line offsets count
  // from the start of that region, not from the start of the file: reporting
  // `src/a.rs:1` for a struct that sits on line 33 sends the reader to the wrong
  // place. The path is still true, so the coordinate is dropped rather than guessed.
  if (fragment) {
    for (let index = first; index < findings.length; index += 1) findings[index] = { ...findings[index], line: null };
  }
}

/**
 * Audit one call; returns the findings it should report.
 *
 * `waived` maps each path to the rules it opts out of. It has to come from disk
 * as well as from the call, because an `edit` carries only the region it
 * replaced — a pragma at the top of the file would otherwise be invisible and the
 * opt-out would work for `write` and silently fail for `edit`.
 */
function auditCall(exec, config, created = new Set(), waived = new Map()) {
  const entries = pathsFor(exec);
  if (entries.length === 0) return [];
  const name = String(exec.name);
  const findings = [];

  // A patch carries one region per file, so each is audited against its own path.
  if (name === 'apply_patch') {
    for (const operation of patchOperations(exec.arguments)) {
      collectFindings(findings, operation.path, operation.lines.join('\n'), operation.kind !== 'add', operation.kind === 'add', waived);
    }
    return findings;
  }

  // Only `write` hands over a whole file; the others hand over the region they
  // replaced, which carries no context for the rules that read their
  // surroundings.
  const text = landedText(name, exec.arguments);
  for (const entry of entries) {
    collectFindings(findings, entry.path, text, name !== 'write', entry.created || created.has(entry.path), waived);
  }
  return findings;
}

/**
 * A finding refuses the write when its rule is allowed to, plus a parse failure.
 *
 * `blockable: false` marks a finding the author did not introduce — an edition
 * inherited by an existing manifest — which is reported but never refused.
 */
function blockingFindings(findings, config) {
  const allowed = config.blockingRules ?? [];
  return findings.filter(
    // A parse failure is not a style opinion: no list can make it acceptable.
    (item) => item.ruleId === 'M-SYNTAX' || (item.blockable !== false && allowed.includes(item.ruleId)),
  );
}

/**
 * The report for a set of findings.
 *
 * `stance` is what the layer actually did, because the message has to match it:
 * `refused` when the write was refused, `blocking` when a blocking finding had to
 * be let through — the per-turn fuse is spent, or the audit only warns — and
 * `advisory` for everything else. Calling a permitted write "refused" tells the
 * agent to fix something the system accepted.
 */
/**
 * The lines describing one finding.
 *
 * Shared by the refusal body and the note that follows it, so the two cannot drift
 * apart in shape.
 */
function findingLines(finding) {
  // `line` is null when the audit saw a fragment: the offset would be relative to
  // the replaced text, not to the file.
  return [
    `- ${finding.path}${finding.line == null ? '' : `:${finding.line}`} — ${finding.ruleId}`,
    `  Code: ${finding.text.length > 160 ? `${finding.text.slice(0, 160)}…` : finding.text}`,
    `  Problem: ${finding.problem}`,
    `  Fix: ${finding.fix}`,
  ];
}

/**
 * The findings a refusal does not list, so the agent can fix them in one pass.
 *
 * A refusal used to name only the rules that refused. Everything else the audit saw
 * in the same write stayed hidden until the retry, which cost a second round trip
 * for work already done.
 */
function extraFindings(findings, shown) {
  if (findings.length === 0) return '';
  const listed = findings.slice(0, shown);
  const more = findings.length - listed.length;
  return [
    '',
    '',
    'Also found in this write; none of these refuses it:',
    '',
    ...listed.flatMap((finding, index) => (index === 0 ? findingLines(finding) : ['', ...findingLines(finding)])),
    ...(more > 0 ? ['', `${more} more violation(s) were not listed.`] : []),
  ].join('\n');
}

/** One message describing findings and what to do about them. */
function findingFeedback(findings, total, stance) {
  const lines = [
    stance === 'refused'
      ? 'Rust guidelines audit refused this change. The edit landed on disk; fix it before reporting the task done.'
      : stance === 'blocking'
        ? 'Rust guidelines audit found a blocking violation but this turn has already used its refusals, so the change went through. The edit landed on disk; fix it before reporting the task done.'
        : 'Rust guidelines audit found something to check. The edit landed on disk; confirm or fix it before reporting the task done.',
  ];
  for (const finding of findings) {
    lines.push('', ...findingLines(finding));
  }
  if (total > findings.length) lines.push('', `${total - findings.length} more violation(s) were not listed.`);
  // The caveat about panics belongs to a panic finding. Saying it after a missing
  // doc comment asks the agent to justify something nobody questioned, and it is a
  // leftover from when this audit had one check.
  const panic = findings.some((finding) => finding.ruleId === 'M-PANIC-ON-BUG' || finding.ruleId === 'M-PANIC-IS-STOP');
  const blockingLike = stance === 'refused' || stance === 'blocking';
  // Offering the waiver for a parse failure contradicts the sentence that follows
  // it: no pragma excuses a file that does not parse. A live run met exactly that
  // pairing and could only call the advice useless.
  const excusable = findings.some((finding) => finding.ruleId !== 'M-SYNTAX');
  lines.push(
    '',
    blockingLike
      ? excusable
        ? `Read the deciding rules with \`${TOOL_NAME}\` action \`get\`, then write the file again. Cite the rule IDs in your summary. If the change is required by the task as written — a name an upstream API fixes, an edition a toolchain pins — write the file with \`// rust-guidelines: allow <ID> <reason>\` and say so in your summary; a parse failure is never excused.`
        : `Fix the syntax the compiler described and write the file again. No comment or opt-out excuses a file that does not parse.`
      : panic
        ? `Read the deciding rules with \`${TOOL_NAME}\` action \`get\`. A detected bug may panic by design (\`M-PANIC-ON-BUG\`), so say which is the case.`
        : `Read the deciding rules with \`${TOOL_NAME}\` action \`get\` and say how the change handles them, or why none apply.`,
  );
  return lines.join('\n');
}

/* ------------------------------------------------------------------ */
/* Reminders                                                           */
/* ------------------------------------------------------------------ */

const REMINDERS_SHORT = {
  new: 'Rust module created. Check `M-CANONICAL-DOCS`, `M-FIRST-DOC-SENTENCE`, `M-ERRORS-CANONICAL-STRUCTS`, `M-PANIC-ON-BUG`, `M-WEASEL-WORDS`, `M-TAUTOLOGICAL-TESTS`; cite the IDs you applied.',
  edit: 'Rust change. Check `M-PANIC-ON-BUG`, `M-UNSAFE`, `M-LINT-OVERRIDE-EXPECT`, `M-ERRORS-CANONICAL-STRUCTS`; cite the IDs you applied.',
  cargo: 'Cargo manifest changed. Check `M-CARGO-WORKSPACE`, `M-LATEST-EDITION`, `M-MSRV`, `M-FEATURES-ADDITIVE`; cite the IDs you applied.',
  build: 'Build script changed. Check `M-OOBE`, `M-SYS-CRATES`, `M-FEATURES-ADDITIVE`; cite the IDs you applied.',
  test: 'Test changed. Check `M-INTEGRATION-TESTS`, `M-TAUTOLOGICAL-TESTS`, `M-TEST-UTIL`, `M-MOCKABLE-SYSCALLS`; cite the IDs you applied.',
  ci: 'CI workflow changed. Check `M-STATIC-VERIFICATION`, `M-LINT-OVERRIDE-EXPECT`, `M-MSRV`, `M-CARGO-WORKSPACE`; cite the IDs you applied.',
};
/** Exported so the checker can hold it against the gate's list. */
export { REMINDERS_SHORT };

const REMINDERS_FULL = {  new: [
    'New Rust module created. Apply the Microsoft Pragmatic Rust Guidelines while filling it in.',
    '- modules: balanced size and scope; each item is visible through one path (`M-BALANCED-MODULES`, `M-SINGLE-ITEM-PATH`).',
    '- docs: module documentation plus canonical doc sections on public items, first sentence one line (`M-MODULE-DOCS`, `M-CANONICAL-DOCS`, `M-FIRST-DOC-SENTENCE`).',
    '- new public API: canonical error type, `Debug`/`Display`, builders for complex construction (`M-ERRORS-CANONICAL-STRUCTS`, `M-PUBLIC-DEBUG`, `M-INIT-BUILDER`).',
    '- tests: assert behaviour or properties; integration tests live under `tests/` (`M-TAUTOLOGICAL-TESTS`, `M-INTEGRATION-TESTS`).',
    '- names: short concrete names, no weasel words such as `Manager`, `Service`, `Factory` (`M-WEASEL-WORDS`, `M-SHORT-NAMES`).',
    'Read any unsure rule with `rust_guidelines` action `get`, and cite the applied rule IDs in your summary.',
  ].join('\n'),
  edit: [
    'Rust change detected. Self-check the rules that decide most reviews:',
    '- errors: canonical `Debug + Display + Error` type, convert with `From` and `?` (`M-ERRORS-CANONICAL-STRUCTS`, `M-FROM-ERROR`).',
    '- panics: only for programming bugs; no `unwrap`/`expect`/`todo!` on fallible paths (`M-PANIC-IS-STOP`, `M-PANIC-ON-BUG`).',
    '- unsafe: every `unsafe` block states its `// SAFETY:` rationale (`M-UNSAFE`, `M-UNSOUND`).',
    '- lints: suppress with `#[expect(lint, reason = "...")]`, never `#[allow]` (`M-LINT-OVERRIDE-EXPECT`).',
    'Read any unsure rule with `rust_guidelines` action `get`, and cite the applied rule IDs in your summary.',
  ].join('\n'),
  cargo: [
    'Cargo manifest changed. Apply the Microsoft Pragmatic Rust Guidelines to the manifest.',
    '- workspace `Cargo.toml` owns shared lints and dependency versions (`M-CARGO-WORKSPACE`, `M-CRATES-IN-WORKSPACE`).',
    '- new crates target the latest edition; MSRV is updated conservatively (`M-LATEST-EDITION`, `M-MSRV`).',
    '- features stay additive, and `-sys` crates build without extra dependencies (`M-FEATURES-ADDITIVE`, `M-SYS-CRATES`).',
    'Read any unsure rule with `rust_guidelines` action `get`, and cite the applied rule IDs in your summary.',
  ].join('\n'),
  build: [
    'Build script changed. Apply the Microsoft Pragmatic Rust Guidelines to the build path.',
    '- libraries work out of the box: the default build must not need extra tools or environment variables (`M-OOBE`).',
    '- native `-sys` crates compile without additional dependencies (`M-SYS-CRATES`).',
    '- features stay additive (`M-FEATURES-ADDITIVE`).',
    'Read any unsure rule with `rust_guidelines` action `get`, and cite the applied rule IDs in your summary.',
  ].join('\n'),
  test: [
    'Integration test changed. Apply the Microsoft Pragmatic Rust Guidelines to the tests.',
    '- integration tests live under `tests/` and exercise the public behaviour of the crate (`M-INTEGRATION-TESTS`).',
    '- assert behaviour or properties, not constants restated from the code (`M-TAUTOLOGICAL-TESTS`).',
    '- test utilities stay feature gated (`M-TEST-UTIL`), and I/O stays mockable (`M-MOCKABLE-SYSCALLS`).',
    'Read any unsure rule with `rust_guidelines` action `get`, and cite the applied rule IDs in your summary.',
  ].join('\n'),
  ci: [
    'CI workflow changed. Apply the Microsoft Pragmatic Rust Guidelines to the pipeline.',
    '- static verification is a gate: compiler lints, clippy, rustfmt, cargo-audit, and miri for unsafe code (`M-STATIC-VERIFICATION`).',
    '- never weaken the lint configuration to pass a build (`M-LINT-OVERRIDE-EXPECT`).',
    '- the MSRV job stays equal to `rust-version`; shared settings come from the workspace `Cargo.toml` (`M-MSRV`, `M-CARGO-WORKSPACE`).',
    'Read any unsure rule with `rust_guidelines` action `get`, and cite the applied rule IDs in your summary.',
  ].join('\n'),
};

/** Every message entering the inbox needs its own stable identity on DSH 0.3. */
function freshMessageId() {
  return `rust-guidelines:${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`}`;
}

/** A producer-declared notice: Chat shows it as rust-guidelines, not as user input. */
function noticeSource(summary) {
  return { kind: 'rust-guidelines', form: 'notice', summary };
}

function userMessage(text, summary = 'Rust guidelines notice') {
  return { id: freshMessageId(), role: 'user', content: [{ type: 'text', text }], source: noticeSource(summary) };
}

/**
 * An identified message the inbox accepts.
 *
 * The inbox rejects a second message with the same `id`, so a follow-up must
 * carry a fresh identity; the driver assigns one to model messages, but this
 * plugin builds its own.
 */
function injectedMessage(text) {
  return userMessage(text, 'Rust guidelines: citation reminder');
}

/** Visible text of one assistant message: text blocks only, in order. */
function assistantText(message) {
  if (!message || message.role !== 'assistant' || !Array.isArray(message.content)) return '';
  return message.content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/** Track a bounded map without letting a long-lived process grow it forever. */
function remember(map, key, value) {
  map.delete(key);
  map.set(key, value);
  if (map.size > 200) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

/** Exported so the checker can hold the bound itself, not just its callers. */
export { remember };

function createEnforcement(ctx, config, state) {
  const warn = (error) =>
    ctx.logger?.warn?.(`rust-guidelines: enforcement skipped: ${error instanceof Error ? error.message : String(error)}`);

  /** Report a configuration problem once instead of on every write. */
  const complaints = new Set();
  const complainOnce = (message) => {
    if (complaints.has(message)) return;
    complaints.add(message);
    ctx.logger?.warn?.(`rust-guidelines: ${message}`);
  };

  const remindedThisTurn = new Set();
  const denialsThisTurn = new Map();
  const blocksThisTurn = new Map();
  const createdPathsByCall = new Map();
  /**
   * Warn-mode gate notices waiting for the call's post-execute decision.
   *
   * On DSH 0.3 a pre-execute `allow` carries no context: only an accept or
   * block decision from post-execute can attach `additionalContexts`. The
   * notice therefore travels from pre to post under the call's identity.
   */
  const gateNoticesByCall = new Map();
  /** Agents already reminded this turn that a gated change skipped the gate. */
  const warnedGateThisTurn = new Set();
  /** Rule IDs each agent's current turn consulted through this plugin's tool. */
  const consultedThisTurn = new Map();
  /** Rust paths each agent's current turn wrote. */
  const wroteThisTurn = new Map();
  /**
   * The turn in which each agent was already nudged for a citation.
   *
   * Keyed by agent and remembering only the last turn: at most one nudge per
   * turn, because the nudge runs one more step inside that same turn and a
   * repeat would loop. One entry per agent keeps it bounded.
   */
  const citationNudged = new Map();

  /** Guidance state for the call's session, or `undefined` when unavailable. */
  async function guidanceFor(agent) {
    if (!agent || agent.id === undefined) return undefined;
    if (state.ready === undefined) return undefined;
    let handle;
    try {
      handle = await state.ready;
    } catch {
      return undefined;
    }
    if (!handle) return undefined;
    const session = sessionOf(agent);
    if (!session) return undefined;
    try {
      return handle.stateOf(session);
    } catch (error) {
      warn(error);
      return undefined;
    }
  }

  function turnKey(agent, suffix) {
    const id = agent?.id === undefined ? '' : String(agent.id);
    return `${id}:${suffix}`;
  }

  /**
   * The edition a written file belongs to.
   *
   * Parsing under a newer edition than the crate uses reports valid code as
   * broken: `try!` is deprecated and `gen` is a reserved keyword in 2024. Walk
   * up to the nearest manifest and honour it, following `edition.workspace`.
   */
  async function editionFor(path) {
    let dir = isAbsolute(path) ? dirname(path) : undefined;
    for (let depth = 0; dir !== undefined && depth < 5; depth += 1) {
      const manifest = join(dir, 'Cargo.toml');
      if (existsSync(manifest)) {
        try {
          const text = await readFile(manifest, 'utf8');
          if (/^\s*edition\.workspace\s*=\s*true/m.test(text)) return undefined;
          const literal = text.match(/^\s*edition\s*=\s*"(\d{4})"/m);
          if (literal) return literal[1];
          return undefined;
        } catch {
          return undefined;
        }
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return undefined;
  }

  /**
   * The Session an agent belongs to, or `undefined`.
   *
   * The live Agent carries its Session directly; services are only a fallback,
   * because a plugin context does not necessarily expose every service as a
   * property.
   */
  function sessionOf(agent) {
    if (!agent) return undefined;
    if (agent.session !== undefined) return agent.session;
    const sessions = ctx.get?.('sessions') ?? ctx.sessions;
    return sessions?.get?.(agent.id);
  }

  /**
   * The root a relative write is resolved against.
   *
   * Every shipped consumer reaches the service one of these ways; trying them in
   * order keeps this working whether or not the row injected it.
   */
  function rootOf(agent) {
    const session = sessionOf(agent);
    if (session === undefined) return undefined;
    try {
      const service = ctx.get?.('workingDirectory') ?? ctx.workingDirectory;
      const directory = service?.get?.(session);
      if (typeof directory === 'string' && directory !== '') return directory;
    } catch {
      /* fall through to the manifest-recorded directory */
    }
    const recorded = session.header?.cwd;
    return typeof recorded === 'string' && recorded !== '' ? recorded : undefined;
  }

  /**
   * The absolute path of a written file, resolved against the session root.
   *
   * `edit` and `apply_patch` carry a fragment, not a whole file, so the text
   * they land cannot be parsed on its own; the file on disk is the only thing
   * worth checking.
   */
  function absolutePath(entry, agent) {
    if (isAbsolute(entry.path)) return entry.path;
    const root = rootOf(agent);
    if (typeof root !== 'string') return undefined;
    return join(root, entry.path);
  }

  /**
   * The compiler check: a Rust file that does not parse is refused.
   *
   * `rustfmt --check` parses one file without needing the crate's dependencies,
   * which `rustc` on a lone file would; it costs about 55 ms and proves
   * something no text heuristic can.
   *
   * The edition matters because editions change the grammar: `gen` is a keyword
   * only in 2024 and `let` chains only parse in 2024. Rather than trust a guess,
   * a file counts as sound when it parses under any supported edition. When the
   * toolchain is absent the check is skipped, never guessed.
   */
  async function syntaxCheck(text, path) {
    if (config.syntax === 'off') return [];
    let dir;
    try {
      dir = await mkdtemp(join(tmpdir(), 'rust-guidelines-'));
      const file = join(dir, 'probe.rs');
      await writeFile(file, text, 'utf8');
      const preferred = await editionFor(path);
      const editions = preferred === undefined ? SYNTAX_EDITIONS : [preferred, ...SYNTAX_EDITIONS.filter((id) => id !== preferred)];

      let last = '';
      for (const edition of editions) {
        const output = await new Promise((resolve) => {
          execFile(
            config.syntaxTool,
            ['--edition', edition, '--check', file],
            { timeout: SYNTAX_TIMEOUT_MS, windowsHide: true },
            // `execFile` reports a spawn failure through this callback rather
            // than throwing, so the error code has to travel with the result:
            // otherwise "the tool is not installed" is indistinguishable from
            // "the file is fine" and the check silently stops working.
            (error, stdout, stderr) => resolve({
              failed: Boolean(error),
              code: error?.code,
              // A timeout kills the child, which arrives here as a signal rather
              // than an exit code and with no diagnostic text.
              timedOut: error?.killed === true || error?.signal === 'SIGTERM',
              text: `${stdout}${stderr}`,
            }),
          );
        });
        if (output.code === 'ENOENT') {
          complainOnce(`"${config.syntaxTool}" is not on PATH, so written files are not parse-checked`);
          return [];
        }
        // `--check` exits non-zero for a formatting difference too, which is not
        // a defect. A parse diagnostic starts with `error:` or a coded
        // `error[E0765]:`; a style diff says `Diff in`. Anything else means the
        // tool is not the parser it was configured to be — and staying silent
        // would leave every write unchecked while the prompt promises otherwise.
        if (!output.failed) return [];
        // A manifest may name an edition this toolchain has never heard of — `2027` the
        // day it is announced, or a typo. The parser rejects the flag itself, and that
        // says nothing about the code: without this the whole crate goes unchecked
        // because the preferred edition was tried first and its failure ended the loop.
        if (/invalid value for\s+`?--edition`?/i.test(output.text)) continue;
        if (!/^error(?:\[[A-Z]?\d+\])?:/m.test(output.text)) {
          // One decision point, so the four shapes are testable without a slow tool:
          // success, formatting diff, parse diagnostic, and a tool that misbehaved.
          const message = parseRunMessage(output, config.syntaxTool, SYNTAX_TIMEOUT_MS);
          if (message !== null) complainOnce(message);
          return [];
        }
        last = output.text;
        // A diagnostic that is about the edition rather than the code says the
        // next edition is worth trying instead of refusing the write.
        if (!/edition|deprecated `try` macro|reserved keyword|let chains|async closures|gen blocks/i.test(output.text)) break;
      }
      // The probe is a lone file, so a `mod foo;` that resolves to a sibling
      // module in the real crate cannot resolve here. That is the check's
      // limitation, not the author's mistake.
      if (/failed to resolve mod|does not exist/.test(last)) return [];
      // A parse diagnostic names a position inside the probe. Without one the
      // tool itself failed — a wrong `syntaxTool` reports `Unrecognized option`
      // — and calling that a syntax error would refuse every write in the
      // profile, since a parse finding is never configurable away.
      const position = last.match(/probe\.rs:(\d+)/);
      if (position === null) {
        complainOnce(
          `the parse check produced no file position, so "${config.syntaxTool}" looks unusable here; set syntaxTool or syntax: off (${last.split('\n')[0].slice(0, 120)})`,
        );
        return [];
      }
      const detail = last
        .split('\n')
        .filter((line) => /^error/.test(line.trim()) || /-->\s*probe\.rs:\d+/.test(line))
        .slice(0, 2)
        .map((line) => line.trim().replace(/\\\\\?\\/g, ''))
        .join(' ');
      return [
        {
          ruleId: 'M-SYNTAX',
          // The parser usually names a position; when it does not, a coordinate of
          // `NaN` would be printed as confidently as a real one.
          line: Number.isFinite(Number(position?.[1])) ? Number(position[1]) : null,
          text: detail || 'the file does not parse',
          problem: `${config.syntaxTool} cannot parse this Rust file${detail ? `: ${detail}` : ''}`,
          fix: 'fix the syntax before continuing; a file that does not parse cannot be reviewed or compiled',
        },
      ];
    } catch (error) {
      warn(error);
      return [];
    } finally {
      if (dir !== undefined) await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** Parse each written Rust file as it now stands on disk. */
  async function syntaxFindings(entries, agent) {
    if (config.syntax === 'off') return { findings: [], note: undefined };
    const findings = [];
    // Every `.rs` file is parsed, tests and benches included. Those are excluded
    // from the rule audit because a test owes no `# Examples` section, but a test
    // that does not parse does not compile either, and the check promises that an
    // unreadable file is refused.
    const rust = entries.filter((entry) => isRustPath(entry.path));
    // One parse each is ~60 ms, so a whole-crate patch would spend seconds here.
    // The first files are the ones a person reviews; the rest are counted.
    const checked = rust.slice(0, SYNTAX_MAX_FILES);
    const skipped = rust.length - checked.length;
    let unresolved = 0;
    for (const entry of checked) {
      const path = absolutePath(entry, agent);
      if (path === undefined) {
        // No project root means nothing can be read, so the layer is not running.
        // Saying nothing would leave the file silently unverified while the prompt
        // promises the opposite.
        unresolved += 1;
        continue;
      }
      let text;
      try {
        text = await readFile(path, 'utf8');
      } catch {
        // The call may have deleted the file or written it elsewhere; nothing to
        // parse, and nothing to accuse the author of.
        continue;
      }
      if (text.trim() === '') continue;
      // A generated giant is both slow to parse and the least useful file to
      // hand-check, so it is left alone.
      if (text.length > SYNTAX_MAX_BYTES) continue;
      findings.push(...(await syntaxCheck(text, path)).map((item) => ({ ...item, path: entry.path })));
    }
    // Not a finding: inventing one would either block a good patch or put a fake
    // rule ID in the transcript. But the agent is told, so it does not treat what
    // was not read as verified.
    const notes = [];
    if (skipped > 0) {
      warn(`only ${checked.length} of ${rust.length} Rust files in this patch were parse-checked`);
      notes.push(`Only ${checked.length} of ${rust.length} Rust files in this patch were parse-checked (the limit is ${SYNTAX_MAX_FILES} per call).`);
    }
    if (unresolved > 0) {
      warn(`${unresolved} Rust file(s) could not be located, so their syntax was not checked`);
      notes.push(`${unresolved} Rust file(s) could not be located, so their syntax was not checked.`);
    }
    return { findings, note: notes.length > 0 ? `${notes.join(' ')} Treat those as unverified.` : undefined };
  }

  /** Rules each touched file opts out of, read from disk and keyed by path. */
  async function waivedForCall(exec) {
    const waived = new Map();
    for (const entry of pathsFor(exec)) {
      const path = absolutePath(entry, exec.agent);
      if (path === undefined) continue;
      try {
        const found = waivedRules(await readFile(path, 'utf8'));
        if (found.size > 0) waived.set(entry.path, found);
      } catch {
        // An unreadable file grants nothing; the finding still stands.
      }
    }
    return waived;
  }

  /** Snapshot whether a `write` target already existed, to classify creation. */
  async function preExecute(exec, next) {
    let notice = null;
    try {
      const agent = exec?.agent;
      const paths = pathsFor(exec);

      if ((exec?.name === 'write' || createsFile(exec?.name, exec?.arguments)) && paths.length > 0) {
        const missing = [];
        for (const entry of paths) {
          if (entry.created) continue;
          // A relative path is the common case for a tool call, so it must be
          // resolved before the existence test: skipping that made a brand-new
          // file look like an edit, which both picked the wrong reminder and
          // slipped past a gate that only covers new modules.
          const target = absolutePath(entry, agent);
          if (target !== undefined && !existsSync(target)) missing.push(entry.path);
        }
        if (missing.length > 0) remember(createdPathsByCall, String(exec.callId), new Set(missing));
      }

      // The gate: a gated Rust change is refused until the session consulted the
      // rules — or, in warn mode, allowed with a reminder. Without that second
      // branch `warn` was indistinguishable from `off`, which is a setting that
      // exists but does nothing.
      if (config.mode !== 'off' && isWriteCall(exec?.name, exec?.arguments) && paths.length > 0) {
        const created = createdPathsByCall.get(String(exec.callId)) ?? new Set();
        const kinds = new Set();
        for (const entry of paths) {
          const kind = kindOfPath(entry.path);
          if (kind === null) continue;
          const isCreated = entry.created || created.has(entry.path);
          if (isCreated && isRustPath(entry.path)) {
            // Creation is a change of its own, and it does not replace the
            // file's role: a new build script is both a new module and a build
            // change. Replacing the role with `new` made `gateKinds: ['build']`
            // and `['test']` unable to gate the case that matters most — the
            // first version of that file.
            kinds.add('new');
            if (kind !== 'edit') kinds.add(kind);
          } else {
            kinds.add(kind);
          }
        }
        const guarded = [...kinds].filter((kind) => config.gateKinds.includes(kind));
        if (guarded.length > 0) {
          const agentKey = agent?.id === undefined ? '' : String(agent.id);
          const state_ = await guidanceFor(agent);
          // An absent projection means the durable count cannot be read. The turn
          // still has one, recorded from this turn's tool calls, so the gate keeps
          // its meaning within the turn instead of accusing an agent that consulted
          // exactly as asked — and says that it is running on the fallback.
          if (state_ === undefined) {
            complainOnce('the session projection is unavailable; the gate is using this turn\'s consultations only');
          }
          // The turn's own record is a floor, not just a fallback: a projection that
          // is registered but never folds an event reads zero forever, and refusing
          // there would accuse an agent whose consultation this turn already saw.
          const consultedNow = (consultedThisTurn.get(agentKey)?.size ?? 0) > 0;
          const consulted = consultedNow || (state_ !== undefined && state_.consulted > 0);
          if (!consulted) {
            const names = paths.map((entry) => entry.path).slice(0, 3).join(', ');
            const guidance =
              `Consult the Microsoft Pragmatic Rust Guidelines for this ${guarded.join('/')} change to ${names}: `
              + `call ${TOOL_NAME} with action "gate" and these paths, read the rule IDs it returns, then cite them.`;
            if (config.mode === 'gate') {
              const key = turnKey(agent, 'gate');
              const denials = denialsThisTurn.get(key) ?? 0;
              if (denials < MAX_DENIALS_PER_TURN) {
                denialsThisTurn.set(key, denials + 1);
                return {
                  kind: 'deny',
                  reason: `Consult the Microsoft Pragmatic Rust Guidelines before this ${guarded.join('/')} change to ${names}. Call ${TOOL_NAME} with action "gate" and these paths, read the rule IDs it returns, then repeat this call.`,
                  info: { name: 'RustGuidelinesNotRead', code: GATE_CODE, reason: guarded.join(',') },
                };
              }
            } else if (!warnedGateThisTurn.has(turnKey(agent, 'gate-warn'))) {
              // Once per turn: several files written in a row are one nudge.
              warnedGateThisTurn.add(turnKey(agent, 'gate-warn'));
              notice = guidance;
            }
          }
        }
      }
    } catch (error) {
      warn(error);
    }
    const decision = await next();
    if (notice !== null && decision?.kind === 'allow') remember(gateNoticesByCall, String(exec.callId), notice);
    return decision;
  }

  async function postExecute(exec, result, next) {
    // Reassignable so a note about a partial check can travel with every later
    // return: several branches spread this decision, and one of them is the plain
    // accept path where nothing else would be said.
    const gateCallId = String(exec?.callId);
    const gateNotice = gateNoticesByCall.get(gateCallId);
    gateNoticesByCall.delete(gateCallId);
    let decision = await next();
    if (gateNotice !== undefined && (decision?.kind === 'accept' || decision?.kind === 'block')) {
      decision = {
        ...decision,
        additionalContexts: [...(decision.additionalContexts ?? []), userMessage(gateNotice, 'Rust guidelines: gate reminder')],
      };
    }
    try {
      if (!decision || decision.kind !== 'accept') return decision;
      if (!result || result.isError === true) return decision;

      const agentId = exec?.agent?.id === undefined ? '' : String(exec.agent.id);

      // Note the rules this turn consulted: the closing check needs them even
      // when the call itself lands no file. `exec.arguments` is the parsed
      // argument object, not its wire text.
      if (String(exec?.name ?? '') === TOOL_NAME) {
        const args = exec.arguments;
        const dataset = loadDataSync();
        const action = String(args?.action ?? '').trim().toLowerCase();
        // Record what the call actually handed over. A `gate` hands over rule IDs
        // just as `get` does, and it is the canonical way to consult; a `get` of an
        // ID that does not exist hands over nothing and must not be recorded as if
        // the guideline had been read.
        let ids = [];
        if (action === 'gate') ids = gateSelection(dataset, args).known;
        else if (action === 'get') {
          const asked = Array.isArray(args?.ids) ? args.ids.map((id) => String(id).trim()) : [];
          ids = asked.filter((id) => id.toUpperCase() === 'M-SYNTAX' || dataset.rules.some((rule) => rule.id === id.toUpperCase()));
        }
        if (ids.length > 0) {
          const seen = consultedThisTurn.get(agentId) ?? new Set();
          for (const id of ids) seen.add(id);
          consultedThisTurn.set(agentId, seen);
        }
        return decision;
      }

      if (!isWriteCall(exec?.name, exec?.arguments)) return decision;
      const entries = pathsFor(exec);
      if (entries.length === 0) return decision;

      // Remember what this turn wrote: the closing check keys on the turn, not
      // on the session, so a read-only turn never inherits an earlier write.
      {
        const written = wroteThisTurn.get(agentId) ?? [];
        for (const entry of entries) if (!written.includes(entry.path)) written.push(entry.path);
        wroteThisTurn.set(agentId, written);
      }

      const callId = String(exec.callId);
      const created = createdPathsByCall.get(callId) ?? new Set();
      createdPathsByCall.delete(callId);

      // The audit: refuse a change the text alone proves wrong, and advise on
      // the rest. Blocking an advisory finding would be a false accusation
      // dressed as a rule, which is how a gate loses its users.
      // The parse check has its own switch. Turning the audit off disables the
      // rules, not the proof that a file cannot be read — the prompt has always
      // promised the latter, and this branch used to skip it anyway.
      const findings = config.audit === 'off' ? [] : auditCall(exec, config, created, await waivedForCall(exec));
      const syntax = await syntaxFindings(entries, exec.agent);
      findings.push(...syntax.findings);
      // Say when part of a patch went unread. Staying silent would let the agent
      // report a twelve-file migration done on eight files of evidence.
      if (syntax.note !== undefined) {
        decision = {
          ...decision,
          additionalContexts: [...(decision.additionalContexts ?? []), userMessage(syntax.note, 'Rust guidelines: parse check incomplete')],
        };
      }
      if (findings.length > 0) {
        const blocking = blockingFindings(findings, config);
        const reported = new Set();
        if (blocking.length > 0) {
          const key = turnKey(exec.agent, 'block');
          const blocks = blocksThisTurn.get(key) ?? 0;
          const shown = blocking.slice(0, config.maxFindings);
          // A parse failure refuses whatever the audit is set to: no
          // configuration makes an unreadable file reviewable.
          const mayRefuse = config.audit === 'block' || blocking.some((item) => item.ruleId === 'M-SYNTAX');
          if (mayRefuse && blocks < MAX_BLOCKS_PER_TURN) {
            blocksThisTurn.set(key, blocks + 1);
            const extras = findings.filter((item) => !blocking.includes(item));
            return {
              kind: 'block',
              feedback: [{
                type: 'text',
                text: `${findingFeedback(shown, blocking.length, 'refused')}${extraFindings(extras, config.maxFindings)}`,
              }],
              info: { name: 'RustGuidelineViolation', code: VIOLATION_CODE, reason: blocking.map((item) => item.ruleId).join(',') },
              additionalContexts: decision.additionalContexts,
            };
          }
          // Warn mode, or the per-turn fuse is spent: never drop the finding.
          // A spent fuse means "stop refusing this turn", not "stop telling".
          for (const item of blocking) reported.add(item);
          const contexts = [
            ...(decision.additionalContexts ?? []),
            userMessage(findingFeedback(shown, blocking.length, 'blocking'), 'Rust guidelines: blocking findings'),
          ];
          const rest = findings.filter((item) => !reported.has(item));
          if (rest.length > 0) contexts.push(userMessage(findingFeedback(rest.slice(0, config.maxFindings), rest.length, 'advisory'), 'Rust guidelines: advisory findings'));
          return { ...decision, additionalContexts: contexts };
        }
        const advisory = findings.filter((item) => !reported.has(item));
        if (advisory.length > 0) {
          const contexts = [
            ...(decision.additionalContexts ?? []),
            userMessage(findingFeedback(advisory.slice(0, config.maxFindings), advisory.length, 'advisory'), 'Rust guidelines: advisory findings'),
          ];
          return { ...decision, additionalContexts: contexts };
        }
      }

      // The reminder: advisory, at most once per kind per turn.
      if (config.reminders === 'off') return decision;
      const groups = new Map();
      for (const entry of entries) {
        const kind = kindOfPath(entry.path);
        if (kind === 'edit' && (entry.created || created.has(entry.path))) groups.set('new', [...(groups.get('new') ?? []), entry.path]);
        else if (kind !== null) groups.set(kind, [...(groups.get(kind) ?? []), entry.path]);
      }
      const contexts = [...(decision.additionalContexts ?? [])];
      let added = false;
      for (const kind of TRIGGER_KINDS) {
        const paths = groups.get(kind) ?? [];
        if (paths.length === 0) continue;
        const key = turnKey(exec.agent, kind);
        if (remindedThisTurn.has(key)) continue;
        remindedThisTurn.add(key);
        const text =
          config.reminders === 'full'
            ? REMINDERS_FULL[kind]
            : `${REMINDERS_SHORT[kind]} Paths: ${paths.slice(0, 3).join(', ')}${paths.length > 3 ? ` (+${paths.length - 3} more)` : ''}.`;
        contexts.push(userMessage(text, `Rust guidelines: ${kind} reminder`));
        added = true;
      }
      if (!added) return decision;
      return { ...decision, additionalContexts: contexts };
    } catch (error) {
      warn(error);
      return decision;
    }
  }

  /**
   * The closing check: a turn that changed Rust must cite a rule it consulted.
   *
   * The turn is already ending here, so this cannot veto it — the harness runs
   * `agent/turn-stopping` serially and appends `turn/end` regardless. What it
   * can do is ask for one more step inside the same turn: adding the message
   * before the loop re-tests its inbox makes the loop continue. Nothing is
   * appended when the model already complied, which is the common case.
   */
  /**
   * Reset per-turn state when a new turn starts.
   *
   * `agent/turn-stopping` is where a turn normally ends, but a step that throws
   * skips it entirely — the loop jumps straight to its catch. Clearing only
   * there would leave the per-turn fuses spent forever after one failed turn,
   * silently disabling every refusal for that agent. A waterfall listener must
   * always hand the decision on.
   */
  const lastTurn = new Map();

  async function preStep(payload, next) {
    try {
      const agentId = payload?.agent?.id === undefined ? '' : String(payload.agent.id);
      const turn = payload?.turn;
      if (agentId !== '' && lastTurn.get(agentId) !== turn) {
        lastTurn.set(agentId, turn);
        if (lastTurn.size > 200) {
          const oldest = lastTurn.keys().next().value;
          if (oldest !== undefined) lastTurn.delete(oldest);
        }
        for (const key of remindedThisTurn) {
          if (key.startsWith(`${agentId}:`)) remindedThisTurn.delete(key);
        }
        for (const key of warnedGateThisTurn) {
          if (key.startsWith(`${agentId}:`)) warnedGateThisTurn.delete(key);
        }
        for (const map of [denialsThisTurn, blocksThisTurn]) {
          for (const key of map.keys()) if (key.startsWith(`${agentId}:`)) map.delete(key);
        }
        // A turn that threw never reaches `turn-stopping`, so its record of what
        // it wrote and consulted would otherwise be read as the new turn's: a
        // turn that writes without citing would look already cited and get no
        // nudge.
        consultedThisTurn.delete(agentId);
        wroteThisTurn.delete(agentId);
      }
    } catch (error) {
      warn(error);
    }
    return next();
  }

  async function turnStopping(payload) {
    try {
      const agent = payload?.agent;
      const agentId = agent?.id === undefined ? '' : String(agent.id);
      for (const key of remindedThisTurn) {
        if (agentId === '' || key.startsWith(`${agentId}:`)) remindedThisTurn.delete(key);
      }
      for (const key of warnedGateThisTurn) {
        if (agentId === '' || key.startsWith(`${agentId}:`)) warnedGateThisTurn.delete(key);
      }
      for (const map of [denialsThisTurn, blocksThisTurn]) {
        if (agentId === '') map.clear();
        else for (const key of map.keys()) if (key.startsWith(`${agentId}:`)) map.delete(key);
      }

      const consulted = consultedThisTurn.get(agentId);
      consultedThisTurn.delete(agentId);
      const wrote = wroteThisTurn.get(agentId) ?? [];
      wroteThisTurn.delete(agentId);
      if (!agent || config.citations === 'off') return;
      if (!consulted || consulted.size === 0) return;
      if (wrote.length === 0) return;

      const session = sessionOf(agent);
      if (!session) return;

      const messages = typeof session.deriveMessages === 'function' ? session.deriveMessages() : [];
      const last = [...messages].reverse().find((message) => message?.role === 'assistant');
      const text = assistantText(last);
      if (text === '') return;
      for (const id of consulted) if (text.includes(id)) return;

      // One nudge per turn: the nudge itself adds a step inside this turn, and a
      // second one would land on that step and loop. A later turn is a new
      // chance to drift, so the memory is per turn, not per process.
      const turn = payload?.turn;
      if (citationNudged.get(agentId) === turn) return;
      citationNudged.set(agentId, turn);
      if (citationNudged.size > 200) {
        const oldest = citationNudged.keys().next().value;
        if (oldest !== undefined) citationNudged.delete(oldest);
      }

      const shown = [...consulted].slice(0, 6).join(', ');
      const followUp = config.citations === 'block'
        ? `You changed Rust code in this turn (${wrote.slice(0, 3).join(', ')}${wrote.length > 3 ? ` (+${wrote.length - 3} more)` : ''}) but cited none of the guideline IDs you consulted (${shown}). State which of them the change follows and which it deliberately departs from, or explain why none apply.`
        : `Reminder: cite the guideline IDs this Rust change follows (${shown}).`;
      agent.inject?.(injectedMessage(followUp));
    } catch (error) {
      warn(error);
    }
  }

  ctx.effect(() => ctx.on('tools/pre-execute', preExecute), 'rust-guidelines: Rust gate');
  ctx.effect(() => ctx.on('tools/post-execute', postExecute), 'rust-guidelines: Rust audit');
  ctx.effect(() => ctx.on('agent/pre-step', preStep), 'rust-guidelines: per-turn reset');
  ctx.effect(() => ctx.on('agent/turn-stopping', turnStopping), 'rust-guidelines: enforcement reset');
}

/* ------------------------------------------------------------------ */
/* Plugin entry                                                        */
/* ------------------------------------------------------------------ */

export function apply(ctx, input) {
  const config = normalizeConfig(input);
  const logger = ctx.logger ?? console;
  for (const warning of config.warnings) logger.warn?.(`[rust-guidelines] config: ${warning}`);

  if (config.mode === 'off' && config.audit === 'off' && config.reminders === 'off' && config.citations === 'off') {
    logger.info?.('[rust-guidelines] enforcement is off in configuration; the tool and panel stay served');
  }

  /**
   * Register one part of the plugin, reporting a failure without taking the rest
   * down. A host without the session-state service still gets the gate (it falls
   * back to the turn's own record), and a host without a route still gets the
   * tool. Letting one throw would disable every part at once.
   */
  const guard = (label, register) => {
    try {
      register();
    } catch (error) {
      logger.warn?.(`[rust-guidelines] ${label} failed to register: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  /**
   * The state handle resolves once registration is handed off. Enforcement
   * reads it lazily, so a call that arrives during activation simply uses the
   * turn's fallback instead of failing: an advisory plugin never blocks startup.
   */
  const state = { ready: undefined };

  guard('guidance state', () => {
    ctx.inject(['sessionData'], (scope) => {
      let registration;
      scope.effect(() => {
        registration = scope.sessionData.register(guidanceDefinition);
        state.ready = Promise.resolve(registration).catch((error) => {
          logger.warn?.(`[rust-guidelines] guidance state failed to register: ${error instanceof Error ? error.message : String(error)}`);
          return undefined;
        });
        return () => {
          state.ready = undefined;
          try {
            Promise.resolve(registration?.()).catch((error) => {
              logger.warn?.(`[rust-guidelines] guidance state release failed: ${String(error)}`);
            });
          } catch (error) {
            logger.warn?.(`[rust-guidelines] guidance state release failed: ${String(error)}`);
          }
        };
      }, 'rust-guidelines: guidance state');
    });
  });

  guard('enforcement listeners', () => createEnforcement(ctx, config, state));

  guard('rust_guidelines tool', () => {
    ctx.inject(['tools'], (toolsCtx) => {
      toolsCtx.effect(() => toolsCtx.tools.register(buildTool(config)), 'rust-guidelines: rust_guidelines tool');
    });
  });

  guard('data and asset routes', () => {
    ctx.inject(['webServer'], (webCtx) => {
      webCtx.effect(
        () => webCtx.webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, handler: handle }),
        'rust-guidelines: data and asset routes',
      );
    });
  });
}
