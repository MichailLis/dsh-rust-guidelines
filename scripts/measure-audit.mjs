#!/usr/bin/env node
/**
 * Measure the audit against real crate sources on this machine.
 *
 * Every quality number in docs/DEVELOPMENT.md comes from here, so it can be reproduced
 * instead of trusted. Two details decide whether the result is honest:
 *
 * - Each file is audited under its own agent id. The two-refusals-per-turn fuse
 *   caps how often a turn may refuse, so a corpus measured under one agent
 *   reports roughly a third of the real refusal rate.
 * - A finding is a line shaped `<path>:<line> — M-RULE`, or `<path> — M-RULE` when
 *   the audit saw a fragment and therefore had no file line to name. Both the
 *   refusal text and the advisory text are read: a refusal reports its findings in
 *   `feedback`, so reading only `additionalContexts` hides every blocking rule.
 *   The message also lists the rules worth checking for that file kind, and counting
 *   those identifiers inflates the busiest rule several-fold.
 *
 * Usage: node scripts/measure-audit.mjs [--limit <files>] [--deep]
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { apply } from '../index.js';
import { findingIds } from './count-findings.mjs';

/** Files larger than this are skipped by the plugin, so they are skipped here. */
const MAX_BYTES = 200 * 1024;

function parseArgs(argv) {
  const options = { limit: 1500 };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--limit') {
      const value = Number(argv[index + 1]);
      if (Number.isFinite(value) && value > 0) options.limit = Math.floor(value);
      index += 1;
    } else if (flag === '--deep') {
      options.limit = Number.POSITIVE_INFINITY;
    } else if (flag === '--help' || flag === '-h') {
      options.limit = 0;
    }
  }
  return options;
}

/** Every `.rs` file under the cargo registry sources. */
function corpus(limit) {
  const root = join(homedir(), '.cargo', 'registry', 'src');
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 6 || found.length >= limit) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.length >= limit) return;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.name.endsWith('.rs')) found.push(full);
    }
  };
  walk(root, 0);
  return found;
}

/** A harness that runs only the Host half, with no projections and no session. */
function harness(config) {
  const handlers = [];
  apply(
    {
      logger: { warn: () => {}, info: () => {} },
      effect: (run) => run(),
      on: (name, handler) => {
        if (name === 'tools/post-execute') handlers.push(handler);
        return () => {};
      },
      inject: () => undefined,
      sessions: { get: () => undefined },
    },
    config,
  );
  return (execution) => handlers[0](execution, { isError: false }, async () => ({ kind: 'accept' }));
}

const options = parseArgs(process.argv.slice(2));
if (options.limit === 0) {
  console.log('Usage: node scripts/measure-audit.mjs [--limit <files>] [--deep]');
  process.exit(0);
}

const post = harness({
  mode: 'off',
  audit: 'block',
  blockingRules: ['M-WEASEL-WORDS', 'M-LATEST-EDITION'],
  reminders: 'off',
  citations: 'off',
  syntax: 'off',
});

const files = corpus(options.limit);
if (files.length === 0) {
  console.log('No crate sources under ~/.cargo/registry/src; run `cargo fetch` in a project first.');
  process.exit(0);
}

const perRule = new Map();
const refused = [];
const refusedRules = new Set();
let analysed = 0;
let advised = 0;

for (const [index, file] of files.entries()) {
  let text;
  try {
    if (statSync(file).size > MAX_BYTES) continue;
    text = readFileSync(file, 'utf8');
  } catch {
    continue;
  }
  analysed += 1;
  const decision = await post({
    name: 'write',
    arguments: { file_path: file, content: text },
    callId: `m${index}`,
    agent: { id: `m${index}` },
  });

  const ids = findingIds(decision);
  for (const id of ids) perRule.set(id, (perRule.get(id) ?? 0) + 1);

  if (decision.kind === 'block') {
    refused.push(`${file.slice(-60)} (${decision.info?.reason ?? '?'})`);
    // Every rule a refusal names has to reach the table. Tracking them separately
    // turns the counting into something the run checks about itself: this is the
    // assertion that would have caught the refusal text being ignored.
    for (const id of String(decision.info?.reason ?? '').split(',')) {
      const trimmed = id.trim();
      if (trimmed !== '') refusedRules.add(trimmed);
    }
  } else if (ids.size > 0) advised += 1;
}

// The measurement checks its own table before printing it.
const missingFromTable = [...refusedRules].filter((id) => !perRule.has(id));
if (missingFromTable.length > 0) {
  console.error('');
  console.error(`the per-rule table is missing rules that refused a file: ${missingFromTable.join(', ')}`);
  console.error('the counter is not reading the text a refusal reports its findings in');
  process.exitCode = 1;
}

const share = (count) => `${((count / analysed) * 100).toFixed(2)}%`;
const pad = (value, width) => String(value).padStart(width);

console.log(`files analysed        ${pad(analysed, 6)}`);
console.log(`refused               ${pad(refused.length, 6)}  ${share(refused.length)}`);
console.log(`advisory only         ${pad(advised, 6)}  ${share(advised)}`);
console.log(`nothing to say        ${pad(analysed - refused.length - advised, 6)}  ${share(analysed - refused.length - advised)}`);
console.log('');
console.log('findings by rule (files):');
for (const [id, count] of [...perRule.entries()].sort((left, right) => right[1] - left[1])) {
  console.log(`  ${id.padEnd(26)} ${pad(count, 6)}  ${share(count)}`);
}
if (refused.length > 0) {
  console.log('');
  console.log('refused files:');
  for (const line of refused.slice(0, 10)) console.log(`  ${line}`);
  if (refused.length > 10) console.log(`  … and ${refused.length - 10} more`);
}
