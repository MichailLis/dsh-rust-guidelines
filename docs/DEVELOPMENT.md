# Rust Guidelines — engineering notes

> Detailed design, measurements, and verification history for maintainers. For the user-facing overview and installation instructions, see the [README](../README.md).

Bundle version 2.29.1.

**Rust Guidelines changes how the DeepSeek Harness agent works with Rust. It is not only a reference book in the sidebar.**
The plugin makes the [Microsoft Pragmatic Rust Guidelines](https://microsoft.github.io/rust-guidelines/guidelines/index.html) part of the agent's Rust work and enforces the mechanically checkable parts. It also gives you a sidebar panel to browse the 90 rules.

## What the plugin does

The purpose of the plugin is agent behavior: when the agent writes, changes, or reviews Rust, Cargo manifests, or Rust public APIs, it should consult the guidelines, follow them, and cite the rule IDs it applied. Every layer below is active on the Host, whether or not anyone opens the sidebar reference.

1. **Agent policy and lookup** — a prompt section explains the workflow, and the `rust_guidelines` tool lets the agent ask which rules decide its change (`gate`), read rules (`get`), or search and list them (`search`, `checklist`, `list`). `get` accepts at most ten rule IDs; `gate` names at most six of the deciding rules with a rationale and the rest by ID.
2. **Gate before gated writes** — by default a new Rust source file or a Cargo manifest change made through the Harness file-editing tools is refused until the session has consulted the guidelines. With `mode: warn` the reminder is only advisory; with `mode: off` the gate is silent. Edits to existing code are audited and reminded about but are not gated by default.
3. **Audit after a write** — a bounded, text-based audit checks the written file against rules with mechanically recognizable patterns. A finding from `blockingRules` can refuse the write; every other rule finding is returned as a reminder. The default blocking rules are `M-WEASEL-WORDS` and `M-LATEST-EDITION`. This is a heuristic layer: it refuses only patterns the text proves and never claims to have found every violation.
4. **Parse check** — when the Rust toolchain is available, each written Rust file is parsed with `rustfmt --check` (or the configured parser). A file that does not parse is refused regardless of the audit mode, so a file that cannot be compiled is not presented as reviewable. Files above 64 KiB, patches above eight files, and parses above five seconds are skipped with a stated limit; a missing `rustfmt` skips the check with a warning instead of guessing.
5. **Citation check at the end of a turn** — if a turn changed Rust and cited none of the rules it consulted, the plugin asks for one more step so the applied rule IDs are visible in the answer. This is a citation check on the conversation, not a compiler proof.
6. **Sidebar reference** — the **Rust Guidelines reference** entry in the sidebar panel list opens a local, searchable copy of all 90 rules in 13 categories, with full text, examples, screenshots, category filters, and a review checklist. Progress is stored only in the browser's local storage.

The plugin adds no model calls of its own and needs no network access at runtime. The rules, rendered data, and images are bundled with the package.

## What the sidebar button is — and is not

The sidebar button opens an encyclopedia-style reference and review checklist. That page is a companion for reading, searching, and ticking off rules; it does **not** edit code and it is not the reason to install the plugin. Installing the plugin activates the agent policy, gate, audit, parse check, and citation check described above. Closing the sidebar panel does not disable them.

Conversely, the enforcement has real limits:

- It listens to Harness file-editing tools (`write`, `edit`, `apply_patch`, and `str_replace_editor`). A shell command or another program that rewrites a `.rs` file is outside these layers.
- Only `M-WEASEL-WORDS` and `M-LATEST-EDITION` may refuse a write out of the box; all other rule findings are advisories, not a proof of non-compliance. The parse check is the exception: with `syntax: check`, an unparseable file is refused even when `audit` is `warn` or `off`.
- The parse check requires a Rust toolchain with `rustfmt`. Without it, the syntax layer degrades to a warning and the rest of the plugin still works.
- The citation check asks the model to cite the consulted rule IDs; it does not verify that every sentence of the answer follows them.

## Requirements and installation

- DeepSeek Harness **0.3.x**, at least `0.3.0-rc.2` and below `0.4.0-0` (declared in `engines.dsh`). This version is built and verified against `0.3.0-rc.2`.
- Node.js `>=24.9.0` for the Host package's engine range; the DSH Desktop application supplies its own runtime in normal use.
- Optional: Rust toolchain with `rustfmt` on `PATH` for the parse check.

Install from **dsh-market** (the listing points at this repository and its GitHub release tarball), or ask DSH to install the release:

```powershell
plugin_manager(action: install_bundle, target: "https://github.com/MichailLis/dsh-rust-guidelines/releases/latest/download/dsh-rust-guidelines.tgz")
```

For a local checkout, install the absolute directory path instead. After installation, a new session should show the `rust_guidelines` tool and the **Rust Guidelines reference** sidebar entry.

## What the plugin does in depth

The remaining sections document the behavior, configuration, checks, and development history in detail.

The guideline sources are vendored under `source/`, rendered to `data/guidelines.json` at build time, and served by the Host half from the same web server as the Harness UI.

## Agent-facing behavior

**Tool guidance section** (`rust-guidelines:policy`) — registered with `rust_guidelines` through
DSH 0.3's `ToolDefinition.guidance`, so an agent sees it while it can call that tool (including
through PTC programs) and it retires when the tool is restricted away or unloaded:

- states that the guidelines apply whenever the agent writes, changes, or reviews Rust code,
  Cargo manifests, or Rust public APIs;
- gives the workflow: `gate` the paths you are changing, `get` the deciding rules, then cite the
  rule IDs in reviews and summaries;
- describes **the enforcement this row actually applies**, built from the live configuration: which
  change kinds are gated, that an unparseable file is always refused, which rules may refuse a
  write, and that the citation is owed. A model told "every Rust write is refused" when only new
  modules are gated reasons about a constraint the plugin does not impose, so the sentence is
  generated rather than fixed;
- lists the rules that decide most work (errors, panics, unsafe, docs, lints, tests, API shape,
  naming, project layout) with their IDs;
- marks the tool text as authoritative over the summary, and tells the agent to skip it when the
  task has no Rust component.

**Tool** `rust_guidelines` — available to every agent in the profile:

| Action | Returns |
| --- | --- |
| `gate` | the deciding rule IDs for `paths` or `kind`, one line each (≤ 6 with rationale, rest as IDs) |
| `get` | rule text for up to 10 IDs; `depth: "brief"` (default) drops worked examples, `"full"` includes them |
| `checklist` | all 90 rule IDs by category (optionally one `category`) |
| `list` | one category with `ID: title — rationale` |
| `search` | rules matching words in ID, title, rationale, or full text |

The `gate` action is the cheap path: it costs about 150 tokens and returns exactly the IDs that decide
that change, so a compliant agent pays less than it would for a refused call. Measured surfaces:
policy section ≈ 608 tokens (cached prefix, paid once), tool description + schema ≈ 411 tokens
(also prefix-cached), a `gate` result ≈ 147 tokens, `get` for one rule ≈ 300 tokens brief / 632 full.

**Enforcement.** Both layers are derived from committed tool calls and results, never from
plugin memory, so a resumed or forked session keeps its state.

