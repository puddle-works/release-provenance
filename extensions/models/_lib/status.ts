/**
 * The rest of a repository's release status: main's latest CI run and its
 * publish job, the open pull requests and issues, and the branches with
 * commits main doesn't have. Each is read on its own, so a slow one costs only
 * its own line of the answer.
 *
 * @module
 */
import type { Cli } from "./cli.ts";
import { ghJson, graphql, repoQuery } from "./github.ts";
import { oneLine } from "./provenance.ts";
import { countNote, type Release, releasedOf, utc } from "./release.ts";

/** The most pull requests, issues and branches the answer writes out. */
export const LISTED = 10;

/** The most branches read. */
export const BRANCHES = 100;

/** The most pages of a run's jobs read, 100 to a page. */
const JOB_PAGES = 5;

/** What a read gave, or why it gave nothing. */
export type Read<T> = { value: T } | { error: string };

/** `promise` as a {@link Read}, which never fails. */
export const settle = <T>(promise: Promise<T>): Promise<Read<T>> =>
  promise.then(
    (value) => ({ value }),
    (error) => ({
      error: error instanceof Error ? error.message : String(error),
    }),
  );

/** One workflow's run on the commit. */
export interface WorkflowRun {
  /** The workflow's name. */
  workflow: string;
  /** How it ended, or how far it is, in words. */
  result: string;
}

/** A job by name, with how it ended. */
export interface JobResult extends WorkflowRun {
  /** The job's name, as GitHub shows it. */
  name: string;
}

/** Main's latest CI from a push: every workflow's newest run on one commit. */
export interface PushCi {
  /** The commit the runs are of. */
  sha: string;
  /** Each workflow's run. */
  runs: WorkflowRun[];
  /** How many jobs were read. */
  jobs: number;
  /** How many jobs they have. */
  allJobs: number;
  /** The jobs that failed. */
  failedJobs: JobResult[];
  /** The jobs whose name has the word publish. */
  publishJobs: JobResult[];
}

/** A count, with the newest few. */
export interface Listing {
  /** How many are open. */
  count: number;
  /** The newest of them. */
  items: Array<{ number: number; title: string }>;
}

/** Branches with commits main doesn't have. */
export interface Branches {
  /** Those branches, and how many such commits each has. */
  items: Array<{ name: string; commits: number }>;
  /** How many branches were read, main included. */
  read: number;
  /** How many there are, main included. */
  total: number;
  /** How many of those read GitHub did not compare with main. */
  uncompared: number;
}

const FAILED = new Set(["failure", "timed_out", "startup_failure"]);

/** The word publish, on its own or between dashes, slashes or spaces. */
const PUBLISH = /(^|[^a-z0-9])publish([^a-z0-9]|$)/i;

/** A run's or job's state in words, to follow its name. */
export function said(status: string, conclusion: string | null): string {
  if (status !== "completed") {
    return status === "in_progress" ? "is still running" : "has not started";
  }
  switch (conclusion) {
    case "success":
      return "passed";
    case "failure":
      return "failed";
    case "timed_out":
      return "timed out";
    case "startup_failure":
      return "failed to start";
    case "skipped":
    case "cancelled":
      return `was ${conclusion}`;
    case "action_required":
      return "waits for approval";
    default:
      return `ended as ${conclusion ?? "unknown"}`;
  }
}

interface Run {
  id: number;
  name: string | null;
  head_sha: string;
  created_at: string;
  status: string;
  conclusion: string | null;
  workflow_id: number;
}

interface Job {
  name: string;
  status: string;
  conclusion: string | null;
}

/** The jobs of a run's latest attempt, and how many it has. */
async function jobsOf(
  cli: Cli,
  repo: string,
  id: number,
): Promise<{ jobs: Job[]; total: number }> {
  const jobs: Job[] = [];
  let total = 0;
  for (let page = 1; page <= JOB_PAGES; page++) {
    const got = await ghJson(cli, [
      "api",
      `repos/${repo}/actions/runs/${id}/jobs?per_page=100&page=${page}`,
    ]) as { total_count: number; jobs: Job[] };
    jobs.push(...got.jobs);
    total = got.total_count;
    if (got.jobs.length === 0 || jobs.length >= got.total_count) break;
  }
  return { jobs, total };
}

/**
 * Main's latest CI from a push, or null when it has none: the newest run's
 * commit, and on it each workflow's newest run. Scheduled runs are not asked
 * for.
 */
