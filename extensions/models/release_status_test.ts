/**
 * Tests of request #99: the release status of a repository, and the one rule
 * both answers count by, what reached main after the publish. Each test names
 * the acceptance criterion, or the finding of the plan check, it is for.
 *
 * @module
 */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.10";
import type { Cli } from "./_lib/cli.ts";
import {
  fakeCli,
  type FakeCommit,
  fakeWeb,
  job,
  manifest,
  moved,
  run,
  sha,
  type World,
  world,
} from "./_lib/fake_world.ts";
import { compareVersions, laterItems } from "./_lib/provenance.ts";
import {
  model,
  runWith,
  type StatusReport,
  StatusReportSchema,
  statusWith,
} from "./release_provenance.ts";

const repo = "acme/widgets";
const NO_MANIFEST = "That repo has no extension manifest on main.";

/** The status of the made-up repository. */
async function status(
  w: World,
  limits?: { total: number; optional: number },
): Promise<StatusReport> {
  const items = await statusWith({ repo }, fakeCli(w, []), fakeWeb(w), limits);
  assertEquals(items.length, 1);
  StatusReportSchema.parse(items[0]);
  return items[0];
}

/** What is unreleased in it. */
const unreleased = (w: World) => runWith({ repo }, fakeCli(w, []), fakeWeb(w));

/** The text's line that starts with `label`. */
const line = (text: string, label: string) =>
  text.split("\n").find((l) => l.startsWith(label)) ?? "";

/** Everything published: main's head is the commit that was published. */
function released(overrides: Partial<World> = {}): World {
  const w = world({
    mainSha: sha("c"),
    activity: [moved("2026-12-01T12:00:00Z", sha("c"), "pr_merge")],
    after: { [sha("c")]: [] },
    runs: [
      run([job("test", "success"), job("publish / publish", "success")], {
        head_sha: sha("c"),
      }),
    ],
    ...overrides,
  });
  w.manifests[sha("c")] = manifest("2026.12.01.1");
  return w;
}

/** The recipe tag of a workflow file. */
async function tagOf(file: string) {
  const text = await Deno.readTextFile(
    new URL(`../../workflows/${file}`, import.meta.url),
  );
  const wf = parse(text) as {
    tags: { puddlerouterRecipe: string };
    jobs: Array<
      { steps: Array<{ task: { methodName: string; modelIdOrName: string } }> }
    >;
  };
  return {
    ...JSON.parse(wf.tags.puddlerouterRecipe) as {
      pattern: string;
      dataName: string;
      empty: string;
      inputs: Record<string, { capture: number; as: string }>;
      each: { path: string; line: string };
    },
    task: wf.jobs[0].steps[0].task,
  };
}

Deno.test("AC1: everything released, the whole answer", async () => {
  const r = await status(released());
  assertEquals(r.released, "yes");
  assertEquals(
    r.text,
    [
      "@acme/widgets in acme/widgets",
      "Version: 2026.12.01.1 on main, 2026.12.01.1 in the registry (public, published on 2026-12-01 12:05 UTC).",
      "Released: everything on main is released.",
      "Main's latest CI run (ccccccc): ci passed.",
      "Publish job: publish / publish passed (a pass can be a dry run).",
      "Open pull requests: none.",
      "Open issues: none.",
      "Branches with commits not on main: none.",
    ].join("\n"),
  );
});

Deno.test("AC1: work not released, a failed run and open work, the whole answer", async () => {
  const r = await status(world({
    manifests: {
      [sha("f")]: manifest("2026.12.03.1"),
      [sha("b")]: manifest("2026.12.01.1"),
      [sha("a")]: manifest("2026.11.20.1"),
    },
    runs: [
      run([
        job("lint", "success"),
        job("swamp-models", "failure"),
        job("swamp-workflows", "failure"),
      ], { name: "validate" }),
    ],
    pulls: { count: 1, titles: [[20, "Add a thing"]] },
    issues: { count: 2, titles: [[22, "It\u0007 breaks"], [21, "Slow"]] },
    branches: [["old", 0], ["work", 3], ["tidy", 1]],
  }));
  assertEquals(r.released, "no");
  assertEquals(
    r.text,
    [
      "@acme/widgets in acme/widgets",
      "Version: 2026.12.03.1 on main, 2026.12.01.1 in the registry (public, published on 2026-12-01 12:05 UTC).",
      "Released: no, merged work is not released. Main's version is newer than the registry's. 2 merged pull requests and 1 other commit reached main after the publish.",
      "Main's latest CI run (fffffff): validate failed. Failed jobs: swamp-models, swamp-workflows.",
      "Publish job: none in that run.",
      "Open pull requests: 1",
      "  #20 Add a thing",
      "Open issues: 2",
      "  #22 It breaks",
      "  #21 Slow",
      "Branches with commits not on main: 2 (work, tidy).",
    ].join("\n"),
  );
  assertEquals(r.branches?.items, [
    { name: "work", commits: 3 },
    { name: "tidy", commits: 1 },
  ]);
});