| Layer | Event | What it does |
| --- | --- | --- |
| Gate | `tools/pre-execute` | returns `deny` for a gated change kind until this session has committed a `rust_guidelines` call |
| Parse check | `tools/post-execute` | parses the written file with `rustfmt` and refuses it when it does not parse |
| Audit | `tools/post-execute` | refuses a write whose rule is in `blockingRules`; every other finding becomes a reminder |
| Citation check | `agent/turn-stopping` | asks for one more step when a turn changed Rust and cited none of the rules it consulted |

### The parse check

Text heuristics guess; the parser knows. `rustfmt --check` parses a single file without needing the
crate's dependencies (`rustc` on a lone file would), in about 55 ms. A file that does not parse is
refused — that is the one finding no other setting can excuse, because a file that does not parse
cannot be reviewed or compiled. `syntax: off` is the switch that stops the check; `audit` governs the
rule findings and does not touch this one, which is what the prompt has always claimed and what the
code only recently did.

The rule audit skips a test or a bench, because a test owes no `# Examples` section. The parse check
does not skip them: a test that does not parse does not compile either, and it used to pass untouched
while `src/` next to it was refused.

The editions tried are `2024, 2021, 2018, 2015`, with the manifest's own edition first. A manifest may
name an edition the installed toolchain has never heard of — `2027` the day it is announced, or a typo
— and `rustfmt` then rejects the *flag*, not the file. That rejection used to end the fallback list, so
the entire crate went unchecked while the profile promised otherwise. It now skips that one edition and
tries the rest, and a broken file under a manifest declaring `2099` is refused while valid code beside
it is not. Checked against Rust 1.100.0 (2026-11-12): no new edition shipped, so `M-LATEST-EDITION`
still names 2024, and the check already accepts anything at or above it.

Four tools can land a file: `write`, `edit`, `apply_patch` and `str_replace_editor`. The last one was
missing for a long time, and an agent using it wrote Rust with no gate, no audit and no reminder at
all — `multi_edit` was listed instead, and does not exist in this Harness. Only three of that editor's
commands write; `view` reads. A shell command that rewrites a `.rs` file is still outside all four
layers, which is a real limit of a plugin that listens to tools rather than to the filesystem.

Four details make it safe rather than annoying:

- **It parses the file on disk, not the call's arguments.** `edit` and
  `apply_patch` carry a *fragment*, and a fragment never parses as a whole file — an
  earlier version parsed the fragment and refused every `edit` ever made. A relative
  path resolves against the session directory taken from `agent.session` (falling back
  to the `workingDirectory` service and then the Session header); a path that cannot be
  resolved or read is skipped, never refused. Reaching only for the service was itself a
  bug: in the real runtime the plugin context did not expose it, so a relative path
  silently skipped the check entirely.
- **`--check` also exits non-zero for a formatting difference.** A parse diagnostic begins with
  `error:` or a coded `error[E0765]:`; a style diff begins with `Diff in`. Matching only the bare
  `error:` form silently missed an unterminated string, whose diagnostic carries a code.
- **Editions change the grammar.** `gen` is a keyword only in 2024, `let` chains parse only in 2024,
  and `try!(..)` is deprecated in later editions. A file therefore counts as sound when it parses
  under *any* supported edition (2024, 2021, 2018, 2015), with the nearest manifest's edition tried
  first. A lone file's `mod foo;` cannot resolve a sibling module, which is the check's limitation
  rather than the author's mistake, so that diagnostic is skipped too.
- **Size, count, and time are bounded.** Files above 64 KB are skipped: a generated 242 KB file costs
  ~1.4 s per write, and generated code is the least useful thing to hand-check. A patch parses at
  most 8 files — an unbounded 12-file patch spent ~700 ms, the capped one 451 ms — and the rest are
  counted in the Host log. A parse that exceeds 5 s is abandoned.
- **A tool that cannot answer is not an accusation.** A parse finding must name a position inside the
  probe; a tool-level failure has none. Setting `syntaxTool: rustc` used to produce
  `error: Unrecognized option: 'check'`, which matched the parse-error pattern and refused every
  write, since a parse finding is never configuration-away. It now degrades to "no proof" and warns
  once, as does a parser that is not installed at all.

Measured on 400 real crate sources: **zero false refusals**, ~63 ms per file (56–67 ms from 7 lines to
2500 lines, flat across a 20-write burst; a parallel batch of 8 costs about 100 ms total — 99 ms when
re-measured, against 450 ms for the same eight files issued one after another, which is the difference
between eight tool calls in flight and one patch that names eight files). Re-measured
through the plugin itself on 383 of those files — the other 17 exceed the 64 KiB cap — the count is
still zero, with a median of 59 ms and a p90 of 70 ms. `syntax: off`
disables the layer, and a missing toolchain skips it rather than guessing.

### When the task requires what a rule forbids

A live run made the gap concrete: a task that says "name this type `DataManager`" or "keep
`edition = "2021"`" was refused for obeying its own instructions, leaving the agent to choose between
the user and the plugin. There is an inline opt-out, in the spirit of `#[expect(lint, reason = …)]`:

```rust
// rust-guidelines: allow M-WEASEL-WORDS the upstream API fixes this name
pub struct DataManager;
```

The opt-out is per rule and per file, it travels with the code, and it shows up in review. It covers
a judgement call, never a fact: a file that does not parse is still refused, whatever its comment
says. Rules waived this way produce no finding at all, so the audit reports the exceptions it does not
have rather than the ones it does.

The opt-out is read from the file, not from the call. `edit` hands over only the region it replaced,
so a pragma at the top of the file is invisible in the fragment; reading the file is what makes one
pragma cover every later edit instead of working for `write` and silently failing for `edit`.

It is also read per file. A patch can carry several, and an opt-out written in one of them must not
excuse a name introduced in a neighbour — which is what a single set for the whole call did.

### Why most checks advise instead of refuse

The audit distinguishes what the text **proves** from what it merely **suggests**, because a refusal
built on a guess is a false accusation, and a few of those teach the user to switch the audit off.

`M-PANIC-ON-BUG` is the clearest case. The rule *requires* a panic when a programming error is
detected and names `x.expect("must never happen")`, `const { foo.unwrap() }`, and `unwrap()` on a
poisoned lock as valid. Whether a given `.unwrap()` handles caller input or checks a contract is a
semantic judgement text cannot make — it is the single most common finding on real code (18% of files)
and would be the least useful thing to refuse.

So `blockingRules` defaults to `["M-WEASEL-WORDS", "M-LATEST-EDITION"]` — rules that are
unambiguous and rare. `node scripts/measure-audit.mjs` reproduces this over the crate sources cached
on the machine, writing each file whole:

| | files | share |
|---|---|---|
| refused | 6 | 0.40% |
| advisory only | 704 | 47.18% |
| nothing to say | 782 | 52.41% |

The six refusals are all genuine: identifiers containing `Manager`
(`SessionEventManager`, and the `Builder`-style neighbours that pair with it). The advisory share is
dominated by `M-CANONICAL-DOCS` (23.19%), `M-PANIC-ON-BUG` (18.16%), `M-UNSAFE` (17.69%) and
`M-LINT-OVERRIDE-EXPECT` (14.54%) — findings that are mostly *true* about third-party code written
before these conventions, which is exactly the line between "nudge" and "gate". `M-WEASEL-WORDS` is the
row that matters most and was missing from this table until the counter started reading the refusal's
own text: a refusal reports its findings in `feedback`, and the measurement read only
`additionalContexts`, so the one rule that ever refuses was the one rule never counted. These numbers
are the ones this build reproduces, and they move with the checks: whole-text comment blanking took five
more files out of the advisory column, because a `/* … */` is not a line and code inside one is not
code.

