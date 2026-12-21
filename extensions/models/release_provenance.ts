/**
 * @puddleworks/release-provenance — Detect merged but unreleased changes
 *
 * For a GitHub repository whose root manifest.yaml names a swamp extension, find the extension's latest published version and the newest commit on main that set it, and list what is on main after that commit and not yet released.
 *
 * Output: One report for the repository: the extension name, its latest published version and the commit on main that set it (short SHA, date and subject); each merged PR on main after that commit, by number and title; each commit after it that belongs to no PR, by short SHA and subject; and main's latest CI result (passed or failed). When nothing is on main after the released commit it says "Everything on main is released." An extension never published, a repo with no manifest.yaml at the root, or one with several manifests, is reported as such instead.
 *
 * Out of scope:
 * - Publishing, tagging or bumping versions
 * - Repositories with several manifests or no manifest.yaml at the root (reported as not supported)
 * - Comparing packed archive contents (a separate request)
 *
 * First drafted by puddleworks-factory from the app spec `release-provenance`.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { type Cli, makeRealCli } from "./_lib/cli.ts";
import {
  type AssociatedPr,
  ciLine,
  ciResult,
  findReleasedCommit,
  laterItems,
  manifestFields,
} from "./_lib/provenance.ts";

/** Settings fixed once per model instance by the builder, not the person running it. */
export const GlobalArgsSchema = z.object({});
/** The settings, as the run method receives them. */
export type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** Arguments for `run` — one per specification input. */
export const RunArgsSchema = z.object({
  repo: z.string().min(1).describe(
    "The GitHub repository, as owner/name (for example puddle-works/puddleworks-factory).",
  ),
});
/** The inputs of one run. */
export type RunArgs = z.infer<typeof RunArgsSchema>;

/** A commit as the answer names it. */
export const CommitSchema = z.object({
  sha: z.string(),
  shortSha: z.string(),
  date: z.string().describe("The commit date, YYYY-MM-DD."),
  subject: z.string(),
});

/** One line of the answer after the released commit: a merged PR, or a commit in none. */
export const SinceSchema = z.object({
  kind: z.enum(["pr", "commit"]),
  line: z.string(),
  number: z.number().int().optional(),
  title: z.string().optional(),
  sha: z.string().optional(),
  subject: z.string().optional(),
});

/** The report for one repository: the one item of a result. */
export const ReportSchema = z.object({
  repo: z.string(),
  status: z.enum([
    "unreleased",
    "released",
    "never-published",
    "no-manifest",
    "several-manifests",
    "not-found",
    "no-main",
    "version-not-on-main",
    "too-large",
  ]),
  extension: z.string().nullable(),
  version: z.string().nullable().describe("The latest published version."),
  releasedCommit: CommitSchema.nullable().describe(
    "The newest commit on main that set manifest.yaml to the published version.",
  ),
  releasePr: z.number().int().nullable().describe(
    "The merged PR into main the released commit belongs to, if any; the comparison starts at its merge commit.",
  ),
  since: z.array(SinceSchema).describe(
    "Newest first: each merged PR on main after the release, and each commit in no PR.",
  ),
  ci: z.object({
    result: z.enum(["passed", "failed", "running", "none"]),
    sha: z.string(),
  }).nullable().describe("Main's latest CI result, on main's head commit."),
  text: z.string().describe("The answer as text, every line of it."),
});
/** The report for one repository. */
export type Report = z.infer<typeof ReportSchema>;

/**
 * One run's result. One report for the repository: the extension name, its latest published version and the commit on main that set it (short SHA, date and subject); each merged PR on main after that commit, by number and title; each commit after it that belongs to no PR, by short SHA and subject; and main's latest CI result (passed or failed). When nothing is on main after the released commit it says "Everything on main is released." An extension never published, a repo with no manifest.yaml at the root, or one with several manifests, is reported as such instead.
 */
export const ResultSchema = z.object({
  args: RunArgsSchema,
  items: z.array(ReportSchema).describe("The report, as one item."),
  ranAt: z.iso.datetime(),
});
/** One run's result, as written to the result resource. */
export type Result = z.infer<typeof ResultSchema>;

/** The answer when nothing on main is after the release (the recipe's `empty` too). */
export const ALL_RELEASED = "Everything on main is released.";

