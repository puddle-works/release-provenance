/**
 * Tests of release-provenance's behaviour, one or more per acceptance
 * criterion of request #153. `run` is called with a fake gh and swamp that
 * answer from a made-up repository and record every call.
 *
 * @module
 */
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.10";
import type { Cli, CliResult } from "./_lib/cli.ts";
import { findReleasedCommit, manifestFields } from "./_lib/provenance.ts";
import { type Report, ReportSchema, runWith } from "./release_provenance.ts";

/** A commit in the made-up repository. */
interface FakeCommit {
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
interface World {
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
}

const sha = (c: string) => c.repeat(40).slice(0, 40);

const manifest = (version: string, name = "@acme/widgets") =>
  `manifestVersion: 1\nname: "${name}"\nversion: "${version}"\ndescription: "x"\n`;

/** A repo whose published 2026.12.01.1 was set by commit b, with PRs and a lone commit since. */
function world(overrides: Partial<World> = {}): World {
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
    ...overrides,
  };
}

const ok = (value: unknown): CliResult => ({
  code: 0,
  stdout: JSON.stringify(value),
  stderr: "",
  timedOut: false,
});

/** A fake gh and swamp that answer from `w` and record each call in `calls`. */
function fakeCli(w: World, calls: Array<[string, string[]]>): Cli {
  const commits = new Map<string, FakeCommit>();
  for (const c of w.manifestHistory) commits.set(c.sha, c);
  for (const list of Object.values(w.after)) {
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
    const path = args[1];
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

async function report(
  w: World,
  repo = "acme/widgets",
): Promise<{ r: Report; calls: Array<[string, string[]]> }> {
  const calls: Array<[string, string[]]> = [];
  const r = await runWith({ repo }, fakeCli(w, calls));
  assertEquals(
    ReportSchema.safeParse(r).success,
    true,
    "the report has the result's shape",
  );
  return { r, calls };
}

/** The recipe tag of the recipe workflow, as the router reads it. */
async function recipeTag() {
  const text = await Deno.readTextFile(
    new URL(
      "../../workflows/workflow-release-provenance-recipe.yaml",
      import.meta.url,
    ),
  );
  const wf = parse(text) as { tags: { puddlerouterRecipe: string } };
  return JSON.parse(wf.tags.puddlerouterRecipe) as {
    pattern: string;
    inputs: Record<string, { capture: number }>;
    each: { path: string; line: string };
    template: string;
    empty: string;
  };
}

/** Render a result as @puddleworks/recipes does: each.line per item, then the template. */
async function answer(r: Report): Promise<string> {
  const tag = await recipeTag();
  const fill = (t: string, data: Record<string, unknown>) =>
    t.replace(/\{([\w.]+)\}/g, (_w, p: string) => {
      let v: unknown = data;
      for (const k of p.split(".")) {
        v = (v as Record<string, unknown> | null)?.[k];
      }
      return v === undefined || v === null ? "" : String(v);
    });
  const items = [r] as unknown as Array<Record<string, unknown>>;
  const lines = items.map((i) => fill(tag.each.line, i)).join("\n");
  return fill(tag.template, { items, count: items.length, lines });
}

Deno.test("AC1: names the published version, the commit that set it and each later merged PR by number and title", async () => {
  const { r } = await report(world());
  assertEquals(r.status, "unreleased");
  assertEquals(r.extension, "@acme/widgets");
  assertEquals(r.version, "2026.12.01.1");
  assertEquals(r.releasedCommit?.sha, sha("b"));
  assertEquals(r.releasedCommit?.shortSha, "bbbbbbb");
  assertEquals(r.releasedCommit?.date, "2026-12-01");
  assertEquals(r.releasedCommit?.subject, "Release 2026.12.01.1");
  const prs = r.since.filter((i) => i.kind === "pr");
  assertEquals(prs.map((p) => [p.number, p.title]), [
    [15, "Add a list method"],
    [14, "Fix the parser"],
  ]);
  assertEquals(prs.map((p) => p.line), [
    "#15 Add a list method",
    "#14 Fix the parser",
  ]);
});

Deno.test("AC1: a PR that merged while the release branch was open counts as released", async () => {
  const { r, calls } = await report(world());
  const numbers = r.since.filter((i) => i.kind === "pr").map((i) => i.number);
  assert(
    !numbers.includes(13),
    "#13 merged into main before the release PR did",
  );
  assertEquals(r.releasePr, 12);
  const compares = calls.filter(([, a]) => a[1]?.includes("/compare/")).map((
    [, a],
  ) => a[1]);
  assert(
    compares.length > 0 &&
      compares.every((p) => p.includes(`/compare/${sha("c")}...`)),
    compares.join(" "),
  );
});

Deno.test("AC1: the release's own PR and open or unmerged PRs are not listed", async () => {
  const { r } = await report(world());
  const numbers = r.since.filter((i) => i.kind === "pr").map((i) => i.number);
  assert(
    !numbers.includes(12),
    "the PR that holds the release commit is the release",
  );
  assert(!numbers.includes(16), "an unmerged PR is not a merged PR on main");
});

Deno.test("AC1: the answer gives the version and its commit, then each PR and commit, then main's CI result", async () => {
  const { r } = await report(world());
  assertEquals(
    await answer(r),
    [
      "@acme/widgets 2026.12.01.1 is published; bbbbbbb set it on main (2026-12-01, Release 2026.12.01.1). On main since:",
      "#15 Add a list method",
      "9999999 Tidy the README",
      "#14 Fix the parser",
      "Main's latest CI result: passed (fffffff).",
    ].join("\n"),
  );
});

Deno.test("AC2: a commit after the release that belongs to no PR is listed by short SHA and subject", async () => {
  const { r } = await report(world());
  const lone = r.since.filter((i) => i.kind === "commit");
  assertEquals(lone.map((c) => [c.sha, c.subject, c.line]), [[
    sha("9"),
    "Tidy the README",
    "9999999 Tidy the README",
  ]]);
});

Deno.test("AC2: commits that belong to a PR, its merge commit included, are not listed on their own", async () => {
  const { r } = await report(world());
  const shas = r.since.filter((i) => i.kind === "commit").map((c) => c.sha);
  for (const c of ["1", "2", "c", "d", "e", "8", "f"]) {
    assert(!shas.includes(sha(c)), c);
  }
});

Deno.test('AC3: with nothing after the released commit the answer is "Everything on main is released."', async () => {
  const w = world({ mainSha: sha("c"), after: { [sha("c")]: [] } });
  w.manifests[sha("c")] = manifest("2026.12.01.1");
  const { r } = await report(w);
  assertEquals(r.status, "released");
  assertEquals(r.since, []);
  assertEquals((await recipeTag()).empty, "Everything on main is released.");
  assertEquals(r.text, "Everything on main is released.");
  assertEquals(await answer(r), "Everything on main is released.");
  assertEquals(
    r.version,
    "2026.12.01.1",
    "the stored result still names the version",
  );
  assertEquals(r.releasedCommit?.shortSha, "bbbbbbb");
});

Deno.test("AC4: an extension never published is reported as such", async () => {
  const { r } = await report(world({ registry: {} }));
  assertEquals(r.status, "never-published");
  assertEquals(r.since, []);
  assertEquals(
    await answer(r),
    "acme/widgets\n@acme/widgets has never been published to the registry.",
  );
});

Deno.test("AC4: a repo with no manifest.yaml at the root is reported as such", async () => {
  const w = world({ files: ["README.md", "pkg/manifest.yaml"] });
  delete w.manifests[w.mainSha];
  const { r, calls } = await report(w);
  assertEquals(r.status, "no-manifest");
  assertEquals(
    await answer(r),
    "acme/widgets\nNot supported: there is no manifest.yaml at the root of main.",
  );
  assert(
    !calls.some(([p]) => p === "swamp"),
    "nothing is asked of the registry",
  );
});

Deno.test("AC4: a repo with several manifests is reported as not supported", async () => {
  const { r } = await report(
    world({
      files: [
        "manifest.yaml",
        "packs/a/manifest.yaml",
        "packs/b/manifest.yaml",
      ],
    }),
  );
  assertEquals(r.status, "several-manifests");
  assertEquals(
    await answer(r),
    "acme/widgets\nNot supported: main has 3 manifest.yaml files (manifest.yaml, packs/a/manifest.yaml, packs/b/manifest.yaml).",
  );
});

Deno.test("AC4: a repository GitHub doesn't know, or one with no main, is reported as such", async () => {
  const missing = await report(world({ exists: false }), "acme/nothing");
  assertEquals(missing.r.status, "not-found");
  assertEquals(
    await answer(missing.r),
    "acme/nothing\nGitHub has no repository acme/nothing that gh can see.",
  );
  const noMain = await report(world({ hasMain: false }));
  assertEquals(noMain.r.status, "no-main");
  assertEquals(
    await answer(noMain.r),
    "acme/widgets\nThe repository has no main branch.",
  );
});

Deno.test("AC4: a published version no manifest commit on main has is reported, not guessed", async () => {
  const { r } = await report(
    world({ registry: { "@acme/widgets": "2026.12.05.1" } }),
  );
  assertEquals(r.status, "version-not-on-main");
  assertEquals(
    await answer(r),
    "acme/widgets\n@acme/widgets 2026.12.05.1 is published, but no commit on main set manifest.yaml to that version.",
  );
});

Deno.test("AC4: a registry error other than not found fails the run rather than saying never published", async () => {
  await assertRejects(
    () =>
      runWith(
        { repo: "acme/widgets" },
        fakeCli(world({ registry: { "@acme/widgets": "error" } }), []),
      ),
    Error,
    "Not signed in.",
  );
});

Deno.test("AC5: it only reads: every call is a gh GET, a GraphQL query or swamp extension info", async () => {
  for (
    const w of [world(), world({ registry: {} }), world({ exists: false })]
  ) {
    const { calls } = await report(w);
    assert(calls.length > 0);
    for (const [program, args] of calls) {
      if (program === "swamp") {
        assertEquals(args.slice(0, 2), ["extension", "info"]);
        assertEquals(args.slice(3), ["--json"]);
        continue;
      }
      assertEquals(program, "gh");
      assertEquals(args[0], "api");
      assert(
        !args.some((a) => /^(-X|--method)$/.test(a) || /^--method=/.test(a)),
        args.join(" "),
      );
      assert(!args.some((a) => /^(--input|-i)$/.test(a)), args.join(" "));
      if (args[1] === "graphql") {
        const q = args.find((x) => x.startsWith("query="))!.slice(6)
          .trimStart();
        assert(q.startsWith("query"), "a GraphQL query, never a mutation");
        assert(!/\bmutation\b/.test(q));
        for (const a of args.slice(2)) {
          assert(
            /^(-f|query=.*|owner=.*|name=.*)$/s.test(a),
            a,
          );
        }
      } else {
        assertEquals(
          args.length,
          2,
          "a REST read with no fields, which gh sends as GET",
        );
      }
    }
  }
});

Deno.test("an owner/name that isn't one is refused before anything runs", async () => {
  const calls: Array<[string, string[]]> = [];
  for (const repo of ["acme/..", "acme/.", "../acme", "acme/x/y"]) {
    await assertRejects(
      () => runWith({ repo }, fakeCli(world(), calls)),
      Error,
      "owner/name",
    );
  }
  await assertRejects(
    () => runWith({ repo: "not a repo" }, fakeCli(world(), calls)),
    Error,
    "owner/name",
  );
  assertEquals(calls, []);
});

Deno.test("main's CI result: passed, failed, still running or none", async () => {
  const lines: Record<string, string> = {
    SUCCESS: "passed",
    FAILURE: "failed",
    ERROR: "failed",
    PENDING: "still running",
    EXPECTED: "still running",
  };
  for (const [state, result] of Object.entries(lines)) {
    const { r } = await report(world({ ci: state }));
    assertEquals(
      r.text.split("\n").at(-1),
      `Main's latest CI result: ${result} (fffffff).`,
      state,
    );
  }
  const { r } = await report(world({ ci: null }));
  assertEquals(r.ci?.result, "none");
  assertEquals(r.text.split("\n").at(-1), "Main has no CI result (fffffff).");
});

Deno.test("the released commit is the newest that set the version, not a later manifest edit that kept it", () => {
  const history = [
    { sha: "e", version: "2.0", parents: ["2.0"] },
    { sha: "d", version: "2.0", parents: ["1.0"] },
    { sha: "c", version: "1.0", parents: ["2.0"] },
    { sha: "b", version: "2.0", parents: ["1.0"] },
    { sha: "a", version: "1.0", parents: [] },
  ];
  assertEquals(findReleasedCommit(history, "2.0"), "d");
  assertEquals(findReleasedCommit(history, "1.0"), "c");
  assertEquals(
    findReleasedCommit([{ sha: "a", version: "1.0", parents: [null] }], "1.0"),
    "a",
  );
  assertEquals(findReleasedCommit(history, "3.0"), null);
});

Deno.test("the released commit is judged by its own parents, not by the next manifest change in GitHub's list", () => {
  // Newest first, as GitHub lists them, with two branches interleaved: m
  // merges main into a branch whose x is older than main's s, which set 2.0.
  const history = [
    { sha: "m", version: "2.0", parents: ["1.0", "2.0"] },
    { sha: "x", version: "1.0", parents: ["1.0"] },
    { sha: "s", version: "2.0", parents: ["1.0"] },
    { sha: "a", version: "1.0", parents: [] },
  ];
  assertEquals(findReleasedCommit(history, "2.0"), "s");
  assertEquals(findReleasedCommit(history, "1.0"), "a");
});

Deno.test("AC1 and AC3: with branches interleaved, the PRs after the commit that set the version are still listed", async () => {
  const w = world();
  const [b, a] = w.manifestHistory;
  const x: FakeCommit = {
    sha: sha("3"),
    subject: "Work on a branch",
    parents: [a.sha],
    prs: [{ number: 17, title: "Branch work" }],
  };
  const m: FakeCommit = {
    sha: sha("4"),
    subject: "Merge branch 'main' into work",
    parents: [x.sha, b.sha],
    prs: [{ number: 17, title: "Branch work" }],
  };
  w.manifestHistory = [m, x, b, a];
  w.manifests[x.sha] = manifest("2026.11.20.1");
  w.manifests[m.sha] = manifest("2026.12.01.1");
  w.after[sha("c")] = [x, m, {
    sha: sha("5"),
    subject: "Merge pull request #17 from acme/work",
    prs: [{ number: 17, title: "Branch work" }],
  }];
  w.mainSha = sha("5");
  w.manifests[sha("5")] = manifest("2026.12.01.1");
  const { r } = await report(w);
  assertEquals(r.releasedCommit?.sha, sha("b"));
  assertEquals(r.status, "unreleased");
  assertEquals(r.since.map((i) => i.line), ["#17 Branch work"]);
});

Deno.test("AC1: a later PR the released commit also belongs to is still listed", async () => {
  const w = world();
  w.anchorPrs[sha("b")].push({
    number: 18,
    title: "Carry the release on",
    mergeCommit: { oid: sha("6") },
    mergedAt: "2026-12-03T12:00:00Z",
  });
  w.after[sha("c")].push({
    sha: sha("6"),
    subject: "Merge pull request #18 from acme/carry",
    prs: [{ number: 18, title: "Carry the release on" }],
  });
  const { r } = await report(w);
  assertEquals(r.releasePr, 12);
  assert(r.since.some((i) => i.number === 18), r.text);
});

Deno.test("AC4: a GitHub error other than an unknown repository fails the run", async () => {
  const w = world();
  const answers: CliResult[] = [
    {
      code: 1,
      stdout: JSON.stringify({
        data: { repository: null },
        errors: [{ type: "FORBIDDEN", message: "Resource not accessible" }],
      }),
      stderr: "",
      timedOut: false,
    },
    {
      code: 1,
      stdout: JSON.stringify({ message: "Bad credentials" }),
      stderr: "gh: Bad credentials (HTTP 401)",
      timedOut: false,
    },
  ];
  for (const bad of answers) {
    const cli: Cli = (p, a) =>
      a[1] === "graphql" &&
        a.some((x) => x.startsWith("query=") && x.includes("manifestHistory:"))
        ? Promise.resolve(bad)
        : fakeCli(w, [])(p, a);
    await assertRejects(
      () => runWith({ repo: "acme/widgets" }, cli),
      Error,
      "gh api graphql failed",
    );
  }
});

Deno.test("AC1: an extension name with more than two parts is looked up", async () => {
  const w = world({ registry: { "@acme/aws/widgets": "2026.12.01.1" } });
  for (const k of Object.keys(w.manifests)) {
    w.manifests[k] = w.manifests[k].replace(
      "@acme/widgets",
      "@acme/aws/widgets",
    );
  }
  const { r } = await report(w);
  assertEquals(r.status, "unreleased");
  assertEquals(r.extension, "@acme/aws/widgets");
});

Deno.test("AC4: a manifest whose name is not an extension name is not looked up", async () => {
  const calls: Array<[string, string[]]> = [];
  const w = world();
  w.manifests[w.mainSha] = manifest("2026.12.01.1", "--help");
  const r = await runWith({ repo: "acme/widgets" }, fakeCli(w, calls));
  assertEquals(r.status, "no-manifest");
  assert(r.text.includes("names no extension"), r.text);
  assert(!calls.some(([p]) => p === "swamp"));
});

Deno.test("the manifest's name and version are read from its top level", () => {
  assertEquals(
    manifestFields(
      'manifestVersion: 1\nname: "@acme/x"\nversion: 2026.12.01.1 # note\nlabels:\n  - name: no\n',
    ),
    { name: "@acme/x", version: "2026.12.01.1" },
  );
  assertEquals(manifestFields("name: '@acme/y'\nversion: \"1\"\n"), {
    name: "@acme/y",
    version: "1",
  });
  assertEquals(manifestFields("description: none\n"), {
    name: null,
    version: null,
  });
});

Deno.test("recipe: both agreed phrases match and pass the repo", async () => {
  const tag = await recipeTag();
  const re = new RegExp(`^(?:${tag.pattern})$`, "i");
  const cases: Array<[string, string]> = [
    [
      "what is unreleased in puddle-works/puddleworks-factory",
      "puddle-works/puddleworks-factory",
    ],
    [
      "unreleased changes in puddle-works/puddleworks-capture",
      "puddle-works/puddleworks-capture",
    ],
  ];
  cases.push([
    "what is unreleased in puddle-works/puddleworks-factory.",
    "puddle-works/puddleworks-factory",
  ], [
    "unreleased changes in puddle-works/puddleworks-capture?",
    "puddle-works/puddleworks-capture",
  ]);
  for (const [phrase, repo] of cases) {
    const m = phrase.match(re);
    assert(m, phrase);
    assertEquals(m[tag.inputs.repo.capture], repo);
  }
  assertEquals(tag.each, { path: "items", line: "{text}" });
});

Deno.test("more than 100 commits after the release are read page by page", async () => {
  const many: FakeCommit[] = Array.from({ length: 150 }, (_, i) => ({
    sha: (i + 1).toString(16).padStart(40, "0"),
    subject: `Commit ${i + 1}`,
  }));
  const w = world({ after: { [sha("c")]: many } });
  const { r } = await report(w);
  assertEquals(r.since.length, 150);
  const first = r.since[0];
  assertEquals(first.kind === "commit" ? first.subject : "", "Commit 150");
});

Deno.test("AC1: more than 20 PRs after the release all appear in the answer", async () => {
  const prs: FakeCommit[] = Array.from({ length: 25 }, (_, i) => ({
    sha: (i + 1).toString(16).padStart(40, "0"),
    subject: `Merge pull request #${100 + i}`,
    prs: [{ number: 100 + i, title: `Change ${i}` }],
  }));
  const { r } = await report(world({ after: { [sha("c")]: prs } }));
  const text = await answer(r);
  for (let i = 0; i < 25; i++) {
    assert(text.includes(`#${100 + i} Change ${i}`), `#${100 + i}`);
  }
  assert(!text.includes("more"), "nothing is cut");
});

Deno.test("AC4: a truncated file list or a version set over 100 manifest changes ago is reported, not guessed", async () => {
  const calls: Array<[string, string[]]> = [];
  const w = world();
  const cli = fakeCli(w, calls);
  const truncated: Cli = (p, a) =>
    a[1]?.includes("/git/trees/")
      ? Promise.resolve(
        ok({
          tree: [{ path: "manifest.yaml", type: "blob" }],
          truncated: true,
        }),
      )
      : cli(p, a);
  const t = await runWith({ repo: "acme/widgets" }, truncated);
  assertEquals(t.status, "too-large");
  const old = world({
    manifestHistory: Array.from(
      { length: 100 },
      (_, i) => ({ sha: (i + 1).toString(16).padStart(40, "0"), subject: "x" }),
    ),
  });
  for (const c of old.manifestHistory) {
    old.manifests[c.sha] = manifest("2026.12.01.1");
  }
  // The oldest change read kept the version from a parent past the page.
  old.manifestHistory.at(-1)!.parents = [sha("0")];
  old.manifests[sha("0")] = manifest("2026.12.01.1");
  const more: Cli = async (p, a) => {
    const res = await fakeCli(old, [])(p, a);
    const q = a.find((x) => x.startsWith("query="));
    if (!q?.includes("manifestHistory:")) return res;
    const body = JSON.parse(res.stdout);
    body.data.repository.main.target.manifestHistory.pageInfo = {
      hasNextPage: true,
    };
    return ok(body);
  };
  const o = await runWith({ repo: "acme/widgets" }, more);
  assertEquals(o.status, "too-large");
  assert(
    o.text.includes(
      "none of the newest 100 manifest.yaml changes on main set it",
    ),
    o.text,
  );
});
