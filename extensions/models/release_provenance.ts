/**
 * @puddleworks/release-provenance — Detect merged but unreleased changes
 *
 * For a GitHub repository whose root manifest.yaml names a swamp extension,
 * list what reached main after the extension's latest version was published to
 * the registry, and name the commit on main that set that version.
 *
 * Output: One report for the repository: the extension name, its latest
 * published version, when it was published and the commit on main that set it
 * (short SHA, date and subject), or that none did; a version on main newer
 * than the registry's; each merged PR that reached main after the publish, by
 * number and title; each other commit that did, by short SHA and subject; and
 * main's latest CI result. It says so when it had to count by commit dates,
 * or, without a publish time, from the commit that set the version. When
 * nothing on main is unreleased it says "Everything on main is released." An
 * extension never published, a repo with no manifest.yaml at the root, or one
 * with several manifests, is reported as such instead.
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
import { type Cli, makeRealCli, until, within } from "./_lib/cli.ts";
import { ciLine } from "./_lib/provenance.ts";
import { makeRealWeb, type Web } from "./_lib/registry.ts";
import {
  anchorNote,
  countNote,
  isCut,
  MAX_COMMITS,
  readRelease,
  type Release,
  releasedOf,
  utc,
} from "./_lib/release.ts";
import { readExtras, statusText } from "./_lib/status.ts";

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

const CountedBySchema = z.enum(["record", "dates", "version-commit"])
  .nullable().describe(
    "What the later work is counted from: the publish, by GitHub's record of pushes and merges to main or by commit dates; the commit that set the version, when the registry gives no publish time; null when neither is known.",
  );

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
    "unknown",
  ]),
  extension: z.string().nullable(),
  version: z.string().nullable().describe("The latest published version."),
  mainVersion: z.string().nullable().optional().describe(
    "The version in manifest.yaml on main.",
  ),
  publishedAt: z.string().nullable().optional().describe(
    "When the registry published the latest version.",
  ),
  countedBy: CountedBySchema.optional(),
  releasedCommit: CommitSchema.nullable().describe(
    "The newest commit on main that set manifest.yaml to the published version.",
  ),
  releasePr: z.number().int().nullable().describe(
    "The merged PR into main the released commit belongs to, if any; a comparison without a publish time starts at its merge commit.",
  ),
  since: z.array(SinceSchema).describe(
    "Newest first: each merged PR that reached main after the release, and each commit in no PR.",
  ),
  truncated: z.boolean().optional().describe(
    "True when there are, or may be, more commits than `since` was made from.",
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
 * One run's result. One report for the repository: the extension name, its
 * latest published version, when it was published and the commit on main that
 * set it (short SHA, date and subject), or that none did; a version on main
 * newer than the registry's; each merged PR that reached main after the
 * publish, by number and title; each other commit that did, by short SHA and
 * subject; and main's latest CI result. It says so when it had to count by
 * commit dates, or, without a publish time, from the commit that set the
 * version. When nothing on main is unreleased it says "Everything on main is
 * released." An extension never published, a repo with no manifest.yaml at the
 * root, or one with several manifests, is reported as such instead.
 */
export const ResultSchema = z.object({
  args: RunArgsSchema,
  items: z.array(ReportSchema).describe("The report, as one item."),
  ranAt: z.iso.datetime(),
});
/** One run's result, as written to the result resource. */
export type Result = z.infer<typeof ResultSchema>;

const JobSchema = z.object({
  workflow: z.string(),
  name: z.string(),
  result: z.string(),
});

const ListingSchema = z.object({
  count: z.number().int(),
  items: z.array(z.object({ number: z.number().int(), title: z.string() })),
});

/** The release status of one repository: the one item of a status. */
export const StatusReportSchema = z.object({
  repo: z.string(),
  status: z.enum([
    "compared",
    "never-published",
    "no-manifest",
    "several-manifests",
    "not-found",
    "no-main",
    "too-large",
  ]),
  released: z.enum(["yes", "no", "unknown"]).nullable().describe(
    "Whether everything on main is released.",
  ),
  extension: z.string().nullable(),
  mainVersion: z.string().nullable().describe(
    "The version in manifest.yaml on main.",
  ),
  version: z.string().nullable().describe("The registry's latest version."),
  visibility: z.enum(["public", "private", "unknown"]).nullable(),
  publishedAt: z.string().nullable(),
  countedBy: CountedBySchema,
  since: z.array(SinceSchema),
  truncated: z.boolean().describe(
    "True when there are, or may be, more commits than `since` was made from.",
  ),
  ci: z.object({
    sha: z.string(),
    runs: z.array(z.object({ workflow: z.string(), result: z.string() })),
    jobs: z.number().int().describe("How many jobs were read."),
    allJobs: z.number().int(),
    failedJobs: z.array(JobSchema),
    publishJobs: z.array(JobSchema),
  }).nullable().describe(
    "Main's latest CI from a push; null when there is none or it was not read, which the text says.",
  ),
  pullRequests: ListingSchema.nullable(),
  issues: ListingSchema.nullable(),
  branches: z.object({
    items: z.array(
      z.object({ name: z.string(), commits: z.number().int() }),
    ),
    read: z.number().int(),
    total: z.number().int(),
    uncompared: z.number().int(),
  }).nullable().describe("Branches with commits not on main."),
  text: z.string().describe("The answer as text, every line of it."),
});
/** The release status of one repository. */
export type StatusReport = z.infer<typeof StatusReportSchema>;