const REPO = /^([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})$/;

/** An extension's name, as the registry has it: @collective/name, or with more parts (@collective/group/name). */
const EXTENSION =
  /^@[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)+$/;

/** The most commits after the release that are read (10 pages of compare). */
export const MAX_COMMITS = 1000;

/** The manifest.yaml changes on main that are read to find the released commit. */
export const MANIFEST_HISTORY = 100;

/**
 * Run gh and parse its JSON output; a failure throws with what gh said. With
 * `allowNotFound`, a GraphQL answer whose only errors are NOT_FOUND is
 * returned as it is (gh exits 1 for an unknown repository).
 */
async function ghJson(
  cli: Cli,
  args: string[],
  allowNotFound = false,
): Promise<unknown> {
  const r = await cli("gh", args);
  if (r.code === 0) return JSON.parse(r.stdout);
  let body: { errors?: Array<{ type?: string; message?: string }> } = {};
  try {
    body = JSON.parse(r.stdout);
  } catch {
    // Not JSON: say what gh said.
  }
  const errors = Array.isArray(body.errors) ? body.errors : [];
  if (
    allowNotFound && !r.timedOut && errors.length > 0 &&
    errors.every((e) => e?.type === "NOT_FOUND")
  ) return body;
  const said = errors.map((e) => e?.message ?? e?.type).filter(Boolean)
    .join("; ");
  throw new Error(
    `gh ${args.slice(0, 2).join(" ")} failed${
      r.timedOut ? " (timed out)" : ""
    }: ${said || (r.stderr || r.stdout).trim()}`,
  );
}

/** Run a GraphQL query (never a mutation) with owner and name as its variables. */
function graphql(
  cli: Cli,
  query: string,
  owner: string,
  name: string,
  allowNotFound = false,
): Promise<{ data?: { repository?: Record<string, unknown> | null } }> {
  // -f, not -F: owner and name stay strings whatever they look like.
  return ghJson(cli, [
    "api",
    "graphql",
    "-f",
    `query=${query}`,
    "-f",
    `owner=${owner}`,
    "-f",
    `name=${name}`,
  ], allowNotFound) as Promise<
    { data?: { repository?: Record<string, unknown> | null } }
  >;
}

/** A query over one repository whose body is `fields`. */
const repoQuery = (fields: string[]) =>
  `query($owner: String!, $name: String!) {\n  repository(owner: $owner, name: $name) {\n${
    fields.map((f) => `    ${f}`).join("\n")
  }\n  }\n}`;

const FIRST = repoQuery([
  `main: ref(qualifiedName: "refs/heads/main") { target { ... on Commit { oid statusCheckRollup { state } manifestHistory: history(first: ${MANIFEST_HISTORY}, path: "manifest.yaml") { nodes { oid } pageInfo { hasNextPage } } } } }`,
  `manifest: object(expression: "main:manifest.yaml") { ... on Blob { text } }`,
]);

/** The PRs a commit is associated with, with what the release needs of them. */
const PRS =
  "associatedPullRequests(first: 10) { nodes { number title merged baseRefName mergedAt mergeCommit { oid } } }";

/** The latest published version of `name`, or null when the registry has none. */
async function publishedVersion(
  cli: Cli,
  name: string,
): Promise<string | null> {
  const r = await cli("swamp", ["extension", "info", name, "--json"]);
  // swamp prints the answer on stdout, and an error as JSON on stderr.
  const parse = (
    text: string,
  ): { latestVersion?: string | null; error?: string } => {
    try {
      return JSON.parse(text);
    } catch {
      return {};
    }
  };
  const body = r.code === 0
    ? parse(r.stdout)
    : { ...parse(r.stdout), ...parse(r.stderr) };
  if (r.code === 0 && body.latestVersion !== undefined) {
    return body.latestVersion || null;
  }
  if (
    typeof body.error === "string" &&
    /not found in the registry/i.test(body.error)
  ) return null;
  throw new Error(
    `swamp extension info ${name} failed${r.timedOut ? " (timed out)" : ""}: ${
      (body.error ?? (r.stderr || r.stdout)).trim()
    }`,
  );
}