export async function readCi(cli: Cli, repo: string): Promise<PushCi | null> {
  const got = await ghJson(cli, [
    "api",
    `repos/${repo}/actions/runs?branch=main&event=push&per_page=50`,
  ]) as { workflow_runs: Run[] };
  const all = got.workflow_runs.toSorted((a, b) =>
    Date.parse(b.created_at) - Date.parse(a.created_at)
  );
  if (all.length === 0) return null;
  const sha = all[0].head_sha;
  const seen = new Set<number>();
  const runs = all.filter((r) => {
    if (r.head_sha !== sha || seen.has(r.workflow_id)) return false;
    seen.add(r.workflow_id);
    return true;
  });
  let allJobs = 0;
  const jobs = (await Promise.all(runs.map(async (r) => {
    const workflow = oneLine(r.name ?? "a workflow");
    const read = await jobsOf(cli, repo, r.id);
    allJobs += read.total;
    return read.jobs.map((j) => ({
      workflow,
      name: oneLine(j.name),
      result: said(j.status, j.conclusion),
      failed: j.status === "completed" && FAILED.has(j.conclusion ?? ""),
    }));
  }))).flat();
  const plain = ({ failed: _failed, ...j }: typeof jobs[number]) => j;
  return {
    sha,
    runs: runs.map((r) => ({
      workflow: oneLine(r.name ?? "a workflow"),
      result: said(r.status, r.conclusion),
    })),
    jobs: jobs.length,
    allJobs,
    failedJobs: jobs.filter((j) => j.failed).map(plain),
    publishJobs: jobs.filter((j) => PUBLISH.test(j.name)).map(plain),
  };
}

/** The open pull requests and issues, newest first. */
export async function readOpen(
  cli: Cli,
  owner: string,
  name: string,
): Promise<{ pullRequests: Listing; issues: Listing }> {
  const newest =
    `states: OPEN, first: ${LISTED}, orderBy: {field: CREATED_AT, direction: DESC}`;
  const res = await graphql(
    cli,
    repoQuery([
      `pullRequests(${newest}) { totalCount nodes { number title } }`,
      `issues(${newest}) { totalCount nodes { number title } }`,
    ]),
    owner,
    name,
  );
  const r = res.data?.repository as Record<
    "pullRequests" | "issues",
    { totalCount: number; nodes: Array<{ number: number; title: string }> }
  >;
  const listing = (l: typeof r["issues"]): Listing => ({
    count: l.totalCount,
    items: l.nodes.slice(0, LISTED).map((n) => ({
      number: n.number,
      title: oneLine(n.title),
    })),
  });
  return { pullRequests: listing(r.pullRequests), issues: listing(r.issues) };
}

/**
 * The branches with commits main doesn't have. GitHub compares main with each
 * branch, so a branch's own commits are those main is behind it by.
 */
export async function readBranches(
  cli: Cli,
  owner: string,
  name: string,
): Promise<Branches> {
  const res = await graphql(
    cli,
    repoQuery([
      `refs(refPrefix: "refs/heads/", first: ${BRANCHES}) { totalCount nodes { name compare(headRef: "main") { behindBy } } }`,
    ]),
    owner,
    name,
  );
  const refs = (res.data?.repository as {
    refs: {
      totalCount: number;
      nodes: Array<{ name: string; compare: { behindBy: number } | null }>;
    };
  }).refs;
  return {
    items: refs.nodes
      .filter((n) => n.name !== "main" && (n.compare?.behindBy ?? 0) > 0)
      .map((n) => ({ name: n.name, commits: n.compare!.behindBy })),
    read: refs.nodes.length,
    total: refs.totalCount,
    uncompared: refs.nodes.filter((n) => !n.compare).length,
  };
}

/** Everything read besides the release itself. */
export interface Extras {
  /** Main's latest CI from a push. */
  ci: Read<PushCi | null>;
  /** The open pull requests and issues. */
  open: Read<{ pullRequests: Listing; issues: Listing }>;
  /** The branches with commits main doesn't have. */
  branches: Read<Branches>;
}

/** Start every extra read at once; none of them can fail the answer. */
export async function readExtras(
  cli: Cli,
  owner: string,
  name: string,
): Promise<Extras> {
  const [ci, open, branches] = await Promise.all([
    settle(readCi(cli, `${owner}/${name}`)),
    settle(readOpen(cli, owner, name)),
    settle(readBranches(cli, owner, name)),
  ]);
  return { ci, open, branches };
}

/** Why a read has no line of its own. */
const unread = (error: string) =>
  error.endsWith("not read in time")
    ? "not read in time."
    : `could not be read (${oneLine(error)}).`;

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

