# Rust Guidelines

Bundle version 2.29.2.

**A DeepSeek Harness bundle that makes the agent follow the Microsoft Pragmatic Rust Guidelines when it writes Rust. It is more than a reference page in the sidebar.**

Rust Guidelines turns the [Microsoft Pragmatic Rust Guidelines](https://microsoft.github.io/rust-guidelines/guidelines/index.html) into agent behavior in [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness): the agent is told to consult the rules before Rust work, is gated on the default Rust changes, and is checked when it writes code or closes a turn. The sidebar reference is a companion for browsing the 90 rules.

## What it does

- **Policy and lookup.** A prompt section explains the workflow, and the `rust_guidelines` tool lets the agent ask which rules decide a change (`gate`), read rules (`get`), search them (`search`), or list them (`checklist`, `list`). The guidance is active while the tool is available and the tool text is the source of truth.
- **Gate before the default Rust changes.** By default (`mode: gate`, `gateKinds: ["new","cargo"]`), a new Rust source file or a Cargo manifest change made through Harness file-editing tools is refused until the current session has consulted the guidelines. The agent is told to gate the paths it is about to change, read the deciding rules, then retry. Existing-file edits are audited and reminded about but are not gated by default. Each turn allows at most two gate denials; after that, further calls in the turn proceed without the gate's refusal. `mode: warn` gives one reminder per turn instead of denying; `mode: off` silences the gate.
- **Audit after a write.** A bounded text audit checks written Rust for mechanically recognizable violations. With `audit: block` (default), a finding whose rule is in `blockingRules` (default `M-WEASEL-WORDS`, `M-LATEST-EDITION`) can come back as an error naming the rule, up to two blocking returns per turn; other findings, or findings after that limit, are returned as reminders. `M-LATEST-EDITION` can block a new manifest that chooses an older edition, but on an existing crate its old edition is advisory only. The audit runs after the write, so a reported file is already on disk and must be fixed. It is heuristic: it catches patterns it can prove, not every violation of the guidelines.
- **Parse check.** When `syntax: check` is active and the parser is installed, the written Rust files are checked with `rustfmt --check` (or `syntaxTool`). A file that does not parse yields `M-SYNTAX`, which can block even with `audit: warn` or `off`, subject to the same two-block-per-turn limit. Only the first eight Rust files of a patch are parsed; the rest are reported as unverified. Files above 64 KiB are not parsed, and a check that exceeds five seconds is abandoned and logged for the operator. If `rustfmt` is missing, this layer is skipped and the policy text tells the agent it is not running; the rest still works.
- **Citation check.** If a turn consulted rules through `gate` or `get` and changed Rust, but cited none of the consulted rule IDs in the final answer, the plugin asks for one more step so they are stated. This checks that a citation is present; it does not verify that every sentence follows the rules.
- **Automatic reminders.** After a Rust edit, the next step receives a self-check chosen by what changed. `reminders` selects the short IDs-only list, the longer checklists, or nothing.

The plugin makes no model calls of its own and needs no network access at runtime.

## What the sidebar button is — and is not

The **Rust Guidelines reference** entry in the sidebar panel list opens a local, searchable encyclopedia of the guidelines. It contains all 90 rules in 13 categories, with full text, examples, screenshots, category filters, cross-rule links, and a review checklist. Progress is saved only in browser local storage under `dsh-rust-guidelines-reviewed:v1`; the interface is localized in English and Russian.

That page is for reading and reviewing. It does not edit code, and it is not the reason to install the plugin. The agent policy, gate, audit, parse check, citation check, and reminders live in the Host half and do not depend on the panel being open. Closing the panel does not turn them off.

## Requirements and installation

- DeepSeek Harness `>=0.3.0-rc.2 <0.4.0-0` (`engines.dsh`; the bundled manifest was verified against `0.3.0-rc.2`).
- Node.js `>=24.9.0` for the package's engine range. DSH Desktop supplies its own runtime in normal use.
- Optional: a Rust toolchain with `rustfmt` on `PATH` for the syntax check. No API key or other credential is needed.

Install the release directly today, or from **dsh-market** once its catalog review accepts the listing:

```text
plugin_manager(action: install_bundle, target: "https://github.com/MichailLis/dsh-rust-guidelines/releases/latest/download/dsh-rust-guidelines.tgz")
```

For a local checkout, install its absolute directory path instead. After installation, a new session should show the `rust_guidelines` tool and the **Rust Guidelines reference** sidebar entry.

## Configuration

The plugin row exposes a form on the Plugins page. Defaults:

| Field | Default | Meaning |
| --- | --- | --- |
| `mode` | `gate` | `gate` refuses a gated change without a consultation; `warn` only reminds; `off` silences the gate. The audit is independent. |
| `audit` | `block` | `block` refuses findings from `blockingRules`; `warn` only appends them; `off` disables the rule audit and leaves the parse check alone. |
| `gateKinds` | `["new","cargo"]` | Change kinds the gate refuses: `new`, `edit`, `cargo`, `build`, `test`, `ci`. By default only new Rust modules and Cargo manifest changes are gated. |
| `blockingRules` | `["M-WEASEL-WORDS","M-LATEST-EDITION"]` | Rule IDs that may block a write. Other rule findings are advisory. A parse failure can block regardless of this list, until the per-turn limit is reached. |
| `maxFindings` | `3` | How many violations one audit report names. |
| `reminders` | `short` | `short` names deciding rule IDs only; `full` restates the longer checklists; `off` appends nothing. |
| `citations` | `block` | `block` asks for a citation step; `warn` phrases it as a reminder; `off` disables the check. |
| `syntax` | `check` | Parse each written Rust file and report a file that does not parse; `off` skips the check. |
| `syntaxTool` | `rustfmt` | Parser used for the check; it must accept `--edition <id> --check <file>`. `rustc` is not a drop-in. |

Unknown enum values and non-list `gateKinds` or `blockingRules` fall back to defaults with a warning; an empty `gateKinds` also falls back. Unknown `gateKinds` entries are dropped with a warning, while unknown `blockingRules` entries are kept but can never refuse. A `maxFindings` value outside 1–10 falls back to the default or clamps to 10. To keep the reference and tool with the automatic checks silent, set `mode: off`, `audit: off`, `reminders: off`, `citations: off`, and `syntax: off`. The agent policy and `rust_guidelines` tool remain active and still ask the agent to follow the rules and cite them, but the gate, audit, parse check, citation check, and reminders no longer constrain or check the work.

## Scope, privacy, and limits

- The gate, audit, parse check, and citation check work on calls made through Harness file-editing tools (`write`, `edit`, `apply_patch`, and `str_replace_editor`). A shell command or another program that rewrites a `.rs` file is outside these layers.
- The rule audit is deliberately narrow. With the defaults, only `M-WEASEL-WORDS` can block ordinary writes, and `M-LATEST-EDITION` can block only a new manifest with an older edition; on an existing crate the old edition is advisory. Adding another audited rule to `blockingRules` lets it refuse too, including code the guideline permits in some cases, and the row logs a warning. After two blocking returns in a turn, later findings are still reported as reminders.
- The citation check asks the model to cite consulted rule IDs; it does not verify prose against the guidelines. The syntax check needs `rustfmt`; when it is missing, that layer is skipped rather than guessing.
- The rules, rendered data, and images are bundled. The plugin adds no external network calls and no model calls; the syntax check runs the configured local parser on the written file. The reference's checklist state stays in the browser profile.

## Data source and licensing

- **Plugin code and documentation:** MIT, Copyright (c) 2026 MichailLis. See [LICENSE](LICENSE).
- **Guideline text and screenshots:** [microsoft/rust-guidelines](https://github.com/microsoft/rust-guidelines), MIT, Copyright (c) Microsoft Corporation. The original license is kept at [source/LICENSE.md](source/LICENSE.md); the notice and exact scope are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). The vendored sources are under `source/guidelines/`, the book screenshots under `assets/M-*.png`, and the rendered [data/guidelines.json](data/guidelines.json) is generated from them.
- **Book version:** **2026.6**; 90 rules in 13 categories.

## Development

The engineering deep-dive, measured audit results, detailed history, and verification log are in [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

```powershell
npm ci --ignore-scripts
npm run check
node scripts/build-data.mjs
```

`npm run check` runs the enforcement suite against a stand-in projection registry and recording agent; it needs no live Harness. The plugin targets DSH `0.3.0-rc.2`, declares the official Harness packages as `peerDependencies`, pins `zod` to `4.6.6`, and keeps the vendored Microsoft sources out of the npm tarball while shipping their rendered data.