/** A report that only says what was found, with no comparison. */
function note(
  repo: string,
  status: Report["status"],
  message: string,
  extra: Partial<Report> = {},
): Report {
  return {
    repo,
    status,
    extension: null,
    version: null,
    releasedCommit: null,
    releasePr: null,
    since: [],
    ci: null,
    ...extra,
    text: `${repo}\n${message}`,
  };
}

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

/**
 * The report for one repository, reading GitHub with `cli`'s gh and the
 * registry with its swamp. It only reads: REST GETs (`gh api PATH`, paging in
 * the URL), GraphQL queries, and `swamp extension info`.
 */
export async function runWith(args: RunArgs, cli: Cli): Promise<Report> {
  const m = args.repo.match(REPO);
  if (!m || m[2] === "." || m[2] === "..") {
    throw new Error(
      `repo must be owner/name, like puddle-works/puddleworks-factory, not "${args.repo}"`,
    );
  }
  const [, owner, name] = m;
  const repo = `${owner}/${name}`;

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
    return note(
      repo,
      "not-found",
      `GitHub has no repository ${repo} that gh can see.`,
    );
  }
  if (!r.main) {
    return note(repo, "no-main", "The repository has no main branch.");
  }
  const head = r.main.target;
  const ci = { result: ciResult(head.statusCheckRollup?.state), sha: head.oid };

  if (!r.manifest) {
    return note(
      repo,
      "no-manifest",
      "Not supported: there is no manifest.yaml at the root of main.",
      { ci },
    );
  }
  const extension = manifestFields(r.manifest.text).name;
  if (!extension || !EXTENSION.test(extension)) {
    return note(
      repo,
      "no-manifest",
      "Not supported: manifest.yaml on main names no extension.",
      { ci },
    );
  }

  // The file list, the registry and each manifest change's version and PRs
  // don't depend on each other: read them at once, to answer in time.
  const shas = head.manifestHistory.nodes.map((n) => n.oid).filter((s) =>
    /^[0-9a-f]{40}$/.test(s)
  );
  const [tree, version, manifestCommits] = await Promise.all([
    ghJson(cli, [
      "api",
      `repos/${owner}/${name}/git/trees/${head.oid}?recursive=1`,
    ]) as Promise<
      { tree: Array<{ path: string; type: string }>; truncated?: boolean }
    >,
    publishedVersion(cli, extension),
    manifestDetails(cli, owner, name, shas),
  ]);
  if (tree.truncated) {
    return note(
      repo,
      "too-large",
      "Not checked: GitHub listed only part of main's files, so it can't tell how many manifest.yaml files there are.",
      { ci },
    );
  }
  const manifests = tree.tree
    .filter((f) => f.type === "blob" && /(^|\/)manifest\.yaml$/.test(f.path))
    .map((f) => f.path);
  if (!manifests.includes("manifest.yaml")) {
    return note(
      repo,
      "no-manifest",
      "Not supported: there is no manifest.yaml at the root of main.",
      { ci },
    );
  }
  if (manifests.length > 1) {
    return note(
      repo,
      "several-manifests",
      `Not supported: main has ${manifests.length} manifest.yaml files (${
        manifests.join(", ")
      }).`,
      { ci },
    );
  }
  if (!version) {
    return note(
      repo,
      "never-published",
      `${extension} has never been published to the registry.`,
      {
        extension,
        ci,
      },
    );
  }

  const history = shas.map((sha) => ({
    sha,
    version: manifestCommits.get(sha)?.version ?? null,
    parents: manifestCommits.get(sha)?.parents ?? [],
  }));
  const anchor = findReleasedCommit(history, version);
  const moreHistory = head.manifestHistory.pageInfo?.hasNextPage === true;
  if (!anchor && moreHistory) {
    return note(
      repo,
      "too-large",
      `Not checked: ${extension} ${version} is published, but none of the newest ${MANIFEST_HISTORY} manifest.yaml changes on main set it.`,
      { extension, version, ci },
    );
  }
  if (!anchor) {
    return note(
      repo,
      "version-not-on-main",
      `${extension} ${version} is published, but no commit on main set manifest.yaml to that version.`,
      { extension, version, ci },
    );
  }

  // Where the release landed on main: the merge commit of the anchor's PR, if it has one.
  const anchorNode = manifestCommits.get(anchor)?.commit ?? {};
  const releasePrs = (anchorNode.associatedPullRequests?.nodes ?? [])
    .filter((p) => p.merged && p.baseRefName === "main" && p.mergeCommit?.oid)
    .sort((a, b) => (a.mergedAt ?? "").localeCompare(b.mergedAt ?? ""));
  const releasePr = releasePrs[0] ?? null;
  const base = releasePr?.mergeCommit?.oid ?? anchor;

  const later: Array<{ sha: string; subject: string }> = [];
  let total = 0;
  for (let page = 1; later.length < MAX_COMMITS; page++) {
    const cmp = await ghJson(cli, [
      "api",
      `repos/${owner}/${name}/compare/${base}...${head.oid}?per_page=100&page=${page}`,
    ]) as {
      total_commits: number;
      commits: Array<{ sha: string; commit: { message: string } }>;
    };
    total = cmp.total_commits;
    later.push(
      ...cmp.commits.map((c) => ({
        sha: c.sha,
        subject: c.commit.message.split("\n")[0],
      })),
    );
    if (cmp.commits.length < 100 || later.length >= total) break;
  }
  later.reverse();

  const details = await commitDetails(
    cli,
    owner,
    name,
    later.map((c) => c.sha),
  );
  const since = laterItems(
    later.map((c) => ({
      ...c,
      prs: details.get(c.sha)?.associatedPullRequests?.nodes ?? [],
    })),
    new Set(releasePr ? [releasePr.number] : []),
  );
  const releasedCommit = {
    sha: anchor,
    shortSha: anchor.slice(0, 7),
    date: (anchorNode.committedDate ?? "").slice(0, 10),
    subject: anchorNode.messageHeadline ?? "",
  };
  const found = {
    repo,
    extension,
    version,
    releasedCommit,
    releasePr: releasePr?.number ?? null,
    ci,
  };
  if (later.length === 0) {
    return { ...found, status: "released", since: [], text: ALL_RELEASED };
  }
  const unread = total > later.length
    ? [`… and ${total - later.length} more commits not read`]
    : [];
  const text = [
    `${extension} ${version} is published; ${releasedCommit.shortSha} set it on main (${releasedCommit.date}, ${releasedCommit.subject}). On main since:`,
    ...since.map((i) => i.line),
    ...unread,
  ].join("\n") + ciLine(ci.result, ci.sha);
  return { ...found, status: "unreleased", since, text };
}