Deno.test("AC1: long lists are cut at 10 with how many are left", async () => {
  const titles = Array.from(
    { length: 20 },
    (_, i) => [100 - i, `Issue ${100 - i}`] as [number, string],
  );
  const r = await status(released({
    issues: { count: 45, titles },
    branches: Array.from({ length: 99 }, (_, i) => [`b${i}`, i < 12 ? 1 : 0]),
    branchCount: 130,
  }));
  assertStringIncludes(r.text, "Open issues: 45\n  #100 Issue 100");
  assertStringIncludes(r.text, "  #91 Issue 91\n  … and 35 more");
  assertEquals(
    line(r.text, "Branches"),
    "Branches with commits not on main: 12 of the first 100 of 130 branches (b0, b1, b2, b3, b4, b5, b6, b7, b8, b9 and 2 more).",
  );
});

Deno.test("AC2: a failed publish job is said and named, and so is another failed job", async () => {
  const r = await status(world({
    runs: [run([job("test", "failure"), job("publish / publish", "failure")])],
  }));
  assertEquals(
    line(r.text, "Publish job"),
    "Publish job: publish / publish failed.",
  );
  assertEquals(
    line(r.text, "Main's latest CI run"),
    "Main's latest CI run (fffffff): ci failed. Failed jobs: test, publish / publish.",
  );
  assertEquals(r.ci?.publishJobs, [{
    workflow: "ci",
    name: "publish / publish",
    result: "failed",
  }]);
});

Deno.test("AC2: scheduled runs are ignored, and a run of an older commit says so", async () => {
  const w = world({
    runs: [
      run([job("governance", "success")], {
        id: 9,
        name: "governance-check",
        event: "schedule",
        created_at: "2026-12-04T10:00:00Z",
        workflow_id: 9,
      }),
      run([job("test", "success")], { head_sha: sha("9") }),
    ],
  });
  const r = await status(w);
  assertEquals(
    line(r.text, "Main's latest CI run"),
    "Main's latest CI run (9999999, not main's newest commit fffffff): ci passed.",
  );
  assertEquals(line(r.text, "Publish job"), "Publish job: none in that run.");
});

Deno.test("AC2: every workflow pushed with the newest commit is read, and only its newest run", async () => {
  const r = await status(world({
    runs: [
      run([job("publish", "failure")], {
        id: 3,
        name: "release",
        workflow_id: 8,
      }),
      run([job("test", "success")], { id: 2 }),
      run([job("test", "failure")], {
        id: 1,
        created_at: "2026-12-03T09:00:00Z",
      }),
      run([job("test", "failure")], {
        id: 4,
        head_sha: sha("9"),
        created_at: "2026-12-02T09:00:00Z",
      }),
    ],
  }));
  assertEquals(
    line(r.text, "Main's latest CI run"),
    "Main's latest CI run (fffffff): release failed, ci passed. Failed jobs: publish.",
  );
  assertEquals(line(r.text, "Publish job"), "Publish job: publish failed.");
});

Deno.test("AC2 and P9: a publish job reads as passed only when it succeeded", async () => {
  const cases: Array<[string, string | null, string]> = [
    ["completed", "skipped", "was skipped"],
    ["completed", "cancelled", "was cancelled"],
    ["completed", "timed_out", "timed out"],
    ["completed", "action_required", "waits for approval"],
    ["completed", "neutral", "ended as neutral"],
    ["in_progress", null, "is still running"],
    ["queued", null, "has not started"],
    ["waiting", null, "has not started"],
  ];
  for (const [state, conclusion, said] of cases) {
    const r = await status(world({
      runs: [
        run([
          job("test", "success"),
          { name: "publish / publish", status: state, conclusion },
        ]),
      ],
    }));
    assertEquals(
      line(r.text, "Publish job"),
      `Publish job: publish / publish ${said}.`,
    );
  }
  const none = await status(world({
    runs: [run([], { status: "queued", conclusion: null })],
  }));
  assertEquals(
    line(none.text, "Publish job"),
    "Publish job: that run has no jobs.",
  );
  assertStringIncludes(none.text, "ci has not started.");
  const noRuns = await status(world({ runs: [] }));
  assertStringIncludes(noRuns.text, "Main has no CI run from a push.");
  assertEquals(line(noRuns.text, "Publish job"), "");
});

