#!/usr/bin/env node
/**
 * Proves that no expectation in the check suite passes vacuously.
 *
 * A check of the form "no finding is wrong" also passes when its extraction matched
 * nothing at all, which is how two fuzz blocks and three scans once asserted nothing.
 * For every `matchAll(<literal>)` in the suite this replaces that one literal with a
 * never-matching pattern, confirms the mutated file still parses, and requires the
 * suite to fail. A site whose suite still exits 0 is vacuous.
 *
 * A mutation that does not parse is skipped and reported: an invalid edit proves
 * nothing about the check, and treating its crash as a failure would manufacture a
 * passing result.
 *
 *   node scripts/verify-vacuity.mjs [--verbose]
 *
 * Exit code 1 when any site is vacuous or the compared baseline fails.
 */

import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const suitePath = join(here, 'check-enforcement.mjs');
const mutatedPath = join(here, 'vacuity-mutated.mjs');
const verbose = process.argv.includes('--verbose');

/** Every `matchAll(<literal>)` occurrence, with the offset of the literal. */
function regexSites(source) {
  const sites = [];
  const needle = 'matchAll(/';
  let from = 0;
  for (;;) {
    const at = source.indexOf(needle, from);
    if (at < 0) break;
    from = at + needle.length;
    // Walk the literal, honouring escapes and character classes, to find its end.
    let index = at + 'matchAll('.length + 1;
    let inClass = false;
    let literal = '/';
    for (; index < source.length; index += 1) {
      const char = source[index];
      if (char === '\\') {
        literal += char + source[index + 1];
        index += 1;
        continue;
      }
      if (char === '[') inClass = true;
      else if (char === ']') inClass = false;
      else if (char === '/' && !inClass) break;
      literal += char;
    }
    literal += '/';
    let flags = '';
    for (let next = index + 1; next < source.length && /[gimsuy]/.test(source[next]); next += 1) flags += source[next];
    sites.push({ at: at + 'matchAll('.length, literal: literal + flags, line: source.slice(0, at).split('\n').length });
  }
  return sites;
}

/** True when the file parses as an ES module. */
function parses(path) {
  try {
    execFileSync(process.execPath, ['--check', path], { stdio: 'ignore', timeout: 60000 });
    return true;
  } catch {
    return false;
  }
}

function suiteExitCode() {
  try {
    execFileSync(process.execPath, [mutatedPath], { stdio: 'ignore', timeout: 180000 });
    return 0;
  } catch (error) {
    return error.status ?? 1;
  }
}

const source = readFileSync(suitePath, 'utf8');
const sites = regexSites(source);
if (sites.length === 0) {
  console.log('FAIL no matchAll sites found: the suite was not read');
  process.exit(1);
}

// The unmodified run has to fail-free, or "the mutated run failed" means nothing.
writeFileSync(mutatedPath, source, 'utf8');
let baseline;
try {
  baseline = suiteExitCode();
} finally {
  try { unlinkSync(mutatedPath); } catch { /* already gone */ }
}
if (baseline !== 0) {
  console.log(`FAIL the unmodified suite exits ${baseline}, so a failing mutation proves nothing`);
  process.exit(1);
}

const vacuous = [];
const invalid = [];
for (const [index, site] of sites.entries()) {
  const mutated = `${source.slice(0, site.at)}/ZZ_NEVER_ZZ/g${source.slice(site.at + site.literal.length)}`;
  writeFileSync(mutatedPath, mutated, 'utf8');
  try {
    if (!parses(mutatedPath)) {
      invalid.push(site);
      if (verbose) console.log(`  ${index + 1}/${sites.length} line ${site.line}: mutation does not parse, skipped`);
      continue;
    }
    const exit = suiteExitCode();
    if (exit === 0) vacuous.push(site);
    if (verbose) console.log(`  ${index + 1}/${sites.length} line ${site.line}: exit ${exit}`);
  } finally {
    try { unlinkSync(mutatedPath); } catch { /* already gone */ }
  }
}

console.log(`${sites.length} site(s) tested, ${vacuous.length} vacuous, ${invalid.length} mutation(s) skipped as unparsable`);
for (const site of vacuous) console.log(`FAIL line ${site.line} passes with a never-matching ${site.literal}`);
for (const site of invalid) console.log(`skip line ${site.line} could not be mutated in place`);
process.exit(vacuous.length === 0 ? 0 : 1);
