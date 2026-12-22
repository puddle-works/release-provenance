/**
 * A made-up GitHub repository and registry for the tests: a gh, a swamp and
 * the registry's public pages that answer from it and record every call.
 *
 * @module
 */
import type { Cli, CliResult } from "./cli.ts";
import type { Web } from "./registry.ts";

/** A commit in the made-up repository. */
export interface FakeCommit {
  sha: string;
  subject: string;
  date?: string;
  /** Its parents; by default, the next older entry of manifestHistory. */
  parents?: string[];
  /** Merged PRs into main it belongs to. */
  prs?: Array<{ number: number; title: string }>;
  /** Other PRs it is associated with (open, or into another branch). */
  otherPrs?: Array<
    { number: number; title: string; merged: boolean; baseRefName: string }
  >;
}

/** The made-up world gh and swamp answer from. */
export interface World {
  exists: boolean;
  hasMain: boolean;
  mainSha: string;
  ci: string | null;
  files: string[];
  /** manifest.yaml text by commit SHA (main's head included). */
  manifests: Record<string, string>;
  /** Commits that touched manifest.yaml, newest first. */
  manifestHistory: FakeCommit[];
  /** Commits main has after each base SHA, oldest first, as compare gives them. */
  after: Record<string, FakeCommit[]>;
  /** The release commit's own associations: the release PR and its merge commit. */
  anchorPrs: Record<
    string,
    Array<
      {
        number: number;
        title: string;
        mergeCommit: { oid: string };
        mergedAt: string;
      }
    >
  >;
  /** What `swamp extension info` says, by extension name. */
  registry: Record<string, string | "not-found" | "error">;
  /** The published extensions the registry shows only to people signed in. */
  privateNames: string[];
  /** When the published version was published; null when the registry doesn't say. */
  publishedAt: string | null;
  /** Other versions on the registry's versions page, listed before the published one. */
  otherVersions: Array<{ version: string; publishedAt: string }>;
  /** GitHub's record of what moved main, newest first, or "refused" when it can't be read. */
  activity:
    | Array<{ timestamp: string; activity_type: string; after: string }>
    | "refused";
  /** Main's commits by their own dates, newest first, for when the record is too short. */
  mainLog: FakeCommit[];
  /** Actions runs on main, newest first, with their jobs. */
  runs: FakeRun[];
  pulls: { count: number; titles: Array<[number, string]> };
  issues: { count: number; titles: Array<[number, string]> };
  /** Branches other than main, each with how many commits main doesn't have. */
  branches: Array<[string, number]>;
  /** How many branches GitHub says there are, main included; by default, those listed. */
  branchCount?: number;
  /** Reads that never answer, by a part of their path or query. */
  stalled: string[];
}

/** One Actions run. `conclusion` is null while it runs. */
export interface FakeRun {
  id: number;
  name: string;
  event: string;
  head_sha: string;
  created_at: string;
  status: string;
  conclusion: string | null;
  workflow_id: number;
  jobs: Array<{ name: string; status: string; conclusion: string | null }>;
}

/** A finished job. */
export const job = (name: string, conclusion: string) => ({
  name,
  status: "completed",
  conclusion,
});

/** A finished push run of ci on main's head, with these jobs. */
export const run = (
  jobs: FakeRun["jobs"],
  overrides: Partial<FakeRun> = {},
): FakeRun => ({
  id: 1,
  name: "ci",
  event: "push",
  head_sha: sha("f"),
  created_at: "2026-12-03T10:00:00Z",
  status: "completed",
  conclusion: jobs.some((j) => j.conclusion === "failure")
    ? "failure"
    : "success",
  workflow_id: 7,
  jobs,
  ...overrides,
});

/** What moved main, for the record. */
export const moved = (timestamp: string, after: string, type = "push") => ({
  timestamp,
  activity_type: type,
  after,
});

export const sha = (c: string) => c.repeat(40).slice(0, 40);

export const manifest = (version: string, name = "@acme/widgets") =>
  `manifestVersion: 1\nname: "${name}"\nversion: "${version}"\ndescription: "x"\n`;

