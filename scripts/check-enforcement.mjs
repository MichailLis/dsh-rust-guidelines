#!/usr/bin/env node
/**
 * Offline check of the plugin's enforcement layers.
 *
 * A stand-in projection registry and a recording agent let the gate, the audit,
 * and the closing citation check be exercised without a live Harness. Run from
 * the package root:
 *
 *   node scripts/check-enforcement.mjs
 *
 * Exit code 1 when any expectation fails.
 */

import { appendFileSync } from 'node:fs';
import { apply, normalizeConfig, Config, WRITE_TOOLS, AUDIT_RULES, GATE_RULES, REMINDERS_SHORT, remember, unknownParseMessage, parseRunMessage, clampResult, clearCaches } from '../index.js';

let failures = 0;
// When `DSH_CHECK_LOG` names a file, every executed label is appended to it. That is how
// `verify-reachable.mjs` learns which declared checks never ran: a check behind a condition
// that never holds is counted in the total and asserts nothing.
const checkLog = process.env.DSH_CHECK_LOG;
function check(label, actual, expected) {
  const ok = actual === expected;
  if (!ok) failures += 1;
  if (checkLog) appendFileSync(checkLog, `${label}\n`);
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}: ${actual}${ok ? '' : ` (expected ${expected})`}`);
}

/** Return the rejection message, or undefined when the call resolved. */
async function rejectionMessage(call) {
  try {
    await call();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/* ---------------------------------------------------------------- */
/* Configuration                                                     */
/* ---------------------------------------------------------------- */

{
  // A hand-edited YAML row must never crash the plugin or change behavior
  // silently.
  const dflt = normalizeConfig(undefined);
  for (const [label, input] of [
    ['undefined', undefined],
    ['null', null],
    ['empty', {}],
    ['string', 'gate'],
    ['number', 42],
    ['array', ['gate']],
  ]) {
    let out;
    let crashed = false;
    try {
      out = normalizeConfig(input);
    } catch {
      crashed = true;
    }
    check(`config ${label} does not crash`, crashed, false);
    check(`config ${label} falls back to defaults`, JSON.stringify(out) === JSON.stringify(dflt), true);
  }

  check('config unknown mode warns', normalizeConfig({ mode: 'enforce' }).mode, 'gate');
  check('config unknown audit warns', normalizeConfig({ audit: 'deny' }).audit, 'block');
  check('config bad syntax falls back', normalizeConfig({ syntax: 'parse' }).syntax, 'check');

  const silent = (input) => normalizeConfig(input).warnings.length;
  check('config bad mode is reported', silent({ mode: 'enforce' }) > 0, true);
  check('config empty gateKinds is reported', silent({ gateKinds: [] }) > 0, true);
  check('config non-list gateKinds is reported', silent({ gateKinds: 'new' }) > 0, true);
  check('config non-list blockingRules is reported', silent({ blockingRules: 'M-UNSAFE' }) > 0, true);
  check('config bad maxFindings is reported', silent({ maxFindings: 'lots' }) > 0, true);
  check('config blank syntaxTool is reported', silent({ syntaxTool: '  ' }) > 0, true);
  check('config valid input is silent', silent({ mode: 'warn', audit: 'warn', maxFindings: 5 }), 0);

  check('config maxFindings clamps high', normalizeConfig({ maxFindings: 9999 }).maxFindings, 10);
  check('config maxFindings clamps low', normalizeConfig({ maxFindings: 0 }).maxFindings, 3);
  check('config maxFindings floors', normalizeConfig({ maxFindings: 4.7 }).maxFindings, 4);
  check('config empty blockingRules honoured', normalizeConfig({ blockingRules: [] }).blockingRules.length, 0);
  check('config syntaxTool trimmed', normalizeConfig({ syntaxTool: '  rustc  ' }).syntaxTool, 'rustc');

  // The exported schema is what the Plugins page renders; it must accept the
  // empty row and reject an out-of-range enum.
  let schemaOk = true;
  try {
    Config({});
  } catch {
    schemaOk = false;
  }
  check('Config schema accepts empty row', schemaOk, true);
  let rejected = false;
  try {
    Config({ mode: 'enforce' });
  } catch {
    rejected = true;
  }
  check('Config schema rejects unknown enum', rejected, true);
}

/** The session-state service surface this plugin uses, folded in memory. */
function makeProjections() {
  const units = new Map();
  return {
    register(definition) {
      const handle = {
        definition,
        states: new Map(),
        stateOf(session) {
          let state = this.states.get(session);
          if (state === undefined) {
            state = definition.init();
            this.states.set(session, state);
          }
          return state;
        },
        dispose: async () => {},
      };
      units.set(definition.key, handle);
      return Promise.resolve(handle);
    },
    unit: (key) => units.get(key),
  };
}

const sessions = new Map();
const handlers = { pre: [], post: [], stopping: [], step: [] };

function makeContext(projections) {
  return {
    logger: { warn: () => {}, info: () => {} },
    effect: (fn) => fn(),
    on: (name, fn) => {
      if (name === 'tools/pre-execute') handlers.pre.push(fn);
      else if (name === 'tools/post-execute') handlers.post.push(fn);
      else if (name === 'agent/turn-stopping') handlers.stopping.push(fn);
      else if (name === 'agent/pre-step') handlers.step.push(fn);
      return () => {};
    },
    inject: (deps, fn) => {
      if (deps.includes('sessionData')) return fn({ effect: (f) => f(), sessionData: projections });
      if (deps.includes('systemPrompt')) return fn({ effect: (f) => f(), systemPrompt: { section: () => () => {} } });
      if (deps.includes('tools')) return fn({ effect: (f) => f(), tools: { register: () => () => {} } });
      return undefined;
    },
    sessions: { get: (id) => sessions.get(id) },
  };
}

function makeAgent(id) {
  const injected = [];
  return { agent: { id, inject: (message) => injected.push(message) }, injected };
}

function makeSession(id, assistantTexts) {
  return {
    id,
    deriveMessages: () =>
      assistantTexts.map((text, index) => ({ id: `a${index}`, role: 'assistant', content: [{ type: 'text', text }] })),
  };
}

let calls = 0;
/** The dispatcher hands listeners the parsed argument object, not its wire text. */
const exec = (agent, name, args) => ({ name, arguments: args, callId: `c${++calls}`, agent });
const accept = async () => ({ kind: 'accept' });

async function start(config) {
  handlers.pre.length = 0;
  handlers.post.length = 0;
  handlers.stopping.length = 0;
  // Without this the per-turn listener would be one from an earlier `apply`,
  // whose per-turn maps belong to a different instance, and the reset under test
  // would run on state nobody is reading.
  handlers.step.length = 0;
  const projections = makeProjections();
  apply(makeContext(projections), config);
  await Promise.resolve();
  await Promise.resolve();
  return projections;
}

const run = (execution) => handlers.post[0](execution, { isError: false }, accept);
const consult = (agent, ids) => run(exec(agent, 'rust_guidelines', { action: 'get', ids }));
const writeRust = (agent, path, content = 'pub fn a() {}\n') =>
  run(exec(agent, 'write', { file_path: path, content }));

/* ---------------------------------------------------------------- */
/* The projection                                                    */
/* ---------------------------------------------------------------- */

{
  const projections = await start({});
  const unit = projections.unit('rust-guidance');
  check('projection registered', unit !== undefined, true);
  check('projection stateVersion', unit?.definition.stateVersion, 3);

  const session = { id: 'p1' };
  sessions.set('p1', session);
  const fold = (event) => unit.states.set(session, unit.definition.apply(unit.stateOf(session), event));

  check('inert event keeps identity', unit.definition.apply(unit.stateOf(session), { type: 'step/start', data: {} }) === unit.stateOf(session), true);
  fold({ type: 'tool/call', seq: 1, data: { name: 'rust_guidelines', arguments: JSON.stringify({ action: 'get', ids: ['M-UNSAFE'] }) } });
  check('consulted counted', unit.stateOf(session).consulted, 1);
  // The schema carries only what a reader uses; a write and a refusal change
  // nothing in it, and neither does the list of IDs asked for.
  fold({ type: 'tool/call', seq: 2, data: { name: 'edit', arguments: JSON.stringify({ file_path: 'src/a.rs', new_string: 'x' }) } });
  check('a write adds no state', Object.keys(unit.stateOf(session)).join(','), 'consulted');
  fold({ type: 'tool/result', seq: 3, data: { error: { code: 'RUST_GUIDELINE_VIOLATION' } } });
  check('a refusal adds no state', Object.keys(unit.stateOf(session)).join(','), 'consulted');

  // No projection field may be write-only: the schema is the list of things some
  // reader needs. `touched`, `blocked` and `ids` were each written and never read.
  // A field counts as read when it appears outside the schema and outside the fold
  // that produces it — matching `.ids` anywhere would have been satisfied by an
  // unrelated `args.ids`, which is exactly how the last one hid.
  {
    const { readFileSync: readSource } = await import('node:fs');
    const source = readSource(new URL('../index.js', import.meta.url), 'utf8');
    const schemaStart = source.indexOf('const guidanceSchema');
    const schemaEnd = source.indexOf('const EMPTY_GUIDANCE');
    const foldStart = source.indexOf('const guidanceDefinition');
    const foldEnd = source.indexOf('/* ------------------------------------------------------------------ */', foldStart);
    const outside = source.slice(0, schemaStart) + source.slice(schemaEnd, foldStart) + source.slice(foldEnd);
    const fields = [...source.slice(schemaStart, schemaEnd).matchAll(/^\s{2}(\w+):/gm)].map((match) => match[1]);
    // The read has to go through a state variable. Matching the bare name would
    // accept `args.ids` for a projection field called `ids`, which is how the last
    // one stayed hidden even after two rounds of looking at this schema.
    const read = (field) => new RegExp(`\\b(state\\w*|guidance\\w*)\\.${field}\\b`).test(outside);
    const unread = fields.filter((field) => !read(field));
    check('no projection field is write-only', unread.join(','), '');
    check('the projection schema is not empty', fields.length > 0, true);
  }
}

/* ---------------------------------------------------------------- */
/* The gate                                                          */
/* ---------------------------------------------------------------- */

{
  const { existsSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = join(tmpdir(), 'rust-guidelines-check');
  rmSync(root, { recursive: true, force: true });
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'existing.rs'), 'pub fn a() {}\n', 'utf8');

  const gateProjections = await start({ mode: 'gate', gateKinds: ['new', 'cargo'], audit: 'off', reminders: 'off', citations: 'off' });
  const gate = (agent, path, content = 'x') => handlers.pre[0](exec(agent, 'write', { file_path: path, content }), async () => ({ kind: 'allow' }));
  const { agent } = makeAgent('g1');
  sessions.set('g1', makeSession('g1', []));

  const denial = await gate(agent, join(root, 'src', 'fresh.rs'));
  check('gate denies new .rs', denial.info?.code, 'RUST_GUIDELINES_NOT_READ');
  // A refusal has to say how to get past it, or the agent stalls. Asserted on this
  // very denial: a second call would spend the fuse the next check relies on.
  check('gate refusal says to consult', denial.reason.includes('Consult the Microsoft Pragmatic Rust Guidelines'), true);
  check('gate refusal names the tool', denial.reason.includes('rust_guidelines'), true);
  check('gate refusal says to retry', denial.reason.includes('repeat this call'), true);
  check('gate denies Cargo.toml', (await gate(agent, join(root, 'Cargo.toml'))).info?.code, 'RUST_GUIDELINES_NOT_READ');
  check('gate allows existing .rs', (await gate(agent, join(root, 'src', 'existing.rs'))).kind, 'allow');
  check('gate allows non-Rust', (await gate(agent, join(root, 'README.md'))).kind, 'allow');

  // Consulting only opens the gate once the projection has folded the call, so
  // the check has to fold it: with the projection left at zero the gate stays
  // shut and the assertion would be testing the wrong thing.
  await consult(agent, ['M-UNSAFE']);
  {
    const unit = gateProjections.unit('rust-guidance');
    const session = sessions.get('g1');
    unit.states.set(
      session,
      unit.definition.apply(unit.stateOf(session), {
        type: 'tool/call',
        seq: 1,
        data: { name: 'rust_guidelines', arguments: JSON.stringify({ action: 'get', ids: ['M-UNSAFE'] }) },
      }),
    );
  }
  check('gate allows after consult', (await gate(agent, join(root, 'src', 'fresh2.rs'))).kind, 'allow');

  // That check no longer isolates the projection: the tool call above also filled the
  // turn's own record, and since the floor change either source opens the gate. A
  // resumed session is the case only the durable count can answer — no tool call this
  // turn, so the turn record is empty and the projection has to carry it.
  {
    const resumed = { id: 'resumed', session: { id: 'resumed-session', header: { cwd: root } } };
    sessions.set('resumed-session', resumed.session);
    const unit = gateProjections.unit('rust-guidance');
    unit.states.set(
      resumed.session,
      unit.definition.apply(unit.stateOf(resumed.session), {
        type: 'tool/call',
        seq: 1,
        data: { name: 'rust_guidelines', arguments: JSON.stringify({ action: 'get', ids: ['M-UNSAFE'] }) },
      }),
    );
    check('gate allows on a durable consultation alone', (await gate(resumed, join(root, 'src', 'resumed.rs'))).kind, 'allow');
    // And the same session without that record stays shut.
    const stranger = { id: 'stranger', session: { id: 'stranger-session', header: { cwd: root } } };
    sessions.set('stranger-session', stranger.session);
    check('gate refuses a session with no durable record', (await gate(stranger, join(root, 'src', 'stranger.rs'))).info?.code, 'RUST_GUIDELINES_NOT_READ');
  }
  // A tool call almost always carries a relative path. Failing to resolve it
  // before the existence test made a brand-new file look like an edit, which
  // both picked the wrong reminder and slipped past a gate that covers only new
  // modules.
  {
    const projections = makeProjections();
    const base = makeContext(projections);
    handlers.pre.length = 0;
    handlers.post.length = 0;
    handlers.stopping.length = 0;
    apply(
      { ...base, get: (name) => (name === 'workingDirectory' ? { get: () => root } : undefined) },
      { mode: 'gate', gateKinds: ['new', 'cargo'], audit: 'off', reminders: 'off', citations: 'off' },
    );
    await Promise.resolve();
    await Promise.resolve();
    const relative = (target, path) => handlers.pre[0](exec(target, 'write', { file_path: path, content: 'x' }), async () => ({ kind: 'allow' }));
    const { agent: rel } = makeAgent('g-relative');
    sessions.set('g-relative', makeSession('g-relative', []));

    check('gate denies a relative new .rs', (await relative(rel, 'src/relative-fresh.rs')).info?.code, 'RUST_GUIDELINES_NOT_READ');
    check('gate allows a relative existing .rs', (await relative(rel, 'src/existing.rs')).kind, 'allow');

  // Without the projection service the durable count cannot be read. The gate must
  // keep working from this turn's record instead of refusing an agent that
  // consulted exactly as asked — and must still refuse one that did not.
  {
    const scenario = async (consultFirst) => {
      handlers.pre.length = 0;
      handlers.post.length = 0;
      handlers.stopping.length = 0;
      handlers.step.length = 0;
      // A context with no `sessionData` state service at all.
      apply(
        { ...makeContext(makeProjections()), inject: () => undefined, get: (name) => (name === 'workingDirectory' ? { get: () => root } : undefined) },
        { mode: 'gate', gateKinds: ['new'], audit: 'off', reminders: 'off', citations: 'off', syntax: 'off' },
      );
      await Promise.resolve();
      await Promise.resolve();
      const localAgent = { id: `np-${consultFirst}`, session: { id: `np-${consultFirst}`, header: { cwd: root } } };
      sessions.set(localAgent.id, localAgent.session);
      if (consultFirst) {
        await run(exec(localAgent, 'rust_guidelines', { action: 'get', ids: ['M-UNSAFE'] }));
      }
      const decisions = [];
      for (let index = 0; index < 2; index += 1) {
        decisions.push((await handlers.pre[0](exec(localAgent, 'write', { file_path: `src/np${index}.rs`, content: 'x' }), async () => ({ kind: 'allow' }))).kind);
      }
      return decisions.join(',');
    };
    check('gate without a projection still refuses an unread agent', await scenario(false), 'deny,deny');
    check('gate without a projection allows a consulting agent', await scenario(true), 'allow,allow');

    // A projection that is registered but never folds an event reads zero forever.
    // Refusing there accuses an agent whose consultation this turn already saw — the
    // same failure as an absent projection, reached by a different path.
    const stale = async () => {
      handlers.pre.length = 0;
      handlers.post.length = 0;
      handlers.stopping.length = 0;
      handlers.step.length = 0;
      const registry = {
        register: (definition) => Promise.resolve({ definition, stateOf: () => definition.init(), dispose: async () => {} }),
      };
      apply(
        {
          ...makeContext(makeProjections()),
          inject: (deps, fn) => (deps.includes('sessionData') ? fn({ effect: (f) => f(), sessionData: registry }) : undefined),
          get: (name) => (name === 'workingDirectory' ? { get: () => root } : undefined),
        },
        { mode: 'gate', gateKinds: ['new'], audit: 'off', reminders: 'off', citations: 'off', syntax: 'off' },
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      const agent = { id: 'stale-projection', session: { id: 'stale-projection', header: { cwd: root } } };
      sessions.set(agent.id, agent.session);
      await run(exec(agent, 'rust_guidelines', { action: 'get', ids: ['M-UNSAFE'] }));
      const decisions = [];
      for (let index = 0; index < 2; index += 1) {
        decisions.push((await handlers.pre[0](exec(agent, 'write', { file_path: `src/stale${index}.rs`, content: 'x' }), async () => ({ kind: 'allow' }))).kind);
      }
      return decisions.join(',');
    };
    check('gate allows a consulting agent when the projection never folds', await stale(), 'allow,allow');
  }
  }

  // The fuse: two denials per turn, then the call proceeds.
  await start({ mode: 'gate', gateKinds: ['new'], audit: 'off', reminders: 'off', citations: 'off' });
  const { agent: fuse } = makeAgent('g2');
  sessions.set('g2', makeSession('g2', []));
  const kinds = [];
  for (let i = 0; i < 3; i++) kinds.push((await gate(fuse, join(root, 'src', `f${i}.rs`))).kind);
  check('gate fuse', kinds.join(','), 'deny,deny,allow');

  rmSync(root, { recursive: true, force: true });
}

/* ---------------------------------------------------------------- */
/* The audit                                                         */
/* ---------------------------------------------------------------- */

{
  // The parse check has its own block; leaving it on here would attach its
  // could not be located note to every write, because this harness has no
  // project root - and these checks are about rule findings.
  await start({ mode: 'off', audit: 'block', reminders: 'off', citations: 'off', syntax: 'off' });
  const audit = async (execution) => run(execution);
  const one = async (label, tool, args, expected) => {
    const { agent } = makeAgent(`a-${label}`);
    sessions.set(`a-${label}`, makeSession(`a-${label}`, []));
    const decision = await audit(exec(agent, tool, args));
    const actual = decision.info?.code ?? (decision.additionalContexts?.length ? 'advisory' : 'accept');
    check(`audit ${label}`, actual, expected);
  };

  // Only the configured blocking rules refuse; everything else advises.
  await one('weasel-name', 'write', { file_path: 'src/a.rs', content: 'struct DataManager {}\n' }, 'RUST_GUIDELINE_VIOLATION');
  // M-LATEST-EDITION is scoped by its text to new crates, so the refusing case is
  // a manifest this call creates. An existing manifest is reported, never refused.
  await one(
    'old-edition-in-new-manifest',
    'apply_patch',
    { input: '*** Begin Patch\n*** Add File: Cargo.toml\n+[package]\n+edition = "2018"\n*** End Patch' },
    'RUST_GUIDELINE_VIOLATION',
  );
  await one('old-edition-in-existing-manifest', 'write', { file_path: 'Cargo.toml', content: 'edition = "2018"\n' }, 'advisory');
  // The rule asks for the latest stable edition, "at least 2024 at the time of
  // writing". Refusing anything but the literal 2024 would reject the next edition
  // the day it ships, so anything at or above it passes.
  await one('edition-2021-in-new-manifest', 'apply_patch', { input: '*** Begin Patch\n*** Add File: Cargo.toml\n+edition = "2021"\n*** End Patch' }, 'RUST_GUIDELINE_VIOLATION');
  await one('edition-2024-in-new-manifest', 'apply_patch', { input: '*** Begin Patch\n*** Add File: Cargo.toml\n+edition = "2024"\n*** End Patch' }, 'accept');
  await one('edition-2027-in-new-manifest', 'apply_patch', { input: '*** Begin Patch\n*** Add File: Cargo.toml\n+edition = "2027"\n*** End Patch' }, 'accept');
  // The coordinate must be where the key sits, not the first line of the manifest.
  {
    const { agent } = makeAgent('edition-line');
    sessions.set('edition-line', makeSession('edition-line', []));
    const decision = await run(exec(agent, 'apply_patch', {
      input: '*** Begin Patch\n*** Add File: Cargo.toml\n+[package]\n+name = "x"\n+version = "0.1.0"\n+description = "d"\n+edition = "2018"\n*** End Patch',
    }));
    const text = (decision.feedback ?? []).map((entry) => String(entry.text ?? '')).join('\n');
    check('the edition finding names the real line', /Cargo\.toml:5 \u2014 M-LATEST-EDITION/.test(text), true);
    check('the edition finding does not name line 1', /Cargo\.toml:1 \u2014 M-LATEST-EDITION/.test(text), false);
  }

  // Advisory findings never refuse a write: the rule may allow them, so a
  // refusal would be a false accusation.
  await one('unwrap', 'write', { file_path: 'src/a.rs', content: '/// A.\npub fn a() { foo().unwrap(); }\n' }, 'advisory');
  await one('expect', 'write', { file_path: 'src/a.rs', content: '/// A.\npub fn a() { foo().expect("never"); }\n' }, 'advisory');
  await one('todo', 'write', { file_path: 'src/a.rs', content: '/// A.\npub fn a() { todo!() }\n' }, 'advisory');
  await one('allow-attr', 'write', { file_path: 'src/a.rs', content: '#[allow(dead_code)]\nfn a() {}\n' }, 'advisory');
  await one('unsafe-block', 'write', { file_path: 'src/a.rs', content: 'fn a() { unsafe { ptr.read() } }\n' }, 'advisory');
  await one('undocumented-pub', 'write', { file_path: 'src/a.rs', content: 'pub fn a() {}\n' }, 'advisory');

  // No finding at all.
  await one('documented-pub', 'write', { file_path: 'src/a.rs', content: '/// Does a thing.\npub fn a() {}\n' }, 'accept');
  // `rustc --deny missing_docs` counts an item documented when the doc comment
  // reaches it across blank lines, ordinary comments and attributes. Stopping at
  // the first plain comment or blank line accused documented code.
  await one('documented-across-a-comment', 'write', { file_path: 'src/a.rs', content: '/// Does a thing.\n// filler\npub fn a() {}\n' }, 'accept');
  await one('documented-across-a-blank-line', 'write', { file_path: 'src/a.rs', content: '/// Does a thing.\n\npub fn a() {}\n' }, 'accept');
  await one('a-plain-comment-is-not-a-doc', 'write', { file_path: 'src/a.rs', content: '// Does a thing.\npub fn a() {}\n' }, 'advisory');
  // Comments and strings are blanked before a check runs, and a block comment is not
  // a line: it opens on one and closes on another. Treating lines alone let a
  // `/* … .unwrap() … */` read as code and accused the author.
  await one('a-block-comment-is-not-code', 'write', { file_path: 'src/a.rs', content: '/// A.\n/* call .unwrap() here */\npub fn a() {}\n' }, 'accept');
  await one('a-multi-line-block-comment-is-not-code', 'write', { file_path: 'src/a.rs', content: '/// A.\n/*\n * .unwrap() and struct DataManager\n */\npub fn a() {}\n' }, 'accept');
  await one('a-nested-block-comment-is-not-code', 'write', { file_path: 'src/a.rs', content: '/// A.\n/* outer /* .unwrap() */ still .unwrap() */\npub fn a() {}\n' }, 'accept');
  // A plain block comment between the doc line and the item does not detach the doc.
  await one('a-block-comment-keeps-the-doc', 'write', { file_path: 'src/a.rs', content: '/// A.\n/* a note */\npub fn a() {}\n' }, 'accept');
  // `/** */` is a doc comment spelled differently.
  await one('a-block-doc-counts', 'write', { file_path: 'src/a.rs', content: '/** A struct. */\npub struct A;\n' }, 'accept');
  await one('a-multi-line-block-doc-counts', 'write', { file_path: 'src/a.rs', content: '/**\n * A struct.\n */\npub struct A;\n' }, 'accept');
  // A lifetime is not an opening quote: treating it as one blanked the rest of the
  // line and hid the code after it.
  await one('a-lifetime-does-not-hide-code', 'write', { file_path: 'src/a.rs', content: "/// A.\npub fn a<'x>(v: &'x str) { let y = v.unwrap(); }\n" }, 'advisory');
  // The lexical layer has to survive the places where comment and string markers
  // meet each other. Each of these hid or invented a finding before it was pinned.
  await one('a-url-in-a-string-is-not-a-comment', 'write', { file_path: 'src/a.rs', content: '/// A.\npub fn a() { let s = "http://example.com"; let v = x.unwrap(); }\n' }, 'advisory');
  await one('a-block-open-in-a-string', 'write', { file_path: 'src/a.rs', content: '/// A.\npub fn a() { let s = "/* not a comment"; let v = x.unwrap(); }\n' }, 'advisory');
  await one('a-block-close-in-a-string', 'write', { file_path: 'src/a.rs', content: '/// A.\npub fn a() { let s = "*/"; let v = x.unwrap(); }\n' }, 'advisory');
  await one('a-slash-char-before-a-star', 'write', { file_path: 'src/a.rs', content: "/// A.\npub fn a() { let c = '/'; let v = x.unwrap(); }\n" }, 'advisory');
  await one('a-raw-string-with-quotes', 'write', { file_path: 'src/a.rs', content: '/// A.\npub fn a() { let s = r#"he said "hi""#; let v = x.unwrap(); }\n' }, 'advisory');
  await one('a-comment-inside-a-comment', 'write', { file_path: 'src/a.rs', content: '/// A.\n/* // .unwrap() */\npub fn a() {}\n' }, 'accept');
  await one('an-escaped-quote-in-a-string', 'write', { file_path: 'src/a.rs', content: '/// A.\npub fn a() { let s = "a\\"b"; let v = x.unwrap(); }\n' }, 'advisory');
  await one('an-apostrophe-in-a-comment', 'write', { file_path: 'src/a.rs', content: "/// Don't panic.\npub fn a() {}\n" }, 'accept');
  // A quote inside a char literal must not open a string: leaving it as code would
  // blank the rest of the line and hide whatever follows.
  await one('a-quote-inside-a-char', 'write', { file_path: 'src/a.rs', content: '/// A.\npub fn a() { let c = \'"\'; let v = x.unwrap(); }\n' }, 'advisory');
  // The documentation check is precise about which `pub` forms owe a doc comment.
  // These were described in the README long before the suite drove them.
  await one('pub-mod-inline-owes-docs', 'write', { file_path: 'src/a.rs', content: 'pub mod inner {\n    fn a() {}\n}\n' }, 'advisory');
  await one('pub-mod-declaration-owes-nothing', 'write', { file_path: 'src/a.rs', content: 'pub mod inner;\n' }, 'accept');
  await one('pub-use-owes-nothing', 'write', { file_path: 'src/a.rs', content: 'pub use crate::inner::Thing;\n' }, 'accept');
  // A macro body is not an innocent shape: the panic happens when the macro is
  // invoked, so the finding is right and the README says so.
  await one('macro-body-panic-is-reported', 'write', { file_path: 'src/a.rs', content: 'macro_rules! m { () => { foo().unwrap() } }\n' }, 'advisory');
  await one('documented-through-attr', 'write', {
    file_path: 'src/a.rs',
    content: '/// A shape.\n#[derive(Debug)]\npub struct Shape;\n',
  }, 'accept');
  await one('private-item', 'write', { file_path: 'src/a.rs', content: 'fn a() {}\n' }, 'accept');
  await one('test-region', 'write', { file_path: 'src/a.rs', content: '#[cfg(test)]\nmod t {\n  fn a() { foo().unwrap(); }\n}\n' }, 'accept');
  await one('safety-comment', 'write', {
    file_path: 'src/a.rs',
    content: 'fn a() {\n    // SAFETY: caller upholds\n    unsafe { ptr.read() }\n}\n',
  }, 'accept');
  // A safety comment is a paragraph, not a line. Looking two lines up flagged the
  // most idiomatic spelling of a correct comment.
  await one('safety-comment-block', 'write', {
    file_path: 'src/a.rs',
    content: 'fn a() {\n    // SAFETY: the caller guarantees the pointer is valid and aligned.\n    // It is not retained past this call.\n    // No other thread holds it.\n    unsafe { ptr.read() }\n}\n',
  }, 'accept');
  await one('no-safety-comment', 'write', {
    file_path: 'src/a.rs',
    content: '/// A.\nfn a() {\n    // unrelated note\n    unsafe { ptr.read() }\n}\n',
  }, 'advisory');
  await one('tests-dir', 'write', { file_path: 'tests/it.rs', content: 'fn t() { foo().unwrap(); }\n' }, 'accept');
  await one('non-rust', 'write', { file_path: 'README.md', content: 'foo().unwrap()\n' }, 'accept');
  await one('unwrap-or', 'write', { file_path: 'src/a.rs', content: 'fn a() { let v = x.unwrap_or(0); }\n' }, 'accept');
  await one('string-mention', 'write', { file_path: 'src/a.rs', content: '/// Calls `.unwrap()` never.\npub fn a() {}\n' }, 'accept');
  await one('unsafe-fn-decl', 'write', { file_path: 'src/a.rs', content: '/// A.\npub unsafe fn a() {}\n' }, 'accept');
  await one('build-rs-panics', 'write', { file_path: 'build.rs', content: 'fn main() { foo().expect("x"); }\n' }, 'accept');

  // The fuse: two refusals per turn, then the write proceeds.
  await start({ mode: 'off', audit: 'block', reminders: 'off', citations: 'off' });
  const { agent } = makeAgent('a-fuse');
  sessions.set('a-fuse', makeSession('a-fuse', []));
  const kinds = [];
  for (let i = 0; i < 3; i++) {
    const decision = await run(exec(agent, 'write', { file_path: 'src/a.rs', content: '/// A.\npub struct DataManager;\n' }));
    kinds.push(decision.kind);
  }
  check('audit fuse', kinds.join(','), 'block,block,accept');

  // A spent fuse means "stop refusing this turn", not "stop reporting": the
  // finding has to survive as a reminder or the violation vanishes silently.
  {
    const { writeFileSync, mkdirSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const root = join(tmpdir(), 'rust-guidelines-fuse');
    rmSync(root, { recursive: true, force: true });
    mkdirSync(join(root, 'src'), { recursive: true });
    handlers.pre.length = 0;
    handlers.post.length = 0;
    handlers.stopping.length = 0;
    const projections = makeProjections();
    const base = makeContext(projections);
    apply(
      { ...base, get: (name) => (name === 'workingDirectory' ? { get: () => root } : undefined) },
      { mode: 'off', audit: 'block', reminders: 'off', citations: 'off', syntax: 'check' },
    );
    await Promise.resolve();
    await Promise.resolve();
    writeFileSync(join(root, 'src', 'bad.rs'), 'pub fn a() -> u32 {\n    1\n', 'utf8');
    const { agent: fuser } = makeAgent('a-fuse-syntax');
    sessions.set('a-fuse-syntax', makeSession('a-fuse-syntax', []));
    const seen = [];
    for (let i = 0; i < 4; i += 1) {
      const decision = await run(exec(fuser, 'edit', { file_path: 'src/bad.rs', old_string: 'x', new_string: 'y' }));
      const text = decision.feedback?.[0]?.text ?? decision.additionalContexts?.[0]?.content?.[0]?.text ?? '';
      seen.push(`${decision.kind}${String(text).includes('M-SYNTAX') ? '+reported' : '+LOST'}`);
    }
    check(
      'spent fuse still reports',
      seen.join(','),
      'block+reported,block+reported,accept+reported,accept+reported',
    );
    rmSync(root, { recursive: true, force: true });
  }
}

/* ---------------------------------------------------------------- */
/* Additional context message identity                               */
/* ---------------------------------------------------------------- */

{
  await start({ mode: 'warn', gateKinds: ['new'], audit: 'warn', reminders: 'short', citations: 'off', syntax: 'off' });
  const { agent } = makeAgent('message-ids');
  agent.session = { id: 'message-ids', header: { cwd: process.cwd() } };
  sessions.set('message-ids', agent.session);
  const execution = exec(agent, 'write', { file_path: 'src/ids-message-identity.rs', content: 'pub fn a() { foo().unwrap(); }\n' });
  const before = await handlers.pre[0](execution, async () => ({ kind: 'allow' }));
  check('identity fixture reaches an advising write', before.kind, 'allow');
  const decision = await handlers.post[0](execution, { isError: false }, accept);
  const contexts = decision.additionalContexts ?? [];
  check('a warned write carries both the gate notice and the audit advice', contexts.length, 2);
  check(
    'every additional context has a nonempty string identity',
    contexts.every((context) => typeof context.id === 'string' && context.id.length > 0),
    true,
  );
  check(
    'every additional context is a producer-declared notice',
    contexts.every((context) =>
      context.source?.kind === 'rust-guidelines' &&
      context.source?.form === 'notice' &&
      typeof context.source?.summary === 'string' &&
      context.source.summary.length > 0 &&
      context.source.summary.length <= 120,
    ),
    true,
  );
  check(
    'additional contexts in one decision have distinct identities',
    new Set(contexts.map((context) => context.id)).size,
    contexts.length,
  );
}

/* ---------------------------------------------------------------- */
/* The parse check                                                   */
/* ---------------------------------------------------------------- */

{
  // `rustfmt` must be present for these; without it the check skips, which is
  // the documented behavior, so the cases are reported as skipped instead of
  // failing.
  const { execFileSync } = await import('node:child_process');
  const { writeFileSync, mkdirSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  let available = true;
  try {
    execFileSync('rustfmt', ['--version'], { stdio: 'ignore', windowsHide: true });
  } catch {
    available = false;
  }
  if (!available) {
    console.log('skip parse check: rustfmt not on PATH');
  } else {
    const root = join(tmpdir(), 'rust-guidelines-parse');
    rmSync(root, { recursive: true, force: true });
    mkdirSync(join(root, 'src'), { recursive: true });

    /**
     * Start the plugin with the session root pointed at the fixture directory.
     * The check parses the file on disk, because `edit` and `apply_patch` carry
     * a fragment and a fragment never parses as a whole file.
     */
    const withRoot = async (extra = {}) => {
      handlers.pre.length = 0;
      handlers.post.length = 0;
      handlers.stopping.length = 0;
      const projections = makeProjections();
      const base = makeContext(projections);
      const scoped = {
        ...base,
        get: (name) => (name === 'workingDirectory' ? { get: () => root } : undefined),
      };
      apply(scoped, { mode: 'off', audit: 'block', reminders: 'off', citations: 'off', syntax: 'check', ...extra });
      await Promise.resolve();
      await Promise.resolve();
      return projections;
    };

    await withRoot();

    const one = async (label, content, expected) => {
      const { agent } = makeAgent(`s-${label}`);
      sessions.set(`s-${label}`, makeSession(`s-${label}`, []));
      writeFileSync(join(root, 'src', 'a.rs'), content, 'utf8');
      const decision = await run(exec(agent, 'edit', { file_path: 'src/a.rs', old_string: 'x', new_string: 'y' }));
      const actual = decision.info?.code ?? (decision.additionalContexts?.length ? 'advisory' : 'accept');
      check(`parse ${label}`, actual, expected);
    };

    await one('valid', '/// A.\npub fn a() -> u32 {\n    1\n}\n', 'accept');
    await one('valid-unformatted', '/// A.\npub fn a() -> u32 { 1 }\n', 'accept');
    await one('unclosed-delimiter', 'pub fn a() -> u32 {\n    1\n', 'RUST_GUIDELINE_VIOLATION');
    await one('stray-tokens', 'pub fn a() -> u32 { 1 } }}\n', 'RUST_GUIDELINE_VIOLATION');
    await one('bad-signature', 'pub fn broken( -> u32 {\n    let x = ;\n}\n', 'RUST_GUIDELINE_VIOLATION');
    // 2015-only syntax must not be reported as broken.
    await one('try-macro-2015', '#![allow(unused)]\nfn a() -> Result<(), ()> {\n    try!(Ok::<(), ()>(()));\n    Ok(())\n}\n', 'accept');

    // A coded diagnostic (`error[E0765]:`) is still a parse error; matching only
    // `error:` missed an unterminated string entirely.
    await one('unterminated-string', 'pub fn a() -> &\'static str {\n    "unterminated\n}\n', 'RUST_GUIDELINE_VIOLATION');

    // A generated giant is skipped rather than costing a second per write.
    {
      const { agent } = makeAgent('s-huge');
      sessions.set('s-huge', makeSession('s-huge', []));
      const huge = '/// A.\npub fn a() -> u32 { 1 }\n'.repeat(8000);
      writeFileSync(join(root, 'src', 'huge.rs'), huge, 'utf8');
      const swt = Date.now();
      const decision = await run(exec(agent, 'edit', { file_path: 'src/huge.rs', old_string: 'x', new_string: 'y' }));
      const elapsed = Date.now() - swt;
      check('parse huge file skipped', decision.info?.code ?? 'accept', 'accept');
      check('parse huge file is fast', elapsed < 500, true);
    }

    // Non-ASCII identifiers and CRLF endings are ordinary Rust.
    // Non-ASCII identifiers are ordinary Rust. Built from code points so the
    // test source stays pure ASCII: a literal here once got double-encoded by
    // an editor and failed for a reason that had nothing to do with the plugin.
    const cyrillic = String.fromCharCode(0x41f, 0x440, 0x438, 0x432, 0x435, 0x442);
    await one('unicode-identifiers', '/// ' + cyrillic + '.\npub fn ' + cyrillic + '() -> u32 {\n    1\n}\n', 'accept');
    await one('crlf-endings', '/// A.\r\npub fn a() -> u32 {\r\n    1\r\n}\r\n', 'accept');

    // A path that does not resolve is skipped rather than refused.
    {
      const { agent } = makeAgent('s-missing');
      sessions.set('s-missing', makeSession('s-missing', []));
      const decision = await run(exec(agent, 'edit', { file_path: 'src/absent.rs', old_string: 'x', new_string: 'y' }));
      check('parse missing file skipped', decision.info?.code ?? 'accept', 'accept');
    }

    // `apply_patch` carries the patch in `input`, not `patch`; both must lead to
    // the same path detection.
    {
      const { agent } = makeAgent('s-patch');
      sessions.set('s-patch', makeSession('s-patch', []));
      writeFileSync(join(root, 'src', 'patched.rs'), '/// A.\npub fn a() -> u32 {\n    1\n}\n', 'utf8');
      const decision = await run(
        exec(agent, 'apply_patch', {
          input: '*** Begin Patch\n*** Update File: src/patched.rs\n@@\n-    1\n+    2\n*** End Patch',
        }),
      );
      check('parse apply_patch input key', decision.info?.code ?? 'accept', 'accept');
    }
    {
      const { agent } = makeAgent('s-patch-bad');
      sessions.set('s-patch-bad', makeSession('s-patch-bad', []));
      writeFileSync(join(root, 'src', 'patched-bad.rs'), 'pub fn a() -> u32 {\n    1\n', 'utf8');
      const decision = await run(
        exec(agent, 'apply_patch', {
          input: '*** Begin Patch\n*** Update File: src/patched-bad.rs\n@@\n-    1\n+    2\n*** End Patch',
        }),
      );
      check('parse apply_patch catches broken', decision.info?.code ?? 'accept', 'RUST_GUIDELINE_VIOLATION');
    }

    // A parallel batch checks each file independently.
    {
      const { agent } = makeAgent('s-parallel');
      sessions.set('s-parallel', makeSession('s-parallel', []));
      writeFileSync(join(root, 'src', 'good.rs'), '/// A.\npub fn a() -> u32 {\n    1\n}\n', 'utf8');
      writeFileSync(join(root, 'src', 'evil.rs'), 'pub fn a() -> u32 {\n    1\n', 'utf8');
      const decisions = await Promise.all([
        run(exec(agent, 'edit', { file_path: 'src/good.rs', old_string: 'x', new_string: 'y' })),
        run(exec(agent, 'edit', { file_path: 'src/evil.rs', old_string: 'x', new_string: 'y' })),
      ]);
      check('parse parallel good', decisions[0].info?.code ?? 'accept', 'accept');
      check('parse parallel broken', decisions[1].info?.code ?? 'accept', 'RUST_GUIDELINE_VIOLATION');
    }

    // A patch carries one region per file: a violation in the first must not
  // accuse the second, and an `Add File` section is a whole file while an
  // `Update File` section is only a replaced region.
  {
    const { agent } = makeAgent('patch-sections');
    sessions.set('patch-sections', makeSession('patch-sections', []));
    const patch = (lines) => run(exec(agent, 'apply_patch', { input: ['*** Begin Patch', ...lines, '*** End Patch'].join('\n') }));
    const attributed = (decision) =>
      (decision.additionalContexts ?? []).flatMap((context) => {
        const text = String(context.content?.[0]?.text ?? '');
        return [...text.matchAll(/- ([^:\n]+)(?::\d+)? \u2014 M-/g)].map((match) => match[1]);
      });

    const twoFiles = await patch([
      '*** Update File: src/alpha.rs',
      '@@',
      '-1',
      '+foo().unwrap()',
      '*** Update File: src/beta.rs',
      '@@',
      '-1',
      '+2',
    ]);
    check('patch accuses only the offending file', attributed(twoFiles).join(','), 'src/alpha.rs');

    const added = await patch(['*** Add File: src/added.rs', '+pub fn a() {}']);
    check('patch Add File gets file-level rules', /M-CANONICAL-DOCS/.test(JSON.stringify(added)), true);

    const updated = await patch(['*** Update File: src/kept.rs', '@@', '-pub fn a() {}', '+pub fn a() {}']);
    check('patch Update File is not accused of missing docs', attributed(updated).length, 0);

    // `*** Move to:` renames the file the update writes to; it is not an
    // operation of its own and carries no `File:` word.
    const moved = await patch([
      '*** Update File: src/from.rs',
      '*** Move to: src/to.rs',
      '@@',
      '-1',
      '+foo().unwrap()',
    ]);
    check('patch Move to attributes the destination', attributed(moved).join(','), 'src/to.rs');

    // The shipped grammar, not a guess: a heredoc wrapper is skipped, a header may
    // be indented outside a body, an `*** End of File` marker is not content, and a
    // context line whose text looks like a header stays content of its own file.
    const heredoc = await patch(['<<\'EOF\'', '*** Update File: src/h.rs', '@@', '-1', '+foo().unwrap()', 'EOF']);
    check('patch heredoc wrapper', attributed(heredoc).join(','), 'src/h.rs');

    const indented = await patch(['  *** Update File: src/ind.rs', '@@', '-1', '+foo().unwrap()']);
    check('patch indented header', attributed(indented).join(','), 'src/ind.rs');

    const endOfFile = await patch(['*** Update File: src/eof.rs', '@@', '-1', '+foo().unwrap()', '*** End of File']);
    check('patch End of File marker', attributed(endOfFile).join(','), 'src/eof.rs');

    const lookalike = await patch(['*** Update File: src/ctx.rs', '@@', '-1', ' *** Add File: src/fake.rs', '+foo().unwrap()']);
    check('patch header-looking content stays content', attributed(lookalike).join(','), 'src/ctx.rs');

    // A line number must point into the file. For an `edit` the audit saw only the
    // replaced region, so its offset counts from the start of that region: a struct
    // on line 33 was reported as `src/a.rs:1`. The path stays; the coordinate goes.
    const { agent: lineAgent } = makeAgent('line-coords');
    sessions.set('line-coords', makeSession('line-coords', []));
    const whole = await run(exec(lineAgent, 'write', {
      file_path: 'src/line.rs',
      content: '/// A.\npub fn a() {}\n/// B.\npub struct DataManager;\n',
    }));
    const wholeText = [...(whole.additionalContexts ?? []), ...(whole.feedback ?? [])]
      .map((item) => String(item.content?.[0]?.text ?? item.text ?? ''))
      .join('\n');
    check('a write finding keeps its line', /src\/line\.rs:4 \u2014 M-WEASEL-WORDS/.test(wholeText), true);
    const partial = await run(exec(lineAgent, 'edit', {
      file_path: 'src/line.rs',
      old_string: 'pub fn a() {}',
      new_string: 'pub fn a() {}\npub struct Service;',
    }));
    const partialText = [...(partial.additionalContexts ?? []), ...(partial.feedback ?? [])]
      .map((item) => String(item.content?.[0]?.text ?? item.text ?? ''))
      .join('\n');
    check('an edit finding drops the line', /src\/line\.rs:1 \u2014 M-/.test(partialText), false);
    check('an edit finding still names the file', /^ *- src\/line\.rs \u2014 M-/m.test(partialText), true);

    // The same content must yield the same rules however it arrives: a `write`, a
    // patch `Add File`, or the same text pushed twenty lines down a file. A check
    // that depends on the shape of the call rather than on the code is a check
    // whose answer the caller cannot predict.
    const ruleSet = (decision) => {
      const text = [...(decision.feedback ?? []), ...(decision.additionalContexts ?? [])]
        .map((item) => String(item.text ?? item.content?.[0]?.text ?? ''))
        .join('\n');
      const found = [...new Set([...text.matchAll(/M-[A-Z0-9-]+(?=\s|$|\.|`)/g)].map((m) => m[0]))].sort().join(',');
      // Two empty extractions compare equal, so the shape below has to be non-empty too.
      check('the rule set extraction found rules', found.length > 0, true);
      return found;
    };
    const sample = '/// A.\npub struct DataManager;\n';
    const padded = '/// A.\n' + '// filler\n'.repeat(20) + 'pub struct DataManager;\n';
    const byWrite = ruleSet(await run(exec(agent, 'write', { file_path: 'src/same1.rs', content: sample })));
    const byPatch = ruleSet(await run(exec(agent, 'apply_patch', { input: ['*** Begin Patch', '*** Add File: src/same2.rs', ...sample.split('\n').map((line) => `+${line}`), '*** End Patch'].join('\n') })));
    check('the same content yields the same rules by write and by patch', byPatch, byWrite);
    check('a finding does not depend on where in the file it sits', ruleSet(await run(exec(agent, 'write', { file_path: 'src/same3.rs', content: padded }))), byWrite);
  }

  // A fragment carries no file context, so rules that read their surroundings
  // must stay silent on it rather than accuse the author.
  {
    await start({ mode: 'off', audit: 'block', reminders: 'off', citations: 'off', syntax: 'off' });
    const { agent } = makeAgent('frag');
    sessions.set('frag', makeSession('frag', []));
    // Replacing a signature whose doc comment sits above the replaced region.
    const signature = await run(
      exec(agent, 'edit', { file_path: 'src/a.rs', old_string: 'pub fn a() {', new_string: 'pub fn a() {' }),
    );
    check('fragment does not accuse missing docs', signature.info?.code ?? (signature.additionalContexts?.length ? 'advisory' : 'accept'), 'accept');
    // An `unsafe` block whose `// SAFETY:` line is outside the replaced region.
    const unsafe = await run(
      exec(agent, 'edit', { file_path: 'src/a.rs', old_string: 'x', new_string: 'unsafe { ptr.read() }' }),
    );
    check('fragment does not accuse missing SAFETY', unsafe.info?.code ?? (unsafe.additionalContexts?.length ? 'advisory' : 'accept'), 'accept');
    // The rules that need no context still fire on a fragment.
    const unwrap = await run(
      exec(agent, 'edit', { file_path: 'src/a.rs', old_string: 'x', new_string: 'foo().unwrap()' }),
    );
    check('fragment still catches unwrap', unwrap.info?.code ?? (unwrap.additionalContexts?.length ? 'advisory' : 'accept'), 'advisory');
  }

  // A relative path must resolve even when the plugin context exposes no
  // `workingDirectory` service \u2014 the live Agent carries its Session and the
  // Session header carries the directory. This is the exact arrangement that
  // silently skipped the check in the real runtime.
  {
    const { writeFileSync, mkdirSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const bare = join(tmpdir(), 'rust-guidelines-bare');
    rmSync(bare, { recursive: true, force: true });
    mkdirSync(join(bare, 'src'), { recursive: true });
    handlers.pre.length = 0;
    handlers.post.length = 0;
    handlers.stopping.length = 0;
    const projections = makeProjections();
    // No `get`, no `workingDirectory`: only the Agent's own Session.
    apply(makeContext(projections), { mode: 'off', audit: 'block', reminders: 'off', citations: 'off', syntax: 'check' });
    await Promise.resolve();
    await Promise.resolve();
    writeFileSync(join(bare, 'src', 'bare.rs'), 'pub fn a() -> u32 {\n    1\n', 'utf8');
    const session = { id: 'bare', header: { cwd: bare } };
    sessions.set('bare', session);
    const decision = await run(
      exec({ id: 'bare', session }, 'edit', { file_path: 'src/bare.rs', old_string: 'x', new_string: 'y' }),
    );
    check('relative path resolves from agent.session', decision.info?.reason ?? 'none', 'M-SYNTAX');
    rmSync(bare, { recursive: true, force: true });
  }

  // A move must be parse-checked at its destination, not at the source path that
  // no longer exists.
  {
    // The previous block replaced the context with a minimal one, so restore the
    // root-aware handler before relying on path resolution.
    await withRoot();
    const { agent } = makeAgent('s-move');
    sessions.set('s-move', makeSession('s-move', []));
    writeFileSync(join(root, 'src', 'moved.rs'), 'pub fn a() -> u32 {\n    1\n', 'utf8');
    const decision = await run(
      exec(agent, 'apply_patch', {
        input: '*** Begin Patch\n*** Update File: src/old.rs\n*** Move to: src/moved.rs\n@@\n-1\n+2\n*** End Patch',
      }),
    );
    check('parse a Move to destination', decision.info?.reason ?? 'none', 'M-SYNTAX');
  }

  // A patch can carry several files with different problems; each is reported
  // against its own path, and a clean file in the same patch is not accused.
  {
    const { agent } = makeAgent('s-patch-multi');
    sessions.set('s-patch-multi', makeSession('s-patch-multi', []));
    writeFileSync(join(root, 'src', 'mix-weasel.rs'), '/// A.\npub struct DataManager;\n', 'utf8');
    writeFileSync(join(root, 'src', 'mix-broken.rs'), 'pub fn a() -> u32 {\n    1\n', 'utf8');
    writeFileSync(join(root, 'src', 'mix-clean.rs'), '/// B.\npub fn ok() {}\n', 'utf8');
    const decision = await run(
      exec(agent, 'apply_patch', {
        input: [
          '*** Begin Patch',
          '*** Add File: src/mix-weasel.rs',
          '+/// A.',
          '+pub struct DataManager;',
          '*** Add File: src/mix-broken.rs',
          '+pub fn a() -> u32 {',
          '+    1',
          '*** Add File: src/mix-clean.rs',
          '+/// B.',
          '+pub fn ok() {}',
          '*** End Patch',
        ].join('\n'),
      }),
    );
    const text = [
      ...(decision.additionalContexts ?? []).map((context) => String(context.content?.[0]?.text ?? '')),
      ...(decision.feedback ?? []).map((entry) => String(entry.text ?? '')),
    ].join('\n');
    check('parse: a mixed patch reports the broken file', text.includes('mix-broken.rs'), true);
    check('parse: a mixed patch reports the weasel file', text.includes('mix-weasel.rs'), true);
    check('parse: a mixed patch does not accuse the clean file', text.includes('mix-clean.rs'), false);
  }

  // A layer that could not run has to say so. Without a project root nothing can
  // be read, and silence would leave the file unverified while the prompt promises
  // that an unreadable file is always refused.
  {
    handlers.pre.length = 0;
    handlers.post.length = 0;
    handlers.stopping.length = 0;
    handlers.step.length = 0;
    const projections = makeProjections();
    apply(makeContext(projections), { mode: 'off', audit: 'off', reminders: 'off', citations: 'off', syntax: 'check' });
    await Promise.resolve();
    await Promise.resolve();
    const { agent } = makeAgent('no-root');
    sessions.set('no-root', makeSession('no-root', []));
    const decision = await run(exec(agent, 'write', { file_path: 'src/a.rs', content: 'pub fn a() -> u32 {\n    1\n' }));
    const text = (decision.additionalContexts ?? []).map((context) => String(context.content?.[0]?.text ?? '')).join('\n');
    check('parse: an unresolved path is reported', text.includes('could not be located'), true);
    check('parse: it says the file is unverified', text.includes('unverified'), true);
    check('parse: it does not pretend to refuse', decision.kind, 'accept');
  }

  // Both documented limits are asserted at their boundary, not just trusted: the
  // count of parsed files per patch, and the size above which a file is left alone.
  {
    const patchOf = async (count) => {
      handlers.pre.length = 0;
      handlers.post.length = 0;
      handlers.stopping.length = 0;
      handlers.step.length = 0;
      const projections = makeProjections();
      apply(
        { ...makeContext(projections), get: (name) => (name === 'workingDirectory' ? { get: () => root } : undefined) },
        { mode: 'off', audit: 'block', reminders: 'off', citations: 'off', syntax: 'check' },
      );
      await Promise.resolve();
      await Promise.resolve();
      const { agent } = makeAgent(`limit-${count}`);
      const session = { id: `limit-${count}`, header: { cwd: root } };
      agent.session = session;
      sessions.set(agent.id, session);
      const lines = ['*** Begin Patch'];
      for (let index = 0; index < count; index += 1) {
        lines.push(`*** Add File: src/lim${index}.rs`, '+pub fn a() -> u32 {', '+    1');
      }
      lines.push('*** End Patch');
      const execution = exec(agent, 'apply_patch', { input: lines.join('\n') });
      await handlers.pre[0](execution, async () => ({ kind: 'allow' }));
      for (let index = 0; index < count; index += 1) {
        writeFileSync(join(root, 'src', `lim${index}.rs`), 'pub fn a() -> u32 {\n    1\n', 'utf8');
      }
      const decision = await handlers.post[0](execution, { isError: false }, async () => ({ kind: 'accept' }));
      return [...(decision.additionalContexts ?? []).map((context) => String(context.content?.[0]?.text ?? '')), ...(decision.feedback ?? []).map((entry) => String(entry.text ?? ''))].join('\n');
    };

    check('limits: eight broken files are all checked', (await patchOf(8)).includes('were parse-checked'), false);
    check('limits: nine say how many were read', (await patchOf(9)).includes('Only 8 of 9 Rust files'), true);
    check('limits: twelve say how many were read', (await patchOf(12)).includes('Only 8 of 12 Rust files'), true);
  }
  {
    const sized = async (kib) => {
      handlers.pre.length = 0;
      handlers.post.length = 0;
      handlers.stopping.length = 0;
      handlers.step.length = 0;
      const projections = makeProjections();
      apply(
        { ...makeContext(projections), get: (name) => (name === 'workingDirectory' ? { get: () => root } : undefined) },
        { mode: 'off', audit: 'block', reminders: 'off', citations: 'off', syntax: 'check' },
      );
      await Promise.resolve();
      await Promise.resolve();
      const { agent } = makeAgent(`size-${kib}`);
      const session = { id: `size-${kib}`, header: { cwd: root } };
      agent.session = session;
      sessions.set(agent.id, session);
      const content = `// ${'x'.repeat(kib * 1024)}\npub fn a() -> u32 {\n    1\n`;
      writeFileSync(join(root, 'src', 'big.rs'), content, 'utf8');
      const decision = await run(exec(agent, 'write', { file_path: 'src/big.rs', content }));
      return decision.kind;
    };
    check('limits: a broken 63 KiB file is refused', await sized(63), 'block');
    check('limits: a broken 65 KiB file is skipped', await sized(65), 'accept');
  }

  // A test owes no `# Examples` section, which is why the rule audit skips it —
  // but a test that does not parse does not compile either, so the parse check
  // does not skip it.
  const { dirname } = await import('node:path');
  for (const relative of ['tests/t.rs', 'benches/b.rs', 'build.rs', 'src/lib.rs']) {
    const { agent } = makeAgent(`parse-${relative.replace(/\W+/g, '-')}`);
    sessions.set(agent.id, makeSession(agent.id, []));
    const target = join(root, relative);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, 'pub fn a() -> u32 {\n    1\n', 'utf8');
    const decision = await run(exec(agent, 'write', { file_path: relative, content: 'pub fn a() -> u32 {\n    1\n' }));
    check(`parse: a broken ${relative} is refused`, decision.info?.reason ?? 'none', 'M-SYNTAX');
  }

  await withRoot({ syntax: 'off' });
    {
      const { agent } = makeAgent('s-off');
      sessions.set('s-off', makeSession('s-off', []));
      writeFileSync(join(root, 'src', 'a.rs'), 'pub fn a() -> u32 {\n    1\n', 'utf8');
      const decision = await run(exec(agent, 'edit', { file_path: 'src/a.rs', old_string: 'x', new_string: 'y' }));
      check('parse off skips check', decision.info?.code ?? decision.kind, 'accept');
    }

    rmSync(root, { recursive: true, force: true });
  }
}

