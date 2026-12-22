/**
 * What is on main and not in the registry, for both of release-provenance's
 * answers. The rule: when main has the registry's version or an older one,
 * what reached main after that version was published is not released; a newer
 * version on main never is.
 *
 * @module
 */
import type { Cli } from "./cli.ts";
import { ghCursorPage, GhError, ghJson, graphql, repoQuery } from "./github.ts";
import {
  type AssociatedPr,
  type CiResult,
  ciResult,
  compareVersions,
  findReleasedCommit,
  type Item,
  laterItems,
  manifestFields,
  oneLine,
  type VersionOrder,
} from "./provenance.ts";
import { lookUp, type Published, type Web } from "./registry.ts";

/** An extension's name, as the registry has it: @collective/name, or with more parts (@collective/group/name). */
const EXTENSION =
  /^@[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)+$/;

/** The most commits after the release that are read (10 pages of compare). */
export const MAX_COMMITS = 1000;

/** The manifest.yaml changes on main that are read to find the released commit. */
export const MANIFEST_HISTORY = 100;

/** The most pages read of GitHub's record of what moved main, 100 to a page. */
export const RECORD_PAGES = 5;

/** A commit as the answer names it. */
export interface Commit {
  /** The full SHA. */
  sha: string;
  /** Its first 7 characters. */
  shortSha: string;
  /** The commit date, YYYY-MM-DD. */
  date: string;
  /** The first line of its message. */
  subject: string;
}

/** Main's CI result on its head commit. */
export interface MainCi {
  /** What the checks come to. */
  result: CiResult;
  /** Main's head. */
  sha: string;
}

/** A repository there is nothing to compare for, and why. */
export interface DeadEnd {
  /** Which dead end it is. */
  status:
    | "not-found"
    | "no-main"
    | "no-manifest"
    | "several-manifests"
    | "too-large"
    | "never-published";
  /** The reason, as the answer says it. */
  message: string;
  /** True only when main has no manifest.yaml at its root. */
  missing?: boolean;
  /** The extension's name, when it was read. */
  extension: string | null;
  /** Main's CI result, when there is a main. */
  ci: MainCi | null;
}

/** What was found of a published extension and main. */
export interface Release {
  /** The extension manifest.yaml on main names. */
  extension: string;
  /** The version manifest.yaml on main gives, if any. */
  mainVersion: string | null;
  /** The registry's latest version. */
  version: string;
  /** How main's version stands to it. */
  order: VersionOrder;
  /** Who can see it, and when it was published. */
  published: Published;
  /** The newest commit on main that set the published version. */
  releasedCommit: Commit | null;
  /** The merged PR that commit belongs to, if any. */
  releasePr: number | null;
  /** True when main has more manifest.yaml changes than were read. */
  moreHistory: boolean;
  /**
   * What the later work is counted from: the publish, by GitHub's record of
   * what moved main or by commit dates; the commit that set the version, when
   * there is no publish time; or null when there is neither.
   */
  countedBy: "record" | "dates" | "version-commit" | null;
  /** The later work, newest first. */
  since: Item[];
  /** How many later commits were not read. */
  unread: number;
  /** True when there may be later commits past the most that are read by date. */
  maybeMore: boolean;
  /** Main's CI result. */
  ci: MainCi;
}

/** A later commit, before its PRs are read. */
interface Later {
  list: Array<{ sha: string; subject: string }>;
  total: number;
  /** True when the list was cut with no count of the rest. */
  maybeMore?: boolean;
}

const FIRST = repoQuery([
  `main: ref(qualifiedName: "refs/heads/main") { target { ... on Commit { oid statusCheckRollup { state } manifestHistory: history(first: ${MANIFEST_HISTORY}, path: "manifest.yaml") { nodes { oid } pageInfo { hasNextPage } } } } }`,
  `manifest: object(expression: "main:manifest.yaml") { ... on Blob { text } }`,
]);

/** The PRs a commit is associated with, with what the release needs of them. */
const PRS =
  "associatedPullRequests(first: 10) { nodes { number title merged baseRefName mergedAt mergeCommit { oid } } }";

/** `list` in groups of `size`. */
function chunks<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

interface CommitNode {
  messageHeadline?: string;
  committedDate?: string;
  associatedPullRequests?: { nodes: AssociatedPr[] };
}