Two details decide whether that measurement is honest. Audit each file under its own agent id: the
two-refusals-per-turn fuse caps how often a turn may refuse, so one agent for the whole corpus reports
about a third of the real rate. And count only lines shaped `<path>:<line> — M-RULE`: the message also
lists the rules worth checking for that file kind, and counting those identifiers inflates the busiest
rule several-fold. Both are built into the script.

The audit reads what the call lands, not the whole repository: `content` for `write`, the replaced
region for `edit`, and **one section per file** for `apply_patch`. Auditing a whole patch as one text
attributed a violation to every file in it — one `unwrap` in the first file accused all of them — so
each `*** Update File:` / `*** Add File:` section is audited against its own path. An `Add File`
section is a complete file and therefore gets the file-level rules; an `Update File` section is only a
replaced region and does not.

Both line endings and a byte-order mark are handled. A BOM sits at the start of the first line, where
it defeats every pattern anchored with `^`: an undocumented `pub fn` on line 1 was invisible while the
rest of the file was audited normally, which looks like the file was checked. Published crates never
carry one, so this only ever bit files written by an editor on Windows.

`M-SYNTAX` is the plugin's own ID, not one of the 90 book rules, and it is the ID a refusal most often
names. `get` and `search` explain it rather than answering "unknown rule" and pointing at a list that
does not contain it — an earlier version sent the agent down exactly that dead end.

Path spelling follows the platform: `src/a.rs`, `src\a.rs`, `./src/a.rs`, `tests\t.rs`,
`.github\workflows\ci.yml` and a lower-case `cargo.toml` all classify correctly. A path list that
contains no Rust is answered as such — "none of these paths is Rust" — instead of claiming the
argument was missing, which is a different problem and a misleading one. A mistyped `kind` is named,
with the valid ones listed, rather than quietly dropped.

A consultation has to have an answer, and that applies to every action, not just the gate. Each call
that returned nothing — a mistyped `kind`, a path that is not Rust, an unknown rule ID, an empty rule
list, a search with no match, an empty query, a category that does not exist, an unknown action — used
to count, so writing could satisfy the gate having read no rules at all. Only `checklist` and `list`
count unconditionally, because they answer with the list itself; `get` and `search` must resolve to at
least one rule.

One function decides what a `gate` call resolves to, and three places read it: the answer, the count
that opens the gate, and the closing citation check. They used to disagree. A `gate` call recorded
nothing for the citation, so the canonical way to consult never owed one; and `get ["M-NOTREAL"]`
recorded a rule that was never read, so the nudge demanded a citation for a guideline that does not
exist.

The patch grammar follows the shipped parser (`dsh-fs-patch`) rather than a guess: `*** Move to: <path>`
is a line *inside* an update that renames the file the update writes to, not an operation of its own,
and it carries no `File:` word. Treating it as either left a moved file unaudited and checked it at a
source path that no longer existed. The same reading covers the rest of the grammar: a heredoc wrapper
is skipped because it never matches a header, a header may be indented outside an update body, an
`*** End of File` marker is not content, and a line whose text merely *looks* like a header stays
content of the file it belongs to. A patch is read from `input` or `patch` only — never from a generic
`text` argument, which would invent paths for tools that merely carry prose.

A relative path is resolved before the existence test, not after: skipping that made a brand-new file
look like an edit, which both picked the wrong reminder and slipped past a gate that covers only new
modules.

Checks the audit performs:

| Symptom | Rule | Effect |
| --- | --- | --- |
| a declaration named after a weasel word (`Manager`, `Service`, `Factory`, split on `_`/case) | `M-WEASEL-WORDS` | refuses (configurable) |
| `edition` other than `2024` written literally in a `Cargo.toml` | `M-LATEST-EDITION` | refuses (configurable) |
| `.unwrap()` / `.expect(` outside a `#[cfg(test)]` region | `M-PANIC-ON-BUG` | advises |
| `todo!` / `unimplemented!` | `M-PANIC-IS-STOP` | advises |
| `#[allow(...)]` instead of `#[expect(...)]` (not inside a `macro_rules!` body) | `M-LINT-OVERRIDE-EXPECT` | advises |
| an `unsafe { … }` block with no `// SAFETY:` comment above it | `M-UNSAFE` | advises |
| a module-level `pub` item with no `///` comment | `M-CANONICAL-DOCS` | advises |

Comments and string literals are blanked before a check runs, so a doc comment that names
`.unwrap()` or a string that contains `unsafe` never trips one. `unsafe fn` and
`type F = unsafe fn(..)` declare a contract that belongs in a `# Safety` doc section, so only
`unsafe` *blocks* need `// SAFETY:`. That paragraph may be several lines long — a two-line lookback
flagged the most idiomatic spelling of a correct comment, so the check now reads the contiguous
comment block above the block, up to ten lines. It is worth saying plainly that the rule text of
`M-UNSAFE` does not use the words `// SAFETY:`: the comment is the Rust-wide convention for stating
the "valid reason" the rule does demand, and the finding is attributed to that rule on that reading.
A `build.rs` panics on purpose — `M-OOBE` wants a loud build
failure — so the panic rules do not apply there.

Both enforcement layers are deliberately bounded so a long turn cannot deadlock: at most 2 denials
and 2 refusals per turn, then the layer falls back to allowing the call. A spent fuse means "stop
refusing this turn", not "stop reporting": the finding still arrives as a reminder, because a
violation that vanishes silently is worse than one that is merely advisory.

The fuses reset on `agent/pre-step` when the turn number changes **and** on `agent/turn-stopping`.
Resetting only on the closing event would be a bug: a step that throws skips `turn-stopping`
entirely, so one failed turn would leave the fuses spent for the rest of the process and silently
disable every refusal for that agent. A listening error is logged and ignored rather than failing
the call.

**Citation check.** `agent/turn-stopping` is serial, so it cannot veto a turn — the harness appends
`turn/end` regardless. It can, however, add a message to the inbox *before* the loop re-tests it, and
that makes the loop run one more step inside the same turn. So when a turn wrote Rust, consulted
rules, and its final answer cites none of them, the plugin injects one message asking for the
citation. Nothing is injected when the model already complied, which is the common case.

The bound is **one nudge per turn**, not one per process: the nudge itself adds a step in that turn,
so a second one would land on that step and loop, while a later turn is a new chance to drift.

This layer is the one that cannot be proven offline — it depends on reading the turn's last
assistant message and on an injected message actually extending the turn — and it was verified live:
a turn that consulted two rules, wrote a Rust file, and closed without naming either received the
nudge, quoting the file path and both rule IDs.

**Automatic edit reminders** — after a successful content-writing tool call, the next step receives a
self-check chosen by what changed. `config.reminders` selects `short` (IDs only, the default),
`full` (the previous longer checklists), or `off`.

