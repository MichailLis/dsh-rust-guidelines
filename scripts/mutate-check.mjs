#!/usr/bin/env node
/**
 * Mutation check: break the plugin on purpose and confirm the suite notices.
 *
 * A green suite proves nothing by itself. Each mutation below disables one real
 * guarantee, and the run fails if the suite stays green — a surviving mutation is
 * a check that only looks like a check.
 *
 * The file is restored in a `finally`, so an interrupted run never leaves the
 * plugin broken. A mutation whose source pattern no longer matches is reported as
 * skipped rather than silently dropped: patterns drift as the code changes, and a
 * shrinking list must be visible.
 *
 * Usage: node scripts/mutate-check.mjs
 */

import { execFileSync } from 'node:child_process';
import { copyFileSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SOURCE = fileURLToPath(new URL('../index.js', import.meta.url));
const BACKUP = `${SOURCE}.mutation-backup`;
const CHECKER = fileURLToPath(new URL('./check-enforcement.mjs', import.meta.url));

/** Each entry replaces one behaviour with its opposite. */
const MUTATIONS = [
  ['the gate never denies', 'if (denials < MAX_DENIALS_PER_TURN) {', 'if (false) {'],
  ['the gate treats everyone as consulted', 'if (!consulted) {', 'if (false) {'],
  ['the refusal fuse never spends', 'const MAX_DENIALS_PER_TURN = 2;', 'const MAX_DENIALS_PER_TURN = 999;'],
  ['the audit never refuses', "const mayRefuse = config.audit === 'block' || blocking.some((item) => item.ruleId === 'M-SYNTAX');", 'const mayRefuse = false;'],
  ['the parse check never fails', "ruleId: 'M-SYNTAX',", "ruleId: 'M-NOTHING',"],
  ['the parse check never runs', "if (config.syntax === 'off') return [];", 'if (true) return [];'],
  ['the parse check skips tests again', 'const rust = entries.filter((entry) => isRustPath(entry.path));', 'const rust = entries.filter((entry) => isRustPath(entry.path) && !TEST_FILE.test(entry.path));'],
  ['waivers are ignored', 'const skip = new Set([...(waived?.get(path) ?? []), ...waivedRules(text)]);', 'const skip = new Set();'],
  ['the weasel check finds nothing', "const WEASEL_WORDS = ['manager', 'service', 'factory'];", 'const WEASEL_WORDS = [];'],
  ['the edition rule never fires', 'if (edition && !(Number.isFinite(year) && year >= 2024)) {', 'if (false) {'],
  ['the docs rule never fires', 'if ((PUBLIC_ITEM.test(code) || INLINE_MODULE.test(code)) && !inTest && !fragment && !hasDocComment(lines, index)) {', 'if (false) {'],
  ['a created file loses its role again', 'if (isCreated && isRustPath(entry.path)) {', 'if (isCreated && isRustPath(entry.path) && false) {'],
  ['the citation nudge never fires', 'if (citationNudged.get(agentId) === turn) return;', 'if (true) return;'],
  ['reminders never fire', "if (config.reminders === 'off') return decision;", 'if (true) return decision;'],
  ['an empty consultation counts', 'if (!consultationCounts(parsed, loadDataSync())) return state;', 'if (false) return state;'],
  ['the article is always "a"', "return /^[aeiou]/i.test(String(word)) ? 'an' : 'a';", "return 'a';"],
  ['maxFindings is ignored', 'const shown = blocking.slice(0, config.maxFindings);', 'const shown = blocking;'],
  ['brief depth is ignored', "const brief = depth !== 'full';", 'const brief = false;'],
  ['a lowercase rule id stops resolving', 'const rule = data.rules.find((entry) => entry.id.toLowerCase() === id.toLowerCase());', 'const rule = data.rules.find((entry) => entry.id === id);'],
  ['a gate line loses its rationale', 'lines.push(`- ${id}: ${rule.title} — ${rule.why}`);', 'lines.push(`- ${id}: ${rule.title}`);'],
  ['a re-export owes documentation again', 'const PUBLIC_ITEM = /^pub\\s+(?:fn|struct|enum|trait|type|const|static|union)\\s+[A-Za-z_]/;', 'const PUBLIC_ITEM = /^pub\\s+(?:fn|struct|enum|trait|type|const|static|union|use)\\s+[A-Za-z_]/;'],
  // Text the model reads. These survived until each was pinned, because a message
  // is data here and nothing asserted its content.
  ['the refusal reads like a hint', "? 'Rust guidelines audit refused this change. The edit landed on disk; fix it before reporting the task done.'", "? 'Rust guidelines audit found something to check. The edit landed on disk; confirm or fix it before reporting the task done.'"],
  ['the prompt stops documenting the waiver', '- Exceptions: when the task itself requires what a rule forbids, record it in the file as `// rust-guidelines: allow <ID> <reason>` and cite it in your summary. That covers a name an upstream API fixes or an edition a toolchain pins. A file that does not parse is never excused.', ''],
  ['the tool description drops an action', '`search` (words -> rules). ', ''],
  ['the schema stops explaining the parse exception', 'with one exception: a file that does not parse is refused whatever this list says, because it cannot be reviewed at all. ', ''],
  ['the citation nudge loses the file names', "You changed Rust code in this turn (${wrote.slice(0, 3).join(', ')}${wrote.length > 3 ? ` (+${wrote.length - 3} more)` : ''})", 'You changed Rust code in this turn'],
  ['the gate refusal stops saying to retry', 'read the rule IDs it returns, then repeat this call.', 'read the rule IDs it returns.'],
  // Documented limits, asserted at their boundary rather than trusted.
  ['the per-patch parse limit is lifted', 'const SYNTAX_MAX_FILES = 8;', 'const SYNTAX_MAX_FILES = 999;'],
  ['the file size limit is lifted', 'const SYNTAX_MAX_BYTES = 64 * 1024;', 'const SYNTAX_MAX_BYTES = 64 * 1024 * 1024;'],
  ['the partial-check note is dropped', 'notes.push(`Only ${checked.length} of ${rust.length} Rust files in this patch were parse-checked (the limit is ${SYNTAX_MAX_FILES} per call).`);', 'void 0;'],
  ['the unverified note is dropped', 'notes.push(`${unresolved} Rust file(s) could not be located, so their syntax was not checked.`);', ''],
  ['an unresolvable path is not even counted', 'unresolved += 1;', 'void 0;'],
  ['a missing parser is reported as present', "present = error?.code !== 'ENOENT';", 'present = true;'],
  ['the turn record is ignored for a missing projection', 'const consulted = consultedNow || (state_ !== undefined && state_.consulted > 0);', 'const consulted = state_ !== undefined && state_.consulted > 0;'],
  ['one broken service takes the whole plugin down', '    } catch (error) {\n      logger.warn?.(`[rust-guidelines] ${label} failed to register:', '    } catch (error) {\n      throw error;\n      logger.warn?.(`[rust-guidelines] ${label} failed to register:'],
  // The web route: an origin check, a header check, and a guard for a malformed
  // request that would otherwise throw out of the handler.
  ['the route stops checking the origin', '  if (!isTrustedOrigin(headers.origin)) return sendJson(res, 403, { error: \'origin\' });', ''],
  ['the data route stops requiring its header', "    if (headers[HEADER] !== '1') return sendJson(res, 403, { error: 'header' });", ''],
  ['a malformed url is allowed to throw', '  } catch {\n    return sendJson(res, 400, { error: \'bad-request\' });\n  }', '  } catch {\n    throw new Error(\'malformed\');\n  }'],
  ['the edition rule pins the literal 2024', 'if (edition && !(Number.isFinite(year) && year >= 2024)) {', "if (edition && edition[1] !== '2024') {"],
  ['a safety comment may be only one line', 'const above = lines.slice(Math.max(0, index - 10), index);', 'const above = lines.slice(Math.max(0, index - 2), index);'],
  ['a fragment keeps a file line number', 'if (fragment) {\n    for (let index = first; index < findings.length; index += 1) findings[index] = { ...findings[index], line: null };', 'if (false) {\n    for (let index = first; index < findings.length; index += 1) findings[index] = { ...findings[index], line: null };'],
  ['the edition finding points at line 1', "const at = edition.index + edition[0].lastIndexOf('edition');\n    const line = body.slice(0, at).split('\\n').length;", 'const line = 1;'],
  ['the citation nudge hides the files it drops', "${wrote.length > 3 ? ` (+${wrote.length - 3} more)` : ''}", ''],
  ['a malformed id is treated as a name', "const malformed = raw.filter((id) => typeof id !== 'string' && typeof id !== 'number');", 'const malformed = [];'],
  ['the checklist ignores an unknown category', "if (wanted && !only) {\n    return `Unknown category \"${categoryId}\". Categories: ${data.categories.map((entry) => `${entry.id} (${entry.title})`).join(', ')}.`;\n  }", ''],
  ['a doc comment stops at a plain comment', "if (/^\\s*\\/\\//.test(line)) continue;", 'if (/^\\s*\\/\\//.test(line)) return false;'],
  ['a doc comment stops at a blank line', "if (line.trim() === '') continue;", "if (line.trim() === '') return false;"],
  ['a refusal hides the advisory findings', "text: `${findingFeedback(shown, blocking.length, 'refused')}${extraFindings(extras, config.maxFindings)}`,", "text: findingFeedback(shown, blocking.length, 'refused'),"],
  ['the gate names a rule that does not exist', "new: ['M-CANONICAL-DOCS', 'M-FIRST-DOC-SENTENCE',", "new: ['M-NOT-A-RULE', 'M-FIRST-DOC-SENTENCE',"],
  ['get and the list disagree on the title', "`## ${rule.id} — ${rule.title}`,", "`## ${rule.id} — ${rule.title} (stale)`,",],
  ['an inline module owes no docs', 'if ((PUBLIC_ITEM.test(code) || INLINE_MODULE.test(code)) && !inTest && !fragment && !hasDocComment(lines, index)) {', 'if ((PUBLIC_ITEM.test(code)) && !inTest && !fragment && !hasDocComment(lines, index)) {'],
  ['the per-call record is never bounded', 'if (map.size > 200) {', 'if (map.size > 100000) {'],
  ['a misused parser is not reported', 'return unknownParseMessage({ tool, timedOut: output.timedOut === true, text: output.text, timeoutMs });', 'return null;'],
  ['a stale projection is trusted over the turn', 'const consultedNow = (consultedThisTurn.get(agentKey)?.size ?? 0) > 0;', 'const consultedNow = false;'],
  ['a formatting diff is reported as a tool failure', "if (/Diff in/.test(String(output.text ?? ''))) return null;", ''],
  ['a timeout is reported as a wrong binary', 'return unknownParseMessage({ tool, timedOut: output.timedOut === true, text: output.text, timeoutMs });', 'return unknownParseMessage({ tool, timedOut: false, text: output.text, timeoutMs });'],
  ['the durable consultation is ignored', 'const consulted = consultedNow || (state_ !== undefined && state_.consulted > 0);', 'const consulted = consultedNow;'],
  ['a block comment reads as code', "if (char === '/' && next === '*') {\n      mode = 'block';", "if (false) {\n      mode = 'block';"],
  ['a block doc comment documents nothing', "if (opener !== null && /\\/\\*\\*(?!\\*)/.test(opener)) return true;", 'if (false) return true;'],
  ['a string literal is read as code', 'if (char === \'"\') {\n      mode = \'string\';', 'if (false) {\n      mode = \'string\';'],
  ['a char literal is never a literal', "const closesAt = text[index + 2] === \"'\" ? 2 : text[index + 3] === \"'\" ? 3 : -1;", 'const closesAt = -1;'],
  // Each rule the audit can emit, switched off at its trigger.
  ['the panic rule finds nothing', 'test: /\\.(?:unwrap|expect)\\s*\\(/,', 'test: /never-matches-anything-here/,'],
  ['the todo rule finds nothing', 'test: /\\b(?:todo|unimplemented)!\\(/,', 'test: /never-matches-anything-here/,'],
  ['the allow rule finds nothing', 'test: /#\\[allow\\(/,', 'test: /never-matches-anything-here/,'],
  ['the unsafe rule finds nothing', 'if (!fragment && /\\bunsafe\\s*\\{/.test(code)) {', 'if (false) {'],
  ['the request cap is lifted', 'const MAX_GET_IDS = 10;', 'const MAX_GET_IDS = 1000;'],
  ['the output clamp never cuts', 'if (body.length <= max) return body;', 'return body;'],
  ['a failed asset read is called not-found', "return sendJson(res, 500, { error: 'asset-failed', message: String(error?.message ?? error) });", "return sendJson(res, 404, { error: 'not-found' });"],
  ['a failed read is cached forever', '    (error) => {\n      dataPromise = undefined;\n      throw error;\n    },', '    (error) => {\n      throw error;\n    },'],
  ['an empty dataset is cached forever', 'return { rules: [], categories: [], meta: { ruleCount: 0 } };', 'return (dataCache = { rules: [], categories: [], meta: { ruleCount: 0 } });'],
  ['a failed asset listing is cached forever', '    (error) => {\n      assetsPromise = undefined;\n      throw error;\n    },', '    (error) => {\n      throw error;\n    },'],
  ['the asset route lets a listing failure escape', '    let files;\n    try {\n      files = await loadAssets();\n    } catch (error) {\n      return sendJson(res, 500, { error: \'asset-failed\', message: String(error?.message ?? error) });\n    }', '    const files = await loadAssets();'],
  ['any path of the right length is served', '  if (!pathname.startsWith(`${ROUTE_PREFIX}/`)) {\n    return sendJson(res, 404, { error: \'not-found\' });\n  }', ''],
];

function runSuite() {
  try {
    const out = execFileSync(process.execPath, [CHECKER], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { green: true, failures: (out.match(/^FAIL/gm) ?? []).length };
  } catch (error) {
    const out = `${error.stdout ?? ''}${error.stderr ?? ''}`;
    return { green: false, failures: (out.match(/^FAIL/gm) ?? []).length, error: `${error.message ?? ''}`.slice(0, 120) };
  }
}

const original = readFileSync(SOURCE, 'utf8');
copyFileSync(SOURCE, BACKUP);

/**
 * A pattern that matches its lines under either line ending.
 *
 * The source is CRLF on Windows, and a literal `\n` pattern matched nothing —
 * which the loop reported as a skip, quietly shrinking the list. Matching line by
 * line removes the dependency on how the file happens to be written.
 */
function linePattern(text) {
  const escaped = text.split('\n').map((line) => line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(escaped.join('\r?\n'));
}

/** Apply a mutation literally: a `$` in the replacement text is not a capture. */
function mutate(text, from, to) {
  return text.replace(linePattern(from), () => to);
}

function applies(text, from) {
  return linePattern(from).test(text);
}

let survived = 0;
let caught = 0;
let crashed = 0;
let skipped = 0;
let broken = false;

// `process.exit` inside the try would skip the `finally` and leave the plugin
// mutated, so the exit code is decided after the file is restored.
try {
  const baseline = runSuite();
  if (!baseline.green) {
    broken = true;
    console.error(`The suite is already failing (${baseline.error || 'no output'}); fix that before mutating.`);
  } else {
    console.log(`baseline: ${baseline.failures} failures`);
    console.log('');

    for (const [label, from, to] of MUTATIONS) {
      if (!applies(original, from)) {
        skipped += 1;
        console.log(`skip     ${label} (source pattern no longer present)`);
        continue;
      }
      writeFileSync(SOURCE, mutate(original, from, to), 'utf8');
      const result = runSuite();
      if (result.green) {
        survived += 1;
        console.log(`SURVIVED ${label}`);
      } else if (result.failures === 0) {
        // A suite that dies on an exception reports no failing check. Counting that as
        // "caught" hid a weak guarantee: the previous round had one such entry, and it
        // proved only that the run broke, not that a check noticed.
        crashed += 1;
        console.log(`CRASHED  ${label} (${result.error || 'the suite threw before any check'})`);
      } else {
        caught += 1;
        console.log(`caught   ${label} (${result.failures} failing checks)`);
      }
    }
  }
} finally {
  renameSync(BACKUP, SOURCE);
}

if (broken) process.exit(1);

console.log('');
console.log(`caught ${caught}, survived ${survived}, crashed ${crashed}, skipped ${skipped}`);
if (survived > 0) {
  console.error('A surviving mutation is a guarantee nothing tests.');
  process.exit(1);
}
if (crashed > 0) {
  console.error('A mutation that crashes the suite proves nothing about the checks; make the check report a failure instead.');
  process.exit(1);
}
if (caught === 0) {
  console.error('No mutation could be applied; the list no longer matches the source.');
  process.exit(1);
}
rmSync(BACKUP, { force: true });