Deno.test("AC2: only the word publish makes a publish job", async () => {
  const r = await status(world({
    runs: [
      run([
        job("republishing-check", "success"),
        job("unpublished", "success"),
        job("Publish-on-main", "failure"),
      ]),
    ],
  }));
  assertEquals(
    line(r.text, "Publish job"),
    "Publish job: Publish-on-main failed.",
  );
});

Deno.test("AC3: a newer version on main is not released, with or without later commits, in both answers", async () => {
  const w = released();
  w.manifests[sha("c")] = manifest("2026.12.10.1");
  w.registry = { "@acme/widgets": "2026.12.9.1" };
  w.manifests[sha("b")] = manifest("2026.12.9.1");
  const r = await status(w);
  assertEquals(r.released, "no");
  assertEquals(
    line(r.text, "Released"),
    "Released: no, merged work is not released. Main's version is newer than the registry's. Nothing reached main after the publish.",
  );
  const u = await unreleased(w);
  assertEquals(u.status, "unreleased");
  assertStringIncludes(
    u.text,
    "Main's version, 2026.12.10.1, is newer than the registry's: it is not released.",
  );
  const later = await unreleased(world({
    manifests: {
      [sha("f")]: manifest("2026.12.02.1"),
      [sha("b")]: manifest("2026.12.01.1"),
      [sha("a")]: manifest("2026.11.20.1"),
    },
  }));
  assertStringIncludes(later.text, "2026.12.02.1, is newer");
  assertStringIncludes(later.text, "#15 Add a list method");
});

Deno.test("AC3: versions are compared by number, and others only for being the same", () => {
  assertEquals(compareVersions("2026.12.10.1", "2026.12.9.1"), "newer");
  assertEquals(compareVersions("2026.12.9.1", "2026.12.10.1"), "older");
  assertEquals(compareVersions("2026.06.24.1", "2026.6.24.1"), "same");
  assertEquals(compareVersions("2026.12.9", "2026.12.9.1"), "older");
  assertEquals(compareVersions("beta", "beta"), "same");
  assertEquals(compareVersions("beta", "2026.12.9.1"), "unknown");
  assertEquals(compareVersions(null, "2026.12.9.1"), "unknown");
});

Deno.test("AC3: an older version on main, or none, is said as it is", async () => {
  const w = released({ registry: { "@acme/widgets": "2026.12.05.1" } });
  const u = await unreleased(w);
  assertEquals(u.status, "released");
  assertEquals(
    u.text,
    "Everything on main is released.\nMain's version, 2026.12.01.1, is older than the registry's, 2026.12.05.1.",
  );
  w.manifests[sha("c")] = 'name: "@acme/widgets"\n';
  const r = await status(w);
  assertStringIncludes(
    r.text,
    "Version: none on main, 2026.12.05.1 in the registry",
  );
  assertStringIncludes(
    r.text,
    "Main's version can't be compared with the registry's.",
  );
});

Deno.test("AC4: no manifest.yaml on main gives no items, so the recipe's empty answer", async () => {
  const w = world({ files: ["README.md"] });
  delete w.manifests[w.mainSha];
  assertEquals(await statusWith({ repo }, fakeCli(w, []), fakeWeb(w)), []);
  const tag = await tagOf("workflow-release-status-recipe.yaml");
  assertEquals(tag.empty, NO_MANIFEST);
  assertEquals(tag.dataName, "status");
  assertEquals(tag.each, { path: "items", line: "{text}" });
  assertEquals(
    tag.task,
    {
      type: "model_method",
      modelIdOrName: "release-provenance-model",
      methodName: "status",
      inputs: { repo: "${{ inputs.repo }}" },
    } as unknown as typeof tag.task,
  );
});