function versionLine(r: Release): string {
  const { visibility, publishedAt, publishTimeUnread } = r.published;
  const seen = visibility === "unknown" ? "visibility not read" : visibility;
  const when = publishedAt
    ? `published on ${utc(publishedAt)}`
    : `publish time not ${publishTimeUnread ? "read" : "given"}`;
  return `Version: ${
    r.mainVersion ?? "none"
  } on main, ${r.version} in the registry (${seen}, ${when}).`;
}

function releasedLine(r: Release): string {
  const parts: string[] = [];
  const answer = releasedOf(r);
  if (answer === "yes") parts.push("everything on main is released.");
  if (answer === "no") parts.push("no, merged work is not released.");
  if (answer === "unknown") parts.push("can't tell.");
  if (r.order === "newer") {
    parts.push("Main's version is newer than the registry's.");
  } else if (r.order === "older") {
    parts.push("Main's version is older than the registry's.");
  } else if (r.order === "unknown") {
    parts.push("Main's version can't be compared with the registry's.");
  }
  if (answer !== "yes" && r.countedBy) {
    const prs = r.since.filter((i) => i.kind === "pr").length;
    const commits = r.since.length - prs;
    const count = [
      ...(prs > 0 ? [plural(prs, "merged pull request")] : []),
      ...(commits > 0
        ? [plural(commits, prs > 0 ? "other commit" : "commit")]
        : []),
      ...(r.unread > 0 ? [`${plural(r.unread, "commit")} not read`] : []),
    ].join(" and ") || "Nothing";
    parts.push(
      `${count}${r.maybeMore ? ", and maybe more," : ""} ${
        r.countedBy === "version-commit"
          ? "reached main after the commit that set the version."
          : "reached main after the publish."
      }`,
    );
  }
  const note = countNote(r);
  if (note) parts.push(note);
  return `Released: ${parts.join(" ")}`;
}

function ciLines(ci: Extras["ci"], head: string): string[] {
  const label = "Main's latest CI run";
  if ("error" in ci) return [`${label}: ${unread(ci.error)}`];
  if (!ci.value) return ["Main has no CI run from a push."];
  const { sha, runs, jobs, allJobs, failedJobs, publishJobs } = ci.value;
  const of = sha === head
    ? sha.slice(0, 7)
    : `${sha.slice(0, 7)}, not main's newest commit ${head.slice(0, 7)}`;
  const failed = failedJobs.length > 0
    ? ` Failed jobs: ${failedJobs.map((j) => j.name).join(", ")}.`
    : "";
  const cut = allJobs > jobs
    ? ` Only the first ${jobs} of ${allJobs} jobs were read.`
    : "";
  const publish = publishJobs.map((j) =>
    `${j.name} ${j.result}${
      j.result === "passed" ? " (a pass can be a dry run)" : ""
    }`
  ).join(", ");
  return [
    `${label} (${of}): ${
      runs.map((r) => `${r.workflow} ${r.result}`).join(", ")
    }.${failed}${cut}`,
    `Publish job: ${
      publish || (jobs === 0
        ? "that run has no jobs"
        : cut
        ? "none among the jobs read"
        : "none in that run")
    }.`,
  ];
}

function listingLines(label: string, l: Listing): string[] {
  if (l.count === 0) return [`${label}: none.`];
  const left = l.count - l.items.length;
  return [
    `${label}: ${l.count}`,
    ...l.items.map((i) => `  #${i.number} ${i.title}`),
    ...(left > 0 ? [`  … and ${left} more`] : []),
  ];
}

function branchLine(branches: Extras["branches"]): string {
  const label = "Branches with commits not on main";
  if ("error" in branches) return `${label}: ${unread(branches.error)}`;
  const { items, read, total, uncompared } = branches.value;
  const odd = uncompared > 0
    ? ` GitHub did not compare ${plural(uncompared, "branch", "branches")}.`
    : "";
  const of = total > read ? ` of the first ${read} of ${total} branches` : "";
  if (items.length === 0) return `${label}: none${of}.${odd}`;
  const left = items.length - LISTED;
  return `${label}: ${items.length}${of} (${
    items.slice(0, LISTED).map((b) => b.name).join(", ")
  }${left > 0 ? ` and ${left} more` : ""}).${odd}`;
}

/** The whole answer. */
export function statusText(repo: string, r: Release, x: Extras): string {
  return [
    `${r.extension} in ${repo}`,
    versionLine(r),
    releasedLine(r),
    ...ciLines(x.ci, r.ci.sha),
    ...("error" in x.open
      ? [`Open pull requests and issues: ${unread(x.open.error)}`]
      : [
        ...listingLines("Open pull requests", x.open.value.pullRequests),
        ...listingLines("Open issues", x.open.value.issues),
      ]),
    branchLine(x.branches),
  ].join("\n");
}
