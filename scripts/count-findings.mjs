/**
 * The one place that reads rule IDs out of an audit decision.
 *
 * Shared by the measurement and by the checker so the counting can be tested
 * directly, with a synthetic decision, instead of only through a corpus run that
 * may not contain a single refusal.
 */

/** The rule IDs an audit decision reports, wherever it reports them. */
export function findingIds(decision) {
  // A refusal reports its findings in `feedback`, an advisory in
  // `additionalContexts`. Reading only the latter hid every blocking rule from the
  // per-rule table: M-WEASEL-WORDS refused six files and never appeared.
  const blob = [
    ...(decision?.feedback ?? []).map((entry) => String(entry?.text ?? '')),
    ...(decision?.additionalContexts ?? []).map((entry) => String(entry?.content?.[0]?.text ?? '')),
  ].join('\n');
  // The line number is optional: a finding from a fragment has no file line to name.
  const ids = new Set();
  for (const match of blob.matchAll(/(?:[^\s:]+(?::\d+)?) — (M-[A-Z0-9-]+)/g)) ids.add(match[1]);
  return ids;
}