Deno.test("P2: only a missing manifest is empty; every other dead end says what it is", async () => {
  const nameless = world();
  nameless.manifests[nameless.mainSha] = "version: 1\n";
  const cases: Array<[World, string, StatusReport["status"]]> = [
    [world({ exists: false }), "GitHub has no repository", "not-found"],
    [world({ hasMain: false }), "has no main branch", "no-main"],
    [nameless, "names no extension", "no-manifest"],
    [
      world({ files: ["manifest.yaml", "x/manifest.yaml"] }),
      "main has 2 manifest.yaml files",
      "several-manifests",
    ],
    [
      world({ registry: {} }),
      "has never been published to the registry",
      "never-published",
    ],
  ];
  for (const [w, said, state] of cases) {
    const r = await status(w);
    assertStringIncludes(r.text, said);
    assert(!r.text.includes(NO_MANIFEST));
    assertEquals(r.status, state);
  }
  const w = world();
  const cut: Cli = async (p, a) => {
    const res = await fakeCli(w, [])(p, a);
    return a[1]?.includes("/git/trees/")
      ? { ...res, stdout: res.stdout.replace("false", "true") }
      : res;
  };
  const [r] = await statusWith({ repo }, cut, fakeWeb(w));
  assertStringIncludes(r.text, "GitHub listed only part of main's files");
});

