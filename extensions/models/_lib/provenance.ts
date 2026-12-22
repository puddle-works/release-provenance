/**
 * The pure parts of release-provenance: reading a manifest's name and
 * version, finding the commit that set the published version, and grouping
 * the commits after it into merged PRs and commits of their own.
 *
 * @module
 */

/** The top-level `name:` and `version:` of a manifest.yaml, or null for one it lacks. */
export function manifestFields(
  text: string,
): { name: string | null; version: string | null } {
  const field = (key: string): string | null => {
    const m = text.match(new RegExp(`^${key}:[ \\t]*(.*)$`, "m"));
    if (!m) return null;
    let v = m[1].trim();
    const q = v[0];
    if (q === '"' || q === "'") {
      const end = v.indexOf(q, 1);
      v = end > 0 ? v.slice(1, end) : v.slice(1);
    } else {
      v = v.replace(/\s+#.*$/, "").trim();
    }
    return v === "" ? null : v;
  };
  return { name: field("name"), version: field("version") };
}

/**
 * The newest commit that set `version`: among the commits that changed
 * manifest.yaml, newest first, the newest one with that version that none of
 * its parents has (`parents` are the versions in its parents' manifest.yaml,
 * null where a parent has none). A commit that edited the manifest but kept
 * the version, or merged in a branch that had it, did not set it. Each commit
 * is judged by its own parents, because GitHub lists the changes by date, and
 * with branches the next one in the list may be on another branch. Null when
 * none set it.
 */
export function findReleasedCommit(
  history: Array<
    { sha: string; version: string | null; parents: Array<string | null> }
  >,
  version: string,
): string | null {
  for (const c of history) {
    if (c.version === version && !c.parents.includes(version)) return c.sha;
  }
  return null;
}

/** A PR a commit is associated with, as GitHub gives it. */
export interface AssociatedPr {
  number: number;
  title: string;
  merged: boolean;
  baseRefName: string;
  /** When it merged, for a merged PR. */
  mergedAt?: string | null;
  /** The commit it merged as, for a merged PR. */
  mergeCommit?: { oid: string } | null;
}

/** A commit on main after the released commit. */
export interface LaterCommit {
  sha: string;
  subject: string;
  prs: AssociatedPr[];
}

/** One line of the answer: a merged PR, or a commit that belongs to none. */
export interface Item {
  /** `pr` or `commit`. */
  kind: "pr" | "commit";
  /** The line as the answer shows it. */
  line: string;
  /** The PR's number, for a PR. */
  number?: number;
  /** The PR's title, for a PR. */
  title?: string;
  /** The commit's full SHA, for a commit. */
  sha?: string;
  /** The commit's subject, for a commit. */
  subject?: string;
}

/** The merged PRs into main a commit belongs to. */
const mergedIntoMain = (prs: AssociatedPr[]) =>
  prs.filter((p) => p.merged && p.baseRefName === "main");

/**
 * The answer's lines for the commits after the release, newest first: each
 * merged PR into main once, where its newest commit is, and each commit that
 * belongs to no such PR. PRs in `releasePrs` (the release commit's own) are
 * the release, so neither they nor their commits are listed.
 */
export function laterItems(
  commits: LaterCommit[],
  releasePrs: Set<number>,
): Item[] {
  const items: Item[] = [];
  const seen = new Set<number>();
  for (const c of commits) {
    const prs = mergedIntoMain(c.prs);
    if (prs.length === 0) {
      const subject = oneLine(c.subject);
      items.push({
        kind: "commit",
        line: `${c.sha.slice(0, 7)} ${subject}`,
        sha: c.sha,
        subject,
      });
      continue;
    }
    if (prs.some((p) => releasePrs.has(p.number))) continue;
    for (const p of prs) {
      if (seen.has(p.number)) continue;
      seen.add(p.number);
      const title = oneLine(p.title);
      items.push({
        kind: "pr",
        line: `#${p.number} ${title}`,
        number: p.number,
        title,
      });
    }
  }
  return items;
}

/** Main's latest CI result. */
export type CiResult = "passed" | "failed" | "running" | "none";

/** GitHub's status check rollup state as a CI result. */
export function ciResult(state: string | null | undefined): CiResult {
  switch (state) {
    case "SUCCESS":
      return "passed";
    case "FAILURE":
    case "ERROR":
      return "failed";
    case "PENDING":
    case "EXPECTED":
      return "running";
    default:
      return "none";
  }
}

/** The answer's last line, with its own leading newline. */
export function ciLine(result: CiResult, sha: string): string {
  const short = sha.slice(0, 7);
  if (result === "none") return `\nMain has no CI result (${short}).`;
  const said = result === "running" ? "still running" : result;
  return `\nMain's latest CI result: ${said} (${short}).`;
}

/** Text from GitHub on one line, without control characters. */
export const oneLine = (text: string): string =>
  text.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").replace(/ {2,}/g, " ").trim();

/** How main's version stands to the registry's. */
export type VersionOrder = "same" | "newer" | "older" | "unknown";

/**
 * Main's version against the registry's, number by number, so 2026.12.10.1 is
 * newer than 2026.12.9.1. Versions that aren't dotted numbers can only be the
 * same; anything else about them is `unknown`.
 */
export function compareVersions(
  main: string | null,
  registry: string,
): VersionOrder {
  if (main === registry) return "same";
  const numbers = (v: string | null) =>
    v !== null && /^\d+(\.\d+)*$/.test(v) ? v.split(".").map(Number) : null;
  const a = numbers(main);
  const b = numbers(registry);
  if (!a || !b) return "unknown";
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff > 0 ? "newer" : "older";
  }
  return "same";
}