/**
 * For a GitHub repository whose root manifest.yaml names a swamp extension, find the extension's latest published version and the newest commit on main that set it, and list what is on main after that commit and not yet released.
 *
 * The result has one item, the report: its `text` is the answer.
 */
export async function run(
  args: RunArgs,
  _settings: GlobalArgs,
): Promise<Report[]> {
  return [await runWith(args, makeRealCli())];
}

/** What the run method calls. Tests swap `run` here to check the wiring without the real behaviour. */
export const behaviour = { run };

interface MethodContext {
  globalArgs: GlobalArgs;
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
}

/** The `@puddleworks/release-provenance` model: one `run` method that writes one result. */
export const model = {
  type: "@puddleworks/release-provenance",
  version: "2026.12.21.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    result: {
      description:
        'One report for the repository: the extension name, its latest published version and the commit on main that set it (short SHA, date and subject); each merged PR on main after that commit, by number and title; each commit after it that belongs to no PR, by short SHA and subject; and main\'s latest CI result (passed or failed). When nothing is on main after the released commit it says "Everything on main is released." An extension never published, a repo with no manifest.yaml at the root, or one with several manifests, is reported as such instead.',
      schema: ResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
  },
  methods: {
    run: {
      description:
        "For a GitHub repository whose root manifest.yaml names a swamp extension, find the extension's latest published version and the newest commit on main that set it, and list what is on main after that commit and not yet released.",
      arguments: RunArgsSchema,
      execute: async (args: RunArgs, context: MethodContext) => {
        const items = await behaviour.run(args, context.globalArgs);
        const result: Result = { args, items, ranAt: new Date().toISOString() };
        const handle = await context.writeResource("result", "result", result);
        return { dataHandles: [handle] };
      },
    },
  },
};