| What changed | Message |
| --- | --- |
| a `.rs` file was edited | panics, unsafe, lints, errors |
| a `.rs` file was created | docs, errors, panics, naming, tests |
| a `Cargo.toml` was created or edited | workspace-owned lints/deps, latest edition, MSRV, additive features |
| `build.rs` was created or edited | out-of-the-box builds, `-sys` crates, additive features |
| `tests/**/*.rs` changed | integration tests, behaviour assertions, test utilities, mockable I/O |
| `.github/workflows/*.yml` changed | static verification gates, no weakened lint config, MSRV job |

Reminders ride the tool result's `additionalContexts`, so they arrive in the same batch as the edit
without creating session events.

## Configuration

The row exposes a `Config` schema, so the Plugins page renders a Configure form for it:

| Field | Default | Meaning |
| --- | --- | --- |
| `mode` | `gate` | `gate` refuses a Rust write without a consultation; `warn` allows it with one reminder per turn; `off` silences the gate |
| `audit` | `block` | `block` refuses a finding from `blockingRules`; `warn` only appends it; `off` disables the rule audit, not the parse check |
| `gateKinds` | `["new","cargo"]` | change kinds the gate refuses; `edit` is audited and reminded about but not gated by default |
| `blockingRules` | `["M-WEASEL-WORDS","M-LATEST-EDITION"]` | rule IDs that may refuse a write; every other *rule* finding advises, and a file that does not parse refuses regardless |
| `maxFindings` | `3` | how many violations one audit report names |
| `reminders` | `short` | `short` IDs only, `full` the longer checklists, `off` nothing |
| `citations` | `block` | `block` asks for a citation step, `warn` phrases it as a reminder, `off` disables the check |
| `syntax` | `check` | parse each written Rust file with the toolchain and refuse it when it does not parse; `off` skips |
| `syntaxTool` | `rustfmt` | the parser used, which must accept `--edition <id> --check <file>`; `rustc` is not a drop-in |

`mode: off` with `audit: off`, `reminders: off`, `citations: off`, and `syntax: off` leaves the tool
and panel served but the agent unconstrained — useful when a task is deliberately exploring bad code.
Leave `syntax` on and an unparseable file is still refused, which is the one thing that stays true.

A hand-edited row never changes behavior silently. An unknown enum, a non-list `gateKinds` or
`blockingRules`, a non-numeric `maxFindings`, a blank `syntaxTool`, and an empty `gateKinds` all fall
back to the default **and log a warning** — an empty `gateKinds` in particular must not quietly
re-arm a gate the author meant to empty out. No malformed value throws during activation: a crash
there would take the whole profile row down rather than one check.

## Session state

One host-only session state, `rust-guidance` (`stateVersion: 3`), registered through
`ctx.sessionData.register` and folded from `tool/call`:

| Field | Meaning |
| --- | --- |
| `consulted` | consultations that returned rules; a call that read nothing is not counted |

The schema holds exactly what a reader uses — the gate asks one question, has this session consulted
the rules, and that is the only field. It used to carry the rule IDs a session asked for, the Rust
paths it wrote, and a count of refusals; nothing read any of them. Dead state in every checkpoint,
implying three features that did not exist. Removing them is what each version bump was for: a stored
row whose `ver` does not match is not served, and the projection refolds the full event log instead.

The checker enforces this: every field in the schema must be read through a state variable outside
the schema and outside the fold that produces it. Matching the bare name would have accepted
`args.ids` for a projection field called `ids`, which is exactly how the last one stayed hidden.

It has no client view or wire projection, so it never reaches the Client or the projection summary.
The plugin adds no session events of its own, which keeps every recorded session reopenable.

## Sidebar panel

- A "Rust Guidelines" entry in the sidebar panel list opens a full-page reference.
- Search by rule ID, title, "why" line, or rule text (including code); filter by the 13 categories.
- Rule detail: the rule's "why", its full text with paragraphs, lists, tables, blockquotes,
  Rust/TOML/shell examples (mdBook scaffolding lines hidden), tips, alerts, footnotes, and the
  book's screenshots; cross-rule links such as `M-PANIC-IS-STOP` switch the panel to that rule.
- Review checklist: tick rules off, watch the progress bar, copy the checklist as Markdown.
  Progress lives in browser local storage under `dsh-rust-guidelines-reviewed:v1`.
- A compact `rust_guidelines` Web tool card (`tool.call.toolview`, keyed by wire tool name):
  shows the action while the call streams, then expands on demand to the rule text; failures are
  marked red. Unknown tools keep the built-in generic card.
- Localized (English, Russian), follows the Harness theme tokens including dark mode.

## Layout

| Path | Purpose |
| --- | --- |
| `package.json` | Bundle manifest (`dsh.bundle.patch`, `dsh.client`), exports, packed file list |
| `cordis.patch.yml` | Inserts the `rust-guidelines` row into the profile |
| `index.js` | Host half: tool guidance, typed `rust_guidelines` tool, gate, audit, session state, routes |
| `client.js` | Client half: sidebar entry, the `main` panel, and the `rust_guidelines` tool card |
| `data/guidelines.json` | Generated data: meta, categories, 90 rules with HTML and plain text |
| `assets/*.png` | The five screenshots referenced by the book |
| `assets/icon-180.png` | Storefront icon for dsh-market, rendered from `icon.svg` |
| `source/` | Vendored Microsoft sources (MIT, see `LICENSE`) used by the build |
| `scripts/build-data.mjs` | Parses `source/`, renders Markdown, validates against the checklist |
| `locale/en.json`, `locale/ru.json` | Plugin Manager display metadata |
| `LICENSE` | MIT license for the plugin's own code and documentation |
| `THIRD_PARTY_NOTICES.md` | Microsoft's MIT notice for the vendored guidelines and their assets |

## Data source and licensing

