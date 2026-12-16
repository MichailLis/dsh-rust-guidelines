#!/usr/bin/env node
/**
 * Proves that every declared check actually runs.
 *
 * A `check(...)` inside a branch that never holds is counted in the total and asserts
 * nothing — the same silence as a pattern that never matches, reached another way.
 * This reads the labels written in the source, runs the suite with `DSH_CHECK_LOG`
 * set, and reports any declared label the run never executed.
 *
 * Labels built from a template (`check(\`parse ${label}\`, …)`) cannot be compared
 * statically; they are counted and reported separately so the gap stays visible.
 *
 *   node scripts/verify-reachable.mjs
 *
 * Exit code 1 when a declared label never ran.
 */

import { readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const here = dirname(fileURLToPath(import.meta.url));
const suitePath = join(here, 'check-enforcement.mjs');
const logPath = join(tmpdir(), `rust-guidelines-checks-${process.pid}.log`);

/** Single-quoted labels: the ones this check can compare. */
function declaredLabels(source) {
  const labels = [];
  for (const match of source.matchAll(/\bcheck\('((?:[^'\\]|\\.)*)'/g)) {
    labels.push({ label: match[1].replace(/\\'/g, "'"), line: source.slice(0, match.index).split('\n').length });
  }
  return labels;
}

const source = readFileSync(suitePath, 'utf8');
const declared = declaredLabels(source);
const templates = [...source.matchAll(/\bcheck\(`/g)].length;
if (declared.length === 0) {
  console.log('FAIL no declared labels were read: the suite was not parsed');
  process.exit(1);
}

rmSync(logPath, { force: true });
let exit = 0;
try {
  execFileSync(process.execPath, [suitePath], {
    stdio: 'ignore',
    timeout: 300000,
    env: { ...process.env, DSH_CHECK_LOG: logPath },
  });
} catch (error) {
  exit = error.status ?? 1;
}

let executed = [];
try {
  executed = readFileSync(logPath, 'utf8').split('\n').filter((line) => line.length > 0);
} catch {
  console.log('FAIL the run produced no label log');
  rmSync(logPath, { force: true });
  process.exit(1);
}
rmSync(logPath, { force: true });

if (exit !== 0) {
  console.log(`FAIL the suite exits ${exit}, so the executed set describes a broken run`);
  process.exit(1);
}

const seen = new Set(executed);
// Checks that only run under a flag are declared but absent from a default run. They are
// listed here with the reason, so a *new* unreachable check still fails: an exemption that
// is not written down cannot be told apart from a check nobody wired up.
const flagGated = new Map([
  ['tool: a real timeout does not refuse valid code', 'RUST_GUIDELINES_SLOW=1 on Windows'],
  ['tool: a real timeout is reported once', 'RUST_GUIDELINES_SLOW=1 on Windows'],
  ['tool: a real timeout was waited out', 'RUST_GUIDELINES_SLOW=1 on Windows'],
]);
const neverRan = declared.filter((entry) => !seen.has(entry.label) && !flagGated.has(entry.label));
const exempt = declared.filter((entry) => !seen.has(entry.label) && flagGated.has(entry.label));

console.log(`${declared.length} declared label(s), ${executed.length} execution(s), ${templates} template label(s) not statically comparable`);
for (const entry of exempt) console.log(`skip line ${entry.line} runs only with ${flagGated.get(entry.label)}: ${entry.label}`);
for (const entry of neverRan) console.log(`FAIL line ${entry.line} never ran: ${entry.label}`);
console.log(neverRan.length === 0 ? '\nevery declared check ran, or is flag-gated by name' : `\n${neverRan.length} declared check(s) never ran`);
process.exit(neverRan.length === 0 ? 0 : 1);