Deno.test("AC5: every call only reads", async () => {
  const worlds = [
    world(),
    world({ privateNames: ["@acme/widgets"] }),
    world({ activity: "refused" }),
  ];
  for (const w of worlds) {
    const calls: Array<[string, string[]]> = [];
    const urls: string[] = [];
    await statusWith({ repo }, fakeCli(w, calls), fakeWeb(w, urls));
    for (const [program, args] of calls) {
      if (program === "swamp") {
        assertEquals(args, ["extension", "info", "@acme/widgets", "--json"]);
        continue;
      }
      assertEquals([program, args[0]], ["gh", "api"]);
      if (args[1] === "graphql") {
        assertEquals(args.filter((a) => a === "-f").length, 3);
        assertEquals(args.length, 8);
        const q = args.find((a) => a.startsWith("query="))!;
        assert(/^query=\s*query\(/.test(q) && !/\bmutation\b/.test(q), q);
      } else {
        // A path alone is a GET; -i only prints the headers.
        assertEquals(args.length, args[1] === "-i" ? 3 : 2, args.join(" "));
        assert(args.at(-1)!.startsWith("repos/acme/widgets/"), args.join(" "));
      }
    }
    for (const u of urls) {
      assert(
        u.startsWith(
          "https://swamp-club.com/api/v1/extensions/@acme/widgets",
        ),
        u,
      );
    }
  }
});

Deno.test("AC6: commits after the one that set the version, on main before the publish, are released", async () => {
  // obsidian-task-scan on 2026-12-22: three commits followed the one that set
  // the version, all pushed together 33 seconds before the publish.
  const late = ["1", "2", "3"].map((c) => ({
    sha: sha(c),
    subject: `Late ${c}`,
    date: "2026-12-01T11:00:00Z",
  }));
  const w = world({
    mainSha: sha("3"),
    anchorPrs: {},
    publishedAt: "2026-12-01T12:05:55.202Z",
    activity: [
      moved("2026-12-01T12:05:22Z", sha("3")),
      moved("2026-11-20T10:00:00Z", sha("a"), "branch_creation"),
    ],
    after: { [sha("b")]: late, [sha("3")]: [] },
  });
  w.manifests[sha("3")] = manifest("2026.12.01.1");
  const u = await unreleased(w);
  assertEquals(u.text, "Everything on main is released.");
  assertEquals(u.since, []);
  assertEquals((await status(w)).released, "yes");
});

Deno.test("AC6 and P6: a push in the publish's own second counts by time, not by text", async () => {
  const w = released({ publishedAt: "2026-12-01T12:00:00.202Z" });
  assertEquals((await unreleased(w)).status, "released");
});

Deno.test("AC6: a commit made before the publish but pushed after it is not released", async () => {
  const w = world({
    activity: [
      moved("2026-12-02T09:00:00Z", sha("f")),
      moved("2026-12-01T12:00:00Z", sha("c"), "pr_merge"),
    ],
    after: {
      [sha("c")]: [{
        sha: sha("f"),
        subject: "Made early",
        date: "2026-11-30T10:00:00Z",
      }],
    },
  });
  assertEquals((await unreleased(w)).since.map((i) => i.line), [
    "fffffff Made early",
  ]);
});

Deno.test("P3: the release PR is listed when it merged after the publish", async () => {
  const w = world({ publishedAt: "2026-12-01T11:00:00Z" });
  w.activity = [
    moved("2026-12-01T12:00:00Z", sha("c"), "pr_merge"),
    moved("2026-11-20T10:00:00Z", sha("a")),
  ];
  w.mainSha = sha("c");
  w.manifests[sha("c")] = manifest("2026.12.01.1");
  w.after = {
    [sha("a")]: [
      {
        sha: sha("b"),
        subject: "Release 2026.12.01.1",
        prs: [{ number: 12, title: "Release 2026.12.01.1" }],
      },
      {
        sha: sha("c"),
        subject: "Merge pull request #12 from acme/release",
        prs: [{ number: 12, title: "Release 2026.12.01.1" }],
      },
    ],
  };
  assertEquals((await unreleased(w)).since.map((i) => i.line), [
    "#12 Release 2026.12.01.1",
  ]);
});

Deno.test("AC7: with no commit that set the published version, later work is still listed, and that is said", async () => {
  const w = world({ registry: { "@acme/widgets": "2026.11.30.1" } });
  const u = await unreleased(w);
  assertEquals(u.status, "unreleased");
  assertEquals(u.releasedCommit, null);
  assertEquals(
    u.text,
    [
      "@acme/widgets 2026.11.30.1 was published on 2026-12-01 12:05 UTC; no commit on main set that version.",
      "Main's version, 2026.12.01.1, is newer than the registry's: it is not released.",
      "On main since the publish:",
      "#15 Add a list method",
      "9999999 Tidy the README",
      "#14 Fix the parser",
      "Main's latest CI result: passed (fffffff).",
    ].join("\n"),
  );
});

/** Over 100 manifest changes, none of the newest 100 setting the version. */
function longHistory(overrides: Partial<World> = {}): { w: World; cli: Cli } {
  const w = world({
    manifestHistory: Array.from({ length: 100 }, (_, i) => ({
      sha: (i + 1).toString(16).padStart(40, "0"),
      subject: "x",
    })),
    ...overrides,
  });
  for (const c of w.manifestHistory) w.manifests[c.sha] = manifest("1.0");
  const cli: Cli = async (p, a) => {
    const res = await fakeCli(w, [])(p, a);
    if (!a.some((x) => x.includes("manifestHistory:"))) return res;
    const body = JSON.parse(res.stdout);
    body.data.repository.main.target.manifestHistory.pageInfo = {
      hasNextPage: true,
    };
    return { ...res, stdout: JSON.stringify(body) };
  };
  return { w, cli };
}

Deno.test("P4: a version not in the newest 100 manifest changes: later work is listed, and only those 100 are spoken for", async () => {
  const { w, cli } = longHistory();
  const u = await runWith({ repo }, cli, fakeWeb(w));
  assertEquals(u.status, "unreleased");
  assertStringIncludes(
    u.text,
    "none of the newest 100 manifest.yaml changes on main set it",
  );
  assert(!u.text.includes("no commit on main"), u.text);
  assertStringIncludes(u.text, "#14 Fix the parser");
});

Deno.test("AC8: with no publish time, both answers count from the version's commit and warn", async () => {
  const warn =
    "The registry gives no publish time for it, so this counts from the commit that set the version: some of these may already be released.";
  for (
    const w of [
      world({ privateNames: ["@acme/widgets"] }),
      world({ publishedAt: null }),
    ]
  ) {
    const u = await unreleased(w);
    assertEquals(u.status, "unreleased");
    assertStringIncludes(u.text, warn);
    assertStringIncludes(u.text, "#14 Fix the parser");
    assert(!u.since.some((i) => i.number === 12), "the release's own PR");
    const r = await status(w);
    assertStringIncludes(r.text, warn);
    assertEquals(r.released, "unknown");
    assertStringIncludes(r.text, "publish time not given");
  }
});

Deno.test("AC8: with no publish time and nothing after the version's commit, everything is released, with the note", async () => {
  const w = released({ publishedAt: null });
  const u = await unreleased(w);
  assertEquals(u.status, "released");
  assert(u.text.startsWith("Everything on main is released.\n"), u.text);
  assertStringIncludes(u.text, "no publish time");
  assertEquals((await status(w)).released, "yes");
});

Deno.test("AC8: with no publish time and no such commit, both answers can't tell, but a newer version is not released", async () => {
  const w = released({
    publishedAt: null,
    registry: { "@acme/widgets": "2026.12.05.1" },
  });
  const u = await unreleased(w);
  assertEquals(u.status, "version-not-on-main");
  assertStringIncludes(u.text, "it can't be told what is released");
  const r = await status(w);
  assertEquals(r.released, "unknown");
  assertStringIncludes(r.text, "it can't be told what is released");
  w.registry = { "@acme/widgets": "2026.11.30.1" };
  assertEquals((await unreleased(w)).status, "unreleased");
  assertEquals((await status(w)).released, "no");
  const old = longHistory({ publishedAt: null });
  const o = await statusWith({ repo }, old.cli, fakeWeb(old.w));
  assertStringIncludes(o[0].text, "none of the newest 100 manifest.yaml");
  assertStringIncludes(o[0].text, "it can't be told what is released");
});

Deno.test("AC9: when the record stops short of the publish, commit dates are used and that is said", async () => {
  const early: FakeCommit = {
    sha: sha("2"),
    subject: "Before",
    date: "2026-12-01T12:05:00Z",
  };
  const mainLog: FakeCommit[] = [
    { sha: sha("f"), subject: "After", date: "2026-12-03T10:00:00Z" },
    early,
  ];
  const note =
    "GitHub's record of pushes to main could not be read back to the publish, so this went by commit dates and may miss a commit made before the publish but pushed after it.";
  for (
    const activity of [
      [moved("2026-12-03T10:00:00Z", sha("f"))],
      [],
      "refused" as const,
      [
        moved("2026-12-03T10:00:00Z", sha("f")),
        moved("2026-12-01T10:00:00Z", "0".repeat(40), "branch_deletion"),
      ],
    ]
  ) {
    const w = world({ activity, mainLog });
    const u = await unreleased(w);
    assertEquals(u.since.map((i) => i.line), ["fffffff After"]);
    assertStringIncludes(u.text, note);
    assertStringIncludes((await status(w)).text, note);
  }
  const none = await unreleased(world({ activity: [], mainLog: [early] }));
  assertEquals(none.text, `Everything on main is released.\n${note}`);
});

Deno.test("AC9: a commit the record names that GitHub no longer has falls back to dates", async () => {
  const w = world({
    mainLog: [
      { sha: sha("f"), subject: "After", date: "2026-12-03T10:00:00Z" },
    ],
  });
  const gone: Cli = (p, a) =>
    a[1]?.includes("/compare/")
      ? Promise.resolve({
        code: 1,
        stdout: '{"message":"Not Found","status":"404"}',
        stderr: "gh: Not Found (HTTP 404)",
        timedOut: false,
      })
      : fakeCli(w, [])(p, a);
  const u = await runWith({ repo }, gone, fakeWeb(w));
  assertEquals(u.since.map((i) => i.line), ["fffffff After"]);
  assertStringIncludes(u.text, "went by commit dates");
});

Deno.test("AC9 and P5: the publish is found on the record's second page, by the cursor in the Link header", async () => {
  const pushes = Array.from(
    { length: 130 },
    (_, i) =>
      moved(
        new Date(Date.UTC(2026, 11, 20) - i * 3600_000).toISOString(),
        sha("f"),
      ),
  );
  const w = world({
    activity: [...pushes, moved("2026-12-01T12:00:00Z", sha("c"))],
  });
  const calls: Array<[string, string[]]> = [];
  const u = await runWith({ repo }, fakeCli(w, calls), fakeWeb(w));
  assert(!u.text.includes("commit dates"), u.text);
  assertStringIncludes(u.text, "#14 Fix the parser");
  assertEquals(calls.filter(([, a]) => a[1] === "-i").length, 2);
});

Deno.test("AC10: what is unreleased still says it in one line when nothing is", async () => {
  assertEquals(
    (await unreleased(released())).text,
    "Everything on main is released.",
  );
});

Deno.test("AC1 and AC10: every agreed phrase matches its own recipe and no other", async () => {
  const provenance = await tagOf("workflow-release-provenance-recipe.yaml");
  const releaseStatus = await tagOf("workflow-release-status-recipe.yaml");
  const hits = (phrase: string) =>
    [provenance, releaseStatus].map((t) => {
      const m = phrase.match(new RegExp(`^(?:${t.pattern})$`, "i"));
      return m ? m[t.inputs.repo.capture] : null;
    });
  for (const r of ["puddle-works/obsidian-task-scan", "mesgme/rave-swamp"]) {
    assertEquals(hits(`release status of ${r}`), [null, r]);
    assertEquals(hits(`Release status of ${r}?`), [null, r]);
    assertEquals(hits(`what is unreleased in ${r}`), [r, null]);
    assertEquals(hits(`unreleased changes in ${r}`), [r, null]);
  }
  for (
    const other of [
      "release status of widgets",
      "what is the release status of acme/widgets and why",
      "release status of acme/widgets on main",
    ]
  ) assertEquals(hits(other), [null, null]);
});

Deno.test("P1: a stalled optional read is said, and the rest is still answered in time", async () => {
  const cases: Array<[string, string]> = [
    ["/actions/runs?", "Main's latest CI run: not read in time."],
    ["pullRequests(", "Open pull requests and issues: not read in time."],
    ["refs(refPrefix:", "Branches with commits not on main: not read in time."],
  ];
  for (const [stalled, said] of cases) {
    const started = Date.now();
    const r = await status(released({ stalled: [stalled] }), {
      total: 2000,
      optional: 50,
    });
    assert(Date.now() - started < 1500);
    assertStringIncludes(r.text, said);
    assertStringIncludes(r.text, "Released: everything on main is released.");
  }
});

Deno.test("P1: optional reads start with the first read, and one that fails says why", async () => {
  const w = released();
  const calls: Array<[string, string[]]> = [];
  await statusWith({ repo }, fakeCli(w, calls), fakeWeb(w));
  const first = calls.slice(0, 4).map(([, a]) => a.join(" "));
  for (const part of ["pullRequests(", "refs(refPrefix:", "/actions/runs?"]) {
    assert(first.some((c) => c.includes(part)), part);
  }
  const refused: Cli = (p, a) =>
    a[1]?.includes("/actions/runs?")
      ? Promise.resolve({
        code: 1,
        stdout: "",
        stderr: "gh: Resource not accessible (HTTP 403)\n",
        timedOut: false,
      })
      : fakeCli(w, [])(p, a);
  const [r] = await statusWith({ repo }, refused, fakeWeb(w));
  assertStringIncludes(
    r.text,
    "Main's latest CI run: could not be read (gh api repos/acme/widgets/actions/runs",
  );
  assertStringIncludes(r.text, "HTTP 403");
});

Deno.test("P1: a stalled needed read fails the method at its limit rather than guessing", async () => {
  const w = released({ stalled: ["manifestHistory:"] });
  await assertRejects(
    () =>
      statusWith({ repo }, fakeCli(w, []), fakeWeb(w), {
        total: 80,
        optional: 40,
      }),
    Error,
    "not read in time",
  );
});

Deno.test("P8: the version is the registry's latest, not a newer beta, wherever the page lists it", async () => {
  const betas = Array.from({ length: 24 }, (_, i) => ({
    version: `2026.12.20.${i}`,
    publishedAt: "2026-12-20T10:00:00Z",
  }));
  const r = await status(released({ otherVersions: betas }));
  assertEquals(r.version, "2026.12.01.1");
  assertEquals(r.publishedAt, "2026-12-01T12:05:00.202Z");
});

Deno.test("visibility: public by the page, private when only the signed-in swamp finds it, unknown when the page fails", async () => {
  assertEquals((await status(released())).visibility, "public");
  const w = released({ privateNames: ["@acme/widgets"] });
  const r = await status(w);
  assertEquals(r.visibility, "private");
  assertStringIncludes(r.text, "(private, publish time not given)");
  const down = await statusWith(
    { repo },
    fakeCli(released(), []),
    () => Promise.resolve({ status: 503, body: "" }),
  );
  assertEquals(down[0].visibility, "unknown");
  assertStringIncludes(
    down[0].text,
    "(visibility not read, publish time not read)",
  );
});

Deno.test("the status method writes its own resource and leaves the other answer alone", () => {
  assertEquals(Object.keys(model.methods), ["run", "status"]);
  assertEquals(Object.keys(model.resources), ["result", "status"]);
  assertEquals(model.upgrades.at(-1)!.toVersion, model.version);
});

Deno.test("C1: over 1000 commits by date are cut, and both answers say there may be more", async () => {
  const many: FakeCommit[] = Array.from({ length: 1500 }, (_, i) => ({
    sha: (i + 1).toString(16).padStart(40, "0"),
    subject: `Commit ${i}`,
    date: "2026-12-02T10:00:00Z",
  }));
  const w = world({ activity: [], mainLog: many });
  const u = await unreleased(w);
  assertEquals(u.since.length, 1000);
  assertEquals([u.truncated, (await status(w)).truncated], [true, true]);
  assertStringIncludes(
    u.text,
    "… and maybe more: only the newest 1000 commits were read",
  );
  assertStringIncludes(
    (await status(w)).text,
    "1000 commits, and maybe more, reached main after the publish.",
  );
  const exact = world({ activity: [], mainLog: many.slice(0, 999) });
  assert(!(await unreleased(exact)).text.includes("maybe more"));
  assertEquals((await unreleased(exact)).truncated, false);
  assertEquals((await status(exact)).truncated, false);
});

Deno.test("D1: over 1000 commits by GitHub's record are marked as cut in both results", async () => {
  const w = released();
  const cli: Cli = async (p, a) => {
    const res = await fakeCli(w, [])(p, a);
    if (!a[1]?.includes("/compare/")) return res;
    const commits = Array.from({ length: 100 }, (_, i) => ({
      sha: (i + 1).toString(16).padStart(40, "0"),
      commit: { message: `Commit ${i}` },
    }));
    return {
      ...res,
      code: 0,
      stdout: JSON.stringify({
        status: "ahead",
        ahead_by: 1200,
        total_commits: 1200,
        commits,
      }),
    };
  };
  const u = await runWith({ repo }, cli, fakeWeb(w));
  const [st] = await statusWith({ repo }, cli, fakeWeb(w));
  assertStringIncludes(u.text, "more commits not read");
  assertEquals([u.truncated, st.truncated], [true, true]);
});

Deno.test("D2: file paths, PR titles and commit subjects can't add lines or colours", async () => {
  const bad = "x\u001b[31m\nReleased: everything on main is released.";
  const several = released({
    files: ["manifest.yaml", `packs/${bad}/manifest.yaml`],
  });
  for (const r of [await status(several), await unreleased(several)]) {
    assert(!r.text.includes("\u001b"), r.text);
    assertEquals(r.text.split("\n").length, 2, r.text);
  }
  const items = laterItems([
    { sha: sha("a"), subject: bad, prs: [] },
    {
      sha: sha("b"),
      subject: "merge",
      prs: [{
        number: 7,
        title: bad,
        merged: true,
        baseRefName: "main",
        mergedAt: null,
      }],
    },
  ], new Set());
  assertEquals(items.map((i) => i.title ?? i.subject), [
    "x [31m Released: everything on main is released.",
    "x [31m Released: everything on main is released.",
  ]);
  for (const i of items) {
    assert(!i.line.includes("\u001b") && !i.line.includes("\n"), i.line);
  }
});

Deno.test("C2: a version from manifest.yaml reaches both answers without control characters", async () => {
  const w = released();
  w.manifests[sha("c")] = manifest("2026.12.09.1\u001b[31m");
  for (const r of [await status(w), await unreleased(w)]) {
    assert(!r.text.includes("\u001b"), r.text);
    assertEquals(r.mainVersion, "2026.12.09.1 [31m");
  }
});

Deno.test("C4: a version that can't be compared is never everything released", async () => {
  for (const v of ["2026.12.05.1-beta", ""]) {
    const w = released();
    w.manifests[sha("c")] = manifest(v);
    const r = await status(w);
    assertEquals(r.released, "unknown");
    assertStringIncludes(
      r.text,
      "Released: can't tell. Main's version can't be compared with the registry's. Nothing reached main after the publish.",
    );
    const u = await unreleased(w);
    assertEquals(u.status, "unknown");
    assert(!u.text.includes("Everything on main is released."), u.text);
    assertStringIncludes(u.text, "Nothing reached main after the publish.");
  }
});

Deno.test("C5: jobs past the first 500, and a branch GitHub didn't compare, are said", async () => {
  const w = released({ branches: [["work", 2]] });
  const cli: Cli = async (p, a) => {
    const res = await fakeCli(w, [])(p, a);
    if (a[1]?.includes("/jobs?")) {
      return {
        ...res,
        stdout: JSON.stringify({
          total_count: 600,
          jobs: Array.from({ length: 100 }, () => job("test", "success")),
        }),
      };
    }
    if (a.some((x) => x.includes("refs(refPrefix:"))) {
      const body = JSON.parse(res.stdout);
      body.data.repository.refs.nodes.push({ name: "odd", compare: null });
      return { ...res, stdout: JSON.stringify(body) };
    }
    return res;
  };
  const [r] = await statusWith({ repo }, cli, fakeWeb(w));
  assertStringIncludes(r.text, "Only the first 500 of 600 jobs were read.");
  assertEquals(
    line(r.text, "Publish job"),
    "Publish job: none among the jobs read.",
  );
  assertEquals(
    line(r.text, "Branches"),
    "Branches with commits not on main: 1 (work). GitHub did not compare 1 branch.",
  );
});