/** One status run's result; no items when main has no manifest.yaml at its root. */
export const StatusSchema = z.object({
  args: RunArgsSchema,
  items: z.array(StatusReportSchema),
  ranAt: z.iso.datetime(),
});

/** The answer when nothing on main is after the release (the recipe's `empty` too). */
export const ALL_RELEASED = "Everything on main is released.";

const REPO = /^([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})$/;

/** `owner/name` split, or an error that says how to write one. */
function ownerAndName(repo: string): [string, string] {
  const m = repo.match(REPO);
  if (!m || m[2] === "." || m[2] === "..") {
    throw new Error(
      `repo must be owner/name, like puddle-works/puddleworks-factory, not "${repo}"`,
    );
  }
  return [m[1], m[2]];
}

/** What the report says of a version on main that isn't the registry's. */
function orderLine(r: Release): string | null {
  switch (r.order) {
    case "same":
      return null;
    case "newer":
      return `Main's version, ${r.mainVersion}, is newer than the registry's: it is not released.`;
    case "older":
      return `Main's version, ${r.mainVersion}, is older than the registry's, ${r.version}.`;
    case "unknown":
      return `Main's version (${
        r.mainVersion ?? "none"
      }) can't be compared with the registry's, ${r.version}.`;
  }
}

/** The report's text for a published extension. */
function reportText(r: Release): string {
  const order = orderLine(r);
  const note = countNote(r);
  const notes = note ? [note] : [];
  if (releasedOf(r) === "yes") {
    return [ALL_RELEASED, ...(order ? [order] : []), ...notes].join("\n");
  }
  const at = r.published.publishedAt;
  const header = `${r.extension} ${r.version} ${
    at ? `was published on ${utc(at)}` : "is published"
  }; ${anchorNote(r)}.`;
  const from = r.countedBy === "version-commit" ? "that commit" : "the publish";
  const lines = r.since.map((i) => i.line);
  if (r.unread > 0) lines.push(`… and ${r.unread} more commits not read`);
  if (r.maybeMore) {
    lines.push(
      `… and maybe more: only the newest ${MAX_COMMITS} commits were read`,
    );
  }
  const since = r.countedBy === null
    ? null
    : lines.length > 0
    ? `On main since ${from}:`
    : `Nothing reached main after ${from}.`;
  // On one line, as long as nothing has to be said in between.
  const top = order
    ? [header, order, ...(since ? [since] : [])]
    : [since ? `${header} ${since}` : header];
  return [...top, ...lines, ...notes].join("\n") +
    ciLine(r.ci.result, r.ci.sha);
}

/**
 * The report for one repository, reading GitHub with `cli`'s gh and the
 * registry with `web` and `cli`'s swamp. It only reads: REST GETs (`gh api
 * PATH`, paging in the URL), GraphQL queries, the registry's public pages, and
 * `swamp extension info`.
 */
export async function runWith(
  args: RunArgs,
  cli: Cli,
  web: Web,
): Promise<Report> {
  const [owner, name] = ownerAndName(args.repo);
  const repo = `${owner}/${name}`;
  const r = await readRelease(owner, name, cli, web);
  if ("message" in r) {
    return {
      repo,
      status: r.status,
      extension: r.extension,
      version: null,
      releasedCommit: null,
      releasePr: null,
      since: [],
      truncated: false,
      ci: r.ci,
      text: `${repo}\n${r.message}`,
    };
  }
  const released = releasedOf(r);
  return {
    repo,
    status: released === "yes"
      ? "released"
      : released === "unknown" && r.countedBy === null
      ? (r.moreHistory ? "too-large" : "version-not-on-main")
      : released === "unknown" && r.since.length === 0
      ? "unknown"
      : "unreleased",
    extension: r.extension,
    version: r.version,
    mainVersion: r.mainVersion,
    publishedAt: r.published.publishedAt,
    countedBy: r.countedBy,
    releasedCommit: r.releasedCommit,
    releasePr: r.releasePr,
    since: r.since,
    truncated: isCut(r),
    ci: r.ci,
    text: reportText(r),
  };
}

/** How long `status` may take, in ms: in all, and for the reads it can answer without. */
export const STATUS_LIMITS = { total: 9_000, optional: 7_000 };