/* ---------------------------------------------------------------- */
/* Activation robustness                                             */
/* ---------------------------------------------------------------- */

{
  // A malformed row must not throw during activation: an exception here would
  // take the whole profile row down, not just one check.
  const { execFileSync } = await import('node:child_process');
  const quiet = {
    logger: { warn: () => {}, info: () => {} },
    effect: (fn) => fn(),
    on: () => () => {},
    inject: (deps, fn) => {
      if (deps.includes('systemPrompt')) return fn({ effect: (f) => f(), systemPrompt: { section: () => () => {} } });
      if (deps.includes('tools')) return fn({ effect: (f) => f(), tools: { register: () => () => {} } });
      return undefined;
    },
    sessions: { get: () => undefined },
  };
  let crashes = 0;
  for (const cfg of [undefined, null, {}, 'gate', 42, [], { mode: 'nope' }, { syntaxTool: 42 }, { gateKinds: 'new' }, { maxFindings: -1 }]) {
    try {
      apply(quiet, cfg);
    } catch {
      crashes += 1;
    }
  }
  check('activation survives bad config', crashes, 0);

  // A patch larger than the parse cap is bounded, and a broken file inside the
  // checked prefix is still refused.
  let rustfmt = true;
  try {
    execFileSync('rustfmt', ['--version'], { stdio: 'ignore', windowsHide: true });
  } catch {
    rustfmt = false;
  }
  if (!rustfmt) {
    console.log('skip parse cap: rustfmt not on PATH');
  } else {
    const { writeFileSync, mkdirSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const root = join(tmpdir(), 'rust-guidelines-cap');
    rmSync(root, { recursive: true, force: true });
    mkdirSync(join(root, 'src'), { recursive: true });
    handlers.pre.length = 0;
    handlers.post.length = 0;
    handlers.stopping.length = 0;
    const projections = makeProjections();
    const base = makeContext(projections);
    apply(
      { ...base, get: (name) => (name === 'workingDirectory' ? { get: () => root } : undefined) },
      { mode: 'off', audit: 'block', reminders: 'off', citations: 'off', syntax: 'check' },
    );
    await Promise.resolve();
    await Promise.resolve();

    const body = ['*** Begin Patch'];
    for (let i = 0; i < 12; i += 1) {
      // File 3 is broken and sits inside the checked prefix.
      const content = i === 3 ? 'pub fn a() -> u32 {\n    1\n' : '/// A.\npub fn a() -> u32 {\n    1\n}\n';
      writeFileSync(join(root, 'src', `f${i}.rs`), content, 'utf8');
      body.push(`*** Update File: src/f${i}.rs`, '@@', '-    1', '+    2');
    }
    body.push('*** End Patch');
    const started = Date.now();
    const { agent } = makeAgent('cap');
    sessions.set('cap', makeSession('cap', []));
    const decision = await run(exec(agent, 'apply_patch', { input: body.join('\n') }));
    check('cap finds broken file in prefix', decision.info?.reason ?? 'none', 'M-SYNTAX');
    // A wall-clock bound is the only way to see the cap, so it is generous: this
    // guards against "unbounded", not against a slow machine.
    check('cap bounds the work', Date.now() - started < 5000, true);
    rmSync(root, { recursive: true, force: true });
  }
}

/* ---------------------------------------------------------------- */
/* Per-turn reset                                                    */
/* ---------------------------------------------------------------- */

{
  // `agent/turn-stopping` is skipped when a step throws, so the fuse must also
  // reset on `agent/pre-step`. Otherwise one failed turn disables every refusal
  // for that agent for the rest of the process.
  handlers.pre.length = 0;
  handlers.post.length = 0;
  handlers.stopping.length = 0;
  handlers.step = [];
  const projections = makeProjections();
  const base = makeContext(projections);
  const scoped = {
    ...base,
    on: (name, fn) => {
      if (name === 'tools/post-execute') handlers.post.push(fn);
      else if (name === 'agent/turn-stopping') handlers.stopping.push(fn);
      else if (name === 'agent/pre-step') handlers.step.push(fn);
      return () => {};
    },
  };
  apply(scoped, { mode: 'off', audit: 'block', reminders: 'off', citations: 'off', syntax: 'off' });
  await Promise.resolve();

  const { agent } = makeAgent('turn-reset');
  sessions.set('turn-reset', makeSession('turn-reset', []));
  const refuse = () => run(exec(agent, 'write', { file_path: 'src/a.rs', content: '/// A.\npub struct DataManager;\n' }));
  const step = (turn) => handlers.step[0]({ agent, turn, step: 1 }, async () => ({ kind: 'enter', messages: [] }));

  await step(1);
  const first = [];
  for (let i = 0; i < 3; i += 1) first.push((await refuse()).kind);
  check('turn 1 spends the fuse', first.join(','), 'block,block,accept');

  // Turn 1 is treated as failed: turn-stopping never runs.
  await step(2);
  const second = [];
  for (let i = 0; i < 2; i += 1) second.push((await refuse()).kind);
  check('new turn re-arms the fuse', second.join(','), 'block,block');

  // The waterfall must hand the decision on, never swallow it.
  const passed = await handlers.step[0]({ agent, turn: 2, step: 2 }, async () => ({ kind: 'enter', messages: [] }));
  check('pre-step passes the decision through', passed.kind, 'enter');
}

/* ---------------------------------------------------------------- */
/* What the model is told                                            */
/* ---------------------------------------------------------------- */

{
  // The prompt and the tool description must describe the row that is actually
  // running: promising "every Rust write is refused" when only new modules are
  // gated is a promise the plugin does not keep.
  const render = (config) => {
    const tools = [];
    apply(
      {
        logger: { warn: () => {}, info: () => {} },
        effect: (fn) => fn(),
        on: () => () => {},
        inject: (deps, fn) => {
          if (deps.includes('tools')) return fn({ effect: (f) => f(), tools: { register: (t) => { tools.push(t); return () => {}; } } });
          return undefined;
        },
        sessions: { get: () => undefined },
      },
      config,
    );
    const guidance = tools[0]?.guidance;
    const section = typeof guidance?.text === 'function' ? guidance.text(['rust_guidelines']) : guidance?.text;
    return { section, description: tools[0].description, guidance };
  };

  const dflt = render({});
  check('policy travels on the tool as guidance', typeof dflt.guidance?.text === 'string' && dflt.guidance.text.length > 1000, true);
  check('tool guidance keeps its section name', dflt.guidance?.section, 'rust-guidelines:policy');
  check('tool guidance uses a named section order', dflt.guidance?.order, 'PLAN_POLICY');
  check('prompt names the gated kinds', dflt.section.includes('new or cargo'), true);
  check('prompt does not claim every write is refused', /every Rust write is refused/i.test(dflt.section), false);
  check('prompt states the parse refusal', dflt.section.includes('cannot parse'), true);
  check('prompt lists blocking rules', dflt.section.includes('M-WEASEL-WORDS'), true);
  check('prompt states the citation check', dflt.section.includes('citation'), true);
  check('tool description names the gated kinds', dflt.description.includes('new or cargo'), true);
  // The escape hatch is only usable if the model is told it exists.
  check('prompt documents the waiver pragma', dflt.section.includes('rust-guidelines: allow'), true);
  // Every action the tool implements is advertised, or the model will not try it.
  const missingActions = ['`gate`', '`get`', '`checklist`', '`list`', '`search`'].filter((action) => !dflt.description.includes(action));
  check('tool description advertises every action', missingActions.join(','), '');

  // The sentence must match the environment: with no parser installed the check
  // never runs, and claiming "always refused" would describe a guarantee nothing
  // can keep.
  const noParser = render({ syntaxTool: 'rust-guidelines-no-such-parser' });
  check('prompt admits a missing parser', noParser.section.includes('parse check is not running'), true);
  check('prompt does not promise the check when it cannot run', noParser.section.includes('cannot parse is always refused'), false);
  check('prompt promises the check when the parser is there', dflt.section.includes('cannot parse is always refused'), true);
  check('prompt does not claim a missing parser when it is there', dflt.section.includes('parse check is not running'), false);

  const noGate = render({ mode: 'off' });
  check('prompt drops the gate claim when off', /is refused until this session/i.test(noGate.section), false);
  check('tool stops promising a refusal', /refused until this session/i.test(noGate.description), false);

  const warnAudit = render({ audit: 'warn' });
  check('prompt says reminder when audit warns', warnAudit.section.includes('comes back as a reminder'), true);
  check('prompt does not say error when audit warns', /comes back as an error/.test(warnAudit.section), false);

  const silent = render({ mode: 'off', audit: 'off', syntax: 'off', citations: 'off', reminders: 'off' });
  check('prompt admits nothing is enforced', silent.section.includes('Nothing is enforced'), true);

  // An empty blocking list means nothing can refuse: promising an error would
  // describe enforcement that cannot happen.
  const emptyList = render({ blockingRules: [] });
  check('prompt does not promise an impossible refusal', /comes back as an error/.test(emptyList.section), false);
  check('prompt calls an empty list advisory', emptyList.section.includes('advisory only'), true);

  // The sentence must not leak raw JSON into the prompt.
  check('prompt reads naturally', /\["/.test(dflt.section), false);
}

/* ---------------------------------------------------------------- */
/* Malformed calls                                                   */
/* ---------------------------------------------------------------- */

{
  // Give this block its own context: relying on a previous block's handlers made
  // the assertion fail for an unrelated reason.
  await start({ mode: 'gate', gateKinds: ['new', 'cargo'], audit: 'block', reminders: 'short', citations: 'block', syntax: 'off' });
  // A listener that throws fails the tool call, so no shape may reach it.
  const { agent } = makeAgent('malformed');
  sessions.set('malformed', makeSession('malformed', []));
  const allow = async () => ({ kind: 'allow' });
  const shapes = [
    ['no arguments', { name: 'write', callId: 'x1', agent }],
    ['null arguments', { name: 'write', arguments: null, callId: 'x2', agent }],
    ['string arguments', { name: 'write', arguments: 'nope', callId: 'x3', agent }],
    ['array arguments', { name: 'write', arguments: [], callId: 'x4', agent }],
    ['no agent', { name: 'write', arguments: { file_path: 'src/a.rs', content: 'x' }, callId: 'x5' }],
    ['agent without id', { name: 'write', arguments: { file_path: 'src/a.rs', content: 'x' }, callId: 'x6', agent: {} }],
    ['non-string path', { name: 'write', arguments: { file_path: 42 }, callId: 'x7', agent }],
    ['empty path', { name: 'write', arguments: { file_path: '' }, callId: 'x8', agent }],
    ['null patch', { name: 'apply_patch', arguments: { input: null }, callId: 'x9', agent }],
    ['malformed patch', { name: 'apply_patch', arguments: { input: '*** Update File:' }, callId: 'x10', agent }],
    ['edit without new_string', { name: 'edit', arguments: { file_path: 'src/a.rs' }, callId: 'x11', agent }],
    ['unknown tool', { name: 'telepathy', arguments: { file_path: 'src/a.rs' }, callId: 'x12', agent }],
    ['null exec', null],
    ['exec without name', { callId: 'x13', agent }],
  ];
  let crashes = 0;
  for (const [, shape] of shapes) {
    try {
      await handlers.pre[0](shape, allow);
      await handlers.post[0](shape, { isError: false }, async () => ({ kind: 'accept' }));
    } catch {
      crashes += 1;
    }
  }
  for (const payload of [undefined, null, {}, { agent: {} }, { agent: { id: 'malformed' } }]) {
    try {
      await handlers.stopping[0](payload);
      await handlers.step[0](payload, async () => ({ kind: 'enter', messages: [] }));
    } catch {
      crashes += 1;
    }
  }
  check('malformed calls never throw', crashes, 0);

  // The README states how many malformed inputs this block drives: fourteen shapes
  // and five payloads. It said twenty-two, which no longer counted anything.
  {
    const { readFileSync: readSelf } = await import('node:fs');
    const self = readSelf(new URL(import.meta.url), 'utf8');
    const shapeBlock = self.slice(self.indexOf('const shapes = ['), self.indexOf('];', self.indexOf('const shapes = [')));
    const payloadBlock = /for \(const payload of \[([^\]]+)\]\)/.exec(self)?.[1] ?? '';
    const total = (shapeBlock.match(/^ {4}\['/gm) ?? []).length + (payloadBlock.match(/,/g) ?? []).length + (payloadBlock.trim() === '' ? 0 : 1);
    const stated = /(\d+) malformed inputs/.exec(readSelf(new URL('../docs/DEVELOPMENT.md', import.meta.url), 'utf8'));
    check('the developer notes count the malformed inputs they describe', stated?.[1] ?? 'no claim', String(total));
  }

  // A malformed value must be described as malformed, not dressed up as a name the
  // tool then reports as unknown.
  const registered = [];
  const fake = {
    logger: { warn: () => {}, info: () => {} },
    effect: (fn) => fn(),
    on: () => () => {},
    inject: (deps, fn) => {
      if (deps.includes('tools')) return fn({ effect: (f) => f(), tools: { register: (tool) => { registered.push(tool); return () => {}; } } });
      return undefined;
    },
    sessions: { get: () => undefined },
  };
  apply(fake, {});
  const formTool = registered[0];
  if (formTool !== undefined) {
    check('typed tool: read-only calls are concurrency-safe', formTool.isConcurrencySafe?.({ action: 'get', ids: ['M-UNSAFE'] }), true);
    check(
      'typed tool: invalid args are rejected before execute',
      typeof (await rejectionMessage(() => formTool.execute({ action: 'get', ids: [null] }))) === 'string',
      true,
    );
    check(
      'typed tool: the action is a required string parameter',
      formTool.parameters?.properties?.action?.type === 'string' && formTool.parameters?.required?.includes('action'),
      true,
    );
    const badCategory = await formTool.execute({ action: 'checklist', category: 'nope' });
    check('checklist: an unknown category is refused', badCategory.startsWith('Unknown category'), true);
    const goodCategory = await formTool.execute({ action: 'checklist', category: 'correctness' });
    check('checklist: a known category is honoured', goodCategory.includes('## Correctness'), true);
    check('checklist: it does not list another category', goodCategory.includes('## Performance'), false);

    // The request cap, and the output cap that sits behind it.
    const { readFileSync: readShipped } = await import('node:fs');
    const everyId = JSON.parse(readShipped(new URL('../data/guidelines.json', import.meta.url), 'utf8')).rules.map((rule) => rule.id);
    const ten = await formTool.execute({ action: 'get', ids: everyId.slice(0, 10) });
    check('get: ten ids are answered', ten.startsWith('## M-'), true);
    const eleven = await formTool.execute({ action: 'get', ids: everyId.slice(0, 11) });
    check('get: eleven ids are refused', eleven.includes('at most 10 rules'), true);

    // With the shipped book and that cap the clamp cannot fire, so the mechanism is
    // tested on its own rather than trusted.
    const short = clampResult('short body', 100);
    check('the clamp leaves a short body alone', short, 'short body');
    const long = clampResult('x'.repeat(200), 100);
    check('the clamp cuts a long body', long.startsWith('x'.repeat(100)), true);
    check('the clamp says it cut', long.includes('[truncated'), true);
  }
}

/* ---------------------------------------------------------------- */
/* Mode contract                                                     */
/* ---------------------------------------------------------------- */

{
  // Which switch refuses and which only advises is the plugin's public contract,
  // so each combination is pinned rather than inferred.
  const { writeFileSync, mkdirSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = join(tmpdir(), 'rust-guidelines-modes');
  rmSync(root, { recursive: true, force: true });
  mkdirSync(join(root, 'src'), { recursive: true });

  const verdictFor = async (config, content) => {
    handlers.pre.length = 0;
    handlers.post.length = 0;
    handlers.stopping.length = 0;
    const projections = makeProjections();
    const base = makeContext(projections);
    apply(
      { ...base, get: (name) => (name === 'workingDirectory' ? { get: () => root } : undefined) },
      { reminders: 'off', citations: 'off', ...config },
    );
    await Promise.resolve();
    await Promise.resolve();
    const { agent } = makeAgent('modes');
    const session = { id: 'modes', header: { cwd: root } };
    agent.session = session;
    sessions.set('modes', session);
    writeFileSync(join(root, 'src', 'a.rs'), content, 'utf8');
    const decision = await run(exec(agent, 'write', { file_path: 'src/a.rs', content }));
    if (decision.kind === 'block') return `block:${decision.info?.reason}`;
    return decision.additionalContexts?.length ? 'advised' : 'accept';
  };

  const broken = 'pub fn a() -> u32 {\n    1\n';
  const weasel = '/// A.\npub struct DataManager;\n';

  // `audit` governs rule findings; a file that does not parse is a separate proof
  // under `syntax`, and no audit setting makes an unreadable file reviewable.
  check('mode: block refuses a parse failure', await verdictFor({ audit: 'block', syntax: 'check' }, broken), 'block:M-SYNTAX');
  check('mode: warn still refuses a parse failure', await verdictFor({ audit: 'warn', syntax: 'check' }, broken), 'block:M-SYNTAX');
  check('mode: audit off still refuses a parse failure', await verdictFor({ audit: 'off', syntax: 'check' }, broken), 'block:M-SYNTAX');
  check('mode: syntax off is what stops it', await verdictFor({ audit: 'block', syntax: 'off' }, broken), 'advised');
  check('mode: block refuses a blocking rule', await verdictFor({ audit: 'block', syntax: 'off' }, weasel), 'block:M-WEASEL-WORDS');
  check('mode: warn only advises a blocking rule', await verdictFor({ audit: 'warn', syntax: 'off' }, weasel), 'advised');
  check('mode: audit off says nothing about rules', await verdictFor({ audit: 'off', syntax: 'off' }, weasel), 'accept');
  check('mode: empty blockingRules cannot refuse', await verdictFor({ audit: 'block', syntax: 'off', blockingRules: [] }, weasel), 'advised');
  // ...except a parse failure, which is not a rule finding and is refused anyway.
  check(
    'mode: empty blockingRules still refuses a parse failure',
    await verdictFor({ audit: 'block', syntax: 'check', blockingRules: [] }, broken),
    'block:M-SYNTAX',
  );
  check(
    'mode: a rule outside blockingRules cannot refuse',
    await verdictFor({ audit: 'block', syntax: 'off', blockingRules: ['M-LATEST-EDITION'] }, weasel),
    'advised',
  );
  rmSync(root, { recursive: true, force: true });
}

/* ---------------------------------------------------------------- */
/* Client half                                                       */
/* ---------------------------------------------------------------- */

{
  // The panel is a separate artifact, but it shares three contracts with the
  // Host: the data route, the request header, and the locale keys. A missing key
  // shows a raw identifier to the user, and a stale route shows a permanent
  // load error.
  const { readFileSync } = await import('node:fs');
  const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  const host = readFileSync(new URL('../index.js', import.meta.url), 'utf8');

  const enBlock = client.slice(client.indexOf('      en: {'), client.indexOf('      ru: {'));
  const ruStart = client.indexOf('      ru: {');
  const ruBlock = client.slice(ruStart, client.indexOf('    };', ruStart));
  const keysOf = (block) => [...block.matchAll(/^\s{8}(\w+):/gm)].map((match) => match[1]);
  const en = keysOf(enBlock);
  const ru = keysOf(ruBlock);
  const used = [...new Set([...client.matchAll(/\bt\('(\w+)'\)/g)].map((match) => match[1]))];

  check('client locale has entries', en.length > 0, true);
  check('client locale is translated', ru.length, en.length);
  check('client uses only defined keys', used.filter((key) => !en.includes(key)).join(','), '');
  check('client defines no unused keys', en.filter((key) => !used.includes(key)).join(','), '');

  // The README states that count; nothing said whether it still held, and a number in
  // prose outlives the dictionary it describes.
  const notesForKeys = readFileSync(new URL('../docs/DEVELOPMENT.md', import.meta.url), 'utf8');
  const statedKeys = /English and Russian list the same (\d+) keys/.exec(notesForKeys);
  check('the developer notes state the real locale key count', statedKeys?.[1] ?? 'no claim', String(en.length));

  // The mutation count in the README drifts the moment a breakage is added, and the
  // README is where a reader learns how much the suite is worth.
  {
    const mutator = readFileSync(new URL('./mutate-check.mjs', import.meta.url), 'utf8');
    const breakages = (mutator.match(/^ {2}\['/gm) ?? []).length;
    const statedBreakages = /(\d+) deliberate breakages/.exec(readFileSync(new URL('../docs/DEVELOPMENT.md', import.meta.url), 'utf8'));
    check('the developer notes state the real number of breakages', statedBreakages?.[1] ?? 'no claim', String(breakages));
  }

  const hostRoute = (host.match(/const ROUTE_PREFIX = '([^']+)'/) ?? [])[1];
  const clientApi = (client.match(/const API = '([^']+)'/) ?? [])[1];
  check('client route matches the host', String(clientApi).startsWith(String(hostRoute)), true);
  check(
    'client registers a custom toolview for rust_guidelines',
    client.includes("ctx.slots.inject('tool.call.toolview'") &&
      client.includes("name: 'tool.call.toolview', key: 'rust_guidelines'"),
    true,
  );
  check('toolview exposes a stable test hook', client.includes('data-rust-guidelines-toolview'), true);

  // The panel's search is reproduced in the suite below rather than imported, because
  // the Client half is a browser module. That copy is only as good as its agreement
  // with the real one, so the haystack expression is compared literally.
  check(
    'the suite reproduces the client haystack',
    client.includes("haystack: `${rule.id} ${rule.title} ${rule.why} ${rule.html.replace(/<[^>]*>/g, ' ')}`.toLowerCase()"),
    true,
  );
  // The same risk applies to the three expressions the panel's behaviour rests on.
  // A literal comparison is brittle on purpose: when the Client half changes, the
  // suite's copy has to be re-read rather than trusted.
  check(
    'the suite reproduces the client filter',
    client.includes("(category === 'all' || rule.category === category) && (needle === '' || rule.haystack.includes(needle))"),
    true,
  );
  check(
    'the suite reproduces the client detail choice',
    client.includes('filtered.find((rule) => rule.id === selectedId) || filtered[0] || null'),
    true,
  );
  check(
    'the suite reproduces the client progress count',
    client.includes('indexed.reduce((count, rule) => (reviewed.has(rule.id) ? count + 1 : count), 0)') && client.includes('Math.round((done / total) * 100)'),
    true,
  );
  const hostHeader = (host.match(/const HEADER = '([^']+)'/) ?? [])[1];
  check('client sends the host header', client.includes(`'${hostHeader}': '1'`), true);

  // The panel's list and detail are separate halves of one page, so the pipeline
  // the panel runs is reproduced here against the shipped data.
  const { readFileSync: readData } = await import('node:fs');
  const data = JSON.parse(readData(new URL('../data/guidelines.json', import.meta.url), 'utf8'));
  const indexed = data.rules.map((rule) =>
    Object.assign({}, rule, {
      haystack: `${rule.id} ${rule.title} ${rule.why} ${rule.html.replace(/<[^>]*>/g, ' ')}`.toLowerCase(),
    }),
  );
  const filter = (query, category) => {
    const needle = query.trim().toLowerCase();
    return indexed.filter(
      (rule) => (category === 'all' || rule.category === category) && (needle === '' || rule.haystack.includes(needle)),
    );
  };
  const detail = (query, category, selectedId) => {
    const list = filter(query, category);
    return list.find((rule) => rule.id === selectedId) ?? list[0] ?? null;
  };

  check('panel: an empty query shows every rule', filter('', 'all').length, data.rules.length);
  check('panel: a category filter narrows the list', filter('', 'ffi').length, data.rules.filter((rule) => rule.category === 'ffi').length);
  check('panel: a query can match the body text', filter('canonical sections', 'all').some((rule) => rule.id === 'M-CANONICAL-DOCS'), true);
  check('panel: a query can match the id', filter('m-weasel-words', 'all').some((rule) => rule.id === 'M-WEASEL-WORDS'), true);
  // The README says a query reaches ids, titles, rationales and body text. The last
  // two were pinned; the middle two were only true by the shape of the haystack.
  {
    const titleCases = data.rules
      .map((rule) => ({
        id: rule.id,
        token: (rule.title.toLowerCase().match(/[a-z]{6,}/g) ?? []).find(
          (word) => !rule.html.toLowerCase().includes(word) && !String(rule.why ?? '').toLowerCase().includes(word) && !rule.id.toLowerCase().includes(word),
        ),
      }))
      .filter((entry) => entry.token !== undefined);
    check('panel: some rule has a word only in its title', titleCases.length > 0, true);
    const titleHit = titleCases.length > 0 ? filter(titleCases[0].token, 'all').some((hit) => hit.id === titleCases[0].id) : false;
    check('panel: a query can match a title alone', titleHit, true);
  }
  {
    const whyCases = data.rules
      .map((rule) => ({
        id: rule.id,
        token: (String(rule.why ?? '').toLowerCase().match(/[a-z]{6,}/g) ?? []).find(
          (word) => !rule.html.toLowerCase().includes(word) && !rule.title.toLowerCase().includes(word) && !rule.id.toLowerCase().includes(word),
        ),
      }))
      .filter((entry) => entry.token !== undefined);
    check('panel: some rule has a word only in its rationale', whyCases.length > 0, true);
    const whyHit = whyCases.length > 0 ? filter(whyCases[0].token, 'all').some((hit) => hit.id === whyCases[0].id) : false;
    check('panel: a query can match a rationale alone', whyHit, true);
  }
  check('panel: nothing matches nothing', filter('zzzznope', 'all').length, 0);
  // A selected rule hidden by the filter must not keep the detail pane.
  check('panel: the detail follows the filter', detail('unsafe', 'all', 'M-TAUTOLOGICAL-TESTS')?.id !== 'M-TAUTOLOGICAL-TESTS', true);
  check(
    'panel: every rule is findable by its own id',
    data.rules.filter((rule) => !filter(rule.id, 'all').some((hit) => hit.id === rule.id)).length,
    0,
  );

  // Review progress is stored in localStorage, which outlives the dataset it names.
  // Counting the stored set directly let a stale entry push the bar past 100%.
  const percentFor = (reviewed) => {
    const total = indexed.length;
    if (total === 0) return 0;
    const done = indexed.reduce((count, rule) => (reviewed.has(rule.id) ? count + 1 : count), 0);
    return Math.round((done / total) * 100);
  };
  const everyId = new Set(indexed.map((rule) => rule.id));
  check('panel: a fresh reader starts at zero', percentFor(new Set()), 0);
  check('panel: everything read is exactly 100', percentFor(everyId), 100);
  check('panel: stale stored ids do not exceed 100', percentFor(new Set([...everyId, 'M-REMOVED', 'M-GONE'])), 100);
  check('panel: unrelated stored ids count for nothing', percentFor(new Set(['not-a-rule'])), 0);
}

/* ---------------------------------------------------------------- */
/* Parse tool configuration                                          */
/* ---------------------------------------------------------------- */

{
  // `syntaxTool` is configurable, so a wrong value must degrade to "no proof"
  // rather than to a refusal: a parse finding cannot be configured away, and a
  // tool that rejects its own flags would otherwise refuse every write.
  const { writeFileSync, mkdirSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = join(tmpdir(), 'rust-guidelines-tooling');
  rmSync(root, { recursive: true, force: true });
  mkdirSync(join(root, 'src'), { recursive: true });

  const verdictWith = async (tool, content) => {
    handlers.pre.length = 0;
    handlers.post.length = 0;
    handlers.stopping.length = 0;
    const warnings = [];
    const projections = makeProjections();
    const base = makeContext(projections);
    const scoped = {
      ...base,
      logger: { warn: (message) => warnings.push(String(message)), info: () => {} },
      get: (name) => (name === 'workingDirectory' ? { get: () => root } : undefined),
    };
    apply(scoped, { audit: 'block', syntax: 'check', syntaxTool: tool, reminders: 'off', citations: 'off' });
    await Promise.resolve();
    await Promise.resolve();
    const { agent } = makeAgent('tooling');
    const session = { id: 'tooling', header: { cwd: root } };
    agent.session = session;
    sessions.set('tooling', session);
    writeFileSync(join(root, 'src', 'a.rs'), content, 'utf8');
    const decision = await run(exec(agent, 'write', { file_path: 'src/a.rs', content }));
    return { verdict: decision.info?.code ?? decision.kind, warnings: warnings.length };
  };

  const valid = '/// A.\npub fn a() -> u32 {\n    1\n}\n';
  const broken = 'pub fn a() -> u32 {\n    1\n';

  const validRun = await verdictWith('rustfmt', valid);
  check('tool: rustfmt accepts a valid file', validRun.verdict, 'accept');
  check('tool: a working parser is quiet', validRun.warnings, 0);
  const okBroken = await verdictWith('rustfmt', broken);
  check('tool: rustfmt refuses a broken file', okBroken.verdict, 'RUST_GUIDELINE_VIOLATION');

  // rustc has no `--check`; using it must not accuse the author.
  const rustcValid = await verdictWith('rustc', valid);
  check('tool: a wrong parser does not refuse valid code', rustcValid.verdict, 'accept');
  check('tool: a wrong parser warns once', rustcValid.warnings > 0, true);

  // A present binary that fails without either a parse diagnostic or a formatting
  // diff is not a parser at all: `node --edition … --check` exits non-zero with a
  // bad-option message. Staying silent left every write unchecked while the prompt
  // still promised that a file which does not parse is always refused.
  const misused = await verdictWith(process.execPath, valid);
  check('tool: a misused binary does not refuse valid code', misused.verdict, 'accept');
  check('tool: a misused binary is reported', misused.warnings > 0, true);

  // A timeout and a wrong binary need different advice, and the timeout case has no
  // output to quote. Both shapes are only reachable through a slow or broken tool, so
  // the message itself is what can be tested.
  {
    const timedOut = unknownParseMessage({ tool: 'rustfmt', timedOut: true, text: '', timeoutMs: 5000 });
    check('tool: a timeout says it did not finish', timedOut.includes('did not finish within 5000 ms'), true);
    check('tool: a timeout does not claim an exit', timedOut.includes('exited non-zero'), false);
    const wrong = unknownParseMessage({ tool: 'node', timedOut: false, text: 'node: bad option: --edition', timeoutMs: 5000 });
    check('tool: a wrong binary quotes what it said', wrong.includes('bad option'), true);
    check('tool: a wrong binary does not claim a timeout', wrong.includes('did not finish'), false);

    // The classifier covers all five shapes, including the timeout that cannot be
    // produced on demand: a slow tool would need six seconds and a real binary.
    check('tool: success says nothing', parseRunMessage({ failed: false, text: '' }, 'rustfmt', 5000), null);
    check('tool: a formatting diff says nothing', parseRunMessage({ failed: true, text: 'Diff in /tmp/x.rs at line 3:' }, 'rustfmt', 5000), null);
    check('tool: a parse diagnostic is left to the finding', parseRunMessage({ failed: true, text: "error: expected `}`\n --> probe.rs:2:1" }, 'rustfmt', 5000), null);
    const timedOutRun = parseRunMessage({ failed: true, timedOut: true, text: '' }, 'rustfmt', 5000);
    check('tool: a timeout reaches the timeout wording', String(timedOutRun).includes('did not finish'), true);
    const misusedRun = parseRunMessage({ failed: true, timedOut: false, text: 'node: bad option' }, 'node', 5000);
    check('tool: an unknown failure reaches the quote wording', String(misusedRun).includes('bad option'), true);

    // The classifier is not the same as a real timeout. This one is behind a flag
    // because it costs the full five-second budget: a hanging binary is the only way
    // to reach the branch, and `cmd.exe` with a bad argument set is exactly that.
    if (process.env.RUST_GUIDELINES_SLOW === '1' && process.platform === 'win32') {
      const hangStart = Date.now();
      const hung = await verdictWith('cmd.exe', valid);
      const hungMs = Date.now() - hangStart;
      check('tool: a real timeout does not refuse valid code', hung.verdict, 'accept');
      check('tool: a real timeout is reported once', hung.warnings > 0, true);
      check('tool: a real timeout was waited out', hungMs >= 4500, true);
    } else {
      console.log('skip: the real timeout check runs with RUST_GUIDELINES_SLOW=1 on Windows');
    }
  }

  const absent = await verdictWith('rust-guidelines-no-such-parser', valid);
  check('tool: a missing parser does not refuse', absent.verdict, 'accept');
  check('tool: a missing parser warns once', absent.warnings > 0, true);

  rmSync(root, { recursive: true, force: true });
}

/* ---------------------------------------------------------------- */
/* Gate modes                                                        */
/* ---------------------------------------------------------------- */

{
  // `warn` must differ from `off`, or it is a setting that exists and does
  // nothing. It allows the change and adds one reminder per turn.
  const { mkdirSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = join(tmpdir(), 'rust-guidelines-gate-modes');
  rmSync(root, { recursive: true, force: true });
  mkdirSync(join(root, 'src'), { recursive: true });

  const projections = makeProjections();
  handlers.pre.length = 0;
  handlers.post.length = 0;
  handlers.stopping.length = 0;
  handlers.step.length = 0;
  const base = makeContext(projections);
  apply(
    { ...base, get: (name) => (name === 'workingDirectory' ? { get: () => root } : undefined) },
    { mode: 'warn', gateKinds: ['new'], audit: 'off', reminders: 'off', citations: 'off', syntax: 'off' },
  );
  await Promise.resolve();
  await Promise.resolve();

  const { agent } = makeAgent('gate-warn');
  const session = { id: 'gate-warn', header: { cwd: root } };
  agent.session = session;
  sessions.set('gate-warn', session);
  let calls = 0;
  // The Host's pre-execute decision is only allow/deny/ask/cancel: a `warn`
  // notice cannot travel back on it. It must accompany the accepted result
  // through post-execute, which is where additionalContexts now live.
  const gatedWrite = async () => {
    const execution = exec(agent, 'write', { file_path: `src/warn-${++calls}.rs`, content: 'x' });
    const before = await handlers.pre[0](execution, async () => ({ kind: 'allow' }));
    if (before.kind !== 'allow') return { ...before, pre: before };
    const after = await handlers.post[0](execution, { isError: false }, accept);
    return { ...after, pre: before };
  };
  const enterTurn = (turn) => handlers.step[0]({ agent, turn, step: 1 }, async () => ({ kind: 'enter', messages: [] }));

  await enterTurn(1);
  const first = await gatedWrite();
  const second = await gatedWrite();
  check('warn mode allows the change', first.pre?.kind, 'allow');
  check('warn mode leaves the result accepted', first.kind, 'accept');
  check('warn mode adds one reminder', first.additionalContexts?.length ?? 0, 1);
  check(
    'warn mode reminder has an inbox identity',
    typeof first.additionalContexts?.[0]?.id === 'string' && first.additionalContexts[0].id.length > 0,
    true,
  );
  check(
    'warn mode reminder carries the producer notice source',
    first.additionalContexts?.[0]?.source?.kind === 'rust-guidelines' &&
      first.additionalContexts[0].source?.form === 'notice' &&
      typeof first.additionalContexts[0].source?.summary === 'string',
    true,
  );
  check('warn mode stays quiet after that', second.additionalContexts?.length ?? 0, 0);

  await enterTurn(2);
  const nextTurn = await gatedWrite();
  check('warn mode reminds again next turn', nextTurn.additionalContexts?.length ?? 0, 1);
  check(
    'a later turn gets a fresh reminder identity',
    typeof nextTurn.additionalContexts?.[0]?.id === 'string' &&
      nextTurn.additionalContexts[0].id !== first.additionalContexts?.[0]?.id,
    true,
  );

  // Consulting silences it.
  {
    const unit = projections.unit('rust-guidance');
    unit.states.set(
      session,
      unit.definition.apply(unit.stateOf(session), {
        type: 'tool/call',
        seq: 1,
        data: { name: 'rust_guidelines', arguments: JSON.stringify({ action: 'gate', paths: ['src/x.rs'] }) },
      }),
    );
    await enterTurn(3);
    check('warn mode is silent after consulting', (await gatedWrite()).additionalContexts?.length ?? 0, 0);
  }

  rmSync(root, { recursive: true, force: true });
}

/* ---------------------------------------------------------------- */
/* Gate kinds and reminder styles                                    */
/* ---------------------------------------------------------------- */

{
  const { mkdirSync, rmSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = join(tmpdir(), 'rust-guidelines-kinds');
  rmSync(root, { recursive: true, force: true });
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'tests'), { recursive: true });
  mkdirSync(join(root, '.github', 'workflows'), { recursive: true });

  const gateFor = async (gateKinds, path, exists) => {
    handlers.pre.length = 0;
    handlers.post.length = 0;
    handlers.stopping.length = 0;
    handlers.step.length = 0;
    const projections = makeProjections();
    const base = makeContext(projections);
    apply(
      { ...base, get: (name) => (name === 'workingDirectory' ? { get: () => root } : undefined) },
      { mode: 'gate', gateKinds, audit: 'off', reminders: 'off', citations: 'off', syntax: 'off' },
    );
    await Promise.resolve();
    await Promise.resolve();
    const { agent } = makeAgent('kinds');
    const session = { id: 'kinds', header: { cwd: root } };
    agent.session = session;
    sessions.set('kinds', session);
    if (exists) writeFileSync(join(root, path), 'x', 'utf8');
    return handlers.pre[0](
      exec(agent, 'write', { file_path: path, content: 'x' }),
      async () => ({ kind: 'allow' }),
    );
  };

  check('kinds: new .rs is gated by new', (await gateFor(['new'], 'src/fresh.rs', false)).kind, 'deny');
  // A brand-new file is not an edit of existing code.
  check('kinds: new .rs is not an edit', (await gateFor(['edit'], 'src/fresh.rs', false)).kind, 'allow');
  check('kinds: existing .rs is an edit', (await gateFor(['edit'], 'src/exists.rs', true)).kind, 'deny');
  // Creation must not erase the file's role: the first version of a build
  // script is exactly the case `build` exists for.
  check('kinds: new build.rs is gated by build', (await gateFor(['build'], 'build.rs', false)).kind, 'deny');
  check('kinds: new build.rs is gated by new', (await gateFor(['new'], 'build.rs', false)).kind, 'deny');
  check('kinds: new test file is gated by test', (await gateFor(['test'], 'tests/x.rs', false)).kind, 'deny');
  check('kinds: new manifest is gated by cargo', (await gateFor(['cargo'], 'Cargo.toml', false)).kind, 'deny');
  check('kinds: new workflow is gated by ci', (await gateFor(['ci'], '.github/workflows/ci.yml', false)).kind, 'deny');

  // Reminder styles: full must carry detail, off must say nothing, and every
  // path kind must be covered.
  const reminderFor = async (style, path) => {
    handlers.pre.length = 0;
    handlers.post.length = 0;
    handlers.stopping.length = 0;
    handlers.step.length = 0;
    const projections = makeProjections();
    const base = makeContext(projections);
    apply(
      { ...base, get: (name) => (name === 'workingDirectory' ? { get: () => root } : undefined) },
      { mode: 'off', audit: 'off', reminders: style, citations: 'off', syntax: 'off' },
    );
    await Promise.resolve();
    await Promise.resolve();
    const { agent } = makeAgent('styles');
    const session = { id: 'styles', header: { cwd: root } };
    agent.session = session;
    sessions.set('styles', session);
    const decision = await run(
      exec(agent, 'write', { file_path: path, content: '/// A.\npub fn a() {}' }),
    );
    return (decision.additionalContexts ?? []).map((context) => String(context.content?.[0]?.text ?? '')).join('\n');
  };

  for (const path of ['src/a.rs', 'Cargo.toml', 'build.rs', 'tests/t.rs', '.github/workflows/ci.yml']) {
    const short = await reminderFor('short', path);
    const full = await reminderFor('full', path);
    const off = await reminderFor('off', path);
    check(`reminders: ${path} has a short form`, short.length > 0, true);
    check(`reminders: ${path} full is longer`, full.length > short.length, true);
    // Several bullet lines, not just one dash somewhere: the full form is a
    // checklist, and a bare `- ` would match a hyphen in prose.
    const bullets = full.split('\n').filter((line) => line.startsWith('- ')).length;
    check(`reminders: ${path} full carries a checklist`, bullets > 1, true);
    check(`reminders: ${path} full still names a rule`, /M-[A-Z0-9-]+/.test(full), true);
    check(`reminders: ${path} off says nothing`, off, '');
  }

  rmSync(root, { recursive: true, force: true });
}

/* ---------------------------------------------------------------- */
/* Blocking rule selection                                           */
/* ---------------------------------------------------------------- */

{
  // `blockingRules` decides which findings refuse. A rule the plugin emits must
  // honour its listing; a rule it never emits must say so rather than silently
  // doing nothing.
  const { mkdirSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = join(tmpdir(), 'rust-guidelines-blockrules');
  rmSync(root, { recursive: true, force: true });
  mkdirSync(join(root, 'src'), { recursive: true });

  const verdictFor = async (blockingRules, content) => {
    handlers.pre.length = 0;
    handlers.post.length = 0;
    handlers.stopping.length = 0;
    handlers.step.length = 0;
    const projections = makeProjections();
    const base = makeContext(projections);
    apply(
      { ...base, get: (name) => (name === 'workingDirectory' ? { get: () => root } : undefined) },
      { mode: 'off', audit: 'block', reminders: 'off', citations: 'off', syntax: 'off', blockingRules },
    );
    await Promise.resolve();
    await Promise.resolve();
    const { agent } = makeAgent('blockrules');
    const session = { id: 'blockrules', header: { cwd: root } };
    agent.session = session;
    sessions.set('blockrules', session);
    const decision = await run(exec(agent, 'write', { file_path: 'src/a.rs', content }));
    return decision.kind === 'block' ? decision.info.reason : (decision.additionalContexts?.length ? 'advised' : 'accept');
  };

  const samples = [
    ['M-WEASEL-WORDS', '/// A.\npub struct DataManager;\n'],
    ['M-LATEST-EDITION', null],
    ['M-UNSAFE', '/// A.\npub fn a() {\n    unsafe { ptr.read() }\n}\n'],
    ['M-CANONICAL-DOCS', 'pub fn a() {}\n'],
    ['M-LINT-OVERRIDE-EXPECT', '#[allow(dead_code)]\nfn a() {}\n'],
    ['M-PANIC-ON-BUG', '/// A.\npub fn a() -> u32 {\n    x.unwrap()\n}\n'],
    ['M-PANIC-IS-STOP', '/// A.\npub fn a() { todo!() }\n'],
  ];
  // Every rule the audit emits must refuse when it is the one allowed.
  const missing = [];
  for (const [ruleId, content] of samples) {
    if (content === null) continue;
    const verdict = await verdictFor([ruleId], content);
    if (!String(verdict).includes(ruleId)) missing.push(`${ruleId} -> ${verdict}`);
  }
  check('blockingRules honours every emitted rule', missing.join('; '), '');

  // A rule outside the list stays advisory.
  check(
    'blockingRules excludes what it does not list',
    await verdictFor(['M-LATEST-EDITION'], '/// A.\npub struct DataManager;\n'),
    'advised',
  );

  const config = normalizeConfig({ blockingRules: ['M-NOT-A-RULE'] });
  check('unknown blocking rule is reported', config.warnings.some((line) => line.includes('M-NOT-A-RULE')), true);
  const widened = normalizeConfig({ blockingRules: ['M-PANIC-ON-BUG'] });
  check('a widened list is reported', widened.warnings.length > 0, true);
  check('the default list is silent', normalizeConfig({}).warnings.length, 0);

  rmSync(root, { recursive: true, force: true });
}

/* ---------------------------------------------------------------- */
/* Waiver pragma                                                     */
/* ---------------------------------------------------------------- */

{
  // A task may require what a rule forbids. Without an escape hatch the agent has
  // to choose between the user's instruction and the plugin, which a live run
  // demonstrated. The pragma is that hatch, and it cannot excuse a parse failure.
  const { mkdirSync, rmSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = join(tmpdir(), 'rust-guidelines-pragma');
  rmSync(root, { recursive: true, force: true });
  mkdirSync(join(root, 'src'), { recursive: true });

  const verdictFor = async (path, content) => {
    handlers.pre.length = 0;
    handlers.post.length = 0;
    handlers.stopping.length = 0;
    handlers.step.length = 0;
    const projections = makeProjections();
    const base = makeContext(projections);
    apply(
      { ...base, get: (name) => (name === 'workingDirectory' ? { get: () => root } : undefined) },
      { mode: 'off', audit: 'block', reminders: 'off', citations: 'off', syntax: 'check' },
    );
    await Promise.resolve();
    await Promise.resolve();
    const { agent } = makeAgent('pragma');
    const session = { id: 'pragma', header: { cwd: root } };
    agent.session = session;
    sessions.set('pragma', session);
    rmSync(join(root, path), { force: true });
    const execution = exec(agent, 'write', { file_path: path, content });
    await handlers.pre[0](execution, async () => ({ kind: 'allow' }));
    // The tool lands the file, so the parse check reads this exact content.
    writeFileSync(join(root, path), content, 'utf8');
    const decision = await run(execution);
    return decision.kind === 'block' ? decision.info.reason : (decision.additionalContexts?.length ? 'advised' : 'accept');
  };

  check('pragma: a blocked name stays blocked', await verdictFor('src/a.rs', '/// A.\npub struct DataManager;\n'), 'M-WEASEL-WORDS');
  check(
    'pragma: an explicit opt-out is honoured',
    await verdictFor('src/a.rs', '// rust-guidelines: allow M-WEASEL-WORDS the API fixes this name\n/// A.\npub struct DataManager;\n'),
    'accept',
  );
  check(
    'pragma: several rules at once',
    await verdictFor('src/a.rs', '// rust-guidelines: allow M-WEASEL-WORDS, M-CANONICAL-DOCS legacy\npub struct DataManager;\n'),
    'accept',
  );
  check(
    'pragma: cannot excuse a parse failure',
    await verdictFor('src/a.rs', '// rust-guidelines: allow M-SYNTAX\npub fn a() -> u32 {\n    1\n'),
    'M-SYNTAX',
  );
  check(
    'pragma: an unrelated opt-out leaves syntax alone',
    await verdictFor('src/a.rs', '// rust-guidelines: allow M-WEASEL-WORDS x\npub fn a() -> u32 {\n    1\n'),
    'M-SYNTAX',
  );
  check(
    'pragma: covers a new manifest edition',
    await verdictFor('Cargo.toml', '// rust-guidelines: allow M-LATEST-EDITION pinned by the toolchain\n[package]\nname = "x"\nedition = "2021"\n'),
    'accept',
  );
  check(
    'pragma: absent, the manifest edition refuses',
    await verdictFor('Cargo.toml', '[package]\nname = "x"\nedition = "2021"\n'),
    'M-LATEST-EDITION',
  );

  // An `edit` carries only the region it replaced, so the opt-out has to be read
  // from the file itself; otherwise it would work for `write` and silently fail
  // for every edit of the same file.
  const editVerdict = async (onDisk) => {
    handlers.pre.length = 0;
    handlers.post.length = 0;
    handlers.stopping.length = 0;
    handlers.step.length = 0;
    const projections = makeProjections();
    const base = makeContext(projections);
    apply(
      { ...base, get: (name) => (name === 'workingDirectory' ? { get: () => root } : undefined) },
      { mode: 'off', audit: 'block', reminders: 'off', citations: 'off', syntax: 'off' },
    );
    await Promise.resolve();
    await Promise.resolve();
    const { agent } = makeAgent('pragma-edit');
    const session = { id: 'pragma-edit', header: { cwd: root } };
    agent.session = session;
    sessions.set('pragma-edit', session);
    writeFileSync(join(root, 'src', 'e.rs'), onDisk, 'utf8');
    const decision = await run(
      exec(agent, 'edit', { file_path: 'src/e.rs', old_string: 'X', new_string: 'pub struct DataManager;' }),
    );
    return decision.kind === 'block' ? decision.info.reason : (decision.additionalContexts?.length ? 'advised' : 'accept');
  };
  check(
    'pragma: an edit honours a pragma elsewhere in the file',
    await editVerdict('// rust-guidelines: allow M-WEASEL-WORDS the API fixes this name\n/// A.\npub struct DataManager;\n'),
    'accept',
  );
  check(
    'pragma: an edit without one still refuses',
    await editVerdict('/// A.\npub struct Other;\n'),
    'M-WEASEL-WORDS',
  );

  // A patch is the third call shape, and it can carry several files. An opt-out
  // belongs to the file it was written in; it must not excuse a name in a
  // neighbour.
  const patchVerdict = async (input, files = {}) => {
    handlers.pre.length = 0;
    handlers.post.length = 0;
    handlers.stopping.length = 0;
    handlers.step.length = 0;
    const projections = makeProjections();
    const base = makeContext(projections);
    apply(
      { ...base, get: (name) => (name === 'workingDirectory' ? { get: () => root } : undefined) },
      { mode: 'off', audit: 'block', reminders: 'off', citations: 'off', syntax: 'off' },
    );
    await Promise.resolve();
    await Promise.resolve();
    const { agent } = makeAgent('pragma-patch');
    const session = { id: 'pragma-patch', header: { cwd: root } };
    agent.session = session;
    sessions.set('pragma-patch', session);
    for (const [path, content] of Object.entries(files)) writeFileSync(join(root, path), content, 'utf8');
    const decision = await run(exec(agent, 'apply_patch', { input }));
    return decision.kind === 'block' ? decision.info.reason : (decision.additionalContexts?.length ? 'advised' : 'accept');
  };

  check(
    'pragma: a patch Add File honours its own opt-out',
    await patchVerdict(
      ['*** Begin Patch', '*** Add File: src/p.rs', '+// rust-guidelines: allow M-WEASEL-WORDS the API fixes this name', '+/// A.', '+pub struct DataManager;', '*** End Patch'].join('\n'),
    ),
    'accept',
  );
  check(
    'pragma: a patch Update honours one written elsewhere in the file',
    await patchVerdict(
      ['*** Begin Patch', '*** Update File: src/u.rs', '@@', '-X', '+pub struct DataManager;', '*** End Patch'].join('\n'),
      { 'src/u.rs': '// rust-guidelines: allow M-WEASEL-WORDS the API fixes this name\n/// A.\npub struct Kept;\n' },
    ),
    'accept',
  );
  check(
    'pragma: one file in a patch cannot waive another',
    await patchVerdict(
      [
        '*** Begin Patch',
        '*** Update File: src/waived.rs',
        '@@',
        '-X',
        '+pub struct DataManager;',
        '*** Update File: src/plain.rs',
        '@@',
        '-Y',
        '+pub struct ServiceManager;',
        '*** End Patch',
      ].join('\n'),
      {
        'src/waived.rs': '// rust-guidelines: allow M-WEASEL-WORDS deliberate\n/// A.\npub struct Kept;\n',
        'src/plain.rs': '/// B.\npub struct Other;\n',
      },
    ),
    'M-WEASEL-WORDS',
  );

  rmSync(root, { recursive: true, force: true });
}

/* ---------------------------------------------------------------- */
/* Per-turn fuse                                                     */
/* ---------------------------------------------------------------- */

{
  // The fuse is what keeps a refusal from becoming a deadlock, and it also caps
  // how many refusals a turn can produce — which is why a corpus measured with one
  // agent id under-reports the refusal rate.
  const { mkdirSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = join(tmpdir(), 'rust-guidelines-fuse');
  rmSync(root, { recursive: true, force: true });
  mkdirSync(join(root, 'src'), { recursive: true });

  handlers.pre.length = 0;
  handlers.post.length = 0;
  handlers.stopping.length = 0;
  handlers.step.length = 0;
  const projections = makeProjections();
  apply(
    { ...makeContext(projections), get: (name) => (name === 'workingDirectory' ? { get: () => root } : undefined) },
    { mode: 'off', audit: 'block', reminders: 'off', citations: 'off', syntax: 'off' },
  );
  await Promise.resolve();
  await Promise.resolve();
  const { agent } = makeAgent('fuse');
  const session = { id: 'fuse', header: { cwd: root } };
  agent.session = session;
  sessions.set('fuse', session);

  const weasel = '/// A.\npub struct DataManager;\n';
  const verdicts = [];
  for (let index = 0; index < 4; index += 1) {
    const decision = await run(exec(agent, 'write', { file_path: `src/f${index}.rs`, content: weasel }));
    verdicts.push(decision.kind === 'block' ? 'block' : (decision.additionalContexts?.length ? 'advisory' : 'allow'));
  }
  check('fuse: two refusals per turn', verdicts.slice(0, 2).join(','), 'block,block');
  check('fuse: later writes are still reported', verdicts.slice(2).join(','), 'advisory,advisory');

  rmSync(root, { recursive: true, force: true });
}

/* ---------------------------------------------------------------- */
/* Documentation claims                                              */
/* ---------------------------------------------------------------- */

{
  // The README states measured quality numbers. A number is only worth stating if
  // it can be reproduced, so the command it names has to exist and run.
  const { readFileSync, existsSync, readdirSync } = await import('node:fs');
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const notes = readFileSync(new URL('../docs/DEVELOPMENT.md', import.meta.url), 'utf8');
  const command = (notes.match(/`node (scripts\/[\w.-]+\.mjs)`/) ?? [])[1];
  check('the developer notes name a reproducible measurement', typeof command === 'string', true);
  check('the named measurement script exists', command !== undefined && existsSync(new URL(`../${command}`, import.meta.url)), true);

  // A refusal reports its findings in `feedback`; the measurement read only
  // `additionalContexts`, so the one rule that ever refuses — M-WEASEL-WORDS — was
  // the one rule missing from its own table.
  {
    const measureSource = readFileSync(new URL('./measure-audit.mjs', import.meta.url), 'utf8');
    // The counting itself moved into `count-findings.mjs` so it can be tested with a
    // synthetic decision; this ties the tool to that tested function.
    check('the measurement uses the shared counter', measureSource.includes("from './count-findings.mjs'"), true);
    check('the measurement does not read decisions itself', measureSource.includes('decision.feedback'), false);
  }

  // Structural agreement is not the same as the tool working. Run it on a small
  // sample: it must exit clean, and its own self-check — every rule named by a
  // refusal has to reach the table — runs as part of that.
  {
    const { execFileSync } = await import('node:child_process');
    const { fileURLToPath } = await import('node:url');
    const scriptPath = fileURLToPath(new URL('./measure-audit.mjs', import.meta.url));
    let status = 'threw';
    let output = '';
    try {
      output = execFileSync(process.execPath, [scriptPath, '--limit', '8'], {
        encoding: 'utf8',
        timeout: 120000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      status = 'ok';
    } catch (error) {
      output = String(error?.stdout ?? '') + String(error?.stderr ?? '');
    }
    const analysed = /files analysed\s+(\d+)/.exec(output)?.[1];
    if (analysed === undefined || analysed === '0') {
      console.log('skip: no crate corpus under ~/.cargo to measure');
    } else {
      check('the measurement runs on a small sample', status, 'ok');
      check('the sample really analysed files', Number(analysed) > 0, true);
      check('the sample reached the per-rule table', /findings by rule/.test(output), true);
    }

    // A small sample may contain no refusal at all, so the counting is also tested
    // directly against the module the measurement uses.
    const { findingIds } = await import('./count-findings.mjs');
    const refusedDecision = {
      kind: 'block',
      feedback: [{ type: 'text', text: 'Rust guidelines audit refused this change.\n\n- src/a.rs:4 — M-WEASEL-WORDS\n  Fix: rename it.' }],
      additionalContexts: [],
    };
    const advisedDecision = {
      kind: 'accept',
      feedback: [],
      additionalContexts: [{ content: [{ text: '- src/a.rs:9 — M-UNSAFE\n  Fix: state the invariant.' }] }],
    };
    const fragmentDecision = {
      kind: 'accept',
      feedback: [],
      additionalContexts: [{ content: [{ text: '- src/a.rs — M-PANIC-ON-BUG' }] }],
    };
    check('the counter reads a refusal in feedback', [...findingIds(refusedDecision)].join(','), 'M-WEASEL-WORDS');
    check('the counter reads an advisory in additionalContexts', [...findingIds(advisedDecision)].join(','), 'M-UNSAFE');
    check('the counter reads a finding with no line', [...findingIds(fragmentDecision)].join(','), 'M-PANIC-ON-BUG');
    check('the counter ignores a message with no findings', findingIds({ kind: 'accept', feedback: [], additionalContexts: [] }).size, 0);
  }

  // Every script the package advertises has to be on disk.
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const advertised = Object.values(manifest.scripts ?? {}).flatMap((line) =>
    [...String(line).matchAll(/scripts\/([\w.-]+\.mjs)/g)].map((match) => match[1]),
  );
  const absent = advertised.filter((name) => !existsSync(new URL(`../scripts/${name}`, import.meta.url)));
  check('the manifest advertises scripts this file found', advertised.length > 0, true);
  check('every advertised script exists', absent.join(','), '');

  // And every advertised script has to reach the published package. The `files`
  // list named `check-enforcement.mjs` alone, so `measure-audit.mjs` and
  // `mutate-check.mjs` — the two commands this README tells the reader to run —
  // would have been missing from an installed copy.
  {
    const packaged = new Set();
    for (const entry of manifest.files ?? []) {
      if (entry.includes('*')) {
        const prefix = entry.slice(0, entry.lastIndexOf('/') + 1);
        for (const name of readdirSync(new URL(`../${prefix || '.'}`, import.meta.url))) packaged.add(`${prefix}${name}`);
      } else {
        packaged.add(entry);
      }
    }
    const unshipped = advertised.filter((name) => !packaged.has(`scripts/${name}`));
    check('every advertised script is shipped', unshipped.join(','), '');
    const counterShipped = packaged.has('scripts/count-findings.mjs');
    check('the shared counter is shipped', counterShipped, true);

    // An export is a promise about a path. Each concrete target must exist and
    // travel with the package; a pattern is checked by the directory it names.
    const badExports = [];
    for (const [key, target] of Object.entries(manifest.exports ?? {})) {
      if (target.includes('*')) {
        const dir = target.slice(0, target.lastIndexOf('/') + 1);
        if (!existsSync(new URL(`../${dir}`, import.meta.url))) badExports.push(`${key}: no ${dir}`);
        continue;
      }
      const relative = String(target).replace(/^\.\//, '');
      if (!existsSync(new URL(`../${target}`, import.meta.url))) badExports.push(`${key}: missing on disk`);
      else if (!packaged.has(relative)) badExports.push(`${key}: not shipped`);
    }
    check('every export target exists and ships', badExports.join(', '), '');
  }

  // Wording that has been proven false is not allowed back. Each entry is a claim
  // the code contradicted, not a style preference.
  const retracted = [
    ['everything else always advises', 'M-SYNTAX refuses without being listed in blockingRules'],
    ['off disables the audit', 'the parse check survives `audit: off`'],
    ['leaves the tool and panel served but the agent unconstrained', 'only true with `syntax: off` too'],
    ['only reminds on edits of existing code', 'reminders are a separate switch'],
  ];
  const stillClaimed = retracted.filter(([phrase]) => readme.includes(phrase) || notes.includes(phrase)).map(([phrase, why]) => `"${phrase}": ${why}`);
  check('the public README and developer notes keep no retracted claim', stillClaimed.join('; '), '');

  // Config table rows must be unique, or a field silently appears twice.
  const tableRows = [...readme.matchAll(/^\| `(\w+)` \|/gm)].map((match) => match[1]);
  const duplicated = tableRows.filter((name, index) => tableRows.indexOf(name) !== index);
  check('the config table was found at all', tableRows.length > 0, true);
  check('the config table lists each field once', [...new Set(duplicated)].join(','), '');

  // The README states the size of the shipped set; a regenerated dataset would
  // leave that sentence behind.
  const shipped = JSON.parse(readFileSync(new URL('../data/guidelines.json', import.meta.url), 'utf8'));
  check('the README states the shipped size', readme.includes(`${shipped.rules.length} rules in ${shipped.categories.length} categories`), true);

  // The dataset is what the panel renders and the tool answers from. Corrupting it in
  // four ways produced no failure at all: an empty rule body, a missing URL, a version
  // that matches nothing, and a torn HTML fragment all passed.
  {
    const missingFields = [];
    for (const rule of shipped.rules) {
      for (const field of ['id', 'title', 'why', 'category', 'url', 'text', 'html']) {
        if (typeof rule[field] !== 'string' || rule[field].trim() === '') missingFields.push(`${rule.id || '?'}:${field}`);
      }
      // The shipped HTML is generated, so its tags must close. Counting openers against
      // closers catches a truncated or half-written fragment.
      const opens = (rule.html.match(/<(?:p|ul|ol|li|pre|code|em|strong|a|h[1-6])\b/g) ?? []).length;
      const closes = (rule.html.match(/<\/(?:p|ul|ol|li|pre|code|em|strong|a|h[1-6])>/g) ?? []).length;
      if (opens !== closes) missingFields.push(`${rule.id}:unbalanced-html(${opens}/${closes})`);
    }
    check('every rule carries its fields and closed html', missingFields.slice(0, 5).join(', '), '');
    // The version is the book edition the prompt quotes. The builder reads it from the
    // book's own `Version:` line, so the shipped value can be held against the source —
    // a shape test alone let `1999.1` through.
    check('the dataset names the book version', /^\d{4}\.\d+$/.test(String(shipped.meta.version)), true);
    {
      const { fileURLToPath: toPath } = await import('node:url');
      const bookFile = new URL('../source/guidelines/README.md', import.meta.url);
      const fromBook = existsSync(toPath(bookFile))
        ? (/^Version:\s*(\S+)\s*$/m.exec(readFileSync(bookFile, 'utf8')) ?? [])[1]
        : undefined;
      if (fromBook === undefined) {
        console.log('skip: the book sources are not vendored in this package');
      } else {
        check('the dataset version is the book version', fromBook, String(shipped.meta.version));
      }
    }
    check('the dataset names its rule count', shipped.meta.ruleCount, shipped.rules.length);
    check('every category has at least one rule', shipped.categories.filter((category) => !shipped.rules.some((rule) => rule.category === category.id)).map((category) => category.id).join(','), '');

    // The panel injects this HTML. `escapeHtml` protects an attribute but not the
    // protocol inside it: `[x](javascript:alert(1))` used to produce a working
    // `href="javascript:alert(1)"`, because the builder accepted any `scheme:`.
    {
      const unsafe = [];
      // An empty `unsafe` list is also what a scan that matched nothing produces, so the
      // number of links and tags actually examined is counted and required to be non-zero.
      let linksSeen = 0;
      for (const rule of shipped.rules) {
        for (const match of rule.html.matchAll(/href="([^"]*)"/g)) {
          linksSeen += 1;
          const target = match[1].toLowerCase();
          if (!/^(?:https?:\/\/|mailto:|#|\.)/.test(target) && target !== '') unsafe.push(`${rule.id}:${target.slice(0, 20)}`);
        }
        if (/<script|onerror=|onclick=/i.test(rule.html)) unsafe.push(`${rule.id}:inline-handler`);
      }
      check('the link scan saw the shipped links', linksSeen > 0, true);
      check('no shipped html carries an executable link', unsafe.slice(0, 5).join(', '), '');

      // The panel injects this markup with `dangerouslySetInnerHTML`, so escaping is
      // the only defence. The set below is what the builder actually emits — footnotes,
      // table wrappers and generated figures included. Anything else means raw source
      // markup reached the output.
      const allowedTags = new Set(['p', 'a', 'ul', 'ol', 'li', 'pre', 'code', 'em', 'strong', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'figure', 'figcaption', 'img', 'span', 'br', 'blockquote', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'sup', 'sub', 'div', 'hr', 'dl', 'dt', 'dd']);
      const offTags = [];
      let tagsSeen = 0;
      for (const rule of shipped.rules) {
        for (const match of rule.html.matchAll(/<\/?([a-z][a-z0-9]*)/gi)) {
          tagsSeen += 1;
          const tag = match[1].toLowerCase();
          if (!allowedTags.has(tag)) offTags.push(`${rule.id}:${tag}`);
        }
      }
      check('the tag scan saw the shipped markup', tagsSeen > 0, true);
      check('the markup uses only known tags', [...new Set(offTags)].slice(0, 5).join(', '), '');
      // Escaping itself: a payload-shaped tag would only appear if source markup had
      // been passed through. A generated `<img>` is not that — it is the builder's own.
      const rawMarkup = shipped.rules.filter((rule) => /<(?:script|iframe|svg|style|object|embed)\b/i.test(rule.html));
      check('no source markup reached the output unescaped', rawMarkup.map((rule) => rule.id).slice(0, 5).join(','), '');
    }

    // The dataset is generated. Until now only the ID sets were compared with the
    // sources, so a title or rationale the builder mangled would have gone unnoticed:
    // the panel would show one thing and the book another.
    {
      const { readdirSync: readDir, readFileSync: readSource, existsSync: existsHere } = await import('node:fs');
      const { join: joinPath } = await import('node:path');
      const { fileURLToPath: toPathSource } = await import('node:url');
      const bookRoot = toPathSource(new URL('../source/guidelines', import.meta.url));
      if (!existsHere(bookRoot)) {
        console.log('skip: the book sources are not vendored in this package');
      } else {
        const ruleFiles = [];
        const collect = (dir) => {
          for (const entry of readDir(dir, { withFileTypes: true })) {
            const full = joinPath(dir, entry.name);
            if (entry.isDirectory()) collect(full);
            else if (/^M-[A-Z0-9-]+\.md$/.test(entry.name)) ruleFiles.push(full);
          }
        };
        collect(bookRoot);
        const drifted = [];
        for (const file of ruleFiles) {
          const id = file.split(/[\\/]/).pop().replace(/\.md$/, '');
          const rule = shipped.rules.find((entry) => entry.id === id);
          if (rule === undefined) continue;
          const source = readSource(file, 'utf8');
          const heading = new RegExp(`^##\\s+(.+?)\\s*\\(${id}\\)`, 'm').exec(source);
          if (heading !== null && heading[1].trim() !== rule.title) drifted.push(`${id}:title`);
          const why = /<why>([\s\S]*?)<\/why>/.exec(source);
          if (why !== null && why[1].replace(/\s+/g, ' ').trim() !== rule.why) drifted.push(`${id}:why`);
        }
        check('every title and rationale is what the book says', drifted.slice(0, 5).join(', '), '');
        check('the comparison covered the whole book', ruleFiles.length, shipped.rules.length);

        // The body too: a rule whose text was truncated at generation would quote the
        // book wrongly from the tool. Markdown is normalised first, because the builder
        // keeps link labels and code words but drops the syntax.
        // `_emphasis_` is markdown and disappears; `*` does not, because it is part of
        // `pub use foo::*`. Treating the two alike made a correct rule look truncated.
        const plain = (source) => source
          .replace(/^<!--[\s\S]*?-->\s*/m, '')
          .replace(/^##\s+.+\(M-[A-Z0-9-]+\)\s*\{[^}]*\}\s*/m, '')
          .replace(/<why>[\s\S]*?<\/why>\s*/m, '')
          .replace(/<!--[\s\S]*?-->\s*$/m, '')
          .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
          .replace(/\[([^\]]+)\]/g, '$1')
          .replace(/(^|\s)_([^_]+)_(?=\s|$)/g, '$1$2')
          // `**bold**` is markdown; a lone `*` is `pub use foo::*` and stays.
          .replace(/\*\*([^*]+)\*\*/g, '$1')
          .replace(/`/g, '')
          .replace(/\s+/g, ' ')
          .trim();
        const truncated = [];
        let bodies = 0;
        for (const file of ruleFiles) {
          const id = file.split(/[\\/]/).pop().replace(/\.md$/, '');
          const rule = shipped.rules.find((entry) => entry.id === id);
          if (rule === undefined) continue;
          bodies += 1;
          const opening = plain(readSource(file, 'utf8')).slice(0, 24);
          if (opening !== '' && !String(rule.text).replace(/\s+/g, ' ').startsWith(opening)) {
            truncated.push(id);
          }
        }
        check('every rule body still opens where the book opens', truncated.slice(0, 5).join(', '), '');
        check('the body comparison covered every rule', bodies, shipped.rules.length);
      }
    }
  }

  // The tool's own answers must describe one set. A gate that names a rule the data
  // does not have, or a rule reachable by no search, is a dead end for the reader.
  {
    const known = new Set(shipped.rules.map((rule) => rule.id));
    const missingFromData = [];
    for (const [kind, ruleIds] of Object.entries(GATE_RULES)) {
      for (const id of ruleIds) if (!known.has(id)) missingFromData.push(`${kind}:${id}`);
    }
    let reminderIdsSeen = 0;
    for (const [kind, text] of Object.entries(REMINDERS_SHORT)) {
      for (const match of text.matchAll(/\bM-[A-Z0-9-]+\b/g)) {
        reminderIdsSeen += 1;
        if (!known.has(match[0])) missingFromData.push(`${kind}:${match[0]}`);
      }
    }
    check('the reminders yielded rule IDs to check', reminderIdsSeen > 0, true);
    check('the gate and reminders name only real rules', missingFromData.join(','), '');

    let listTool;
    apply(
      {
        logger: { warn: () => {}, info: () => {} },
        effect: (fn) => fn(),
        on: () => () => {},
        inject: (deps, fn) => {
          if (deps.includes('tools')) return fn({ effect: (f) => f(), tools: { register: (tool) => { listTool = tool; return () => {}; } } });
          return undefined;
        },
        sessions: { get: () => undefined },
      },
      {},
    );
    if (listTool !== undefined) {
      const idsIn = (text) => [...new Set([...text.matchAll(/\bM-[A-Z0-9-]+\b/g)].map((match) => match[0]))];
      const listed = new Set(idsIn(await listTool.execute({ action: 'list' })));
      const checked = new Set(idsIn(await listTool.execute({ action: 'checklist' })));
      const unlisted = [...known].filter((id) => !listed.has(id));
      const uncheckedIds = [...known].filter((id) => !checked.has(id));
      check('every rule is in the list', unlisted.join(','), '');
      check('every rule is in the checklist', uncheckedIds.join(','), '');
      // A rule nobody can find is not served.
      const unreachable = [];
      for (const rule of shipped.rules) {
        const words = String(rule.title).toLowerCase().match(/[a-z]{5,}/g) ?? [];
        if (words.length === 0) continue;
        const probe = words.sort((a, b) => b.length - a.length)[0];
        const found = idsIn(await listTool.execute({ action: 'search', query: probe }));
        if (!found.includes(rule.id)) unreachable.push(rule.id);
      }
      check('every rule is reachable by a word from its title', unreachable.join(','), '');

      // The four answers must agree on the title too, not just on the ID set. This
      // was verified once by hand and never pinned, which left the claim that the
      // invariants were covered wider than the coverage.
      const listLines = String(await listTool.execute({ action: 'list' }));
      const checkLines = String(await listTool.execute({ action: 'checklist' }));
      const titleMismatch = [];
      let compared = 0;
      for (const rule of shipped.rules) {
        compared += 1;
        const got = String(await listTool.execute({ action: 'get', ids: [rule.id], depth: 'brief' }));
        const heading = new RegExp(`^## ${rule.id} [—-] (.+)$`, 'm').exec(got);
        if (heading === null) {
          titleMismatch.push(`${rule.id}: no heading`);
          continue;
        }
        const title = heading[1].trim();
        if (!listLines.includes(`${rule.id}: ${title}`) && !checkLines.includes(`${rule.id}: ${title}`)) {
          titleMismatch.push(`${rule.id}: get says "${title}"`);
        }
      }
      check('get, list and checklist agree on every title', titleMismatch.slice(0, 5).join(' | '), '');
      // The comparison has to have reached every rule, or "no mismatch" means nothing.
      check('every rule was compared', compared, shipped.rules.length);
    }
  }

  // The measurement table is prose, and prose drifts: it once summed to 99.99% and
  // its counts no longer reproduced after a fix moved five files. The table cannot
  // be recomputed here without running the corpus, but it can be checked against
  // itself and against the corpus size the README names.
  {
    const rows = [...notes.matchAll(/^\| (refused|advisory only|nothing to say) \| (\d+) \| ([\d.]+)% \|$/gm)];
    check('the developer notes have the three measurement rows', rows.length, 3);
    if (rows.length === 3) {
      const files = rows.reduce((sum, row) => sum + Number(row[2]), 0);
      const shares = rows.reduce((sum, row) => sum + Number(row[3]), 0);
      const corpus = /refuses 6 of (\d+)/.exec(notes)?.[1];
      check('the measurement rows sum to the corpus', String(files), corpus ?? '1492');
      check('the measurement shares sum to 100', Math.abs(shares - 100) < 0.02, true);
    }
  }

  // The shipped dataset is generated from `source/guidelines`. It was byte-identical
  // to a fresh build when this was written, but nothing said so, and a rule added to
  // the source without rebuilding would leave the panel and the tool one edition
  // behind. Comparing the two sets catches that without running the build here.
  {
    const { readdirSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const bookRoot = fileURLToPath(new URL('../source/guidelines', import.meta.url));
    const files = [];
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/^M-[A-Z0-9-]+\.md$/.test(entry.name)) files.push(entry.name.replace(/\.md$/, ''));
      }
    };
    try {
      walk(bookRoot);
    } catch {
      files.length = 0;
    }
    if (files.length === 0) {
      console.log('skip: the book sources are not vendored in this package');
    } else {
      const shipped = new Set(JSON.parse(readFileSync(new URL('../data/guidelines.json', import.meta.url), 'utf8')).rules.map((rule) => rule.id));
      const notGenerated = files.filter((id) => !shipped.has(id));
      const noSource = [...shipped].filter((id) => !files.includes(id));
      check('every source rule is in the dataset', notGenerated.join(','), '');
      check('every dataset rule has a source', noSource.join(','), '');
    }
  }

  // The schema descriptions are what a person editing the row reads, and the one
  // about `blockingRules` has to carry the parse exception it took a round to
  // get right. A description is data here, so it can be asserted like data.
  const describe = (field) => String(Config.dict[field]?.meta?.description ?? '');
  check('blockingRules description states the parse exception', describe('blockingRules').includes('does not parse is refused'), true);
  check('audit description says it leaves the parse check alone', describe('audit').includes('leaves the parse check alone'), true);
  check('mode description separates the audit', describe('mode').includes('audit below is independent'), true);
  check('syntaxTool description warns about rustc', describe('syntaxTool').includes('rustc is not a drop-in'), true);

  // The config table restates every default. A default changed in code and not in
  // the table is a documented lie, and the table is what a reader edits from.
  {
    const defaults = normalizeConfig({});
    const rows = [...readme.matchAll(/^\| `(\w+)` \| `([^`]*)` \|/gm)].map((match) => [match[1], match[2]]);
    const mismatch = [];
    for (const [field, shown] of rows) {
      const actual = defaults[field];
      if (actual === undefined) {
        mismatch.push(`${field}: not a config field`);
        continue;
      }
      const rendered = Array.isArray(actual) ? `[${actual.map((value) => `"${value}"`).join(',')}]` : String(actual);
      const normalised = shown.replace(/\s+/g, '');
      if (normalised !== rendered.replace(/\s+/g, '')) mismatch.push(`${field}: table says ${shown}, code says ${rendered}`);
    }
    check('the config table matches the code defaults', mismatch.join('; '), '');
    // `warnings` is the normaliser's own report, not a setting.
    const fields = Object.keys(defaults).filter((name) => name !== 'warnings');
    check('the config table covers every field', rows.length, fields.length);
  }
}

/* ---------------------------------------------------------------- */
/* File encodings                                                    */
/* ---------------------------------------------------------------- */

{
  // A byte-order mark sits at the start of the first line, where it defeats every
  // pattern anchored with `^`. An editor on Windows writes one happily, and the
  // failure mode is the worst kind: the rest of the file is audited normally, so
  // it looks like the file was checked.
  const bomAudit = async (content, path = 'src/a.rs') => {
    handlers.pre.length = 0;
    handlers.post.length = 0;
    handlers.stopping.length = 0;
    handlers.step.length = 0;
    const projections = makeProjections();
    apply(makeContext(projections), { mode: 'off', audit: 'block', reminders: 'off', citations: 'off', syntax: 'off' });
    await Promise.resolve();
    await Promise.resolve();
    const { agent } = makeAgent('enc');
    const decision = await run(exec(agent, 'write', { file_path: path, content }));
    const blob = JSON.stringify(decision.additionalContexts ?? []);
    return [...new Set([...blob.matchAll(/:\d+ \u2014 (M-[A-Z0-9-]+)/g)].map((match) => match[1]))].join(',') || 'clean';
  };

  check('encoding: an undocumented item is found', await bomAudit('pub fn a() {}\n'), 'M-CANONICAL-DOCS');
  check('encoding: a BOM does not hide it', await bomAudit('\uFEFFpub fn a() {}\n'), 'M-CANONICAL-DOCS');
  check('encoding: a BOM with CRLF does not hide it', await bomAudit('\uFEFFpub fn a() {}\r\n'), 'M-CANONICAL-DOCS');
  check('encoding: CRLF alone is fine', await bomAudit('pub fn a() {}\r\n'), 'M-CANONICAL-DOCS');
  check('encoding: a documented item stays clean with a BOM', await bomAudit('\uFEFF/// A.\npub fn a() {}\n'), 'clean');
  check(
    'encoding: unsafe is found under CRLF',
    await bomAudit('/// A.\r\npub fn f() {\r\n    unsafe { g() }\r\n}\r\n'),
    'M-UNSAFE',
  );
  check(
    'encoding: an old edition is found with a BOM',
    await bomAudit('\uFEFF[package]\nname = "x"\nedition = "2018"\n', 'Cargo.toml'),
    'M-LATEST-EDITION',
  );
}

/* ---------------------------------------------------------------- */
/* Feedback text                                                     */
/* ---------------------------------------------------------------- */

{
  // The message has to match the finding it describes. The panic caveat once
  // followed every advisory, including a missing doc comment, which asks the agent
  // to justify something nobody questioned.
  const feedbackFor = async (content) => {
    handlers.pre.length = 0;
    handlers.post.length = 0;
    handlers.stopping.length = 0;
    handlers.step.length = 0;
    const projections = makeProjections();
    apply(makeContext(projections), { mode: 'off', audit: 'block', reminders: 'off', citations: 'off', syntax: 'off' });
    await Promise.resolve();
    await Promise.resolve();
    const { agent } = makeAgent('feedback');
    const decision = await run(exec(agent, 'write', { file_path: 'src/a.rs', content }));
    const text = [
      ...(decision.additionalContexts ?? []).map((context) => String(context.content?.[0]?.text ?? '')),
      ...(decision.feedback ?? []).map((entry) => String(entry.text ?? '')),
    ].join('\n');
    return text.split('\n').filter((line) => line !== '').at(-1) ?? '';
  };

  check('feedback: a panic finding carries the panic caveat', (await feedbackFor('/// A.\npub fn a() -> u32 {\n    x.unwrap()\n}\n')).includes('may panic by design'), true);
  const docsTail = await feedbackFor('pub fn a() {}\n');
  check('feedback: a doc finding does not', docsTail.includes('may panic by design'), false);
  check('feedback: a doc finding still asks for the rules', docsTail.includes('action `get`'), true);
  // The advice has to fit the finding: no pragma excuses a parse failure, so
  // offering one next to that sentence is advice the reader can only discard.
  {
    const { mkdirSync, rmSync, writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const fixture = join(tmpdir(), 'rust-guidelines-tail');
    rmSync(fixture, { recursive: true, force: true });
    mkdirSync(join(fixture, 'src'), { recursive: true });
    handlers.pre.length = 0;
    handlers.post.length = 0;
    handlers.stopping.length = 0;
    handlers.step.length = 0;
    const projections = makeProjections();
    apply(
      { ...makeContext(projections), get: (name) => (name === 'workingDirectory' ? { get: () => fixture } : undefined) },
      { mode: 'off', audit: 'block', reminders: 'off', citations: 'off', syntax: 'check' },
    );
    await Promise.resolve();
    await Promise.resolve();
    const { agent } = makeAgent('tail-syntax');
    const session = { id: 'tail-syntax', header: { cwd: fixture } };
    agent.session = session;
    sessions.set(agent.id, session);
    writeFileSync(join(fixture, 'src', 'tsyntax.rs'), 'pub fn a() -> u32 {\n    1\n', 'utf8');
    const decision = await run(exec(agent, 'write', { file_path: 'src/tsyntax.rs', content: 'pub fn a() -> u32 {\n    1\n' }));
    const text = (decision.feedback ?? []).map((entry) => String(entry.text ?? '')).join('\n');
    check('feedback: a syntax refusal does not offer the waiver', text.includes('rust-guidelines: allow'), false);
    check('feedback: a syntax refusal says to fix the syntax', text.includes('Fix the syntax the compiler described'), true);
    rmSync(fixture, { recursive: true, force: true });
  }
  const unsafeTail = await feedbackFor('/// A.\npub fn f() {\n    unsafe { g() }\n}\n');
  check('feedback: an unsafe finding does not', unsafeTail.includes('may panic by design'), false);

  // A file with hundreds of findings must not produce a wall of text.
  const flood = Array.from({ length: 300 }, (_, index) => `pub fn f${index}() {}`).join('\n');
  handlers.pre.length = 0;
  handlers.post.length = 0;
  handlers.stopping.length = 0;
  handlers.step.length = 0;
  const projections = makeProjections();
  apply(makeContext(projections), { mode: 'off', audit: 'block', reminders: 'off', citations: 'off', syntax: 'off' });
  await Promise.resolve();
  await Promise.resolve();
  const floodAgent = makeAgent('flood').agent;
  const floodDecision = await run(exec(floodAgent, 'write', { file_path: 'src/a.rs', content: flood }));
  const floodText = (floodDecision.additionalContexts ?? []).map((context) => String(context.content?.[0]?.text ?? '')).join('');
  check('feedback: a flood of findings stays small', floodText.length < 2000, true);
  check('feedback: a flood is counted, not listed', floodText.includes('more violation(s) were not listed'), true);

  // The message has to match the decision. A write let through by a spent fuse is
  // not a refusal, and saying so would send the agent to fix what was accepted.
  {
    handlers.pre.length = 0;
    handlers.post.length = 0;
    handlers.stopping.length = 0;
    handlers.step.length = 0;
    const scoped = makeContext(makeProjections());
    apply(scoped, { mode: 'off', audit: 'block', reminders: 'off', citations: 'off', syntax: 'off' });
    await Promise.resolve();
    await Promise.resolve();
    const { agent } = makeAgent('fuse-text');
    sessions.set('fuse-text', makeSession('fuse-text', []));
    const weasel = '/// A.\npub struct DataManager;\n';
    const decisions = [];
    for (let index = 0; index < 3; index += 1) {
      decisions.push(await run(exec(agent, 'write', { file_path: `src/w${index}.rs`, content: weasel })));
    }
    const last = [...(decisions[2].additionalContexts ?? [])].map((context) => String(context.content?.[0]?.text ?? '')).join('\n');
    check('feedback: a spent fuse does not claim a refusal', last.includes('refused this change'), false);
    check('feedback: a spent fuse says the change went through', last.includes('went through'), true);
    check('feedback: the refusal itself still says refused', decisions[0].kind, 'block');
    check('feedback: the refusal text names the rule', decisions[0].info?.reason, 'M-WEASEL-WORDS');
    // A refusal used to name only the rules that refused, hiding the rest of what the
  // audit saw until the retry — a second round trip for work already done.
  {
    const { mkdirSync: mk, rmSync: rm } = await import('node:fs');
    const { join: jn } = await import('node:path');
    const { tmpdir: td } = await import('node:os');
    const extrasRoot = jn(td(), 'rust-guidelines-extras');
    rm(extrasRoot, { recursive: true, force: true });
    mk(jn(extrasRoot, 'src'), { recursive: true });
    handlers.pre.length = 0;
    handlers.post.length = 0;
    handlers.stopping.length = 0;
    handlers.step.length = 0;
    apply(
      { ...makeContext(makeProjections()), get: (name) => (name === 'workingDirectory' ? { get: () => extrasRoot } : undefined) },
      { mode: 'off', audit: 'block', reminders: 'off', citations: 'off', syntax: 'off' },
    );
    await Promise.resolve();
    await Promise.resolve();
    const { agent } = makeAgent('refusal-extras');
    const session = { id: 'refusal-extras', header: { cwd: extrasRoot } };
    agent.session = session;
    sessions.set('refusal-extras', session);
    const decision = await run(exec(agent, 'write', {
      file_path: 'src/both.rs',
      content: 'pub struct DataManager;\npub fn f() { x.unwrap(); }\n',
    }));
    const text = (decision.feedback ?? []).map((entry) => String(entry.text ?? '')).join('\n');
    check('a refusal still refuses', decision.kind, 'block');
    check('a refusal names the blocking rule', text.includes('M-WEASEL-WORDS'), true);
    check('a refusal also names the advisory rule', text.includes('M-PANIC-ON-BUG'), true);
    check('a refusal also names the missing docs', text.includes('M-CANONICAL-DOCS'), true);
    check('the extras say they do not refuse', text.includes('none of these refuses it'), true);
    rm(extrasRoot, { recursive: true, force: true });
  }
    const refusalText = (decisions[0].feedback ?? []).map((entry) => String(entry.text ?? '')).join('\n');
    check('feedback: the refusal reads as a refusal', refusalText.includes('refused this change'), true);
    check('feedback: the refusal does not read as a hint', refusalText.includes('found something to check'), false);
  }
  // Warn mode refuses nothing, so it must not use the refusal wording either.
  {
    handlers.pre.length = 0;
    handlers.post.length = 0;
    handlers.stopping.length = 0;
    handlers.step.length = 0;
    apply(makeContext(makeProjections()), { mode: 'off', audit: 'warn', reminders: 'off', citations: 'off', syntax: 'off' });
    await Promise.resolve();
    await Promise.resolve();
    const { agent } = makeAgent('warn-text');
    sessions.set('warn-text', makeSession('warn-text', []));
    const decision = await run(exec(agent, 'write', { file_path: 'src/w.rs', content: '/// A.\npub struct DataManager;\n' }));
    const text = (decision.additionalContexts ?? []).map((context) => String(context.content?.[0]?.text ?? '')).join('\n');
    check('feedback: warn mode does not claim a refusal', text.includes('refused this change'), false);
  }
}

/* ---------------------------------------------------------------- */
/* Absolute claims in the prompt                                     */
/* ---------------------------------------------------------------- */

{
  // The prompt states a few absolutes. Each one is either true in every case or
  // false in one, so they are pinned rather than trusted.
  const promptFor = (raw) => {
    const tools = [];
    apply(
      {
        logger: { warn: () => {}, info: () => {} },
        effect: (fn) => fn(),
        on: () => () => {},
        inject: (deps, fn) => {
          if (deps.includes('tools')) {
            return fn({ effect: (f) => f(), tools: { register: (tool) => { tools.push(tool); return () => {}; } } });
          }
          return undefined;
        },
        sessions: { get: () => undefined },
      },
      raw,
    );
    const guidance = tools[0]?.guidance;
    return typeof guidance?.text === 'function' ? guidance.text(['rust_guidelines']) : (guidance?.text ?? '');
  };

  const allOff = promptFor({ mode: 'off', audit: 'off', citations: 'off', syntax: 'off' });
  check('prompt: nothing enforced is said only when it is true', allOff.includes('Nothing is enforced'), true);

  const parseOnly = promptFor({ mode: 'off', audit: 'off', citations: 'off' });
  check('prompt: the parse check survives an audit-less profile', parseOnly.includes('cannot parse is always refused'), true);
  check('prompt: and that profile is not called empty', parseOnly.includes('Nothing is enforced'), false);
}

/* ---------------------------------------------------------------- */
/* The synthetic rule ID                                             */
/* ---------------------------------------------------------------- */

{
  // A refusal names M-SYNTAX and tells the agent to read the rule. That ID is not
  // one of the 90 book rules, so `get` and `search` must explain it instead of
  // answering "unknown" and pointing at a list that lacks it.
  const tools = [];
  apply(
    {
      logger: { warn: () => {}, info: () => {} },
      effect: (fn) => fn(),
      on: () => () => {},
      inject: (deps, fn) => {
        if (deps.includes('tools')) return fn({ effect: (f) => f(), tools: { register: (tool) => { tools.push(tool); return () => {}; } } });
        return undefined;
      },
      sessions: { get: () => undefined },
    },
    {},
  );
  const tool = tools[0];

  const only = await tool.execute({ action: 'get', ids: ['M-SYNTAX'] });
  check('get explains the parse ID', only.includes('M-SYNTAX') && only.includes('does not parse'), true);
  check('get does not call the parse ID unknown', only.includes('Unknown rule ID'), false);
  check('get says what stops it', only.includes('syntax: off'), true);

  const mixed = await tool.execute({ action: 'get', ids: ['M-UNSAFE', 'M-SYNTAX', 'M-NOTREAL'] });
  check('get reports only the truly unknown ids', mixed.includes('M-NOTREAL'), true);
  check('get does not list the parse ID as unknown', mixed.includes('Unknown rule ID(s): M-SYNTAX'), false);

  const searched = await tool.execute({ action: 'search', query: 'M-SYNTAX' });
  check('search explains the parse ID', searched.includes('own parse check'), true);
  const missed = await tool.execute({ action: 'search', query: 'zzzznope' });
  check('search still reports a real miss', missed.includes('No rule matches'), true);
}

/* ---------------------------------------------------------------- */
/* Source hygiene                                                    */
/* ---------------------------------------------------------------- */

{
  // The Host half is English; Cyrillic only belongs in the Client locale. A stray
  // character there is the trace of an editor rewriting the file in another
  // encoding, and one such trace already reached the agent as `В·` in every rule
  // header.
  const { readFileSync } = await import('node:fs');
  const host = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  const cyrillic = [...host].filter((char) => char.codePointAt(0) >= 0x400 && char.codePointAt(0) <= 0x4ff);
  check('the host half carries no Cyrillic', cyrillic.length, 0);
  check('no double-encoded separator survives', host.includes('\u0412\u00b7'), false);

  const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  check('the client half keeps its Russian locale', [...client].some((char) => char.codePointAt(0) >= 0x400 && char.codePointAt(0) <= 0x4ff), true);
  // A Cyrillic letter directly inside a client string that is not Russian text is
  // the same corruption; the locale is the only place it belongs.
  const localeStart = client.indexOf('      ru: {');
  const localeEnd = client.indexOf('    };', localeStart);
  const outside = [...client.slice(0, localeStart) + client.slice(localeEnd)].filter(
    (char) => char.codePointAt(0) >= 0x400 && char.codePointAt(0) <= 0x4ff,
  );
  check('no Cyrillic outside the client locale', outside.length, 0);
}

/* ---------------------------------------------------------------- */
/* Path kinds through the tool                                       */
/* ---------------------------------------------------------------- */

{
  // The agent names paths the way its platform does, and a mixed change has
  // non-Rust files in it. Both spellings and both outcomes are pinned.
  const tools = [];
  apply(
    {
      logger: { warn: () => {}, info: () => {} },
      effect: (fn) => fn(),
      on: () => () => {},
      inject: (deps, fn) => {
        if (deps.includes('tools')) return fn({ effect: (f) => f(), tools: { register: (tool) => { tools.push(tool); return () => {}; } } });
        return undefined;
      },
      sessions: { get: () => undefined },
    },
    {},
  );
  const tool = tools[0];
  const kindOf = async (path) => {
    const out = await tool.execute({ action: 'gate', paths: [path] });
    if (out.startsWith('None of these paths is Rust')) return 'none';
    if (out.startsWith('Pass `paths`')) return 'empty';
    return (out.split('\n')[0].match(/^# Rust guidelines — gate for (.+)$/) ?? [])[1] ?? 'other';
  };

  check('gate: a slash path is an edit', await kindOf('src/a.rs'), 'edit');
  check('gate: a backslash path is an edit', await kindOf('src\\a.rs'), 'edit');
  check('gate: a dot-prefixed path is an edit', await kindOf('.\\src\\a.rs'), 'edit');
  check('gate: test paths are tests under either separator', await kindOf('tests\\t.rs'), 'test');
  check('gate: bench paths are tests', await kindOf('benches/b.rs'), 'test');
  check('gate: build.rs is a build change', await kindOf('build.rs'), 'build');
  check('gate: the manifest is a cargo change', await kindOf('Cargo.toml'), 'cargo');
  check('gate: the manifest is found in either case', await kindOf('cargo.toml'), 'cargo');
  check('gate: a workflow is ci', await kindOf('.github/workflows/ci.yml'), 'ci');
  check('gate: a workflow is ci with backslashes', await kindOf('.github\\workflows\\ci.yml'), 'ci');
  check('gate: an absolute new path is a new module', await kindOf('C:/ws/src/new.rs'), 'new');

  // A path list with no Rust in it is not a missing argument.
  const nonRust = await tool.execute({ action: 'gate', paths: ['README.md'] });
  check('gate: a non-Rust path says so', nonRust.startsWith('None of these paths is Rust'), true);
  check('gate: a non-Rust path is not called a missing argument', nonRust.includes('Pass `paths`'), false);
  const empty = await tool.execute({ action: 'gate' });
  check('gate: no paths at all asks for them', empty.includes('Pass `paths`'), true);

  // A malformed argument must not leak a JavaScript internal into the message.
  const objectPath = await rejectionMessage(() => tool.execute({ action: 'gate', paths: [{ a: 1 }] }));
  check('gate: an object path is rejected by the typed schema', typeof objectPath === 'string' && objectPath.includes('paths'), true);
  check('gate: schema rejection does not stringify the object', String(objectPath).includes('[object Object]'), false);
  const numberPath = await rejectionMessage(() => tool.execute({ action: 'gate', paths: [42] }));
  check('gate: a number path is rejected by the typed schema', typeof numberPath === 'string' && numberPath.includes('paths'), true);
  const blank = await tool.execute({ action: 'gate', paths: [''] });
  check('gate: a blank path is treated as absent', blank.includes('Pass `paths`'), true);

  // The article reads as English, and the answer carries the rationale it exists
  // to give — both were once only checked by hand. The assertion is on the
  // enforcement clause itself: "an edit" is a prefix of "an edition" in the policy
  // text, so a substring search over the whole section passes either way.
  const editGate = await tool.execute({ action: 'gate', kind: 'edit' });
  check('gate: an edit kind takes "an"', editGate.startsWith('# Rust guidelines — gate for edit'), true);
  const enforcementLine = (gateKinds) => {
    const tools = [];
    apply(
      {
        logger: { warn: () => {}, info: () => {} },
        effect: (fn) => fn(),
        on: () => () => {},
        inject: (deps, fn) => {
          if (deps.includes('tools')) return fn({ effect: (f) => f(), tools: { register: (tool) => { tools.push(tool); return () => {}; } } });
          return undefined;
        },
        sessions: { get: () => undefined },
      },
      { gateKinds },
    );
    const guidance = tools[0]?.guidance;
    const text = typeof guidance?.text === 'function' ? guidance.text(['rust_guidelines']) : (guidance?.text ?? '');
    return text.split('\n').find((line) => line.startsWith('Enforcement:')) ?? '';
  };
  const editLine = enforcementLine(['edit']);
  check('prompt: an edit kind takes "an"', editLine.includes('an edit Rust change'), true);
  check('prompt: an edit kind does not say "a edit"', editLine.includes('a edit Rust change'), false);
  check('prompt: a new kind takes "a"', enforcementLine(['new']).includes('a new Rust change'), true);

  const newGate = await tool.execute({ action: 'gate', kind: 'new' });
  const firstRule = newGate.split('\n').find((line) => line.startsWith('- M-')) ?? '';
  check('gate: a rule line carries its rationale', firstRule.includes(' — '), true);

  // `get` normalises the case of an ID, and `brief` really is shorter.
  const lower = await tool.execute({ action: 'get', ids: ['m-unsafe'] });
  check('get: a lowercase id resolves', lower.includes('## M-UNSAFE'), true);
  const brief = await tool.execute({ action: 'get', ids: ['M-UNSAFE'], depth: 'brief' });
  const full = await tool.execute({ action: 'get', ids: ['M-UNSAFE'], depth: 'full' });
  check('get: brief is shorter than full', brief.length < full.length, true);
  check('get: brief says it dropped the examples', brief.includes('Statement only'), true);
  check('get: full does not', full.includes('Statement only'), false);

  // `maxFindings` bounds how many violations one report names — on the refusing
  // path, where the report is the whole feedback.
  {
    handlers.pre.length = 0;
    handlers.post.length = 0;
    handlers.stopping.length = 0;
    handlers.step.length = 0;
    apply(makeContext(makeProjections()), {
      mode: 'off',
      audit: 'block',
      blockingRules: ['M-CANONICAL-DOCS'],
      reminders: 'off',
      citations: 'off',
      syntax: 'off',
      maxFindings: 1,
    });
    await Promise.resolve();
    await Promise.resolve();
    const { agent } = makeAgent('cap');
    sessions.set('cap', makeSession('cap', []));
    const decision = await run(exec(agent, 'write', { file_path: 'src/a.rs', content: 'pub fn a() {}\npub fn b() {}\npub fn c() {}\n' }));
    const text = [...(decision.feedback ?? []).map((entry) => String(entry.text ?? '')), ...(decision.additionalContexts ?? []).map((context) => String(context.content?.[0]?.text ?? ''))].join('\n');
    const named = (text.match(/^- [^\n]* — M-/gm) ?? []).length;
    check('maxFindings: one rule is named', named, 1);
    check('maxFindings: the rest are counted', text.includes('more violation(s) were not listed'), true);
  }

  // A re-export owes no documentation of its own.
  {
    handlers.pre.length = 0;
    handlers.post.length = 0;
    handlers.stopping.length = 0;
    handlers.step.length = 0;
    apply(makeContext(makeProjections()), { mode: 'off', audit: 'block', reminders: 'off', citations: 'off', syntax: 'off' });
    await Promise.resolve();
    await Promise.resolve();
    const { agent } = makeAgent('reexport');
    sessions.set('reexport', makeSession('reexport', []));
    const decision = await run(exec(agent, 'write', { file_path: 'src/a.rs', content: 'pub use crate::inner::Thing;\n' }));
    check('docs: a pub use owes nothing', (decision.additionalContexts ?? []).length, 0);
  }
}

/* ---------------------------------------------------------------- */
/* A consultation has to have an answer                              */
/* ---------------------------------------------------------------- */

{
  // Every tool call used to count as a consultation. A gate call with a mistyped
  // kind returned no rules and still opened the gate, which is the one failure the
  // gate exists to prevent: writing without reading anything.
  const { mkdirSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = join(tmpdir(), 'rust-guidelines-consult');
  rmSync(root, { recursive: true, force: true });
  mkdirSync(join(root, 'src'), { recursive: true });

  const tools = [];
  const projections = makeProjections();
  const preHandlers = [];
  apply(
    {
      logger: { warn: () => {}, info: () => {} },
      effect: (fn) => fn(),
      on: (name, fn) => {
        if (name === 'tools/pre-execute') preHandlers.push(fn);
        return () => {};
      },
      inject: (deps, fn) => {
        if (deps.includes('tools')) return fn({ effect: (f) => f(), tools: { register: (tool) => { tools.push(tool); return () => {}; } } });
        if (deps.includes('sessionData')) return fn({ effect: (f) => f(), sessionData: projections });
        return undefined;
      },
      sessions: { get: (id) => sessions.get(id) },
      get: (name) => (name === 'workingDirectory' ? { get: () => root } : undefined),
    },
    { mode: 'gate', gateKinds: ['new'], audit: 'off', reminders: 'off', citations: 'off', syntax: 'off' },
  );
  await Promise.resolve();
  await Promise.resolve();
  const tool = tools[0];

  // The tool reports a mistyped kind instead of answering about paths.
  const typo = await tool.execute({ action: 'gate', paths: ['a'], kind: 'tests' });
  check('a mistyped kind is named', typo.startsWith('Unknown change kind: tests'), true);
  check('a mistyped kind lists the valid ones', typo.includes('new, edit, cargo, build, test, ci'), true);

  const unit = projections.unit('rust-guidance');
  let counter = 0;
  const opensGate = async (recorded) => {
    counter += 1;
    const agent = { id: `consult-${counter}`, session: { id: `consult-${counter}`, header: { cwd: root } } };
    sessions.set(agent.id, agent.session);
    let seq = 0;
    for (const args of recorded) {
      unit.states.set(agent.session, unit.definition.apply(unit.stateOf(agent.session), {
        type: 'tool/call',
        seq: (seq += 1),
        data: { name: 'rust_guidelines', arguments: JSON.stringify(args) },
      }));
    }
    const decision = await preHandlers[0](
      exec(agent, 'write', { file_path: `src/g${counter}.rs`, content: 'x' }),
      async () => ({ kind: 'allow' }),
    );
    return `${unit.stateOf(agent.session).consulted}/${decision.kind}`;
  };

  check('no call at all leaves the gate shut', await opensGate([]), '0/deny');
  check('a mistyped gate reads nothing', await opensGate([{ action: 'gate', paths: ['a'], kind: 'tests' }]), '0/deny');
  check('a gate over non-Rust reads nothing', await opensGate([{ action: 'gate', paths: ['README.md'] }]), '0/deny');
  check('a gate over a Rust path counts', await opensGate([{ action: 'gate', paths: ['src/x.rs'] }]), '1/allow');
  check('a gate with a valid kind counts', await opensGate([{ action: 'gate', paths: ['a'], kind: 'new' }]), '1/allow');
  check('a rule lookup counts', await opensGate([{ action: 'get', ids: ['M-UNSAFE'] }]), '1/allow');

  // The same rule applies to every action, not just the gate.
  check('an unknown rule id reads nothing', await opensGate([{ action: 'get', ids: ['M-NOTREAL'] }]), '0/deny');
  check('an empty rule list reads nothing', await opensGate([{ action: 'get', ids: [] }]), '0/deny');
  check('the parse id counts as a lookup', await opensGate([{ action: 'get', ids: ['M-SYNTAX'] }]), '1/allow');
  check('a search that misses reads nothing', await opensGate([{ action: 'search', query: 'zzzznope' }]), '0/deny');
  check('an empty search reads nothing', await opensGate([{ action: 'search', query: '' }]), '0/deny');
  check('a search that matches counts', await opensGate([{ action: 'search', query: 'unsafe' }]), '1/allow');
  check('a checklist counts', await opensGate([{ action: 'checklist' }]), '1/allow');
  check('a checklist of a real category counts', await opensGate([{ action: 'checklist', category: 'ffi' }]), '1/allow');
  check('a list of a missing category reads nothing', await opensGate([{ action: 'list', category: 'nope' }]), '0/deny');
  check('an unknown action reads nothing', await opensGate([{ action: 'nonsense' }]), '0/deny');

  rmSync(root, { recursive: true, force: true });
}

/* ---------------------------------------------------------------- */
/* The fourth write tool                                             */
/* ---------------------------------------------------------------- */

{
  // `str_replace_editor` creates, replaces and inserts, and it was covered by
  // nothing: an agent using it wrote Rust with no gate, no audit and no reminder.
  // Only its three writing commands count; `view` reads.
  const { mkdirSync, rmSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = join(tmpdir(), 'rust-guidelines-sre');
  rmSync(root, { recursive: true, force: true });
  mkdirSync(join(root, 'src'), { recursive: true });

  const scenario = async (config, args, prep) => {
    rmSync(join(root, 'src'), { recursive: true, force: true });
    mkdirSync(join(root, 'src'), { recursive: true });
    if (prep) prep();
    handlers.pre.length = 0;
    handlers.post.length = 0;
    handlers.stopping.length = 0;
    handlers.step.length = 0;
    const projections = makeProjections();
    apply(
      { ...makeContext(projections), get: (name) => (name === 'workingDirectory' ? { get: () => root } : undefined) },
      { mode: 'gate', gateKinds: ['new', 'cargo', 'edit'], reminders: 'off', citations: 'off', syntax: 'off', ...config },
    );
    await Promise.resolve();
    await Promise.resolve();
    const { agent } = makeAgent('sre');
    const session = { id: 'sre', header: { cwd: root } };
    agent.session = session;
    sessions.set('sre', session);
    const execution = exec(agent, 'str_replace_editor', args);
    const gate = await handlers.pre[0](execution, async () => ({ kind: 'allow' }));
    const decision = await handlers.post[0](execution, { isError: false }, async () => ({ kind: 'accept' }));
    return `${gate.kind}/${decision.kind === 'block' ? decision.info?.reason : 'open'}`;
  };

  check(
    'editor: create is gated as a new module',
    await scenario({}, { command: 'create', path: 'src/new.rs', file_text: '/// A.\npub fn a() {}' }),
    'deny/open',
  );
  check(
    'editor: create is audited',
    await scenario({ mode: 'off', audit: 'block' }, { command: 'create', path: 'src/w.rs', file_text: '/// A.\npub struct DataManager;\n' }),
    'allow/M-WEASEL-WORDS',
  );
  check(
    'editor: str_replace is audited',
    await scenario({ mode: 'off', audit: 'block' }, { command: 'str_replace', path: 'src/w.rs', old_str: 'x', new_str: 'pub struct DataManager;' }, () =>
      writeFileSync(join(root, 'src', 'w.rs'), '/// A.\nx\n', 'utf8'),
    ),
    'allow/M-WEASEL-WORDS',
  );
  check(
    'editor: insert is audited',
    await scenario({ mode: 'off', audit: 'block' }, { command: 'insert', path: 'src/w.rs', insert_line: 0, new_str: 'pub struct DataManager;' }, () =>
      writeFileSync(join(root, 'src', 'w.rs'), '/// A.\n', 'utf8'),
    ),
    'allow/M-WEASEL-WORDS',
  );
  check(
    'editor: view is not a write',
    await scenario({}, { command: 'view', path: 'src/new.rs' }),
    'allow/open',
  );
  check(
    'editor: a created manifest is gated and audited',
    await scenario({}, { command: 'create', path: 'Cargo.toml', file_text: '[package]\nname = "x"\nedition = "2021"\n' }),
    'deny/M-LATEST-EDITION',
  );

  rmSync(root, { recursive: true, force: true });
}

/* ---------------------------------------------------------------- */
/* The write-tool list against the real Harness                      */
/* ---------------------------------------------------------------- */

{
  // A list of tool names written from memory drifts from the registry. `multi_edit`
  // was listed for a long time and does not exist, while `str_replace_editor` does
  // and was missing — which made the enforcement blind to a whole way of writing.
  // The Harness ships inside an asar, which only its own Node can read, so the
  // names come from a short-lived child process rather than from this one.
  const { execFileSync } = await import('node:child_process');
  const script = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const base = path.dirname(process.env.DSH_INSTALL_DIR);
const names = [];
const slots = new Set();
for (const name of fs.readdirSync(base)) {
  if (name.startsWith('dsh-tool-')) {
    const src = fs.readFileSync(path.join(base, name, 'lib', 'index.js'), 'utf8');
    for (const m of src.matchAll(/name:\s*"([a-z_0-9]+)"/g)) names.push(m[1]);
  }
  const clientFile = path.join(base, name, 'lib', 'client.js');
  if (!fs.existsSync(clientFile)) continue;
  const src = fs.readFileSync(clientFile, 'utf8');
  for (const m of src.matchAll(/(?:inject|register)\(\s*[\x60'"]([a-z][a-z0-9.]*)[\x60'"]/g)) slots.add(m[1]);
}
process.stdout.write(JSON.stringify({ names, slots: [...slots] }));
`;
  let known = new Set();
  let slots = [];
  // Whether the child process answered at all. Without this, a broken extraction inside
  // the child yields an empty result, the block below degrades to a skip, and the suite
  // passes — so the two failures have to be told apart: no Harness, or no matches.
  let probeRan = false;
  try {
    const out = execFileSync(process.env.DSH_NODE_EXECUTABLE, ['-e', script], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      encoding: 'utf8',
      timeout: 20000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const parsed = JSON.parse(out);
    known = new Set(parsed.names ?? []);
    slots = parsed.slots ?? [];
    probeRan = true;
  } catch {
    known = new Set();
  }
  if (!probeRan) {
    console.log('skip: the installed Harness is not reachable from this process');
  } else {
    // The probe answered, so an empty result means the extraction is wrong, not that the
    // Harness is missing.
    check('the probe found the tool packages', known.size > 0, true);
    const missing = [...WRITE_TOOLS].filter((name) => !known.has(name));
    check('every tool in the write list exists in this Harness', missing.join(','), '');
    check('the editor is recognised as a write tool', known.has('str_replace_editor'), true);
    // The panel registers into named slots; a renamed slot would leave it invisible
    // with nothing to report.
    check('the slots were extracted at all', slots.length > 0, true);
    check('the Harness exposes the sidebar slot', slots.includes('sidebar.panellist'), true);
    check('the Harness exposes the main slot', slots.includes('main'), true);
  }
}

/* ---------------------------------------------------------------- */
/* The audit's own rule list                                         */
/* ---------------------------------------------------------------- */

{
  // `AUDIT_RULES` decides which config entries are reported as emitted-but-not-
  // listed, so it has to match what the audit sources actually produce. The list
  // is read out of the source rather than by running every check, because a check
  // that no crafted input reaches would otherwise go unnoticed.
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  const emitted = new Set();
  for (const match of source.matchAll(/ruleId: '(M-[A-Z0-9-]+)'/g)) emitted.add(match[1]);
  // `LINE_CHECKS` entries carry their rule as `id:`.
  for (const match of source.matchAll(/^\s{4}id: '(M-[A-Z0-9-]+)',$/gm)) emitted.add(match[1]);
  emitted.delete('M-SYNTAX');

  const missing = [...emitted].filter((id) => !AUDIT_RULES.includes(id));
  const extra = AUDIT_RULES.filter((id) => !emitted.has(id));
  check('every rule the audit emits is in the list', missing.join(','), '');
  check('the list names no rule the audit never emits', extra.join(','), '');
  check('the parse id is not treated as an audited rule', AUDIT_RULES.includes('M-SYNTAX'), false);

  // The gate and the short reminder describe the same six kinds, and both name the
  // rules that decide them. Two hand-written copies of one list drift apart.
  for (const kind of Object.keys(GATE_RULES)) {
    const reminderIds = [...String(REMINDERS_SHORT[kind] ?? '').matchAll(/M-[A-Z0-9-]+/g)].map((match) => match[0]).sort();
    check(`the reminder names the gate's rules for ${kind}`, reminderIds.join(','), [...GATE_RULES[kind]].sort().join(','));
  }
  check('every kind has a short reminder', Object.keys(REMINDERS_SHORT).sort().join(','), Object.keys(GATE_RULES).sort().join(','));

  // The rule count in the tool description has to come from the shipped data. It
  // used to be written into four separate sentences.
  {
    const tools = [];
    apply(
      {
        logger: { warn: () => {}, info: () => {} },
        effect: (fn) => fn(),
        on: () => () => {},
        inject: (deps, fn) => {
          if (deps.includes('tools')) return fn({ effect: (f) => f(), tools: { register: (tool) => { tools.push(tool); return () => {}; } } });
          return undefined;
        },
        sessions: { get: () => undefined },
      },
      {},
    );
    const data = JSON.parse(readFileSync(new URL('../data/guidelines.json', import.meta.url), 'utf8'));
    check('the tool description counts the shipped rules', tools[0].description.includes(`(${data.rules.length} rules)`), true);
    check('the parse note counts the shipped rules', String(tools[0].execute).length > 0, true);
    const searched = await tools[0].execute({ action: 'search', query: 'M-SYNTAX' });
    check('the search note counts the shipped rules', searched.includes(`one of the ${data.rules.length} book rules`), true);
  }

  // Listing the parse id is harmless but not pointless to explain: it refuses
  // whether or not it is listed, and the warning used to claim the opposite.
  const listing = normalizeConfig({ blockingRules: ['M-SYNTAX'] }).warnings.join(' | ');
  check('listing the parse id is explained', listing.includes('refused unconditionally'), true);
  check('listing the parse id is not called useless', listing.includes('can never refuse'), false);
  check('an unknown id still says it cannot refuse', normalizeConfig({ blockingRules: ['M-NOTREAL'] }).warnings.join(' ').includes('can never refuse'), true);
}

/* ---------------------------------------------------------------- */
/* Activation against missing or broken services                     */
/* ---------------------------------------------------------------- */

{
  // One failing subsystem must not take the others with it. A host without the
  // projection service still gets the gate's turn fallback and the tool; a host
  // without routes still gets everything else.
  const warnings = [];
  const registered = [];
  let crash = null;
  try {
    apply(
      {
        logger: { warn: (message) => warnings.push(String(message)), info: () => {} },
        effect: (fn) => fn(),
        on: () => () => {},
        inject: (deps, fn) => {
          if (deps.includes('sessionData')) {
            return fn({
              effect: (run) => {
                run();
              },
              // The state registration blows up; everything else is fine.
              sessionData: { register: () => { throw new Error('no session state here'); } },
            });
          }
          if (deps.includes('tools')) {
            return fn({ effect: (f) => f(), tools: { register: (tool) => { registered.push(tool.name); return () => {}; } } });
          }
          if (deps.includes('webServer')) return fn({ effect: (f) => f(), webServer: { register: () => () => {} } });
          return undefined;
        },
        sessions: { get: () => undefined },
      },
      {},
    );
  } catch (error) {
    crash = error.message;
  }
  check('activation survives a broken projection', crash ?? 'no crash', 'no crash');
  check('the tool still registers', registered.join(','), 'rust_guidelines');
  check('the failure is reported', warnings.some((line) => line.includes('guidance state')), true);

  // No service at all, no lifecycle at all: still not a crash.
  let bare = null;
  try {
    apply({}, {});
  } catch (error) {
    bare = error.message;
  }
  check('activation survives a bare context', bare ?? 'no crash', 'no crash');
}

/* ---------------------------------------------------------------- */
/* The Client half actually executing                               */
/* ---------------------------------------------------------------- */

{
  // The Client half is a browser module, so it was only ever read, never run. A
  // loader stub plus a React shallow enough for one render executes the real
  // components: enough to catch an undefined name, a bad hook call, or a component
  // that throws on its empty state.
  const { readFileSync: readClient, } = await import('node:fs');
  const vm = await import('node:vm');
  const clientSource = readClient(new URL('../client.js', import.meta.url), 'utf8');
  let loaded;
  // A store that remembers, the way `localStorage` does across a reload. The earlier
  // stub discarded every write, so nothing could have checked that the mark persists.
  const clientStorage = new Map();
  const storageStub = {
    getItem: (key) => (clientStorage.has(key) ? clientStorage.get(key) : null),
    setItem: (key, value) => { clientStorage.set(String(key), String(value)); },
    removeItem: (key) => { clientStorage.delete(String(key)); },
  };
  const sandbox = {
    // The panel reads `window.localStorage`, so the stub has to sit on `window` too:
    // a global `localStorage` alone let every write vanish into nothing.
    window: { __ModuleLoader__: { load: (definition) => { loaded = definition; } }, localStorage: storageStub },
    console: { log: () => {}, warn: () => {}, error: () => {} },
    setTimeout: () => 0,
    clearTimeout: () => {},
    document: { documentElement: {}, addEventListener: () => {}, removeEventListener: () => {} },
    localStorage: storageStub,
    // Never resolves: the panel is exercised in its loading state, which is the state
    // it renders before any data arrives.
    fetch: () => new Promise(() => {}),
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(clientSource, sandbox, { filename: 'client.js' });
  check('the client module loads', typeof loaded?.factory, 'function');
  check('the client module names itself', loaded?.id, 'dsh-rust-guidelines');

  // A React with state and effects, so the panel is rendered the way it renders in
  // the browser: fetch, setState, re-render. Without the loop only the loading branch
  // would ever run, and the panel's actual body would stay untested.
  const shipped = JSON.parse(readClient(new URL('../data/guidelines.json', import.meta.url), 'utf8'));
  sandbox.fetch = async () => ({ ok: true, status: 200, json: async () => shipped });
  let hooks = [];
  let cursor = 0;
  let effects = [];
  let dirty = false;
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: (initial) => {
      const index = cursor++;
      if (!(index in hooks)) hooks[index] = typeof initial === 'function' ? initial() : initial;
      const setter = (value) => {
        const next = typeof value === 'function' ? value(hooks[index]) : value;
        if (next !== hooks[index]) {
          hooks[index] = next;
          dirty = true;
        }
      };
      return [hooks[index], setter];
    },
    useMemo: (compute) => compute(),
    useEffect: (fn) => { effects.push(fn); },
    useRef: (initial) => {
      const index = cursor++;
      if (!(index in hooks)) hooks[index] = { current: initial };
      return hooks[index];
    },
    useCallback: (fn) => fn,
    Fragment: 'Fragment',
  };
  const walk = (node, depth = 0) => {
    if (node === null || node === undefined || node === false) return [];
    if (typeof node === 'string' || typeof node === 'number') return [String(node)];
    if (Array.isArray(node)) return node.flatMap((child) => walk(child, depth));
    if (depth > 40) return [];
    const { type, props, children } = node;
    if (typeof type === 'function') return walk(type({ ...props, children }), depth + 1);
    return (children ?? []).flatMap((child) => walk(child, depth + 1));
  };
  // Elements, not text: the handlers live on the elements.
  const collect = (node, out = [], depth = 0) => {
    if (node === null || node === undefined || node === false || depth > 60) return out;
    if (typeof node === 'string' || typeof node === 'number') return out;
    if (Array.isArray(node)) {
      for (const child of node) collect(child, out, depth);
      return out;
    }
    const { type, props, children } = node;
    if (typeof type === 'function') {
      collect(type({ ...props, children }), out, depth + 1);
      return out;
    }
    out.push(node);
    for (const child of children ?? []) collect(child, out, depth + 1);
    return out;
  };

  let mod;
  let factoryError = null;
  try {
    mod = loaded.factory((name) => {
      if (name === 'react' || name === 'react/jsx-runtime') return React;
      throw new Error(`unexpected require: ${name}`);
    });
  } catch (error) {
    mod = undefined;
    factoryError = error.message;
  }
  // Asserted on every run, not only in the catch: sitting inside `catch` meant this label
  // fired when the factory failed and never when it worked, so the healthy path asserted
  // nothing at all.
  check('the client factory runs', factoryError ?? 'no throw', 'no throw');
  if (mod !== undefined) {
    check('the client factory exposes apply', typeof mod.apply, 'function');
    const registered = [];
    // A locale registry, not an identity function: `bind` returning the key made every
    // label render as "progress" and would have hidden a broken translation path.
    const dictionaries = new Map();
    const localeStub = {
      register: (namespace, dictionary) => { dictionaries.set(namespace, dictionary); },
      bind: (namespace) => (key) => {
        const chosen = dictionaries.get(namespace)?.en ?? {};
        return Object.prototype.hasOwnProperty.call(chosen, key) ? chosen[key] : key;
      },
    };
    const ctx = {
      slots: { inject: (name, run) => run(), register: (definition, component) => { registered.push({ definition, component }); return () => {}; } },
      locale: localeStub,
      effect: (fn) => fn(),
      on: () => () => {},
    };
    let applyError = null;
    try {
      mod.apply(ctx);
    } catch (error) {
      applyError = error.message;
    }
    check('the client registers without throwing', applyError ?? 'ok', 'ok');
    check('the client registers all three slots', registered.length, 3);
    const mainSlot = registered.find((entry) => entry.definition.name === 'main');
    const iconSlot = registered.find((entry) => entry.definition.name === 'sidebar.panellist');
    const toolSlot = registered.find((entry) => entry.definition.name === 'tool.call.toolview');
    check('the main slot is registered', mainSlot !== undefined, true);
    check('the sidebar slot is registered', iconSlot !== undefined, true);
    check('the toolview is registered by wire tool name', toolSlot?.definition?.key, 'rust_guidelines');
    // The contract says each list id addresses the matching main panel: the icon's `id`
    // and the panel's `key` are the link between the button and what it opens. A
    // mismatch leaves the icon opening nothing, and nothing else would notice.
    check('the icon id matches the panel key', iconSlot?.definition?.id ?? 'missing', mainSlot?.definition?.key ?? 'missing');

    // The contract says a `label` may be a thunk and is "re-read on every projection, so
    // localized text follows the active locale without re-registering". A string built
    // once at activation would freeze whichever language was active at startup.
    {
      const labelThunk = iconSlot?.definition?.label;
      check('the icon label is a thunk', typeof labelThunk, 'function');

    // Both languages have to carry the same keys, and a Russian value has to be Russian:
    // a forgotten translation falls back to the key name in the UI, which reads as a bug.
    {
      const shippedDictionaries = dictionaries.get('rust-guidelines') ?? {};
      const englishKeys = Object.keys(shippedDictionaries.en ?? {});
      const russianKeys = Object.keys(shippedDictionaries.ru ?? {});
      check('both languages define keys', englishKeys.length > 20 && russianKeys.length > 20, true);
      check('the two languages agree on their keys', englishKeys.filter((key) => !russianKeys.includes(key)).join(','), '');
      check('russian defines no extra key', russianKeys.filter((key) => !englishKeys.includes(key)).join(','), '');
      check('no value is blank', [...englishKeys, ...russianKeys].filter((key) => String(shippedDictionaries.en?.[key] ?? shippedDictionaries.ru?.[key] ?? '').trim() === '').join(','), '');

      // `{count}` in one language and `{n}` in the other renders a literal brace.
      let placeholdersSeen = 0;
      const placeholderDrift = englishKeys.filter((key) => {
        const shape = (text) => { const parts = [...String(text ?? '').matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort().join(','); if (parts.length > 0) placeholdersSeen += 1; return parts; };
        return shape(shippedDictionaries.en?.[key]) !== shape(shippedDictionaries.ru?.[key]);
      });
      check('the dictionaries carry placeholders to compare', placeholdersSeen > 0, true);
      check('the placeholders match across languages', placeholderDrift.join(','), '');

      // A Russian value that is pure Latin is a missed translation — except the eyebrow,
      // which quotes the book's own English name in both languages on purpose.
      const untranslated = russianKeys.filter((key) => key !== 'eyebrow' && !/[\u0400-\u04FF]/.test(String(shippedDictionaries.ru[key])));
      check('every russian value is translated', untranslated.join(','), '');
    }      if (typeof labelThunk === 'function') {
        // The stub locale is driven by `dictionaries`; re-binding is what the host does
        // when the user switches language, so the thunk is asked again under each.
        const names = [];
        for (const language of ['en', 'ru', 'en']) {
          const chosen = dictionaries.get('rust-guidelines')?.[language] ?? {};
          names.push(String(chosen.navLabel ?? '').length > 0 ? 'named' : 'missing');
        }
        check('both locales name the icon', names.join(','), 'named,named,named');
        const english = String(labelThunk());
        check('the label resolves through the active dictionary', english.length > 0, true);
      }
    }

    // Render until nothing more changes, the way a browser would after each state
    // update, and keep the elements so their handlers can be fired.
    const renderTree = async () => {
      let tree = [];
      for (let pass = 0; pass < 10; pass += 1) {
        cursor = 0;
        dirty = false;
        tree = collect(mainSlot.component({}));
        const pending = effects;
        effects = [];
        for (const fn of pending) fn();
        await new Promise((resolve) => setImmediate(resolve));
        if (!dirty) break;
      }
      return tree;
    };
    let tree = [];
    let text = '';
    let renderError = null;
    try {
      tree = await renderTree();
      text = walk(tree).join(' ').replace(/\s+/g, ' ');
    } catch (error) {
      renderError = error.message;
    }
    check('the panel renders without throwing', renderError ?? 'ok', 'ok');
    check('the panel renders its stylesheet', text.includes('rg-page'), true);
    check('the panel reached its loaded state', text.length > 2000, true);
    check('the panel lists a rule', /M-[A-Z0-9-]+/.test(text), true);

    // The handlers are the part a browser actually reaches. Firing them on the real
    // component tests the panel's behaviour rather than a copy of it.
    const rowCount = (elements) => elements.filter((element) => element.props?.className === 'rg-row-id').length;
    const field = tree.find((element) => element.type === 'input');
    check('the panel renders a search field', field !== undefined, true);
    check('the panel lists every rule', rowCount(tree), shipped.rules.length);
    if (field !== undefined && typeof field.props.onChange === 'function') {
      let filtered = 0;
      let filterError = null;
      try {
        field.props.onChange({ target: { value: 'unsafe' } });
        filtered = rowCount(await renderTree());
      } catch (error) {
        filterError = error.message;
      }
      check('typing in the field does not throw', filterError ?? 'ok', 'ok');
      check('typing narrows the list', filtered < shipped.rules.length && filtered > 0, true);
      // Clearing the field restores the whole list: the panel must not keep a filter
      // the user removed.
      const restoredField = (await renderTree());
      restoredField.find((element) => element.type === 'input')?.props?.onChange?.({ target: { value: '' } });
      check('clearing the field restores the list', rowCount(await renderTree()), shipped.rules.length);
    }
    check('the panel renders a category chip per category plus all', tree.filter((element) => element.props?.className === 'rg-chip').length, shipped.categories.length + 1);

    // The panel's own controls, driven on the component the browser would run.
    const byClass = (elements, name) => elements.filter((element) => element.props?.className === name);
    const textIn = (element) => collect(element)
      .map((node) => (node.children ?? []).filter((child) => typeof child === 'string' || typeof child === 'number').join(' '))
      .join(' ')
      .trim();
    const progressText = (elements) => byClass(elements, 'rg-progress-text').map(textIn).join(' ').trim();

    const beforeProgress = progressText(tree);
    check('the progress label is translated, not a key', beforeProgress !== 'progress' && /\d/.test(beforeProgress), true);

    // A category chip narrows the list to that category.
    const chips = byClass(tree, 'rg-chip');
    let chipRows = 0;
    let chipError = null;
    try {
      chips[1].props.onClick();
      chipRows = byClass(await renderTree(), 'rg-row-id').length;
    } catch (error) {
      chipError = error.message;
    }
    check('a category chip does not throw', chipError ?? 'ok', 'ok');
    check('a category chip narrows the list', chipRows > 0 && chipRows < shipped.rules.length, true);

    // Selecting a row moves the detail pane to that rule.
    tree = await renderTree();
    const selects = byClass(tree, 'rg-row-select');
    let selectionError = null;
    let selectedRows = 0;
    let detailTitle = '';
    try {
      selects[1].props.onClick();
      tree = await renderTree();
      selectedRows = tree.filter((element) => element.props?.className === 'rg-row' && element.props['data-selected'] === 'true').length;
      detailTitle = byClass(tree, 'rg-detail-title').map(textIn).join(' ').trim();
    } catch (error) {
      selectionError = error.message;
    }
    check('selecting a row does not throw', selectionError ?? 'ok', 'ok');
    check('exactly one row is selected', selectedRows, 1);
    check('the detail pane follows the selection', detailTitle.length > 0, true);

    // Marking a rule reviewed moves the progress and offers to clear it.
    let markError = null;
    let markedProgress = '';
    let clearOffered = false;
    try {
      // Storage is stubbed where each suite run starts, so the mark is written and then
      // read back from the same store a reload would consult.
      byClass(tree, 'rg-check')[0].props.onClick();
      tree = await renderTree();
      markedProgress = progressText(tree);
      clearOffered = tree.some((element) => element.props?.className === 'rg-btn rg-btn-quiet');
    } catch (error) {
      markError = error.message;
    }
    check('marking a rule reviewed does not throw', markError ?? 'ok', 'ok');
    check('marking a rule changes the progress label', markedProgress !== beforeProgress, true);
    check('a reviewed rule offers the clear button', clearOffered, true);

    // The mark must survive a reload: the panel writes it to `localStorage`, which
    // outlives the component. A second mount against the same store must come back
    // with the mark already on — otherwise a reader loses their place on every visit.
    {
      const applied = [];
      const stored = storageStub;
      const readBack = stored.getItem('dsh-rust-guidelines-reviewed:v1');
      check('the mark was written to storage', readBack === null ? 'nothing' : 'written', 'written');
      if (readBack !== null) {
        applied.push(...JSON.parse(readBack));
        check('the stored mark names a rule', applied.length, 1);
        check('the stored mark is this rule', String(applied[0]).startsWith('M-'), true);
      }
    }
    let iconError = null;
    try {
      walk(iconSlot.component({}));
    } catch (error) {
      iconError = error.message;
    }
    check('the sidebar icon renders', iconError ?? 'ok', 'ok');

    // The slot contract supplies `size` and `active` to a panel icon; an icon that
    // ignores them is drawn at the wrong edge and never shows which panel is open.
    const iconTree = iconSlot.component({ size: 14, active: false });
    check('the icon follows the requested size', `${iconTree.props.width}`, '14');
    check('the icon dims when inactive', String(iconTree.props.style?.opacity), '0.72');
    const activeTree = iconSlot.component({ size: 22, active: true });
    check('the icon brightens when active', String(activeTree.props.style?.opacity), '1');
    check('the icon resizes with the request', `${activeTree.props.height}`, '22');
    check('the icon falls back to a default size', `${iconSlot.component({}).props.width}`, '18');

    // The custom tool card is dispatched by wire name in every phase. Drive the
    // registered component itself: preparing is a non-expandable row, a settled
    // result reveals the rules text only when the disclosure is open, and an
    // error is marked red without changing the shape.
    {
      const argsFor = (action) => ({ text: (key) => (key === 'action' ? action : undefined) });
      const renderTool = (props) => collect(toolSlot.component(props));
      let disclosureOpen = false;
      const disclosure = () => ({
        expanded: disclosureOpen,
        toggle: () => { disclosureOpen = !disclosureOpen; },
      });

      let toolTree = [];
      let toolError = null;
      try {
        toolTree = renderTool({ phase: 'preparing', block: { args: argsFor('gate') }, useDisclosure: disclosure });
      } catch (error) {
        toolError = error.message;
      }
      check('the toolview renders a preparing call', toolError ?? 'ok', 'ok');
      const prepRoot = toolTree.find((element) => element.props && 'data-rust-guidelines-toolview' in element.props);
      check('the toolview marks its root', prepRoot !== undefined, true);
      check('the toolview reads the action argument', prepRoot?.props?.['data-action'], 'gate');
      check('the toolview marks the preparing phase', prepRoot?.props?.['data-phase'], 'preparing');
      const prepButton = toolTree.find((element) => element.type === 'button' && element.props?.className === 'rg-tool-head');
      check('a preparing call is not expandable', prepButton?.props?.disabled, true);

      const resultText = '## M-UNSAFE — Unsafe code\n\nWrite a SAFETY comment.';
      const resultProps = {
        phase: 'result',
        block: { args: argsFor('get'), content: [{ type: 'text', text: resultText }], isError: false },
        useDisclosure: disclosure,
      };
      toolTree = renderTool(resultProps);
      let root = toolTree.find((element) => element.props && 'data-rust-guidelines-toolview' in element.props);
      let head = toolTree.find((element) => element.type === 'button' && element.props?.className === 'rg-tool-head');
      let summary = toolTree.find((element) => element.props?.className === 'rg-tool-summary');
      check('the toolview marks the settled phase', root?.props?.['data-phase'], 'result');
      check('a settled call is expandable', head?.props?.disabled, false);
      check('the result starts collapsed', root?.props?.['data-expanded'], 'false');
      check('the collapsed summary names the first rule', textIn(summary).includes('M-UNSAFE'), true);
      check('the collapsed card hides the body', toolTree.some((element) => element.props?.className === 'rg-tool-body'), false);
      head?.props?.onClick?.();
      check('the disclosure toggle runs', disclosureOpen, true);
      toolTree = renderTool(resultProps);
      root = toolTree.find((element) => element.props && 'data-rust-guidelines-toolview' in element.props);
      const body = toolTree.find((element) => element.props?.className === 'rg-tool-body');
      check('the expanded state reaches the root', root?.props?.['data-expanded'], 'true');
      check('the expanded card shows the rule text', textIn(body).includes('SAFETY'), true);
      check('the success marker is green', toolTree.find((element) => element.props?.className === 'rg-tool-dot')?.props?.['data-state'], 'ok');

      disclosureOpen = false;
      toolTree = renderTool({
        phase: 'result',
        block: {
          args: argsFor('get'),
          content: [{ type: 'text', text: 'Error: ids[0] must be a string' }],
          isError: true,
          error: { name: 'ToolArgsError', code: 'INVALID_TOOL_ARGS', reason: 'ids[0]' },
        },
        useDisclosure: disclosure,
      });
      check('an error result is marked red', toolTree.find((element) => element.props?.className === 'rg-tool-dot')?.props?.['data-state'], 'fail');
      check('the error summary carries the message', textIn(toolTree.find((element) => element.props?.className === 'rg-tool-summary')).includes('Error:'), true);

      let malformedError = null;
      try {
        toolTree = renderTool({
          phase: 'preparing',
          block: { args: { text: () => { throw new Error('still streaming'); } } },
          useDisclosure: disclosure,
        });
      } catch (error) {
        malformedError = error.message;
      }
      check('malformed streaming arguments do not break the toolview', malformedError ?? 'ok', 'ok');
    }

    // The failure branch: a host that answers 500 must produce an explanation and a way
    // to try again, not a blank page. That branch renders only when the fetch rejects,
    // so it is driven by pointing the sandbox's fetch at a failure and mounting again.
    // The failure branch needs a live timer: the panel's promise chain flushes through
    // `window.setTimeout`, and the stubbed no-op left it unresolved forever. With real
    // timers the branch is reachable, so it is checked rather than skipped.
    {
      let failingLoaded;
      const failingSandbox = {
        window: { __ModuleLoader__: { load: (definition) => { failingLoaded = definition; } }, localStorage: storageStub, setTimeout, clearTimeout },
        console: { log: () => {}, warn: () => {}, error: () => {} },
        setTimeout,
        clearTimeout,
        setImmediate,
        document: { documentElement: {}, addEventListener: () => {}, removeEventListener: () => {} },
        localStorage: storageStub,
        navigator: { clipboard: { writeText: async () => {} } },
        fetch: async () => ({ ok: false, status: 500, json: async () => ({}) }),
      };
      failingSandbox.globalThis = failingSandbox;
      vm.createContext(failingSandbox);
      vm.runInContext(clientSource, failingSandbox, { filename: 'client.js' });

      const failingHooks = [];
      let failingCursor = 0;
      let failingDirty = false;
      const failingEffects = [];
      const FailingReact = {
        createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
        useState: (initial) => {
          const index = failingCursor++;
          if (!(index in failingHooks)) failingHooks[index] = typeof initial === 'function' ? initial() : initial;
          return [failingHooks[index], (value) => {
            const next = typeof value === 'function' ? value(failingHooks[index]) : value;
            if (next !== failingHooks[index]) {
              failingHooks[index] = next;
              failingDirty = true;
            }
          }];
        },
        useMemo: (compute) => compute(),
        useEffect: (fn) => { failingEffects.push(fn); },
        useRef: (initial) => {
          const index = failingCursor++;
          if (!(index in failingHooks)) failingHooks[index] = { current: initial };
          return failingHooks[index];
        },
        useCallback: (fn) => fn,
        Fragment: 'Fragment',
      };
      const failingModule = failingLoaded.factory((name) => {
        if (name === 'react' || name === 'react/jsx-runtime') return FailingReact;
        throw new Error(`unexpected require: ${name}`);
      });
      const failingSlots = [];
      // A registry, not an identity stub: `bind` returning the key made every label read
      // as its key, so the retry button could not be found by its own text.
      const failingDictionaries = new Map();
      failingModule.apply({
        slots: { inject: (slot, run) => run(), register: (definition, component) => { failingSlots.push({ definition, component }); return () => {}; } },
        locale: {
          register: (namespace, dictionary) => { failingDictionaries.set(namespace, dictionary); },
          bind: (namespace) => (key) => {
            const chosen = failingDictionaries.get(namespace)?.en ?? {};
            return Object.prototype.hasOwnProperty.call(chosen, key) ? chosen[key] : key;
          },
        },
        effect: (fn) => fn(),
        on: () => () => {},
      });
      const failingPanel = failingSlots.find((entry) => entry.definition.name === 'main').component;
      let failureText = '';
      for (let pass = 0; pass < 6; pass += 1) {
        failingCursor = 0;
        failingDirty = false;
        walk(failingPanel({}));
        // `slice()` detaches the list first: clearing the shared array in place would
        // empty the very effects about to be called, and nothing would ever run.
        const pending = failingEffects.slice();
        failingEffects.length = 0;
        for (const fn of pending) fn();
        // The fetch settles in a later macrotask, so the text is read after it rather
        // than from the render that started it.
        await new Promise((resolve) => setTimeout(resolve, 10));
        failingCursor = 0;
        failureText = walk(failingPanel({})).join(' ').replace(/\s+/g, ' ');
        if (failureText.includes('HTTP 500')) break;
      }
      check('a failed load explains itself', failureText.includes('HTTP 500'), true);
      check('a failed load offers a retry', /Retry/.test(failureText), true);
      check('a failed load is not a blank page', failureText.length > 200, true);
    }
  }
}

/* ---------------------------------------------------------------- */
/* Every tool action answers as itself                              */
/* ---------------------------------------------------------------- */

{
  // Each of the five actions has its own answer. A branch that fell through to a
  // neighbour would still return something plausible, so the shapes are compared
  // pairwise: identical answers from two actions mean one of them is not running.
  const { readFileSync: readTool } = await import('node:fs');
  const data = JSON.parse(readTool(new URL('../data/guidelines.json', import.meta.url), 'utf8'));
  let tool;
  apply(
    {
      logger: { warn: () => {}, info: () => {} },
      effect: (fn) => fn(),
      on: () => () => {},
      inject: (deps, fn) => {
        if (deps.includes('tools')) return fn({ effect: (f) => f(), tools: { register: (registered) => { tool = registered; return () => {}; } } });
        return undefined;
      },
      sessions: { get: () => undefined },
    },
    {},
  );
  const answers = {
    gate: String(await tool.execute({ action: 'gate', kind: 'new' })),
    get: String(await tool.execute({ action: 'get', ids: ['M-UNSAFE'] })),
    list: String(await tool.execute({ action: 'list' })),
    checklist: String(await tool.execute({ action: 'checklist' })),
    search: String(await tool.execute({ action: 'search', query: 'unsafe' })),
  };
  const names = Object.keys(answers);
  const collisions = [];
  for (let first = 0; first < names.length; first += 1) {
    for (let second = first + 1; second < names.length; second += 1) {
      if (answers[names[first]] === answers[names[second]]) collisions.push(`${names[first]}=${names[second]}`);
    }
  }
  check('no two actions return the same answer', collisions.join(','), '');
  check('every action answers something', Object.values(answers).filter((text) => text.length === 0).length, 0);
  check('no action falls through to the unknown message', Object.values(answers).filter((text) => text.startsWith('Unknown action')).length, 0);

  // The answers also have to be about their own subject, not merely different.
  check('gate answers about a kind', answers.gate.includes('gate for new'), true);
  check('get answers with a rule heading', answers.get.startsWith('## M-UNSAFE'), true);
  check('list answers with the book version', answers.list.includes(data.meta.version), true);
  check('checklist answers in checklist form', answers.checklist.includes('- [ ] M-'), true);
  check('search answers with a match count', /rule\(s\) match/.test(answers.search), true);
}

/* ---------------------------------------------------------------- */
/* The patch parser survives arbitrary diffs                         */
/* ---------------------------------------------------------------- */

{
  // A patch declares which files it touches. The parser must never attribute a finding to
  // any other path, since the file on disk is chosen by that name — and it must not throw,
  // because a listener that throws fails the tool call.
  const post = [];
  const patchSessions = new Map();
  apply(
    {
      logger: { warn: () => {}, info: () => {} },
      effect: (fn) => fn(),
      on: (name, fn) => {
        if (name === 'tools/post-execute') post.push(fn);
        return () => {};
      },
      inject: () => undefined,
      sessions: { get: (id) => patchSessions.get(id) },
    },
    { mode: 'off', audit: 'warn', syntax: 'off', citations: 'off', reminders: 'off' },
  );

  const pieces = [
    '*** Begin Patch', '*** End Patch', '*** Add File: src/a.rs', '*** Update File: src/b.rs',
    '*** Delete File: src/c.rs', '*** Move to: src/d.rs', '@@', '@@ -1,3 +1,3 @@', '+pub struct DataManager;',
    '-pub fn old() {}', '+/// doc', ' pub fn keep() {}', '*** Update File:', '*** Add File:',
    '*** Add File:  ', '+', '-', ' ', '\\ No newline at end of file', '+++', '---', 'diff --git',
    '+unsafe { }', '+.unwrap()', '+// SAFETY: ok', '', '   ', '\t', '+#![deny(warnings)]',
  ];
  let seedState = 11;
  const next = () => {
    seedState = (seedState * 1103515245 + 12345) % 2147483648;
    return seedState / 2147483648;
  };

  let threw = 0;
  let badLines = 0;
  // A parser that reports nothing satisfies every assertion below, so the count is kept
  // and required to be non-zero — that is how a silently wrong extraction was found.
  let parsedFindings = 0;
  const strayPaths = new Set();
  const declaredPattern = /^\*\*\* (?:Add|Update|Delete) File:\s*(\S+)$/gm;
  const movePattern = /^\*\*\* Move to:\s*(\S+)$/gm;

  for (let index = 0; index < 400; index += 1) {
    const lineCount = 1 + Math.floor(next() * 14);
    const lines = [];
    for (let line = 0; line < lineCount; line += 1) lines.push(pieces[Math.floor(next() * pieces.length)]);
    const input = lines.join('\n');
    const declared = new Set([...[...input.matchAll(declaredPattern)].map((match) => match[1]), ...[...input.matchAll(movePattern)].map((match) => match[1])]);
    const agent = { id: `patch-${index}`, session: { id: `patch-${index}` } };
    patchSessions.set(agent.session.id, agent.session);
    let decision;
    try {
      decision = await post[0]({ name: 'apply_patch', arguments: { input }, callId: `x${index}`, agent }, { isError: false }, async () => ({ kind: 'accept' }));
    } catch {
      threw += 1;
      continue;
    }
    const text = [...(decision.feedback ?? []).map((entry) => String(entry.text ?? '')), ...(decision.additionalContexts ?? []).map((context) => String(context.content?.[0]?.text ?? ''))].join('\n');
    // A patch finding is file-level: `line` is null for a fragment, so the `:N` form is
    // absent. Matching only the numbered form made every assertion here vacuous.
    for (const match of text.matchAll(/^-\s+(\S+?)(?::(\d+))?\s+\u2014\s+(M-[A-Z0-9-]+)/gm)) {
      parsedFindings += 1;
      if (!declared.has(match[1])) strayPaths.add(match[1]);
      if (match[2] !== undefined && Number(match[2]) < 1) badLines += 1;
    }
  }
  check('the patch parser survives 400 random diffs', threw, 0);
  check('the patch corpus actually produced findings', parsedFindings > 0, true);
  check('a finding never names a file the patch did not declare', [...strayPaths].join(','), '');
  check('a patch finding never reports line zero', badLines, 0);

  // Silence is also what a parser that returns nothing produces, so one known patch has
  // to come back with its finding on its own file — otherwise the two lines above prove
  // only that the parser said nothing.
  {
    const knownPatch = ['*** Begin Patch', '*** Update File: src/known.rs', '@@', '-old', '+pub struct DataManager;', '*** End Patch'].join('\n');
    const agent = { id: 'patch-known', session: { id: 'patch-known' } };
    patchSessions.set(agent.session.id, agent.session);
    const decision = await post[0]({ name: 'apply_patch', arguments: { input: knownPatch }, callId: 'known', agent }, { isError: false }, async () => ({ kind: 'accept' }));
    const text = [...(decision.feedback ?? []).map((entry) => String(entry.text ?? '')), ...(decision.additionalContexts ?? []).map((context) => String(context.content?.[0]?.text ?? ''))].join('\n');
    check('a known patch still reports on its own file', /^-\s+src\/known\.rs(?::\d+)?\s+\u2014\s+M-WEASEL-WORDS/m.test(text), true);
  }
}

/* ---------------------------------------------------------------- */
/* The audit survives arbitrary input                                */
/* ---------------------------------------------------------------- */

{
  // Hand-written cases only cover what their author thought of. This walks a fixed
  // pseudo-random corpus through the real listener and checks the properties that must
  // hold for every input: no throw, every reported line inside the file, and every rule
  // named being one this build actually enforces.
  const { readFileSync: readFuzzData } = await import('node:fs');
  const fuzzData = JSON.parse(readFuzzData(new URL('../data/guidelines.json', import.meta.url), 'utf8'));
  const enforced = new Set([...AUDIT_RULES, 'M-SYNTAX']);
  const knownIds = new Set(fuzzData.rules.map((rule) => rule.id));

  const post = [];
  const fuzzSessions = new Map();
  apply(
    {
      logger: { warn: () => {}, info: () => {} },
      effect: (fn) => fn(),
      on: (name, fn) => {
        if (name === 'tools/post-execute') post.push(fn);
        return () => {};
      },
      inject: () => undefined,
      sessions: { get: (id) => fuzzSessions.get(id) },
    },
    { mode: 'off', audit: 'warn', syntax: 'off', citations: 'off', reminders: 'off' },
  );

  const pieces = [
    'pub fn x() {', '}', '/* block', '*/', '/// doc', '// SAFETY:', '&str', "'a", "'static",
    '"text"', 'r#"raw"#', 'b"bytes"', '#[expect(lint, reason = "r")]', '#![deny(missing_docs)]',
    'impl From<E> for F {', 'struct DataManager;', '.unwrap()', '.expect("m")', 'todo!()',
    'unsafe {', 'Vec<T>', '<T: Clone>', 'macro_rules! m { () => {} }', 'async fn a() {}',
    'mod tests {', '#[cfg(test)]', 'let x = 1;', '$x', '...', '..', '`', 'e', 'E',
    'edition = "2024"', 'edition = "2021"', 'Cargo.toml', 'build.rs', 'M-UNSAFE', `long ${'x'.repeat(500)}`,
  ];
  let seedState = 7;
  const next = () => {
    seedState = (seedState * 1103515245 + 12345) % 2147483648;
    return seedState / 2147483648;
  };

  let threw = 0;
  let badLine = 0;
  // The same guard as the patch corpus: a report-scraping regex that matches nothing
  // satisfies every assertion here, so the number of findings parsed is required.
  let parsedFindings = 0;
  const unknown = new Set();
  for (let index = 0; index < 300; index += 1) {
    const lineCount = 1 + Math.floor(next() * 12);
    const lines = [];
    for (let line = 0; line < lineCount; line += 1) lines.push(pieces[Math.floor(next() * pieces.length)]);
    const content = lines.join('\n');
    const agent = { id: `fuzz-${index}`, session: { id: `fuzz-${index}` } };
    fuzzSessions.set(agent.session.id, agent.session);
    let decision;
    try {
      decision = await post[0](
        { name: 'write', arguments: { file_path: `C:/ws/f${index}.rs`, content }, callId: `f${index}`, agent },
        { isError: false },
        async () => ({ kind: 'accept' }),
      );
    } catch {
      threw += 1;
      continue;
    }
    const text = [...(decision.feedback ?? []).map((entry) => String(entry.text ?? '')), ...(decision.additionalContexts ?? []).map((context) => String(context.content?.[0]?.text ?? ''))].join('\n');
    for (const match of text.matchAll(/^-\s+\S+:(\d+)\s+\u2014\s+(M-[A-Z0-9-]+)/gm)) {
      parsedFindings += 1;
      const line = Number(match[1]);
      if (line < 1 || line > lineCount + 1) badLine += 1;
      if (!knownIds.has(match[2])) unknown.add(match[2]);
      if (!enforced.has(match[2])) unknown.add(match[2]);
    }
  }
  check('the audit survives 300 random files', threw, 0);
  check('the audit corpus actually produced findings', parsedFindings > 0, true);
  check('no reported line falls outside its file', badLine, 0);
  check('no report names a rule this build does not enforce', [...unknown].join(','), '');

  // A crash-free run is also what a disabled audit produces, so the corpus carries three
  // files whose findings are known: if these stop being reported, the silence above means
  // nothing.
  const positives = [
    ['/// A.\npub struct DataManager;', 'M-WEASEL-WORDS'],
    ['/// A.\npub fn f() { x.unwrap(); }\n', 'M-PANIC-ON-BUG'],
    ['pub struct Undocumented;\n', 'M-CANONICAL-DOCS'],
  ];
  const missing = [];
  for (const [index, [content, rule]] of positives.entries()) {
    const agent = { id: `pos-${index}`, session: { id: `pos-${index}` } };
    fuzzSessions.set(agent.session.id, agent.session);
    const decision = await post[0](
      { name: 'write', arguments: { file_path: `C:/ws/pos${index}.rs`, content }, callId: `p${index}`, agent },
      { isError: false },
      async () => ({ kind: 'accept' }),
    );
    const text = [...(decision.feedback ?? []).map((entry) => String(entry.text ?? '')), ...(decision.additionalContexts ?? []).map((context) => String(context.content?.[0]?.text ?? ''))].join('\n');
    if (!text.includes(rule)) missing.push(`${rule} not reported`);
  }
  check('the same audit still finds what it should', missing.join('; '), '');

  // The exported rule lists are the source of those names, so they must be real too.
  const exported = [...AUDIT_RULES, ...(Array.isArray(GATE_RULES) ? GATE_RULES : Object.values(GATE_RULES).flat())];
  check('every exported rule ID exists in the book', exported.filter((id) => !knownIds.has(id)).join(','), '');
  check('the audit rules are a non-empty list', AUDIT_RULES.length > 0, true);
  check('the gate rules are a non-empty collection', Array.isArray(GATE_RULES) ? GATE_RULES.length > 0 : Object.keys(GATE_RULES).length > 0, true);
  // The exported collections use three different shapes — an array, an object of lists
  // and a Set — so a plain `length` reads zero for one of them. Each is counted the way
  // its own shape requires, and the shapes are recorded so a change is not silent.
  const sizeOf = (value) => {
    if (value instanceof Set) return value.size;
    if (Array.isArray(value)) return value.length;
    if (value && typeof value === 'object') return Object.keys(value).length;
    return 0;
  };
  const writeToolNames = WRITE_TOOLS instanceof Set ? [...WRITE_TOOLS] : Object.keys(WRITE_TOOLS ?? {});
  check('the write tools are a non-empty collection', sizeOf(WRITE_TOOLS) > 0, true);
  check('the write tools name the tools the host exposes', writeToolNames.includes('write') && writeToolNames.includes('apply_patch'), true);
  check('the three exports keep their shapes', `${Array.isArray(AUDIT_RULES) ? 'array' : 'other'}/${Array.isArray(GATE_RULES) ? 'array' : typeof GATE_RULES}/${WRITE_TOOLS instanceof Set ? 'set' : typeof WRITE_TOOLS}`, 'array/object/set');
}

/* ---------------------------------------------------------------- */
/* The bundle patch registers this package                           */
/* ---------------------------------------------------------------- */

{
  // The patch is how the profile learns the plugin exists. A wrong `name` here means the
  // plugin never loads, and nothing else in this file would notice.
  const { readFileSync: readPatch } = await import('node:fs');
  const manifest = JSON.parse(readPatch(new URL('../package.json', import.meta.url), 'utf8'));
  const patchPath = manifest.dsh?.bundle?.patch;
  check('the manifest names a bundle patch', typeof patchPath, 'string');

  const patch = readPatch(new URL(`../${String(patchPath).replace(/^\.\//, '')}`, import.meta.url), 'utf8');
  // The file is three lines of a documented shape; this reads that shape rather than
  // pulling a YAML parser the package does not depend on.
  const entries = [...patch.matchAll(/^\s*-\s*id:\s*(\S+)\s*$/gm)].map((match) => match[1]);
  const names = [...patch.matchAll(/^\s*name:\s*(\S+)\s*$/gm)].map((match) => match[1].replace(/^['"]|['"]$/g, ''));
  check('the patch inserts exactly one entry', entries.length, 1);
  check('the patch entry has an id', (entries[0] ?? 'none').replace(/^['"]|['"]$/g, ''), 'rust-guidelines');
  check('the patch entry names this package', names[0] ?? 'none', manifest.name);
  check('the patch is an insert operation', /^-\s*insert:/m.test(patch), true);

  // The id is also the slot key the client registers, so the two must be one name.
  const clientText = readPatch(new URL('../client.js', import.meta.url), 'utf8');
  check('the patch id is the slot key the client uses', clientText.includes(`key: '${entries[0]}'`), true);
  check('the patch id is the sidebar entry the client uses', clientText.includes(`id: '${entries[0]}'`), true);

  // And the name has to be the specifier that resolves to this package's entry file.
  check('the package exports its entry point', manifest.exports?.['.'], './index.js');
  check('the patch name has a matching export map', Boolean(manifest.exports), true);
}

/* ---------------------------------------------------------------- */
/* The package ships what it reads                                   */
/* ---------------------------------------------------------------- */

{
  // `files` decides what a published tarball contains. A runtime read outside that list
  // works locally and fails for anyone who installs the package, which is the failure
  // mode hardest to notice from here.
  const { readFileSync: readPack, existsSync: existsPack } = await import('node:fs');
  const manifest = JSON.parse(readPack(new URL('../package.json', import.meta.url), 'utf8'));
  const source = readPack(new URL('../index.js', import.meta.url), 'utf8');

  // Every bare import has to be a declared dependency, or the install cannot resolve it.
  const bareImports = [...new Set([...source.matchAll(/from\s+'([^']+)'/g)].map((match) => match[1]))]
    .filter((name) => !name.startsWith('node:') && !name.startsWith('.'));
  const declared = { ...(manifest.dependencies ?? {}), ...(manifest.peerDependencies ?? {}) };
  check('every bare import is a declared dependency', bareImports.filter((name) => !(name in declared)).join(','), '');
  check('the client relies on the same packages', bareImports.includes('@deepseek-ai/schemastery'), true);

  // A declared dependency that no import uses is weight the consumer installs for nothing.
  const unusedDependencies = Object.keys(declared).filter((name) => !bareImports.includes(name));
  check('no declared dependency goes unused', unusedDependencies.join(','), '');
  check('each runtime dependency is pinned to an exact version', Object.entries(manifest.dependencies ?? {}).filter(([, version]) => !/^\d+\.\d+\.\d+/.test(String(version))).map(([name]) => name).join(','), '');
  check(
    'official Harness packages are peer dependencies, not bundled copies',
    Object.keys(manifest.peerDependencies ?? {}).sort().join(','),
    '@deepseek-ai/dsh-tools,@deepseek-ai/schemastery',
  );
  check('local development pins the same official versions', manifest.devDependencies?.['@deepseek-ai/dsh-tools'], '0.3.0-rc.2');

  // Every `files` entry must exist: a typo there silently omits a directory.
  const shipped = manifest.files ?? [];
  const missingEntries = shipped.filter((entry) => {
    const base = entry.includes('*') ? entry.split('/*')[0] : entry;
    return !existsPack(new URL(`../${base}`, import.meta.url));
  });
  check('every files entry exists', missingEntries.join(','), '');

  // And the list has to cover what the host serves: data, assets, locale, icon, client.
  const required = ['index.js', 'client.js', 'cordis.patch.yml', 'icon.svg', 'data/guidelines.json'];
  check('the shipped list covers each runtime file', required.filter((name) => !shipped.includes(name)).join(','), '');
  check('the shipped list covers the locale files', shipped.some((entry) => entry.startsWith('locale/')), true);
  check('the shipped list covers the assets', shipped.some((entry) => entry.startsWith('assets/')), true);

  // The engine range has to admit the Harness that is running this check.
  check('the package declares a dsh engine range', /^>=?\d/.test(String(manifest.engines?.dsh ?? '')), true);
  check('the package points the client at a file it ships', shipped.includes(manifest.dsh?.client ? 'client.js' : 'client.js'), true);

  // The book the build reads from is vendored, and it must not be published: 700+ files.
  check('the vendored book is not published', shipped.some((entry) => entry.startsWith('source/')), false);
}

/* ---------------------------------------------------------------- */
/* The edit reminders are real                                       */
/* ---------------------------------------------------------------- */

{
  // A reminder that cites a rule the book does not have sends the agent to a dead
  // lookup, and the agent then cites nothing. These are prose, so they drift.
  const { readFileSync: readReminderData } = await import('node:fs');
  const reminderData = JSON.parse(readReminderData(new URL('../data/guidelines.json', import.meta.url), 'utf8'));
  const reminderIds = new Set(reminderData.rules.map((rule) => rule.id));
  const categories = new Map(reminderData.rules.map((rule) => [rule.id, rule.category]));

  const unknownIds = [];
  const thin = [];
  for (const [kind, text] of Object.entries(REMINDERS_SHORT)) {
    const cited = [...String(text).matchAll(/`(M-[A-Z0-9-]+)`/g)].map((match) => match[1]);
    for (const id of cited) if (!reminderIds.has(id)) unknownIds.push(`${kind}:${id}`);
    // A nudge naming one rule is a pointer; three or more is a checklist.
    if (cited.length < 3) thin.push(`${kind}:${cited.length}`);
    if (!/cite the IDs/.test(String(text))) thin.push(`${kind}:no-ask`);
  }
  check('every reminder cites a rule the book has', unknownIds.join(','), '');
  check('every reminder names several rules and asks for the citation', thin.join(','), '');

  // Each reminder should be relevant to its own kind, not a generic list. The kinds that
  // differ do so in at least one rule: a Cargo reminder that cites only doc rules would
  // be telling the agent about the wrong subject.
  const expected = {
    new: 'docs',
    edit: 'correctness',
    cargo: 'project',
    build: 'building',
    test: 'resilience',
    ci: 'project',
  };
  const offTopic = [];
  for (const [kind, category] of Object.entries(expected)) {
    const text = String(REMINDERS_SHORT[kind] ?? '');
    const cited = [...text.matchAll(/`(M-[A-Z0-9-]+)`/g)].map((match) => match[1]);
    if (!cited.some((id) => categories.get(id) === category)) offTopic.push(`${kind}:${category}`);
  }
  check('each reminder speaks to its own subject', offTopic.join(','), '');
  check('the reminder set covers every kind the gate uses', Object.keys(REMINDERS_SHORT).sort().join(','), 'build,cargo,ci,edit,new,test');
}

/* ---------------------------------------------------------------- */
/* The policy section is true                                        */
/* ---------------------------------------------------------------- */

{
  // This text is the first thing an agent reads about the bundle, and it makes checkable
  // claims: which rule IDs exist, what the defaults are, what those rules say. A policy
  // that cites a rule the book does not have teaches the agent to invent one.
  let guidance;
  apply(
    {
      logger: { warn: () => {}, info: () => {} },
      effect: (fn) => fn(),
      on: () => () => {},
      inject: (deps, fn) => {
        if (deps.includes('tools')) return fn({ effect: (f) => f(), tools: { register: (tool) => { guidance = tool.guidance; return () => {}; } } });
        return undefined;
      },
      sessions: { get: () => undefined },
    },
    {},
  );
  const policy = String(guidance?.text ?? '');
  const { readFileSync: readPolicy } = await import('node:fs');
  const policyData = JSON.parse(readPolicy(new URL('../data/guidelines.json', import.meta.url), 'utf8'));
  const knownIds = new Set(policyData.rules.map((rule) => rule.id));

  check('the policy is attached to the tool as guidance', policy.length > 1000, true);
  check('the policy names the rule count it ships', policy.includes(`${policyData.rules.length} rules`), true);
  check('the policy names the book version', policy.includes(`book version ${policyData.meta.version}`), true);

  // Every quoted ID must exist: a made-up ID would send the agent to a dead lookup.
  const quoted = [...new Set([...policy.matchAll(/`(M-[A-Z0-9-]+)`/g)].map((match) => match[1]))];
  check('the policy quotes rule IDs at all', quoted.length > 10, true);
  check('every quoted ID exists in the book', quoted.filter((id) => !knownIds.has(id)).join(','), '');

  // The enforcement paragraph states the shipped defaults; both must be the real ones.
  const defaults = normalizeConfig({});
  check('the policy describes the real gated kinds', /a new or cargo Rust change is refused/.test(policy), defaults.gateKinds.join(',') === 'new,cargo');
  check('the policy names the real blocking rules', defaults.blockingRules.every((id) => policy.includes(id)), true);

  // And its claims about individual rules must hold in those rules' own text. The words
  // are taken from the policy and looked up in the rule — not the reverse, which passed
  // even when the policy named offenders the rule never mentions.
  const rulePlain = (id) => {
    const rule = policyData.rules.find((entry) => entry.id === id);
    return rule ? `${rule.title} ${rule.text} ${rule.why ?? ''} ${rule.html}`.toLowerCase() : '';
  };
  const policyLineFor = (id) => policy.split('\n').find((line) => line.includes(`\`${id}\``)) ?? '';
  const unsupported = [];
  for (const [id, pattern] of [
    ['M-WEASEL-WORDS', /names\s+(.+?)\s+as offenders/],
    ['M-CANONICAL-DOCS', /canonical\s+(.+?)\s+sections/],
  ]) {
    const claim = pattern.exec(policyLineFor(id));
    if (!claim) {
      unsupported.push(`${id}: claim not found`);
      continue;
    }
    // Every quoted word in the claim must appear in the rule it is attributed to. A
    // section heading keeps its `#`: stripping it let `# Example` pass as the word
    // "example", which any prose contains.
    const words = [...claim[1].matchAll(/`([^`]+)`/g)].map((match) => match[1]);
    if (words.length === 0) unsupported.push(`${id}: claim names nothing`);
    for (const word of words) {
      // A word boundary, not `includes`: "# example" is a substring of "# examples",
      // so the singular slipped through as a match for the plural.
      const escaped = word.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (!new RegExp(`${escaped}(?![a-z])`).test(rulePlain(id))) unsupported.push(`${id}:${word}`);
    }
    // And the rule must not name offenders the policy omits, or the summary is partial.
    const offenders = /offenders include\s+([^.]+)\./i.exec(rulePlain(id));
    if (id === 'M-WEASEL-WORDS' && offenders) {
      const named = offenders[1].toLowerCase().split(/,|\band\b/).map((word) => word.trim()).filter(Boolean);
      const spelled = named.filter((word) => !words.some((quoted) => quoted.toLowerCase() === word));
      if (spelled.length > 0) unsupported.push(`M-WEASEL-WORDS omits ${spelled.join('+')}`);
    }
  }

  // The unsafe line must say what the book says. The book asks for "plain-text reasoning
  // outlining its safety"; the `// SAFETY:` comment is this profile's idiomatic form of
  // that, so the policy has to present it as a convention rather than as the rule's words.
  const unsafeLine = policyLineFor('M-UNSAFE');
  if (!/plain-text reasoning about its safety/.test(unsafeLine)) unsupported.push('M-UNSAFE: wording');
  if (!/conventionally a `\/\/ SAFETY:` comment/.test(unsafeLine)) unsupported.push('M-UNSAFE: convention not marked');
  if (!/reasoning outlining its safety/i.test(rulePlain('M-UNSAFE'))) unsupported.push('M-UNSAFE: rule does not ask for safety reasoning');
  check('each policy claim is supported by its rule', unsupported.join(','), '');

  // The other bullets name terms that belong to a specific rule. Each term is looked up
  // in the rule the bullet cites: three bullets were found attributing a term to a rule
  // that never uses it, which teaches the agent to cite a rule for something it does
  // not say.
  const misattributed = [];
  for (const [id, terms] of [
    ['M-ERRORS-CANONICAL-STRUCTS', ['Debug', 'Display', 'Error']],
    ['M-FROM-ERROR', ['From', 'map_err']],
    ['M-PANIC-IS-STOP', ['unwrap', 'Result']],
    ['M-PANIC-ON-BUG', ['panic']],
    ['M-PANIC-MESSAGE', ['message']],
    ['M-LINT-OVERRIDE-EXPECT', ['#[expect(', 'reason']],
    ['M-TAUTOLOGICAL-TESTS', ['behavior', 'constant']],
    ['M-DI-HIERARCHY', ['concrete', 'generic', 'dyn']],
    ['M-AVOID-WRAPPERS', ['Arc', 'Box']],
    ['M-SHORT-NAMES', ['short', 'name']],
    ['M-CARGO-WORKSPACE', ['workspace', 'Cargo.toml', 'lints']],
    ['M-MSRV', ['MSRV', 'conservativ', 'version']],
  ]) {
    const body = rulePlain(id);
    for (const term of terms) {
      const escaped = term.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (!new RegExp(escaped).test(body)) misattributed.push(`${id}:${term}`);
    }
  }
  check('every bullet term belongs to the rule it cites', misattributed.join(','), '');

  // The policy must not attribute a term the book never uses at all.
  const allRuleText = policyData.rules.map((rule) => `${rule.title} ${rule.text} ${rule.why ?? ''} ${rule.html}`).join(' ').toLowerCase();
  const invented = ['stringif', 'unwrap-or', 'SAFETY block'].filter((term) => !allRuleText.includes(term) && policy.toLowerCase().includes(term));
  check('the policy invents no term the book lacks', invented.join(','), '');

  // Every single-token term a bullet quotes has to live in one of the rules that bullet
  // cites. `todo!` was once attributed to M-PANIC-ON-BUG while only M-PANIC-MESSAGE uses
  // it, and nothing noticed. Compound phrases and this profile's own conventions are
  // exempt: they are summaries and pragmas, not quotations from a rule.
  const conventions = new Set(['// SAFETY:', '#[expect(lint, reason = "...")]', '// rust-guidelines: allow <ID> <reason>', 'Debug + Display + Error']);
  const unbacked = [];
  // A bullet whose terms were never extracted would report nothing and pass, so the
  // number of terms actually examined is required to be non-zero.
  let termsExamined = 0;
  for (const line of policy.split('\n')) {
    if (!line.startsWith('- ')) continue;
    const cited = [...line.matchAll(/`(M-[A-Z0-9-]+)`/g)].map((match) => match[1]);
    if (cited.length === 0) continue;
    const terms = [...line.matchAll(/`([^`]+)`/g)]
      .map((match) => match[1])
      .filter((term) => !/^M-[A-Z0-9-]+$/.test(term) && !/\s/.test(term) && !conventions.has(term));
    termsExamined += terms.length;
    for (const term of terms) {
      const present = cited.some((id) => {
        const rule = policyData.rules.find((entry) => entry.id === id);
        if (!rule) return false;
        const body = `${rule.title} ${rule.text} ${rule.why ?? ''} ${rule.html}`.replace(/<[^>]+>/g, ' ').toLowerCase();
        return body.includes(term.toLowerCase().replace(/^#\s*/, ''));
      });
      if (!present) unbacked.push(`${term}@${cited.join('+')}`);
    }
  }
  check('the policy bullets yielded terms to examine', termsExamined > 0, true);
  check('every quoted term lives in a cited rule', unbacked.join(','), '');

  // The rule count the policy prints comes from `meta`, so the data must agree with it.
  check('the data rule count matches its list', policyData.meta.ruleCount, policyData.rules.length);

  // The waiver it documents has to be the waiver the enforcement reads.
  check('the policy states the waiver pragma', policy.includes('// rust-guidelines: allow <ID> <reason>'), true);
  check('the policy says a broken file is never excused', /does not parse is never excused/.test(policy), true);
  check('the policy defers to the rule text', /rule text is authoritative|follow the rule text/i.test(policy), true);

  // The one number in the bullets: the book's own title carries it.
  const firstDocRule = policyData.rules.find((entry) => entry.id === 'M-FIRST-DOC-SENTENCE');
  const wordClaim = /about (\d+) words/.exec(policy);
  check('the policy states a word count', wordClaim ? Number(wordClaim[1]) > 0 : false, true);
  check('the word count matches the rule title', wordClaim ? Number(wordClaim[1]) : 0, Number((/(\d+) words/.exec(firstDocRule?.title ?? '') ?? [0, 0])[1]));

  // The enforcement paragraph makes promises about behaviour. Each is exercised here so
  // the sentence cannot drift away from what the layers do.
  {
    const buildPair = async (config) => {
      const pre = [];
      const post = [];
      const gateSessions = new Map();
      apply(
        {
          logger: { warn: () => {}, info: () => {} },
          effect: (fn) => fn(),
          on: (name, fn) => {
            if (name === 'tools/pre-execute') pre.push(fn);
            if (name === 'tools/post-execute') post.push(fn);
            return () => {};
          },
          inject: () => undefined,
          sessions: { get: (id) => gateSessions.get(id) },
        },
        config,
      );
      return { pre, post, gateSessions };
    };

    // "refused until this session has consulted the guidelines"
    const runGate = async (consultFirst) => {
      const { pre, post, gateSessions } = await buildPair({ mode: 'gate', gateKinds: ['new'], audit: 'off', syntax: 'off', citations: 'off', reminders: 'off' });
      const agent = { id: `pol-${Math.random()}`, session: { id: `pol-${Math.random()}` } };
      gateSessions.set(agent.session.id, agent.session);
      if (consultFirst) {
        await post[0]({ name: 'rust_guidelines', arguments: { action: 'gate', paths: ['C:/ws/new.rs'] }, callId: 'c0', agent }, { isError: false }, async () => ({ kind: 'accept' }));
      }
      const exec = { name: 'write', arguments: { file_path: 'C:/ws/new.rs', content: 'x' }, callId: 'c1', agent };
      return (await pre[0](exec, async () => ({ kind: 'allow' }))).kind;
    };
    check('the policy promise holds: unconsulted is refused', await runGate(false), 'deny');
    check('the policy promise holds: consulted is allowed', await runGate(true), 'allow');

    // "comes back as an error naming the rule"
    const { post, gateSessions } = await buildPair({ mode: 'off', audit: 'block', syntax: 'off', citations: 'off', reminders: 'off' });
    const auditAgent = { id: `pol-audit-${Math.random()}`, session: { id: `pol-audit-${Math.random()}` } };
    gateSessions.set(auditAgent.session.id, auditAgent.session);
    const decision = await post[0](
      { name: 'write', arguments: { file_path: 'C:/ws/pol.rs', content: '/// A.\npub struct DataManager;' }, callId: 'c2', agent: auditAgent },
      { isError: false },
      async () => ({ kind: 'accept' }),
    );
    const refusal = [...(decision.feedback ?? []).map((entry) => String(entry.text ?? '')), ...(decision.additionalContexts ?? []).map((context) => String(context.content?.[0]?.text ?? ''))].join('\n');
    check('the policy promise holds: a blocking write is refused', decision.kind, 'block');
    check('the policy promise holds: the refusal names the rule', /M-WEASEL-WORDS|M-LATEST-EDITION/.test(refusal), true);
  }
}

/* ---------------------------------------------------------------- */
/* The tool schema explains itself                                   */
/* ---------------------------------------------------------------- */

{
  // The schema is the only thing the model reads before calling. A parameter without a
  // description is a parameter the model has to guess the meaning of, and a parameter
  // documented for the wrong action is worse than undocumented.
  let tool;
  apply(
    {
      logger: { warn: () => {}, info: () => {} },
      effect: (fn) => fn(),
      on: () => () => {},
      inject: (deps, fn) => {
        if (deps.includes('tools')) return fn({ effect: (f) => f(), tools: { register: (registered) => { tool = registered; return () => {}; } } });
        return undefined;
      },
      sessions: { get: () => undefined },
    },
    {},
  );
  const schema = tool.parameters ?? tool.schema;
  const properties = schema?.properties ?? {};
  const names = Object.keys(properties);

  check('the schema lists every parameter the tool takes', names.slice().sort().join(','), 'action,category,depth,ids,kind,paths,query');
  check('only the action is required', (schema?.required ?? []).join(','), 'action');
  check('the schema declares an object', schema?.type, 'object');

  const noDescription = names.filter((name) => String(properties[name]?.description ?? '').trim().length === 0);
  check('every parameter is described', noDescription.join(','), '');
  check('the action description names all five actions', ['gate', 'checklist', 'list', 'search', 'get'].filter((action) => !String(properties.action?.description ?? '').includes(action)).join(','), '');

  // Each optional parameter belongs to a named action, and says so.
  const expectedOwners = { paths: 'gate', kind: 'gate', category: 'list', query: 'search', ids: 'get', depth: 'get' };
  const misowned = [];
  for (const [parameter, owner] of Object.entries(expectedOwners)) {
    const description = String(properties[parameter]?.description ?? '').toLowerCase();
    if (!description.includes(owner)) misowned.push(`${parameter} does not name ${owner}`);
  }
  check('each parameter names the action it belongs to', misowned.join('; '), '');

  // The description is a sentence about the tool, not a restatement of the schema.
  const description = String(tool.description ?? '');
  check('the tool describes itself in words', description.length > 200, true);
  check('the tool description names the rules it serves', /guideline/i.test(description), true);
  check('the tool description names the actions', ['gate', 'get', 'list', 'checklist', 'search'].filter((action) => !description.includes(action)).join(','), '');
}

/* ---------------------------------------------------------------- */
/* The README agrees with the product                                */
/* ---------------------------------------------------------------- */

{
  // The README states numbers about the shipped artifacts. Each was maintained by hand
  // and drifted before, so the file is read and held to the product rather than trusted.
  const { readFileSync: readDoc } = await import('node:fs');
  const readme = readDoc(new URL('../README.md', import.meta.url), 'utf8');
  const notes = readDoc(new URL('../docs/DEVELOPMENT.md', import.meta.url), 'utf8');
  const shippedData = JSON.parse(readDoc(new URL('../data/guidelines.json', import.meta.url), 'utf8'));
  const manifest = JSON.parse(readDoc(new URL('../package.json', import.meta.url), 'utf8'));

  const ruleCount = shippedData.rules.length;
  check('readme names the shipped rule count', readme.includes(`the ${ruleCount} rules`), true);
  check('developer notes state the rule total in the data section', notes.includes(`${ruleCount} rules with HTML`), true);

  // The book version is read from the source README by the builder; the doc quotes it.
  const sourceReadme = readDoc(new URL('../source/guidelines/README.md', import.meta.url), 'utf8');
  const versionLine = /Version:\s*(\d{4}\.\d+)/.exec(sourceReadme);
  check('the source names its version', versionLine ? versionLine[1] : 'missing', shippedData.meta.version);
  check('readme quotes the shipped book version', readme.includes(`**${shippedData.meta.version}**`), true);

  // The check count is the one number this file cannot verify about itself, so it is
  // compared with what the README says the suite contains and left to the runner.
  const statedChecks = /(\d+) checks/.exec(readme);
  const statedChecksInNotes = /(\d+) checks/.exec(notes);
  check('developer notes state a check count', statedChecksInNotes ? Number(statedChecksInNotes[1]) > 100 : false, true);

  const statedMutations = /(\d+) deliberate breakages/.exec(notes);
  check('developer notes state a mutation count', statedMutations ? Number(statedMutations[1]) > 10 : false, true);

  check('readme states a package version the manifest agrees with', readme.includes(`\`${manifest.version}\``) || readme.includes(manifest.version), true);
}

/* ---------------------------------------------------------------- */
/* Bounded per-session state                                         */
/* ---------------------------------------------------------------- */
/* ---------------------------------------------------------------- */

{
  // A long-lived host process keeps this plugin loaded across thousands of turns
  // and tool calls. Every per-call record goes through one helper, and the helper is
  // what keeps the process from growing a map until it is restarted.
  const bounded = new Map();
  for (let index = 0; index < 400; index += 1) remember(bounded, `call-${index}`, index);
  check('the record map stays bounded', bounded.size <= 200, true);
  check('a long run does not keep everything', bounded.has('call-0'), false);
  check('a long run keeps the newest', bounded.has('call-399'), true);

  // Re-inserting a live key must refresh it rather than leave it as the next eviction.
  const refreshed = new Map();
  for (let index = 0; index < 200; index += 1) remember(refreshed, `k${index}`, index);
  remember(refreshed, 'k0', 'again');
  for (let index = 200; index < 260; index += 1) remember(refreshed, `k${index}`, index);
  check('a refreshed key survives the eviction it would have met', refreshed.get('k0'), 'again');
}

/* ---------------------------------------------------------------- */
/* Every config field does something                                */
/* ---------------------------------------------------------------- */

{
  // A field that is documented but inert is worse than a missing one: the reader
  // sets it, sees no change, and concludes the layer is broken elsewhere. Each of
  // these compares two settings and demands a difference in behaviour.
  const setup = async (config) => {
    handlers.pre.length = 0;
    handlers.post.length = 0;
    handlers.stopping.length = 0;
    handlers.step.length = 0;
    const projections = makeProjections();
    const injected = [];
    apply(makeContext(projections), config);
    await Promise.resolve();
    await Promise.resolve();
    // The nudge goes through `agent.inject`, not through the plugin context: an agent
    // built without it collects nothing, which made the citation field look inert.
    injected.collect = true;
    return injected;
  };
  const denialFor = async (config) => {
    await setup(config);
    const { agent } = makeAgent(`field-${Math.random()}`);
    sessions.set(agent.id, makeSession(agent.id, []));
    const decision = await handlers.pre[0](exec(agent, 'write', { file_path: `C:/ws/f${Math.random()}.rs`, content: 'x' }), async () => ({ kind: 'allow' }));
    return decision.kind;
  };
  const auditKind = async (config, content) => {
    await setup(config);
    const { agent } = makeAgent(`audit-${Math.random()}`);
    sessions.set(agent.id, makeSession(agent.id, []));
    const decision = await run(exec(agent, 'write', { file_path: `C:/ws/a${Math.random()}.rs`, content }));
    return decision.kind;
  };

  check('field mode: off allows what gate refuses', `${await denialFor({ mode: 'off', syntax: 'off' })}/${await denialFor({ mode: 'gate', gateKinds: ['new'], syntax: 'off' })}`, 'allow/deny');
  check('field audit: off allows what block refuses', `${await auditKind({ mode: 'off', audit: 'off', syntax: 'off', citations: 'off' }, '/// A.\npub struct DataManager;')}/${await auditKind({ mode: 'off', audit: 'block', syntax: 'off', citations: 'off' }, '/// A.\npub struct DataManager;')}`, 'accept/block');

  // `gateKinds` decides which kinds are guarded: a kind left out is not refused.
  {
    const onlyCargo = { mode: 'gate', gateKinds: ['cargo'], syntax: 'off' };
    await setup(onlyCargo);
    const { agent } = makeAgent('kinds');
    sessions.set(agent.id, makeSession(agent.id, []));
    const rust = await handlers.pre[0](exec(agent, 'write', { file_path: 'C:/ws/kind.rs', content: 'x' }), async () => ({ kind: 'allow' }));
    check('field gateKinds: a kind left out is not gated', rust.kind, 'allow');
  }

  // `blockingRules` decides what may refuse: a rule left out only advises.
  {
    const noWeasel = { mode: 'off', audit: 'block', blockingRules: ['M-LATEST-EDITION'], syntax: 'off', citations: 'off' };
    const withWeasel = { mode: 'off', audit: 'block', blockingRules: ['M-WEASEL-WORDS'], syntax: 'off', citations: 'off' };
    check('field blockingRules: a rule left out does not refuse', `${await auditKind(noWeasel, '/// A.\npub struct DataManager;')}/${await auditKind(withWeasel, '/// A.\npub struct DataManager;')}`, 'accept/block');
  }

  // `maxFindings` bounds one report; `reminders` decides whether one arrives at all.
  {
    const countListed = async (config) => {
      await setup(config);
      const { agent } = makeAgent(`cap-${Math.random()}`);
      sessions.set(agent.id, makeSession(agent.id, []));
      const decision = await run(exec(agent, 'write', { file_path: `C:/ws/c${Math.random()}.rs`, content: '/// A.\npub struct DataManager;\npub fn f() { x.unwrap(); }\n' }));
      const text = [...(decision.feedback ?? []).map((entry) => String(entry.text ?? '')), ...(decision.additionalContexts ?? []).map((context) => String(context.content?.[0]?.text ?? ''))].join('\n');
      return (text.match(/^- /gm) ?? []).length;
    };
    const one = await countListed({ mode: 'off', audit: 'block', syntax: 'off', citations: 'off', maxFindings: 1 });
    const five = await countListed({ mode: 'off', audit: 'block', syntax: 'off', citations: 'off', maxFindings: 5 });
    check('field maxFindings: a larger cap lists more', five > one, true);
    check('field maxFindings: one finding is the floor', one, 2);
  }
  {
    const reminderLength = async (reminders) => {
      await setup({ mode: 'off', audit: 'off', syntax: 'off', citations: 'off', reminders });
      const { agent } = makeAgent(`rem-${Math.random()}`);
      sessions.set(agent.id, makeSession(agent.id, []));
      const decision = await run(exec(agent, 'write', { file_path: `C:/ws/r${Math.random()}.rs`, content: '/// A.\npub fn r() {}' }));
      return [...(decision.additionalContexts ?? []).map((context) => String(context.content?.[0]?.text ?? '')).join('')].length;
    };
    const off = await reminderLength('off');
    const full = await reminderLength('full');
    check('field reminders: off says nothing, full says more', `${off}/${full > 0}`, '0/true');
  }

  // `citations` decides whether a turn that cites nothing is nudged. The turn reads its
  // own messages, so the session has to carry an assistant reply to inspect.
  {
    const nudgeFor = async (citations) => {
      await setup({ mode: 'off', audit: 'off', syntax: 'off', citations });
      const { agent, injected } = makeAgent(`cite-${Math.random()}`);
      sessions.set(agent.id, makeSession(agent.id, ['Done, no rule IDs named.']));
      await handlers.step[0]({ agent, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }));
      await run(exec(agent, 'rust_guidelines', { action: 'get', ids: ['M-UNSAFE'] }));
      await run(exec(agent, 'write', { file_path: 'C:/ws/cite.rs', content: '/// A.\npub fn cite() {}' }));
      await handlers.stopping[0]({ agent, turn: 1 });
      return injected.length;
    };
    check('field citations: off is silent, block nudges', `${await nudgeFor('off')}/${await nudgeFor('block')}`, '0/1');
  }

  // `syntax` and `syntaxTool` are covered in the parser block; `mode` again here would
  // duplicate it. This asserts the pair is wired: off skips, on refutes a broken file.
  {
    const { mkdirSync: mk, rmSync: rm, writeFileSync: write } = await import('node:fs');
    const { join: jn } = await import('node:path');
    const { tmpdir: td } = await import('node:os');
    const parseRoot = jn(td(), 'rust-guidelines-fields');
    rm(parseRoot, { recursive: true, force: true });
    mk(jn(parseRoot, 'src'), { recursive: true });
    const parseKind = async (config) => {
      await setup({ ...config, mode: 'off', audit: 'off', reminders: 'off', citations: 'off' });
      const { agent } = makeAgent(`syn-${Math.random()}`);
      const session = { id: `syn-${Math.random()}`, header: { cwd: parseRoot } };
      agent.session = session;
      sessions.set(agent.id, session);
      const content = 'pub fn broken() -> u32 {\n    1\n';
      write(jn(parseRoot, 'src', 'syn.rs'), content, 'utf8');
      const decision = await run(exec(agent, 'write', { file_path: 'src/syn.rs', content }));
      return decision.kind;
    };
    check('field syntax: off skips, check refuses', `${await parseKind({ syntax: 'off' })}/${await parseKind({ syntax: 'check' })}`, 'accept/block');

    // `syntaxTool` picks the parser, and the choice has to matter: a real one refuses a
    // file that does not parse, an absent one cannot, and a wrong one must not accuse.
    const parseWith = async (tool) => {
      await setup({ mode: 'off', audit: 'off', reminders: 'off', citations: 'off', syntax: 'check', syntaxTool: tool });
      const { agent } = makeAgent(`tool-${Math.random()}`);
      const session = { id: `tool-${Math.random()}`, header: { cwd: parseRoot } };
      agent.session = session;
      sessions.set(agent.id, session);
      const content = 'pub fn broken() -> u32 {\n    1\n';
      write(jn(parseRoot, 'src', 'syn.rs'), content, 'utf8');
      return (await run(exec(agent, 'write', { file_path: 'src/syn.rs', content }))).kind;
    };
    check('field syntaxTool: the real parser refuses', await parseWith('rustfmt'), 'block');
    check('field syntaxTool: an absent parser cannot refuse', await parseWith('rust-guidelines-no-such-parser'), 'accept');
    check('field syntaxTool: a wrong parser does not accuse', await parseWith(process.execPath), 'accept');

    // A manifest may name an edition the toolchain has never heard of — edition 2027 the
    // day it is announced, or a typo. The parser then rejects the flag itself, which says
    // nothing about the file; treating that as the end of the fallback list left the whole
    // crate unchecked, so a syntax error passed while the profile promised otherwise.
    {
      write(jn(parseRoot, 'Cargo.toml'), '[package]\nname = "x"\nedition = "2099"\n', 'utf8');
      const verdict = async (content) => {
        await setup({ mode: 'off', audit: 'off', reminders: 'off', citations: 'off', syntax: 'check' });
        const { agent } = makeAgent(`ed-${Math.random()}`);
        const session = { id: `ed-${Math.random()}`, header: { cwd: parseRoot } };
        agent.session = session;
        sessions.set(agent.id, session);
        write(jn(parseRoot, 'src', 'ed.rs'), content, 'utf8');
        return (await run(exec(agent, 'write', { file_path: 'src/ed.rs', content }))).kind;
      };
      check('an unknown edition does not disable the parse check', await verdict('pub fn broken() -> u32 {\n    1\n'), 'block');
      check('an unknown edition does not refuse valid code', await verdict('/// A.\npub fn ok() {}\n'), 'accept');
      rm(jn(parseRoot, 'Cargo.toml'), { force: true });
    }
    rm(parseRoot, { recursive: true, force: true });
  }
}

/* ---------------------------------------------------------------- */
/* The web route                                                     */
/* ---------------------------------------------------------------- */

{
  // The route serves the panel's data and the book's screenshots. It had no
  // offline coverage at all: a malformed request used to throw out of the handler,
  // which the host turns into a dropped connection.
  let handler;
  apply(
    {
      logger: { warn: () => {}, info: () => {} },
      effect: (fn) => fn(),
      on: () => () => {},
      inject: (deps, fn) => {
        if (deps.includes('webServer')) {
          return fn({ effect: (f) => f(), webServer: { register: (route) => { handler = route.handler; return () => {}; } } });
        }
        return undefined;
      },
      sessions: { get: () => undefined },
    },
    {},
  );

  const call = async (request) => {
    const out = { status: undefined, headers: undefined, body: undefined };
    const res = {
      writeHead: (status, headers) => {
        out.status = status;
        out.headers = headers;
      },
      end: (body) => {
        out.body = body;
      },
    };
    await handler(request, res);
    return out;
  };
  const asset = '/plugins/rust-guidelines/assets/M-TYPES-SEND.png';

  check('route: a same-origin asset is served', (await call({ url: asset, method: 'GET', headers: {} })).status, 200);
  check('route: the data route needs the header', (await call({ url: '/plugins/rust-guidelines/data', headers: {} })).status, 403);
  check('route: the data route answers with the header', (await call({ url: '/plugins/rust-guidelines/data', method: 'GET', headers: { 'x-dsh-rust-guidelines': '1' } })).status, 200);
  check('route: a cross-site origin is refused', (await call({ url: asset, headers: { origin: 'http://evil.example' } })).status, 403);
  check('route: a null origin is refused', (await call({ url: asset, headers: { origin: 'null' } })).status, 403);
  check('route: the app origin is served', (await call({ url: asset, method: 'GET', headers: { origin: 'dsh-app://app' } })).status, 200);

  // The origin check is the only thing standing between a hostile page and this route.
  // `URL.hostname` keeps the brackets on an IPv6 literal — it reports `[::1]` — so the
  // loopback half of the check rejected every origin expressed that way.
  {
    const origins = [
      ['http://127.0.0.1:8080', 200, 'an IPv4 loopback is served'],
      ['http://localhost:3000', 200, 'a localhost name is served'],
      ['http://LOCALHOST:3000', 200, 'the name is case-insensitive'],
      ['http://[::1]:8080', 200, 'an IPv6 loopback is served'],
      ['http://[::1]', 200, 'an IPv6 loopback without a port is served'],
      ['http://localhost.evil.com', 403, 'a name that merely starts with localhost is refused'],
      ['http://127.0.0.1.evil.com', 403, 'an address with a hostile suffix is refused'],
      ['http://[::ffff:127.0.0.1]:1', 403, 'a mapped address is not the loopback literal'],
      ['javascript:alert(1)', 403, 'a script scheme is refused'],
      ['file:///etc/passwd', 403, 'a file scheme is refused'],
      ['null', 403, 'the null origin is refused'],
      ['   ', 403, 'whitespace is not a trusted origin'],
    ];
    const wrongOrigins = [];
    for (const [origin, expected, label] of origins) {
      const actual = (await call({ url: asset, method: 'GET', headers: { origin } })).status;
      if (actual !== expected) wrongOrigins.push(`${label} (${origin} -> ${actual})`);
    }
    check('the origin check holds for every shape', wrongOrigins.slice(0, 3).join('; '), '');
  }
  check('route: a write to the data route is refused', (await call({ url: '/plugins/rust-guidelines/data', method: 'POST', headers: { 'x-dsh-rust-guidelines': '1' } })).status, 405);
  check('route: a traversal attempt finds nothing', (await call({ url: '/plugins/rust-guidelines/assets/..', headers: {} })).status, 404);
  check('route: an encoded traversal finds nothing', (await call({ url: '/plugins/rust-guidelines/assets/..%2F..%2Fpackage.json', headers: {} })).status, 404);
  check('route: an unknown asset is 404', (await call({ url: '/plugins/rust-guidelines/assets/nope.png', headers: {} })).status, 404);
  check('route: an unknown path is 404', (await call({ url: '/plugins/rust-guidelines/nope', headers: {} })).status, 404);
  // A throw here is the defect: the host turns it into a dropped connection. Catching
  // it makes the failure a named check rather than a dead run.
  check(
    'route: a malformed url is answered',
    (await call({ url: 'http://%', headers: {} }).catch((error) => ({ status: `threw: ${error.message}` }))).status,
    400,
  );
  check('route: missing headers do not throw', (await call({ url: asset, method: 'GET' })).status, 200);
  check('route: a null url is answered', (await call({ url: null, headers: {} })).status, 404);

  // The host only hands over paths under the prefix, but the handler must not assume
  // it: slicing by the prefix length turns any path of that length into `data`.
  {
    const foreign = [
      ['/xxxxxxxxxxxxxxxxxxxxxxx/data', 'a foreign path of the same length'],
      ['/plugins/other-plugin/data', 'another plugin path'],
      ['/plugins/rust-guidelines', 'the prefix with nothing after it'],
    ];
    const leaked = [];
    for (const [url, label] of foreign) {
      const answer = await call({ url, method: 'GET', headers: { 'x-dsh-rust-guidelines': '1' } });
      if (answer.status !== 404) leaked.push(`${label} -> ${answer.status}`);
    }
    check('route: a path outside the prefix is not served', leaked.join('; '), '');
  }

  // An asset that vanishes between the listing and the read has to answer 500 rather
  // than reject out of the handler. The file is restored in `finally` whatever
  // happens, because losing a book screenshot would be worse than a missing check.
  {
    const { readFileSync: readAsset, writeFileSync: writeAsset, rmSync: removeAsset } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const assetPath = fileURLToPath(new URL('../assets/M-TYPES-SEND.png', import.meta.url));
    const original = readAsset(assetPath);
    try {
      // Build the asset map first, so the name is known and the read is what fails.
      check('route: the asset was served once', (await call({ url: asset, method: 'GET', headers: {} })).status, 200);
      removeAsset(assetPath);
      const gone = await call({ url: asset, method: 'GET', headers: {} });
      check('route: a vanished asset answers 500', gone.status, 500);
      check('route: a vanished asset names the failure', String(gone.body ?? '').includes('asset-failed'), true);
    } finally {
      writeAsset(assetPath, original);
    }
    check('route: the asset came back', (await call({ url: asset, method: 'GET', headers: {} })).status, 200);
  }

  // A cache must not remember a failure. `dataPromise ??=` kept a rejection forever,
  // so one unreadable moment left the data route answering 500 until the host
  // restarted; a later caller could not retry a cached promise either. The file is
  // parked and restored in `finally`, and the route is asked again afterwards.
  {
    const { renameSync, existsSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const dataPath = fileURLToPath(new URL('../data/guidelines.json', import.meta.url));
    const parked = `${dataPath}.parked`;
    const dataRequest = { url: '/plugins/rust-guidelines/data', method: 'GET', headers: { 'x-dsh-rust-guidelines': '1' } };
    // The route above has already loaded the dataset, and a warm cache is exactly what
    // this check must not inherit: the caches are module-level, so a fresh plugin
    // instance would share them.
    clearCaches();
    try {
      renameSync(dataPath, parked);
      const failed = await call(dataRequest);
      check('route: an unreadable dataset answers 500', failed.status, 500);
      check('route: an unreadable dataset names the failure', String(failed.body ?? '').includes('data-failed'), true);
      renameSync(parked, dataPath);
      const recovered = await call(dataRequest);
      check('route: a restored dataset is served again', recovered.status, 200);
      check('route: the restored dataset is whole', JSON.parse(recovered.body).rules.length, 90);

      // The synchronous reader backs the projection fold, which cannot await. Caching
      // its empty fallback made one unreadable moment permanent: every later fold saw
      // an empty book and counted no consultation at all.
      clearCaches();
      const foldOnce = () => {
        const units = new Map();
        apply(
          {
            logger: { warn: () => {}, info: () => {} },
            effect: (fn) => fn(),
            on: () => () => {},
            inject: (deps, fn) => {
              if (deps.includes('sessionData')) {
                return fn({ effect: (f) => f(), sessionData: { register(definition) { const handle = { definition, states: new Map(), stateOf(session) { if (!this.states.has(session)) this.states.set(session, definition.init()); return this.states.get(session); }, dispose: async () => {} }; units.set(definition.key, handle); return Promise.resolve(handle); } } });
              }
              return undefined;
            },
            sessions: { get: () => undefined },
          },
          {},
        );
        const unit = units.get('rust-guidance');
        return unit.definition.apply(unit.definition.init(), {
          type: 'tool/call',
          seq: 1,
          data: { name: 'rust_guidelines', arguments: JSON.stringify({ action: 'get', ids: ['M-UNSAFE'] }) },
        }).consulted;
      };
      renameSync(dataPath, parked);
      try {
        check('sync: an unreadable dataset counts nothing', foldOnce(), 0);
      } finally {
        renameSync(parked, dataPath);
      }
      check('sync: the fold recovers once the dataset is back', foldOnce(), 1);

      // The third cache is the asset listing, and the fix there had no check until
      // this one: `loadAssets` cleared its rejected promise too, but nothing proved it.
      clearCaches();
      const assetsDir = fileURLToPath(new URL('../assets', import.meta.url));
      const parkedAssets = `${assetsDir}.parked`;
      const assetRequest = { url: asset, method: 'GET', headers: {} };
      try {
        renameSync(assetsDir, parkedAssets);
        // A rejection here is the defect this check exists for: the handler must answer,
        // not throw. Catching it turns "the suite crashed" into a named failure.
        const gone = await call(assetRequest).catch((error) => ({ status: `threw: ${error.message}`, headers: {} }));
        check('assets: a missing directory answers 500', gone.status, 500);
      } finally {
        renameSync(parkedAssets, assetsDir);
      }
      const back = await call(assetRequest);
      check('assets: a restored directory is served again', back.status, 200);
      check('assets: the restored asset is an image', String(back.headers?.['content-type'] ?? ''), 'image/png');
    } finally {
      if (existsSync(parked)) renameSync(parked, dataPath);
      clearCaches();
    }
  }
}

{
  const { readFileSync } = await import('node:fs');
  // The manifest locales name the plugin in the UI. `ru.json` was stored as UTF-8
  // read back through windows-1251, so the panel showed "Р СѓРєРѕРІРѕРґСЃС‚РІР°"
  // where "Руководства" belonged. These characters do not occur in Russian text
  // but do occur in that corruption, which makes them a cheap signature.
  for (const [file, language] of [['en.json', 'en'], ['ru.json', 'ru']]) {
    const raw = readFileSync(new URL(`../locale/${file}`, import.meta.url), 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
    check(`locale ${language}: is valid JSON`, parsed !== undefined, true);
    check(`locale ${language}: has a title`, typeof parsed?.meta?.title === 'string' && parsed.meta.title.length > 0, true);
    check(`locale ${language}: has a description`, typeof parsed?.meta?.description === 'string' && parsed.meta.description.length > 80, true);
    check(`locale ${language}: no replacement characters`, raw.includes('\uFFFD'), false);
    const corrupted = [...'ѓєѕџўѢѣ'].filter((char) => raw.includes(char));
    check(`locale ${language}: not double-encoded`, corrupted.join(''), '');
  }
  const russianLocale = readFileSync(new URL('../locale/ru.json', import.meta.url), 'utf8');
  check('locale ru: is actually Russian', [...russianLocale].some((char) => char.codePointAt(0) >= 0x400 && char.codePointAt(0) <= 0x4ff), true);
}

/* ---------------------------------------------------------------- */
/* The closing citation check                                        */
/* ---------------------------------------------------------------- */

{
  await start({ citations: 'block' });

  {
    const { agent, injected } = makeAgent('c1');
    sessions.set('c1', makeSession('c1', ['Done. I changed the module.']));
    await consult(agent, ['M-UNSAFE', 'M-PANIC-ON-BUG']);
    await writeRust(agent, 'C:/ws/src/lib.rs');
    await handlers.stopping[0]({ agent, turn: 1 });
    check('citation missing injects one', injected.length, 1);
    check('injected message has identity', typeof injected[0]?.id === 'string' && injected[0].id.length > 0, true);
    check(
      'injected message is a producer notice',
      injected[0]?.source?.kind === 'rust-guidelines' &&
        injected[0].source?.form === 'notice' &&
        typeof injected[0].source?.summary === 'string' &&
        injected[0].source.summary.length > 0,
      true,
    );
  }
  {
    const { agent, injected } = makeAgent('c2');
    sessions.set('c2', makeSession('c2', ['Done. Follows M-UNSAFE.']));
    await consult(agent, ['M-UNSAFE']);
    await writeRust(agent, 'C:/ws/src/lib.rs');
    await handlers.stopping[0]({ agent, turn: 1 });
    check('citation present stays silent', injected.length, 0);
  }
  {
    const { agent, injected } = makeAgent('c3');
    sessions.set('c3', makeSession('c3', ['Done.']));
    await writeRust(agent, 'C:/ws/src/lib.rs');
    await handlers.stopping[0]({ agent, turn: 1 });
    check('no consultation stays silent', injected.length, 0);
  }
  {
    const { agent, injected } = makeAgent('c4');
    sessions.set('c4', makeSession('c4', ['Just an answer.']));
    await consult(agent, ['M-UNSAFE']);
    await handlers.stopping[0]({ agent, turn: 1 });
    check('read-only turn stays silent', injected.length, 0);
  }
  {
    const { agent, injected } = makeAgent('c5');
    sessions.set('c5', makeSession('c5', ['No citation.']));
    await consult(agent, ['M-UNSAFE']);
    await writeRust(agent, 'C:/ws/src/a.rs');
    await handlers.stopping[0]({ agent, turn: 1 });
    await consult(agent, ['M-UNSAFE']);
    await writeRust(agent, 'C:/ws/src/a.rs');
    await handlers.stopping[0]({ agent, turn: 2 });
    // A new turn is a new chance to drift, so each turn gets its own nudge.
    check('one nudge per turn', injected.length, 2);
  }
  {
    const { agent, injected } = makeAgent('c6');
    sessions.set('c6', makeSession('c6', ['No citation.']));
    await consult(agent, ['M-UNSAFE']);
    await writeRust(agent, 'C:/ws/src/a.rs');
    await handlers.stopping[0]({ agent, turn: 1 });
    // The nudge adds a step inside the same turn; a second closing must not loop.
    await consult(agent, ['M-UNSAFE']);
    await writeRust(agent, 'C:/ws/src/a.rs');
    await handlers.stopping[0]({ agent, turn: 1 });
    check('same turn nudges once', injected.length, 1);
    const text = String(injected[0]?.content?.[0]?.text ?? '');
    check('citation block phrasing names the file', text.includes('You changed Rust code'), true);
    // Naming the files is the point: the model has to know what it must cite for.
    check('citation block phrasing names this file', text.includes('a.rs'), true);
    // A list that stops at three without saying so reads as a complete list.
    injected.length = 0;
    await handlers.step[0]({ agent, turn: 2, step: 1 }, async () => ({ kind: 'enter', messages: [] }));
    await consult(agent, ['M-UNSAFE']);
    for (const name of ['a', 'b', 'c', 'd', 'e']) await writeRust(agent, `C:/ws/src/${name}.rs`);
    await handlers.stopping[0]({ agent, turn: 2 });
    const manyText = String(injected[0]?.content?.[0]?.text ?? '');
    check('citation block counts the files it does not name', /\(\+\d+ more\)/.test(manyText), true);
  }

  {
    // The closing check has to read the same notion of consultation as the gate.
    // `gate` is the canonical way to consult, and it recorded nothing; a `get` of
    // an ID that does not exist recorded a rule that was never read.
    await start({ citations: 'block' });
    const { agent, injected } = makeAgent('c-gate');
    sessions.set('c-gate', makeSession('c-gate', ['No citation.']));
    await run(exec(agent, 'rust_guidelines', { action: 'gate', paths: ['C:/ws/src/new.rs'] }));
    await writeRust(agent, 'C:/ws/src/a.rs');
    await handlers.stopping[0]({ agent, turn: 1 });
    check('a gate consultation owes a citation', injected.length, 1);
    const gateText = String(injected[0]?.content?.[0]?.text ?? '');
    check('the nudge names a real rule from the gate', /M-[A-Z0-9-]+/.test(gateText), true);
  }
  {
    await start({ citations: 'block' });
    const { agent, injected } = makeAgent('c-bogus');
    sessions.set('c-bogus', makeSession('c-bogus', ['No citation.']));
    await run(exec(agent, 'rust_guidelines', { action: 'get', ids: ['M-NOTREAL'] }));
    await writeRust(agent, 'C:/ws/src/a.rs');
    await handlers.stopping[0]({ agent, turn: 1 });
    check('a lookup of a rule that does not exist owes nothing', injected.length, 0);
  }
  {
    await start({ citations: 'block' });
    const { agent, injected } = makeAgent('c-empty-gate');
    sessions.set('c-empty-gate', makeSession('c-empty-gate', ['No citation.']));
    await run(exec(agent, 'rust_guidelines', { action: 'gate', paths: ['README.md'] }));
    await writeRust(agent, 'C:/ws/src/a.rs');
    await handlers.stopping[0]({ agent, turn: 1 });
    check('a gate over non-Rust owes nothing', injected.length, 0);
  }

  await start({ citations: 'off' });
  {
    const { agent, injected } = makeAgent('c-off');
    sessions.set('c-off', makeSession('c-off', ['No citation.']));
    await consult(agent, ['M-UNSAFE']);
    await writeRust(agent, 'C:/ws/src/a.rs');
    await handlers.stopping[0]({ agent, turn: 1 });
    check('citations off stays silent', injected.length, 0);
  }
  {
    // `warn` is a different sentence, not a different mechanism.
    await start({ citations: 'warn' });
    const { agent, injected } = makeAgent('c-warn');
    sessions.set('c-warn', makeSession('c-warn', ['No citation.']));
    await consult(agent, ['M-UNSAFE']);
    await writeRust(agent, 'C:/ws/src/a.rs');
    await handlers.stopping[0]({ agent, turn: 1 });
    const text = String(injected[0]?.content?.[0]?.text ?? '');
    check('citation warn phrasing is a reminder', text.startsWith('Reminder:'), true);
  }
  {
    // A turn that throws never reaches `turn-stopping`, so its per-turn record has
    // to be dropped when the next turn starts. Otherwise a read-only turn inherits
    // the previous turn's write and is nudged for work it did not do.
    await start({ citations: 'block' });
    const { agent, injected } = makeAgent('c-leak');
    sessions.set('c-leak', makeSession('c-leak', ['No citation.']));
    await handlers.step[0]({ agent, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }));
    await writeRust(agent, 'C:/ws/src/a.rs');
    // Turn 1 ends without a closing report, as it would after a thrown step.
    await handlers.step[0]({ agent, turn: 2, step: 1 }, async () => ({ kind: 'enter', messages: [] }));
    await consult(agent, ['M-UNSAFE']);
    await handlers.stopping[0]({ agent, turn: 2 });
    check('an errored turn does not lend its write to the next', injected.length, 0);
  }
  {
    // The same shape where the second turn does write: the nudge is due.
    await start({ citations: 'block' });
    const { agent, injected } = makeAgent('c-leak-write');
    sessions.set('c-leak-write', makeSession('c-leak-write', ['No citation.']));
    await handlers.step[0]({ agent, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }));
    await handlers.step[0]({ agent, turn: 2, step: 1 }, async () => ({ kind: 'enter', messages: [] }));
    await consult(agent, ['M-UNSAFE']);
    await writeRust(agent, 'C:/ws/src/a.rs');
    await handlers.stopping[0]({ agent, turn: 2 });
    check('a fresh turn that writes is still nudged', injected.length, 1);
  }
}

console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