/** A repo whose published 2026.12.01.1 was set by commit b, with PRs and a lone commit since. */
export function world(overrides: Partial<World> = {}): World {
  const a: FakeCommit = {
    sha: sha("a"),
    subject: "Start",
    date: "2026-11-20T10:00:00Z",
  };
  const b: FakeCommit = {
    sha: sha("b"),
    subject: "Release 2026.12.01.1",
    date: "2026-12-01T09:30:00Z",
  };
  return {
    exists: true,
    hasMain: true,
    mainSha: sha("f"),
    ci: "SUCCESS",
    files: ["manifest.yaml", "README.md", "extensions/models/widgets.ts"],
    manifests: {
      [sha("f")]: manifest("2026.12.01.1"),
      [b.sha]: manifest("2026.12.01.1"),
      [a.sha]: manifest("2026.11.20.1"),
    },
    manifestHistory: [b, a],
    after: {
      // From the release commit itself: #13 merged into main while the
      // release branch was open, so it is not after the release.
      [b.sha]: [
        {
          sha: sha("1"),
          subject: "Add a flag",
          prs: [{ number: 13, title: "Add a flag" }],
        },
        {
          sha: sha("2"),
          subject: "Merge pull request #13 from acme/flag",
          prs: [{ number: 13, title: "Add a flag" }],
        },
        {
          sha: sha("c"),
          subject: "Merge pull request #12 from acme/release",
          prs: [{ number: 12, title: "Release 2026.12.01.1" }],
        },
        {
          sha: sha("d"),
          subject: "Fix the parser",
          prs: [{ number: 14, title: "Fix the parser" }],
        },
        {
          sha: sha("e"),
          subject: "Merge pull request #14 from acme/fix",
          prs: [{ number: 14, title: "Fix the parser" }],
        },
        { sha: sha("9"), subject: "Tidy the README" },
        {
          sha: sha("8"),
          subject: "Add a list method",
          prs: [{ number: 15, title: "Add a list method" }],
          otherPrs: [{
            number: 16,
            title: "Stacked on 15",
            merged: false,
            baseRefName: "main",
          }],
        },
        {
          sha: sha("f"),
          subject: "Merge pull request #15 from acme/list",
          prs: [{ number: 15, title: "Add a list method" }],
        },
      ],
      // From the release PR's merge commit: what main has after the release.
      [sha("c")]: [
        {
          sha: sha("d"),
          subject: "Fix the parser",
          prs: [{ number: 14, title: "Fix the parser" }],
        },
        {
          sha: sha("e"),
          subject: "Merge pull request #14 from acme/fix",
          prs: [{ number: 14, title: "Fix the parser" }],
        },
        { sha: sha("9"), subject: "Tidy the README" },
        {
          sha: sha("8"),
          subject: "Add a list method",
          prs: [{ number: 15, title: "Add a list method" }],
          otherPrs: [{
            number: 16,
            title: "Stacked on 15",
            merged: false,
            baseRefName: "main",
          }],
        },
        {
          sha: sha("f"),
          subject: "Merge pull request #15 from acme/list",
          prs: [{ number: 15, title: "Add a list method" }],
        },
      ],
    },
    anchorPrs: {
      [b.sha]: [{
        number: 12,
        title: "Release 2026.12.01.1",
        mergeCommit: { oid: sha("c") },
        mergedAt: "2026-12-01T12:00:00Z",
      }],
    },
    registry: { "@acme/widgets": "2026.12.01.1" },
    privateNames: [],
    publishedAt: "2026-12-01T12:05:00.202Z",
    otherVersions: [],
    // The release PR merged as c just before the publish.
    activity: [
      moved("2026-12-03T10:00:00Z", sha("f"), "pr_merge"),
      moved("2026-12-02T10:00:00Z", sha("9")),
      moved("2026-12-01T18:00:00Z", sha("e"), "pr_merge"),
      moved("2026-12-01T12:00:00Z", sha("c"), "pr_merge"),
      moved("2026-11-20T10:00:00Z", a.sha, "branch_creation"),
    ],
    mainLog: [],
    runs: [run([job("test", "success"), job("publish / publish", "success")])],
    pulls: { count: 0, titles: [] },
    issues: { count: 0, titles: [] },
    branches: [],
    stalled: [],
    ...overrides,
  };
}

export const ok = (value: unknown): CliResult => ({
  code: 0,
  stdout: JSON.stringify(value),
  stderr: "",
  timedOut: false,
});