/** Each commit's subject, date and PRs, 100 commits to a query. */
async function commitDetails(
  cli: Cli,
  owner: string,
  name: string,
  shas: string[],
): Promise<Map<string, CommitNode>> {
  const out = new Map<string, CommitNode>();
  for (const group of chunks(shas, 100)) {
    const res = await graphql(
      cli,
      repoQuery(
        group.map((s, i) =>
          `c${i}: object(oid: "${s}") { ... on Commit { messageHeadline committedDate ${PRS} } }`
        ),
      ),
      owner,
      name,
    );
    const got = (res.data?.repository ?? {}) as Record<
      string,
      CommitNode | null
    >;
    group.forEach((s, i) => out.set(s, got[`c${i}`] ?? {}));
  }
  return out;
}

/** The version in a manifest.yaml blob, or null when there is none. */
const versionIn = (blob: { text?: string } | null | undefined): string | null =>
  typeof blob?.text === "string" ? manifestFields(blob.text).version : null;

/** One manifest.yaml change: its version, its parents' versions, and the commit. */
interface ManifestChange {
  version: string | null;
  parents: Array<string | null>;
  commit: CommitNode;
}

/**
 * For each manifest.yaml change, its version, the version in its first and
 * second parents (a merge of more branches than two is judged by those two),
 * and the commit's subject, date and PRs, 50 commits to a query. A file a
 * commit doesn't have comes back null, not as an error.
 */
async function manifestDetails(
  cli: Cli,
  owner: string,
  name: string,
  shas: string[],
): Promise<Map<string, ManifestChange>> {
  const out = new Map<string, ManifestChange>();
  const blob = (alias: string, expression: string) =>
    `${alias}: object(expression: "${expression}:manifest.yaml") { ... on Blob { text } }`;
  await Promise.all(
    chunks(shas, 50).map(async (group) => {
      const res = await graphql(
        cli,
        repoQuery(group.flatMap((s, i) => [
          blob(`v${i}`, s),
          blob(`p${i}`, `${s}^1`),
          blob(`q${i}`, `${s}^2`),
          `c${i}: object(oid: "${s}") { ... on Commit { messageHeadline committedDate ${PRS} } }`,
        ])),
        owner,
        name,
      );
      const got = (res.data?.repository ?? {}) as Record<
        string,
        { text?: string } & CommitNode | null
      >;
      group.forEach((s, i) => {
        out.set(s, {
          version: versionIn(got[`v${i}`]),
          parents: [versionIn(got[`p${i}`]), versionIn(got[`q${i}`])],
          commit: got[`c${i}`] ?? {},
        });
      });
    }),
  );
  return out;
}

const SHA = /^[0-9a-f]{40}$/;

/** True for an answer GitHub gives when it has no such thing, or won't show it. */
const refused = (error: unknown): boolean =>
  error instanceof GhError &&
  (error.status === 403 || error.status === 404 || error.status === 422);

/**
 * Main's head when `publishedAt` came, by GitHub's record of the pushes and
 * merges that moved main, newest first. Null when the record can't be read,
 * or doesn't go back that far. Times are compared as times: the record has
 * whole seconds, the registry thousandths.
 */
async function headAt(
  cli: Cli,
  repo: string,
  publishedAt: string,
): Promise<string | null> {
  const at = Date.parse(publishedAt);
  let cursor = "";
  try {
    for (let n = 0; n < RECORD_PAGES; n++) {
      const page = await ghCursorPage(
        cli,
        `repos/${repo}/activity?ref=refs%2Fheads%2Fmain&per_page=100${cursor}`,
      );
      for (
        const move of page.items as Array<{ timestamp: string; after: string }>
      ) {
        if (Date.parse(move.timestamp) > at) continue;
        // All zeros: main was deleted then, so there is no head to count from.
        return SHA.test(move.after) && !/^0+$/.test(move.after)
          ? move.after
          : null;
      }
      if (!page.after) return null;
      cursor = `&after=${encodeURIComponent(page.after)}`;
    }
  } catch (error) {
    if (!refused(error)) throw error;
  }
  return null;
}

const subjectOf = (message: string) => message.split("\n")[0];

/** The commits `head` has and `base` doesn't, newest first. */
async function commitsAfter(
  cli: Cli,
  repo: string,
  base: string,
  head: string,
): Promise<Later> {
  const list: Later["list"] = [];
  let total = 0;
  for (let page = 1; list.length < MAX_COMMITS; page++) {
    const cmp = await ghJson(cli, [
      "api",
      `repos/${repo}/compare/${base}...${head}?per_page=100&page=${page}`,
    ]) as {
      total_commits: number;
      commits: Array<{ sha: string; commit: { message: string } }>;
    };
    total = cmp.total_commits;
    list.push(
      ...cmp.commits.map((c) => ({
        sha: c.sha,
        subject: subjectOf(c.commit.message),
      })),
    );
    if (cmp.commits.length < 100 || list.length >= total) break;
  }
  return { list: list.reverse(), total };
}