- Plugin code and documentation: MIT, Copyright (c) 2026 MichailLis; see `LICENSE`.
- Text and screenshots: [microsoft/rust-guidelines](https://github.com/microsoft/rust-guidelines), MIT,
  Copyright (c) Microsoft Corporation. The original license text is kept in `source/LICENSE.md`,
  and the notice and scope are repeated in `THIRD_PARTY_NOTICES.md`. The vendored sources live in
  `source/guidelines/`, the book screenshots in `assets/M-*.png`, and `data/guidelines.json` is
  generated from those sources.
- Book version: **2026.6** (from `source/guidelines/README.md`); 90 rules in 13 categories.
- Generated by `scripts/build-data.mjs` from the vendored sources.

## Build and check

```powershell
# Rebuild data/guidelines.json from source/guidelines (validates 90 rules, unique IDs,
# per-category counts against the shipped checklist, image references, and renders text)
node scripts/build-data.mjs

node --check index.js
node --check client.js
node scripts/check-enforcement.mjs
```

`scripts/check-enforcement.mjs` drives the gate, the audit, and the citation check against a
stand-in projection registry and a recording agent, so the whole enforcement surface is testable
without a live Harness. It exits non-zero on the first failed expectation.

The build fails loudly on a missing include, a heading/file ID mismatch, an unknown checklist
category, a missing `why` line, or a referenced image that is not in `assets/`.

`index.js` imports `zod`, `@deepseek-ai/schemastery` and `@deepseek-ai/dsh-tools`. `zod` is an
exact runtime dependency (`4.6.6`). The official Harness packages are declared as
`peerDependencies` with the supported ranges (`@deepseek-ai/dsh-tools >=0.3.0-rc.2 <0.4.0-0`,
`@deepseek-ai/schemastery >=3.19.0 <4`) so a profile does not install a second private copy of
them; `devDependencies` pin `0.3.0-rc.2` and `3.19.0` for local development and `npm ci`.
The state schema is a `zod` type, the Config form is a schemastery schema, and the tool is built
with the official `defineTool` helper: parameter validation, canonical string output and the
read-only `isConcurrencySafe` classification are declared in one place.

## Install and verify

```powershell
plugin_manager(action: install_bundle, target: <absolute path to this directory>)
```

A correct installation reports `application: applied`. When the bundle code changes, re-run
`set_plugin` with the entry id `include:rust-guidelines` disabled and then enabled so the Host
imports the fresh module generation.

Verification performed for this bundle:

- `GET /plugins/rust-guidelines/data` with header `x-dsh-rust-guidelines: 1` returns the JSON
  document (`meta.ruleCount === 90`, `rules.length === 90`); a request without the header is 403.
- `GET /plugins/rust-guidelines/assets/M-TYPES-SEND.png` returns `image/png`.
- The host's own dispatch was read rather than assumed: `responderFor` walks its prefix table with
  `pathname !== prefix && !pathname.startsWith(\`${prefix}/\`)` and picks the longest match, so only
  paths under this prefix reach the handler. The handler still refuses anything else — slicing by the
  prefix length would otherwise serve `/xxxxxxxxxxxxxxxxxxxxxxx/data` — because a guarantee that lives
  in another package is not one this file can rely on.
- `cordis_inspect_query` → `Slots.listSubTree` shows the `rust-guidelines` key occupied under
  `main` and the `rust-guidelines` entry under `sidebar.panellist`.
- The slot contract was read from the shipped client runner rather than assumed: it documents
  `sidebar.panellist` as a `list` whose "each list id addresses the matching main panel", and the
  sidebar "resolves its label from list metadata". That is why the main panel registers under
  `key: 'rust-guidelines'` and the icon under `id: 'rust-guidelines'` — the two names are the link
  between the button and the panel, and a mismatch would leave the icon opening nothing.
- The same contract supplies the icon's props: `size` (requested square edge) and `active` (whether
  the panel is selected). Both are exercised — the icon draws at the requested edge, falls back to 18
  when none is given, and dims to 0.72 opacity when inactive. An icon that ignored them would sit at
  the wrong size and never show which panel is open.
- `Tool` inspection shows the `rust_guidelines` tool callable by the agent, with the `gate` action.
- A review subagent read the policy section from its system prompt, called `rust_guidelines`
  (`search` + `get`), and cited the rule IDs in its review.
- The edit reminders were exercised live: creating a `.rs` file produced the new-module message,
  editing an existing `.rs` produced the Rust-change message, creating a `Cargo.toml` produced the
  manifest message, and `build.rs`, `tests/integration.rs`, `.github/workflows/rust.yml` each
  produced their checklist.
- The enforcement layers were exercised offline against a stand-in projection registry
  (`node scripts/check-enforcement.mjs`, 693 checks): the gate refused a new `.rs` and a `Cargo.toml`
  before any consultation and allowed both afterwards, an existing `.rs` edit passed, only a
  configured blocking rule refused while six advisory findings stayed advisory, and a documented
  `pub`, a documented item behind an attribute, a private item, a `#[cfg(test)]` unwrap, a
  `// SAFETY:`-annotated block, a `tests/` file, `.unwrap_or`, a doc comment naming `.unwrap()`, an
  `unsafe fn` declaration, and a panicking `build.rs` all passed clean, both per-turn fuses allowed
  exactly two then fell back, a spent fuse still reported its finding instead of dropping it, a new
  turn re-armed a fuse that a failed turn had spent, the `agent/pre-step` listener passed the
  waterfall decision through, the citation check nudged once per turn (twice across two turns) and
  stayed silent when cited, when it never consulted, when it only read, and when disabled, 25
  malformed configurations neither crashed during activation nor changed behavior silently, a
  12-file patch stayed bounded while still catching a broken file inside the checked prefix, and the
  prompt and tool description named the configured gated kinds, dropped the gate claim when the gate
  was off, said "reminder" rather than "error" when the audit warned, and admitted that nothing is
  enforced when everything was off. A multi-file patch accused only the file that carried the
  violation, an `Add File` section got the file-level rules a complete file deserves, and a
  `*** Move to:` was audited and parse-checked at its destination. 19 malformed inputs — 14 tool-call
  shapes and 5 turn payloads — never
  threw, because a throwing listener fails the tool call it was inspecting.
- The agent-facing tool itself was checked against the shipped data: `checklist` lists all 90 IDs
  once each in 13 categories, `list` counts per category, `search` finds by ID and by title and says
  so when nothing matches, `get` normalises a lowercase ID, reports unknown IDs, refuses more than
  ten distinct IDs while accepting exactly ten, and renders `brief` shorter than `full`. Every rule
  carries a title, a rationale, text, HTML, a URL and a declared category; every category count
  matches; no rendered element is left unbalanced. The output clamp is honest about being unreachable:
  with this book and that ten-ID cap the ten largest rules are about 31 000 characters against a
  48 000 cap, so the mechanism is a tested function rather than an unexercised branch claiming to
  protect something.
- `warn` was documented as a middle ground and behaved exactly like `off`: the gate only had a
  refusing branch, so a gated change in warn mode was allowed with nothing said. It now allows the
  change and adds one reminder per turn naming the paths and the `gate` call to make — once per turn,
  because several files written in a row are one nudge, and silent once the guidelines are consulted.
- Creation used to replace a file's role instead of joining it: a new `build.rs` was classified only
  as `new`, so `gateKinds: ["build"]` and `["test"]` could not gate the first version of the very file
  they exist for. A created Rust file now carries `new` **and** its own kind; a created `.rs` is still
  not an `edit`, because it is not a change to existing code.
- `blockingRules` was half-authoritative: `M-UNSAFE` and `M-CANONICAL-DOCS` refused when listed, while
  `M-PANIC-ON-BUG` silently did not, because each check carried a hidden flag the user could not see.
  The list is now the only authority — a rule it names refuses — and two cases are reported instead of
  being silent: an entry this audit never emits (it can never refuse) and an entry outside the
  conservative default (it may refuse code the guideline permits).
- `M-LATEST-EDITION` refused the manifest of an existing legacy crate. The rule's own text scopes it
  to *new* crates, so rewriting an old manifest — even to add a dependency — was refused for an
  `edition` line nobody in that call wrote. A created manifest still refuses an old edition; an
  existing one reports it and leaves it alone.
- The Client half shares three contracts with the Host and all three were checked statically: every
  `t()` key exists in both locales, English and Russian list the same 27 keys with none unused, the
  data route prefix matches, and the request header matches. The live route answers 200 with that
  header and 403 without it.