/** A fake gh and swamp that answer from `w` and record each call in `calls`. */
export function fakeCli(w: World, calls: Array<[string, string[]]>): Cli {
  const commits = new Map<string, FakeCommit>();
  for (const c of w.manifestHistory) commits.set(c.sha, c);
  for (const list of [...Object.values(w.after), w.mainLog]) {
    for (const c of list) commits.set(c.sha, c);
  }
  const parentsOf = (s: string): string[] => {
    const c = commits.get(s);
    if (c?.parents) return c.parents;
    const i = w.manifestHistory.findIndex((h) => h.sha === s);
    const older = i >= 0 ? w.manifestHistory[i + 1] : undefined;
    return older ? [older.sha] : [];
  };
  return (program, args) => {
    calls.push([program, args]);
    if (w.stalled.some((s) => args.some((x) => x.includes(s)))) {
      return new Promise(() => {});
    }
    if (program === "swamp") {
      const name = args[2];
      const v = w.registry[name];
      // swamp writes its errors to stderr, as JSON, and nothing to stdout.
      if (v === "error") {
        return Promise.resolve({
          code: 1,
          stdout: "",
          stderr:
            '{\n  "error": "Not signed in.",\n  "code": "auth_gate_blocked"\n}\n',
          timedOut: false,
        });
      }
      if (v === undefined || v === "not-found") {
        return Promise.resolve({
          code: 1,
          stdout: "",
          stderr: JSON.stringify(
            { error: `Extension ${name} not found in the registry.` },
            null,
            2,
          ) + "\n",
          timedOut: false,
        });
      }
      return Promise.resolve(ok({ name, latestVersion: v }));
    }
    if (args[1] === "graphql") {
      const q = args.find((x) => x.startsWith("query="))!.slice(6);
      if (q.includes("manifestHistory:")) {
        if (!w.exists) {
          return Promise.resolve({
            code: 1,
            stdout: JSON.stringify({
              data: { repository: null },
              errors: [{ type: "NOT_FOUND" }],
            }),
            stderr: "gh: Could not resolve to a Repository",
            timedOut: false,
          });
        }
        return Promise.resolve(ok({
          data: {
            repository: {
              main: w.hasMain
                ? {
                  target: {
                    oid: w.mainSha,
                    statusCheckRollup: w.ci ? { state: w.ci } : null,
                    manifestHistory: {
                      nodes: w.manifestHistory.map((c) => ({ oid: c.sha })),
                    },
                  },
                }
                : null,
              manifest: w.manifests[w.mainSha]
                ? { text: w.manifests[w.mainSha] }
                : null,
            },
          },
        }));
      }
      if (q.includes("pullRequests(")) {
        const list = (l: World["pulls"]) => ({
          totalCount: l.count,
          nodes: l.titles.map(([number, title]) => ({ number, title })),
        });
        return Promise.resolve(ok({
          data: {
            repository: {
              pullRequests: list(w.pulls),
              issues: list(w.issues),
            },
          },
        }));
      }
      if (q.includes("refs(refPrefix:")) {
        // compare(headRef: "main") from a branch: ahead is what main has more,
        // behind is what the branch has that main doesn't.
        const nodes = [
          { name: "main", compare: { aheadBy: 0, behindBy: 0 } },
          ...w.branches.map(([name, behindBy]) => ({
            name,
            compare: { aheadBy: 7, behindBy },
          })),
        ];
        return Promise.resolve(ok({
          data: {
            repository: {
              refs: { totalCount: w.branchCount ?? nodes.length, nodes },
            },
          },
        }));
      }
      if (q.includes("expression:") || q.includes("associatedPullRequests")) {
        const repository: Record<string, unknown> = {};
        for (
          const m of q.matchAll(
            /(v\d+): object\(expression: "([0-9a-f]+):manifest\.yaml"\)/g,
          )
        ) {
          const text = w.manifests[m[2]];
          repository[m[1]] = text === undefined ? null : { text };
        }
        for (
          const m of q.matchAll(
            /([pq]\d+): object\(expression: "([0-9a-f]+)\^([12]):manifest\.yaml"\)/g,
          )
        ) {
          const parent = parentsOf(m[2])[Number(m[3]) - 1];
          const text = parent === undefined ? undefined : w.manifests[parent];
          repository[m[1]] = text === undefined ? null : { text };
        }
        for (const m of q.matchAll(/(c\d+): object\(oid: "([0-9a-f]+)"\)/g)) {
          const c = commits.get(m[2]);
          const merged = (w.anchorPrs[m[2]] ?? c?.prs ?? []).map((p) => ({
            ...p,
            mergeCommit: "mergeCommit" in p ? p.mergeCommit : null,
            merged: true,
            baseRefName: "main",
          }));
          repository[m[1]] = {
            messageHeadline: c?.subject,
            committedDate: c?.date ?? "2026-12-02T00:00:00Z",
            associatedPullRequests: {
              nodes: [...merged, ...(c?.otherPrs ?? [])],
            },
          };
        }
        return Promise.resolve(ok({ data: { repository } }));
      }
      throw new Error(`unexpected query: ${q}`);
    }
    if (args[1] === "-i") {
      // The record of what moved main: a cursor in the Link header leads on.
      const url = new URL(args[2], "https://api.github.com/");
      if (!url.pathname.endsWith("/activity")) {
        throw new Error(`unexpected call: ${args.join(" ")}`);
      }
      if (w.activity === "refused") {
        return Promise.resolve({
          code: 1,
          stdout: 'HTTP/2.0 404 Not Found\r\n\r\n{"message":"Not Found"}',
          stderr: "gh: Not Found (HTTP 404)",
          timedOut: false,
        });
      }
      const from = Number((url.searchParams.get("after") ?? "at=0").slice(3));
      const page = w.activity.slice(from, from + 100);
      const link = w.activity.length > from + 100
        ? `Link: <https://api.github.com/repositories/1/activity?per_page=100&after=${
          encodeURIComponent(`at=${from + 100}`)
        }>; rel="next"\r\n`
        : "";
      return Promise.resolve({
        code: 0,
        stdout: `HTTP/2.0 200 OK\r\n${link}X-Other: 1\r\n\r\n${
          JSON.stringify(page)
        }`,
        stderr: "",
        timedOut: false,
      });
    }
    const path = args[1];
    const jobs = path.match(/\/actions\/runs\/(\d+)\/jobs\?/);
    if (jobs) {
      const found = w.runs.find((x) => x.id === Number(jobs[1]))!.jobs;
      return Promise.resolve(ok({ total_count: found.length, jobs: found }));
    }
    if (path.includes("/actions/runs?")) {
      const event = new URL(path, "https://x/").searchParams.get("event");
      return Promise.resolve(ok({
        workflow_runs: w.runs.filter((x) => !event || x.event === event)
          .map(({ jobs: _jobs, ...rest }) => rest),
      }));
    }
    if (path.includes("/commits?")) {
      const q = new URL(path, "https://x/").searchParams;
      const since = Date.parse(q.get("since")!);
      const page = Number(q.get("page"));
      const list = w.mainLog.filter((c) => Date.parse(c.date!) >= since);
      return Promise.resolve(
        ok(
          list.slice((page - 1) * 100, page * 100).map((c) => ({
            sha: c.sha,
            commit: { message: c.subject, committer: { date: c.date } },
          })),
        ),
      );
    }
    if (path.includes("/git/trees/")) {
      return Promise.resolve(
        ok({
          tree: w.files.map((p) => ({ path: p, type: "blob" })),
          truncated: false,
        }),
      );
    }
    const cmp = path.match(
      /\/compare\/([0-9a-f]+)\.\.\.([0-9a-f]+)\?per_page=100&page=(\d+)$/,
    );
    if (cmp) {
      const list = w.after[cmp[1]] ?? [];
      const page = Number(cmp[3]);
      return Promise.resolve(ok({
        total_commits: list.length,
        commits: list.slice((page - 1) * 100, page * 100).map((c) => ({
          sha: c.sha,
          commit: {
            message: `${c.subject}\n\nbody`,
            committer: { date: c.date ?? "2026-12-02T00:00:00Z" },
          },
        })),
      }));
    }
    throw new Error(`unexpected call: ${program} ${args.join(" ")}`);
  };
}

/** A fake of the registry's public pages, which show nothing of a private extension. */
export function fakeWeb(w: World, urls: string[] = []): Web {
  return (url) => {
    urls.push(url);
    if (w.stalled.some((s) => url.includes(s))) return new Promise(() => {});
    const u = new URL(url);
    const m = u.pathname.match(/^\/api\/v1\/extensions\/(@.+?)(\/versions)?$/)!;
    const latest = w.registry[m[1]];
    if (latest === "error") {
      return Promise.resolve({ status: 503, body: "busy" });
    }
    if (
      latest === undefined || latest === "not-found" ||
      w.privateNames.includes(m[1])
    ) return Promise.resolve({ status: 404, body: '{"error":"Not found"}' });
    if (!m[2]) {
      return Promise.resolve({
        status: 200,
        body: JSON.stringify({ latestVersion: latest, isPrivate: false }),
      });
    }
    const all = [
      ...w.otherVersions,
      { version: latest, publishedAt: w.publishedAt },
    ];
    const page = Number(u.searchParams.get("page") ?? "1");
    return Promise.resolve({
      status: 200,
      body: JSON.stringify({
        versions: all.slice((page - 1) * 20, page * 20),
        meta: { total: all.length, page, perPage: 20 },
      }),
    });
  };
}