/** The commits on `head` whose own date is after the publish, newest first. */
async function commitsDatedAfter(
  cli: Cli,
  repo: string,
  head: string,
  publishedAt: string,
): Promise<Later> {
  const at = Date.parse(publishedAt);
  const list: Later["list"] = [];
  let maybeMore = true;
  for (let page = 1; page * 100 <= MAX_COMMITS; page++) {
    const got = await ghJson(cli, [
      "api",
      `repos/${repo}/commits?sha=${head}&since=${
        encodeURIComponent(publishedAt)
      }&per_page=100&page=${page}`,
    ]) as Array<
      { sha: string; commit: { message: string; committer: { date: string } } }
    >;
    for (const c of got) {
      if (Date.parse(c.commit.committer.date) > at) {
        list.push({ sha: c.sha, subject: subjectOf(c.commit.message) });
      }
    }
    if (got.length < 100) {
      maybeMore = false;
      break;
    }
  }
  return { list, total: list.length, maybeMore };
}

/** The commits that reached main after the publish, and how that was told. */
async function countFromPublish(
  cli: Cli,
  repo: string,
  head: string,
  publishedAt: string,
): Promise<{ later: Later; countedBy: "record" | "dates" }> {
  const base = await headAt(cli, repo, publishedAt);
  if (base) {
    try {
      const later = await commitsAfter(cli, repo, base, head);
      return { later, countedBy: "record" };
    } catch (error) {
      // The record can name a commit GitHub no longer has, after a force-push.
      if (!refused(error)) throw error;
    }
  }
  const later = await commitsDatedAfter(cli, repo, head, publishedAt);
  return { later, countedBy: "dates" };
}

/**
 * Read what is on main and not released, for a repository `owner/name`
 * already checked to be one.
 */
export async function readRelease(
  owner: string,
  name: string,
  cli: Cli,
  web: Web,
): Promise<DeadEnd | Release> {
  const repo = `${owner}/${name}`;
  const end = (
    status: DeadEnd["status"],
    message: string,
    extra: Partial<DeadEnd> = {},
  ): DeadEnd => ({ status, message, extension: null, ci: null, ...extra });

  // gh exits 1 for an unknown repo, with NOT_FOUND and a null repository on stdout.
  const first = await graphql(cli, FIRST, owner, name, true);
  const r = first.data?.repository as
    | {
      main: {
        target: {
          oid: string;
          statusCheckRollup: { state: string } | null;
          manifestHistory: {
            nodes: Array<{ oid: string }>;
            pageInfo?: { hasNextPage: boolean };
          };
        };
      } | null;
      manifest: { text: string } | null;
    }
    | null
    | undefined;
  if (!r) {
    return end(
      "not-found",
      `GitHub has no repository ${repo} that gh can see.`,
    );
  }
  if (!r.main) return end("no-main", "The repository has no main branch.");
  const head = r.main.target;
  const ci = { result: ciResult(head.statusCheckRollup?.state), sha: head.oid };
  const noManifest = () =>
    end(
      "no-manifest",
      "Not supported: there is no manifest.yaml at the root of main.",
      { ci, missing: true },
    );
  if (!r.manifest) return noManifest();
  const { name: extension, version: written } = manifestFields(
    r.manifest.text,
  );
  const mainVersion = written && (oneLine(written) || null);
  if (!extension || !EXTENSION.test(extension)) {
    return end(
      "no-manifest",
      "Not supported: manifest.yaml on main names no extension.",
      { ci },
    );
  }

  // The file list, the registry and each manifest change's version and PRs
  // don't depend on each other: read them at once, to answer in time. The
  // later commits need only the registry's answer.
  const shas = head.manifestHistory.nodes.map((n) => n.oid).filter((s) =>
    SHA.test(s)
  );
  const [tree, { published, counted }, manifestCommits] = await Promise.all([
    ghJson(cli, [
      "api",
      `repos/${repo}/git/trees/${head.oid}?recursive=1`,
    ]) as Promise<
      { tree: Array<{ path: string; type: string }>; truncated?: boolean }
    >,
    lookUp(cli, web, extension).then(async (published) => ({
      published,
      counted: published.version && published.publishedAt
        ? await countFromPublish(cli, repo, head.oid, published.publishedAt)
        : null,
    })),
    manifestDetails(cli, owner, name, shas),
  ]);
  if (tree.truncated) {
    return end(
      "too-large",
      "Not checked: GitHub listed only part of main's files, so it can't tell how many manifest.yaml files there are.",
      { ci },
    );
  }
  const manifests = tree.tree
    .filter((f) => f.type === "blob" && /(^|\/)manifest\.yaml$/.test(f.path))
    .map((f) => f.path);
  if (!manifests.includes("manifest.yaml")) return noManifest();
  if (manifests.length > 1) {
    return end(
      "several-manifests",
      `Not supported: main has ${manifests.length} manifest.yaml files (${
        manifests.map(oneLine).join(", ")
      }).`,
      { ci },
    );
  }
  const { version } = published;
  if (!version) {
    return end(
      "never-published",
      `${extension} has never been published to the registry.`,
      { extension, ci },
    );
  }

  const anchor = findReleasedCommit(
    shas.map((sha) => ({
      sha,
      version: manifestCommits.get(sha)?.version ?? null,
      parents: manifestCommits.get(sha)?.parents ?? [],
    })),
    version,
  );
  // Where the release landed on main: the merge commit of the anchor's PR, if it has one.
  const anchorNode = (anchor && manifestCommits.get(anchor)?.commit) || {};
  const releasePr = (anchorNode.associatedPullRequests?.nodes ?? [])
    .filter((p) => p.merged && p.baseRefName === "main" && p.mergeCommit?.oid)
    .sort((a, b) => (a.mergedAt ?? "").localeCompare(b.mergedAt ?? ""))[0] ??
    null;

  let countedBy: Release["countedBy"] = counted?.countedBy ?? null;
  let later: Later = counted?.later ?? { list: [], total: 0 };
  if (!counted && anchor) {
    const base = releasePr?.mergeCommit?.oid ?? anchor;
    later = await commitsAfter(cli, repo, base, head.oid);
    countedBy = "version-commit";
  }

  const details = await commitDetails(
    cli,
    owner,
    name,
    later.list.map((c) => c.sha),
  );
  return {
    extension,
    mainVersion,
    version,
    order: compareVersions(mainVersion, version),
    published,
    releasedCommit: anchor
      ? {
        sha: anchor,
        shortSha: anchor.slice(0, 7),
        date: (anchorNode.committedDate ?? "").slice(0, 10),
        subject: oneLine(anchorNode.messageHeadline ?? ""),
      }
      : null,
    releasePr: releasePr?.number ?? null,
    moreHistory: head.manifestHistory.pageInfo?.hasNextPage === true,
    countedBy,
    since: laterItems(
      later.list.map((c) => ({
        ...c,
        prs: details.get(c.sha)?.associatedPullRequests?.nodes ?? [],
      })),
      // Only a count from the version's own commit starts with its PR: one
      // merged after the publish is not released.
      new Set(
        countedBy === "version-commit" && releasePr ? [releasePr.number] : [],
      ),
    ),
    unread: later.total - later.list.length,
    maybeMore: later.maybeMore === true,
    ci,
  };
}