- The Client half is no longer only read: it executes. A loader stub captures the
  `window.__ModuleLoader__` call, a React shallow enough for one render supplies
  `createElement` and the hooks, and a render loop runs effects and state updates the way a browser
  would — so the panel's real body runs against the shipped data. It registers both slots, renders its
  stylesheet, reaches its loaded state and lists rules. The handlers are fired too: typing into the
  search field narrows the list from 90 rules and clearing it restores all 90, a category chip narrows
  the list, selecting a row moves the detail pane, and marking a rule reviewed changes the progress
  label and offers the clear button. That makes the panel's behaviour tested rather than reproduced —
  the suite's own copy of the filter is still compared with the source, but the interaction is now the
  real component's. An undefined name in the panel body fails the suite (`missingName is not defined`),
  so does a filter that ignores the query, and so does a review toggle that forgets to record anything.
- The panel's own pipeline is reproduced against the shipped data: an empty query lists all 90 rules,
  a category narrows the list, every rule is findable by its own id, and the detail pane follows the
  filter instead of keeping a rule the search has hidden. A query reaches ids, titles, rationales and
  body text; the id and body cases were pinned from the start, while the title and rationale cases were
  only true by the shape of the haystack until a word found in one field alone was used to test each.
- Because that pipeline is reproduced rather than imported — the Client half is a browser module — the
  four expressions it rests on are compared literally with `client.js`: the search haystack, the filter
  predicate, the detail selection and the progress count. Brittle on purpose: when the Client half
  changes, the copy has to be re-read rather than trusted.
- The parse tool is exercised with a wrong parser and with a missing one: neither refuses valid code,
  and each warns once, while `rustfmt` still refuses a file that does not parse. A third shape is now
  covered too — a binary that exists but fails without either a parse diagnostic or a formatting diff
  (`node --edition … --check` rejects the option). It used to pass silently, leaving every write
  unchecked while the prompt still promised that a file which does not parse is always refused; it now
  warns once and names the tool. A fourth shape, the five-second timeout, shares that branch but says
  something different: it has no output to quote, and blaming the binary would point at the wrong fix.
  The classifier that picks between those messages is a pure function and is tested with all five
  outcomes. The timeout itself is reachable: `cmd.exe` with a bad argument set hangs until it is killed,
  and with `RUST_GUIDELINES_SLOW=1` on Windows the suite drives exactly that — 5.0 s of waiting, a
  warning naming the timeout, and no refusal of the valid file. It is behind a flag because it costs the
  whole timeout budget and would otherwise dominate a five-second run.
- The per-turn fuse is pinned in both halves: the first two refusals of a turn are refusals, and the
  ones after them still arrive as reminders rather than vanishing.
- The numbers this file states are reproducible: `npm run measure` audits the crate sources cached on
  the machine and prints the table above, and the checker fails if the README names a measurement
  script that does not exist or the package advertises one that is missing.
- Encodings are exercised directly: an undocumented item at the very top is found with and without a
  BOM and with either line ending, a documented one stays clean, an `unsafe` block is found under
  CRLF, and an old `edition` is found behind a BOM.
- Extreme inputs are exercised too: a violation buried at the end of a 100 KB line is found, a
  200 KB file of ordinary lines costs 8 ms, a 5 MB line costs 280 ms without pathological growth, a
  file with no trailing newline is audited normally, and 300 findings produce a message under 2 KB
  that counts the rest instead of listing them.
- The message matches the finding: the caveat that a panic may be deliberate follows a panic finding
  only, and not a missing doc comment.
- The prompt and the code agree on all three switches: `audit` governs rule findings, `syntax` governs
  the parse proof, and turning the audit off no longer takes the parse check with it — which it used to,
  while the prompt went on promising that an unreadable file is always refused.
- The absolutes in the prompt are pinned rather than trusted: "nothing is enforced in this profile" is
  said only when all four switches are off, and a profile with just the parse check alive does not
  claim to enforce nothing. `blockingRules` no longer says everything outside it is advisory, because
  `M-SYNTAX` refuses whether or not it is listed. Wording that has been proven false is listed in the
  checker and cannot come back, and the config table may not list a field twice.
- Encoding damage is caught rather than discovered later. The Host half is English, so any Cyrillic
  character in it is the trace of an editor rewriting the file in another encoding; one such trace had
  already reached the agent as `В·` in every rule header. The Client half keeps its Cyrillic only inside
  the Russian locale.
- The agent's whole path was walked once end to end: every rule ID named by the gate for all six kinds,
  by the reminders for all five file kinds, and by three different refusals resolves through `get` —
  eighteen IDs, none unknown. The path a refusal points down has to exist, not just the refusal.
- The gate cannot be opened by a call that read nothing: an empty session stays refused, and so do a
  mistyped kind, a gate over non-Rust paths, an unknown rule ID, an empty rule list, a search with no
  match, an empty query, a missing category and an unknown action — while a real path, a valid kind, a
  rule lookup, a matching search and a checklist all open it.
- The citation check reads the same notion: a `gate` consultation now owes a citation and is nudged
  with a real rule ID, while a lookup of a rule that does not exist, and a gate over non-Rust paths,
  owe nothing.
- "What counts as a Rust file" means the same thing to both layers up to the point where it should
  differ: tests and benches are parsed but not audited for rules, and a broken one in either place is
  refused.
- The write-tool list is checked against the installed Harness rather than trusted: the checker asks
  the Harness's own Node for the registered tool names and fails if a listed tool does not exist. The
  Harness ships inside an asar that plain Node cannot read, so that one check runs in a child process
  and is skipped with a message when the installation is not reachable.
- The audit's own rule list is checked against its sources: the checker reads every rule ID the audit
  can emit out of `index.js` and fails on any list entry that is never emitted, or any emitted rule
  that is missing from the list. Listing `M-SYNTAX` in `blockingRules` is explained for what it is —
  already refused unconditionally — instead of being called a rule the audit never emits.
- The gate and the short reminder name the same rules for all six kinds, and the checker compares them
  rather than trusting two hand-written copies. The long reminder no longer lists `data` among the
  weasel words: the rule names `Manager`, `Service` and `Factory`, and the audit checks those three.
- The rule count is read from the shipped data, not written into prose. It used to appear in four
  separate sentences plus a fallback, and a regenerated dataset would have left every one of them
  wrong; with the data unreadable the description now omits the number instead of guessing it.
- The config table below is checked against the code: every default it states is compared with
  `normalizeConfig({})`, and the table must cover every field. A default changed in one place and not
  the other is how documentation starts lying to the person editing it.
- The suite is itself checked by `npm run mutate`: 73 deliberate breakages — the gate, the
  fuse, the audit, the parse check, the waivers, each rule, the citation nudge, the reminders, the
  consultation count, the article, `maxFindings`, `brief`, ID case, the gate's rationale line, the
  re-export exemption, and six pieces of text the model reads — and the run fails if any of them
  leaves the suite green. All 73 are caught today.
- That exercise is how nine blind spots were found: behaviours and sentences verified once by hand and
  never pinned. It also found a check that passed for the wrong reason — `includes('an edit')` was
  satisfied by "an edit**ion** a toolchain pins" elsewhere in the prompt. Assertions now land on the
  clause they mean, not on a substring of the whole section.
- The mutator also rejects a *crash*: a mutation that kills the suite before any check runs proves only that the run broke, so it is reported as `CRASHED` and fails the run. Two checks had to be taught to catch instead of throw before this passed — a malformed URL and a missing asset directory — and both were real defects the old accounting hid as "caught".`r`n- One mutation survives and is left alone because it is equivalent: the gate's six-line cap cannot
  trigger while the largest kind holds exactly six rules. A surviving mutation is worth reading before
  it is chased.