/**
 * The release status of one repository, as one item; none when main has no
 * manifest.yaml at its root. It only reads, as {@link runWith} does. CI, the
 * open pull requests and issues, and the branches are read beside the release,
 * and one that is late or refused is said to be, not guessed.
 */
export async function statusWith(
  args: RunArgs,
  cli: Cli,
  web: Web,
  limits: { total: number; optional: number } = STATUS_LIMITS,
): Promise<StatusReport[]> {
  const [owner, name] = ownerAndName(args.repo);
  const repo = `${owner}/${name}`;
  const start = Date.now();
  const extrasRead = readExtras(
    until(cli, start + limits.optional),
    owner,
    name,
  );
  const r = await readRelease(
    owner,
    name,
    until(cli, start + limits.total),
    (url) =>
      within(
        web(url),
        start + limits.total - Date.now(),
        () => ({ status: 0, body: "" }),
      ),
  );
  if ("message" in r) {
    if (r.missing) return [];
    return [{
      repo,
      status: r.status,
      released: null,
      extension: r.extension,
      mainVersion: null,
      version: null,
      visibility: null,
      publishedAt: null,
      countedBy: null,
      since: [],
      truncated: false,
      ci: null,
      pullRequests: null,
      issues: null,
      branches: null,
      text: `${repo}\n${r.message}`,
    }];
  }
  const extras = await extrasRead;
  const open = "value" in extras.open ? extras.open.value : null;
  return [{
    repo,
    status: "compared",
    released: releasedOf(r),
    extension: r.extension,
    mainVersion: r.mainVersion,
    version: r.version,
    visibility: r.published.visibility,
    publishedAt: r.published.publishedAt,
    countedBy: r.countedBy,
    since: r.since,
    truncated: isCut(r),
    ci: "value" in extras.ci ? extras.ci.value : null,
    pullRequests: open?.pullRequests ?? null,
    issues: open?.issues ?? null,
    branches: "value" in extras.branches ? extras.branches.value : null,
    text: statusText(repo, r, extras),
  }];
}

/**
 * For a GitHub repository whose root manifest.yaml names a swamp extension,
 * list what reached main after the extension's latest version was published to
 * the registry, and name the commit on main that set that version.
 *
 * The result has one item, the report: its `text` is the answer.
 */
export async function run(
  args: RunArgs,
  _settings: GlobalArgs,
): Promise<Report[]> {
  return [await runWith(args, makeRealCli(), makeRealWeb())];
}

/** The release status of one repository, read with the real gh, swamp and registry. */
export function status(args: RunArgs): Promise<StatusReport[]> {
  return statusWith(args, makeRealCli(), makeRealWeb());
}

/** What the methods call. Tests swap these here to check the wiring without the real behaviour. */
export const behaviour = { run, status };

interface MethodContext {
  globalArgs: GlobalArgs;
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
}

/** The `@puddleworks/release-provenance` model: `run` writes what is unreleased, `status` the release status. */
export const model = {
  type: "@puddleworks/release-provenance",
  version: "2026.12.22.1",
  upgrades: [{
    toVersion: "2026.12.22.1",
    description:
      "Adds status. run counts from the registry's publish time; its new fields are optional. The settings are unchanged. No data migration required.",
    upgradeAttributes: (old: Record<string, unknown>) => old,
  }],
  globalArguments: GlobalArgsSchema,
  resources: {
    result: {
      description:
        "One report for the repository: the published version, when it was published and the commit on main that set it, each merged PR and other commit that reached main since, and main's latest CI result; or that everything on main is released.",
      schema: ResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
    status: {
      description:
        "The release status of the repository: main's and the registry's versions, visibility, whether merged work is unreleased, main's latest CI run and publish job, open pull requests and issues, and branches with commits not on main. No items when main has no manifest.yaml at its root.",
      schema: StatusSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
  },
  methods: {
    run: {
      description:
        "For a GitHub repository whose root manifest.yaml names a swamp extension, list what reached main after the extension's latest version was published to the registry, and name the commit on main that set that version.",
      arguments: RunArgsSchema,
      execute: async (args: RunArgs, context: MethodContext) => {
        const items = await behaviour.run(args, context.globalArgs);
        const result: Result = { args, items, ranAt: new Date().toISOString() };
        const handle = await context.writeResource("result", "result", result);
        return { dataHandles: [handle] };
      },
    },
    status: {
      description:
        "For one extension repository on GitHub, report the version on main and in the registry, visibility, whether merged work is unreleased, main's latest CI run and publish job, open pull requests and issues, and branches with commits not on main. It only reads.",
      arguments: RunArgsSchema,
      execute: async (args: RunArgs, context: MethodContext) => {
        const items = await behaviour.status(args);
        const handle = await context.writeResource("status", "status", {
          args,
          items,
          ranAt: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },
  },
};