/** Whether `since` was cut: there are, or may be, more commits than were read. */
export const isCut = (r: Release): boolean => r.unread > 0 || r.maybeMore;

/** Whether everything on main is released: `unknown` when it can't be told. */
export function releasedOf(r: Release): "yes" | "no" | "unknown" {
  if (r.order === "newer") return "no";
  if (r.countedBy === null) return "unknown";
  if (r.since.length === 0 && r.unread === 0) {
    return r.order === "unknown" ? "unknown" : "yes";
  }
  return r.countedBy === "version-commit" ? "unknown" : "no";
}

/** A time as the answers show it: 2026-12-01 12:05 UTC. */
export const utc = (iso: string): string =>
  `${new Date(iso).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** What the answer has to say about how it counted, or null for nothing. */
export function countNote(r: Release): string | null {
  const why = r.published.publishTimeUnread
    ? "The registry's publish time for it could not be read"
    : "The registry gives no publish time for it";
  switch (r.countedBy) {
    case "record":
      return null;
    case "dates":
      return "GitHub's record of pushes to main could not be read back to the publish, so this went by commit dates and may miss a commit made before the publish but pushed after it.";
    case "version-commit":
      return `${why}, so this counts from the commit that set the version${
        r.since.length > 0 || r.unread > 0
          ? ": some of these may already be released."
          : "."
      }`;
    case null:
      return `${why}, and ${anchorNote(r)}, so it can't be told ${
        r.order === "newer"
          ? "which older work is released"
          : "what is released"
      }.`;
  }
}

/** What set the published version on main. */
export function anchorNote(r: Release): string {
  const c = r.releasedCommit;
  if (c) return `${c.shortSha} set it on main (${c.date}, ${c.subject})`;
  return r.moreHistory
    ? `none of the newest ${MANIFEST_HISTORY} manifest.yaml changes on main set it`
    : "no commit on main set that version";
}