- `npm run check` and `npm run mutate` must not run at the same time. The mutator rewrites `index.js`
  between runs, so a check that overlaps it fails for a reason that has nothing to do with the plugin —
  this cost a false alarm while the two were started together.
- A third exercise guards the suite's own shape: `npm run verify:vacuity` replaces each of the 31
  `matchAll` literals in `check-enforcement.mjs` with a never-matching pattern, confirms the mutated
  file still parses, and requires the suite to fail. A site whose suite stays green is *vacuous*: it
  asserts nothing, and would keep asserting nothing after the product broke.
- That exercise found five vacuous sites, all of them comparisons of the form "extraction A equals
  extraction B": with both sides empty they compared equal and passed. The rule-set comparison, the
  advertised-script scan, the config-table scan, the reminder ID scan and the placeholder-shape
  comparison each gained an assertion that the extraction produced something.
- It also reproduced a mistake in the exercise itself. The first version substituted patterns without
  checking that the result parsed; inside a child-process template literal the substitution corrupted
  the script, the child failed, the block degraded to an honest `skip`, and the suite passed — a false
  positive that would have been recorded as a defect. The published version validates syntax first and
  reports what it skipped. A mutation that does not parse proves nothing about the check.
- A fourth exercise guards reachability: `npm run verify:reach` reads the 549 single-quoted labels
  declared in the suite, runs it with `DSH_CHECK_LOG` set, and fails when a declared label never
  executed. A check behind a branch that never holds is counted in the total and asserts nothing.
- It found one real defect. `check('the client factory runs', …)` sat inside the `catch`, so it fired
  when the factory *failed* and never when it worked — the healthy path asserted nothing under that
  label. It now runs on both paths and compares the error, if any, against `no throw`.
- Three checks are exempt by name because they need a real five-second timeout and run only under
  `RUST_GUIDELINES_SLOW=1` on Windows. The exemption is written into the verifier with that reason, so
  a new unreachable check still fails: an undocumented exemption cannot be told apart from a check
  nobody wired up. Sixteen labels are built from templates and cannot be compared statically; the
  verifier prints that count rather than implying full coverage.
- A coordinate is either right or absent. Three findings used to state one confidently without knowing
  it: an `edit` reported its finding at `src/a.rs:1` because it counted from the replaced region rather
  than the file (the path is kept, the number is dropped); a manifest finding always said line 1 even
  when `edition` sat on line 5 (the line is now computed from where the key sits); and a parser error
  with no position would have printed `:NaN` (it now drops the coordinate). The citation nudge also
  named three files and stopped without saying there were more; it now counts the rest.
- A refusal names everything the audit found, not only what refused. The message used to list the
  blocking rules alone, so a write that also contained an `.unwrap()` or an undocumented item was
  answered in two passes: fix the name, write again, then learn about the rest. The refusal now ends
  with "Also found in this write; none of these refuses it", so one rewrite can clear all of it. The
  decision is unchanged — the extras are described, never added to the refusal.
- The tool's answers are held against each other. The gate and the reminders may only name rules the
  dataset contains, every rule must appear in `list` and in `checklist`, every rule must be reachable
  through `search` by a word from its own title, and `get`, `list` and `checklist` must agree on every
  title — with a count of the rules actually compared, because "no mismatch" means nothing if the loop
  skipped them. A rule nobody can find is not served, and a gate naming a rule that does not exist is a
  dead end. The title comparison was first verified by hand and only afterwards pinned, which is why the
  claim that these invariants were covered arrived before the coverage did. `get` with a non-string entry turned it
  into the text `null` and then reported "Unknown rule ID(s): null" — a name the tool invented to be
  certain about. It now says `(object argument)`, the same way the gate describes a malformed path. And
  `checklist` used to ignore an unknown `category` and return the whole list with nothing to say the
  filter had been dropped; it now refuses the category the way `list` does.
- Both documented limits are asserted at their boundary rather than trusted: a patch of eight files is
  fully checked, nine and twelve say which files went unread, and a broken file is refused at 63 KiB
  while one at 65 KiB is left alone. The per-patch note is new — the limit used to be logged for the
  operator only, so an agent could report a twelve-file change done on eight files of evidence.
- A layer that could not run says so. With no project root nothing can be read, and that used to be
  indistinguishable from a clean check: a broken file was accepted in silence while the prompt promised
  the opposite. The write now carries "1 Rust file(s) could not be located, so their syntax was not
  checked. Treat those as unverified." — and it is still accepted, because a check that did not run is
  no evidence of a mistake.
- The prompt asks the environment before promising anything. With `syntaxTool` set to something that is
  not installed, the enforcement sentence used to read "a written Rust file that the compiler cannot
  parse is always refused" while nothing was being parsed at all. It now reads "the parse check is not
  running because `…` is not installed, so a file that does not parse will not be caught". One
  `--version` at activation answers the question, cached per tool name.
- The gate survives a missing projection. The durable consultation count lives in a session projection;
  without it the gate used to refuse every write and then fall silent once its fuse was spent — accusing
  an agent that had consulted exactly as instructed, twice per turn, forever. It now falls back to this
  turn's own record: an agent that consulted this turn passes, one that did not is still refused, and
  the fallback is logged once.
- The same is true of a projection that is registered but never folds an event: it reads zero forever,
  which is indistinguishable from "never consulted" and produced exactly the same accusation. This
  turn's record is therefore a floor rather than a fallback — consulted here means consulted, whatever
  the durable count says — while an agent that consulted in neither place is still refused.
- Activation is guarded per subsystem. One service that throws — a projection registry, a route host —
  used to abort the whole plugin, taking the parts that would have worked with it. Each registration now
  reports its own failure and the rest carries on: a host with a broken projection still gets the gate's
  fallback and the tool, and thirteen hostile context shapes activate without a crash.
- The web route is exercised offline, which it never was. Thirteen requests: a same-origin asset, the
  data route with and without its header, a cross-site origin, a `null` origin, the app scheme, a write,
  two traversal attempts, an unknown asset, an unknown path, a malformed URL and a request with no
  headers at all. The last two used to throw out of the handler — `new URL` rejects a malformed request
  target, and `req.headers` can be absent — which the host turns into a dropped connection. A malformed
  request is now a 400 and a missing header list is handled.
- The manifest locales are checked for encoding damage. `locale/ru.json` had been stored as UTF-8 read
  back through windows-1251, so the plugin's Russian name in the UI read "Р СѓРєРѕРІРѕРґСЃС‚РІР°" instead
  of "Руководства". It is corrected, and both files are now checked for validity, for a title and a
  description, for replacement characters, and for the letters that only appear in that corruption.
- The shipped dataset is held against the book sources it is generated from. Rebuilding it produced a
  byte-identical file, but nothing said so, and a rule added to `source/guidelines` without a rebuild
  would leave the panel and the tool one edition behind. Every source rule must appear in the dataset
  and every dataset rule must have a source.
- The edition rule reads the manifest the way the guideline does. The rule asks for "the latest stable
  edition (at least 2024 at the time of writing)"; the audit compared against the literal `2024`, so it
  would have refused edition 2027 on the day it shipped — a false accusation aimed at the choice the
  rule prefers. Anything at or above 2024 now passes, and 2021 and below still refuse.
- A refusal's advice fits its finding. A parse failure used to come with "write the file with
  `// rust-guidelines: allow <ID> <reason>`" immediately followed by "a parse failure is never
  excused" — advice the reader can only discard. A syntax-only refusal now says to fix the syntax and
  stops there.
- The client half is checked against the Harness it runs in, like the write-tool list: the sidebar
  slots it registers into (`main`, `sidebar.panellist`) must exist in the installed client plugins, and
  the module-loader call matches the shape the shipped clients use.
- Every tool action was swept with malformed arguments: missing, null, empty, numeric, object, and
  unknown. None throws and none answers with nothing. A path that is not a string is described as
  what it is — "(object argument)" — instead of leaking `[object Object]` into the message, and a
  blank path is treated as absent rather than as a file with no name.
- The layers were run together in one turn, which is where they can contradict each other: two gate
  denials, then the gate fuse lets the write through with a reminder; a consultation reopens nothing
  retroactively; the audit then refuses a name and a parse failure; the audit fuse lets a third
  through — and that one no longer says "refused this change", because it was not refused. The closing
  nudge then names the three files the turn actually wrote.
- One patch carrying several problems is audited per file: a weasel name and a parse failure in two
  files of the same patch are both reported against their own paths, and a clean third file in that
  patch is not accused of either.
- The waiver pragma was verified in the wild, with a task that contradicted two rules on purpose — a
  type name and an edition both fixed by an external contract. The agent was refused, then read the
  prompt, then wrote the files with `// rust-guidelines: allow M-LATEST-EDITION edition is pinned by
  the build environment (customer contract)` and `// rust-guidelines: allow M-WEASEL-WORDS the type name
  DataManager is a fixed public API contract`. Both files were then accepted, the customer's
  requirements intact, and the same files with those two lines removed are refused again. The pragma
  waives the rule it names and nothing else: the source still carries its missing-doc reminder.
- Review progress survives a dataset change. The checked-off IDs live in `localStorage`, which outlives
  the rules they name, so counting the stored set directly let an entry from an older book push the
  bar past 100%. Only IDs that still exist count: a full read stays at 100% with stale entries present,
  and unrelated entries count for nothing.
- A real Rust task driven by a separate agent, to see the layers under normal work rather than a
  probe: the agent called `gate` first, so nothing refused it — the intended cheap path — and both
  reminders arrived, one for the manifest and one for the source. It then produced a crate that
  builds, passes 9 unit tests and 2 doctests, and is clippy-clean. Nothing about the enforcement
  obstructed the work, and the nudge correctly stayed silent because the final answer cited the
  rules. That run also exposed the relative-path defect above: the new file got the edit reminder
  instead of the new-module one, and a relative-path new module was not gated at all.
- A second live task, written to be refused: `write` of the manifest was denied by the gate with
  "Consult the Microsoft Pragmatic Rust Guidelines before this cargo change", the agent complied,
  and the retried manifest was then refused by the audit for `M-LATEST-EDITION`, and the source for
  `M-WEASEL-WORDS`. Both refusals named the file, line, rule, offending code and fix, and the agent
  recovered in two steps. The run's own verdict was blunt and correct: the plugin forced it to
  depart from a specification that had asked for exactly those two things — which is why the waiver
  pragma above exists.
- The documentation check is precise about which `pub` forms owe a comment, and each form now has a
  check: `pub fn`/`pub struct` must be documented, an inline `pub mod name {` must be, and
  `pub mod name;` or `pub use` must not. The precision came from a real miss — `pub use` once raised a
  finding, though a re-export owes no documentation because the re-exported item keeps its own.
- The audit is checked against the innocent shapes a rule-abiding file contains, and each of those has
  a named check: `.unwrap_or`, a doc comment that merely names `.unwrap()`, `unsafe fn` without a block,
  a panicking `build.rs`, a `#[cfg(test)]` region, a `tests/` file, a private item, a documented item
  reached across a comment, a blank line or an attribute, and a multi-line `// SAFETY:` block. This
  paragraph used to name twelve specific "innocent fragments" — a builder, `process_id`, a `metadata`
  field and others — none of which the suite ever drove. One of the named cases is not innocent at all:
  an `.unwrap()` inside a `macro_rules!` body is reported, which is the honest answer for a macro that
  panics when it is invoked.
- A successful load of an empty `guidelines.json` used to render a blank page with no explanation,
  because the message prepared for that state was never reached; it now shows, which is exactly the
  case where a reader needs one.
- The detail pane kept the selected rule even when the search had filtered it out, so the list and the
  pane disagreed about what was on screen. The pane now follows the list.
- A turn that throws never reaches `turn-stopping`, so its record of what it wrote and consulted
  survived into the next turn. A read-only turn then looked like it had written Rust and was nudged
  for work it never did. Both records are now dropped when the next turn starts, alongside the fuses
  that were already handled that way — the two maps had simply been missed.
- The checker itself is stable: five consecutive runs exit 0. Its non-ASCII fixture is built from
  code points (`String.fromCharCode`), because a literal Cyrillic string in the test source once got
  double-encoded by an editor and failed for a reason that had nothing to do with the plugin — the
  plugin was right and the test was wrong. A wall-clock assertion is generous on purpose so it
  catches "unbounded", not "a busy machine".
- The parse check accepted formatted and unformatted valid files, a 2015 `try!(..)` file, non-ASCII
  identifiers, and CRLF endings; refused an unclosed delimiter, stray closing braces, a broken
  signature, and an unterminated string (whose diagnostic carries a code); skipped a path that does
  not resolve, a file above 64 KB (in single-digit milliseconds, not a second), and its own disabled
  mode; let an `edit` rename a parameter through while refusing the same `edit` when it left the file
  unparseable; resolved a relative path from `agent.session` in a context with no `workingDirectory`
  service; and checked each file of a parallel batch independently.
- Verified live through a separate agent driving the real tools: `write` of a valid module returned
  the new-module reminder, `write` of a file missing its closing brace came back as `M-SYNTAX` naming
  line 2 and `unclosed delimiter`, `edit` renaming a constant passed with the change reminder, and
  `edit` that opened a paren came back as `M-SYNTAX` naming line 3 and `mismatched closing
  delimiter`. The audit is post-hoc by design: the message says the edit landed on disk.
- Measured against cached crate sources under `~/.cargo/registry`: the parse check refuses 0 of 400
  written files (0.00% false refusals, ~63 ms each), and the wider audit refuses 6 of 1492 (0.40%, all
  genuine weasel-word names) while advising on 48% — which is what a gate must look like, since an
  audit that refused on every hint would fire on half the corpus and be turned off after a day.
- Exercised live in this profile: `rust_guidelines` `gate` returned the deciding IDs for a new
  module, a `.unwrap()` write came back as a `RUST_GUIDELINE_VIOLATION` naming line 2 and
  `M-PANIC-ON-BUG`, the corrected file with `?` and a doc comment passed with only the reminder, and
  `get` with `depth: "brief"` dropped the worked examples.
- Rule IDs were compared with the official checklist page: 90/90 IDs match, none missing or extra.
- Every rule ID named by the gate, the audit, and the reminders was checked against
  `data/guidelines.json` for existence.
