# Change plan: release-provenance, for another request

Request: Extension repo release status and health (version 2)

http://127.0.0.1:3002/requests/b382c32a-44f4-4a34-997e-03cddb30f1f9

release-provenance is already built. This request changes it; it does not replace it, and everything the app does for the requests before this one must keep working.

## What the request asks for

Problem: To know whether an extension repo's merged work was actually released, I check its published and registry version, main's CI and publish job, open PRs and issues and unmerged branches by hand with gh run list, gh run view logs, swamp extension version and info, and the GitHub tools. It takes several tools per repo and it is easy to miss a failed publish job.

Desired outcome: A new version of @puddleworks/release-provenance with a second read-only method and recipe that for one extension repo report the manifest version on main, the registry's latest version and visibility, the outcome of main's latest CI run and publish job, open PRs and issues, unmerged branches, and whether main has work that is merged but not released. The recipe answers "release status of puddle-works/obsidian-task-scan" without calling a model. The same release corrects the extension's existing answer, "what is unreleased in OWNER/REPO", which today can list commits that were already published. Both answers use one rule: what reached main after the registry's publish time is not released.

In scope:

- One GitHub repo with a manifest.yaml for a swamp extension at the root of main, such as puddle-works/obsidian-task-scan or mesgme/rave-swamp
- The version in manifest.yaml on main and the registry's latest version and visibility for the extension it names
- main's latest CI run from a push (not a scheduled run): status, conclusion, head SHA, and each job's conclusion, with the publish job's outcome called out, or that the run has no publish job. A publish job that passed may have been a dry run, so whether work is released is decided from the registry, never from that job
- Counts and lists of open PRs and open issues, and branches with commits not on main
- Whether main has work that is not released: always yes when main's version is newer than the registry's; otherwise yes when commits reached main after the registry published its latest version
- When a commit reached main is taken from GitHub's record of pushes and merges to main. Where that record does not go back to the publish, the commit's own date is used and the answer says so. Known limit of the date: a commit made before the publish but pushed after it is missed
- When the registry gives no publish time (as for a private extension): the answer says so and counts from the newest commit on main that set the published version, saying that some of those commits may already be released. When no commit on main set that version either, it says it can't tell. A newer version on main is still reported as not released
- The existing answer "what is unreleased in OWNER/REPO" uses the same rule. This replaces the rule request #153 agreed, which counted from the commit on main that set the published version. That commit is still named when there is one; when there is none, the answer says so and still lists what reached main after the publish. The rest of that answer, its phrases and its empty answer stay as they are

Out of scope:

- Running tests: the answer reports CI, it does not rerun checks
- Releasing or republishing (#96)
- Registry name availability and collective scorecards (#128, #106)
- Repos across a whole owner (#100)
- Repos with several manifest.yaml files (reported as not supported, as today)
- Comparing the published files with main's

Constraints:

- Read-only: it changes nothing but its own swamp data
- Answered without calling any model
- Uses the caller's existing GitHub and registry sign-in, and may read the registry's public pages without one; credentials are never recorded

Assumptions:

- The caller's gh sign-in can read the repo, including private ones

## Acceptance criteria

- AC1: Asked "release status of puddle-works/obsidian-task-scan", it answers main's manifest version, the registry's latest version and visibility, main's latest CI conclusion and publish job outcome, open PR and issue counts, unmerged branches, and whether merged work is unreleased
- AC2: When main's publish job failed, the answer says so and names the failing job; when main's latest CI run has no publish job, it says that
- AC3: When the manifest version on main is newer than the registry's latest version, the answer says merged work is not released
- AC4: A repo without a manifest.yaml on main is answered "That repo has no extension manifest on main."
- AC5: It writes nothing outside swamp data
- AC6: When main and the registry have the same version, only commits that reached main after the publish time count as not released: commits after the one that set the version but on main before the publish are not listed, in either answer
- AC7: Asked "what is unreleased in mesgme/rave-swamp", where no commit on main set the published version, it lists what reached main after that version was published, and says no commit on main set it
- AC8: When the registry gives no publish time, both answers say so, count from the commit that set the published version and say some of those commits may already be released; with no such commit, they say it can't be told
- AC9: When GitHub's record of pushes does not go back to the publish, the answer says it went by commit dates and may miss a commit made before the publish but pushed after it
- AC10: "what is unreleased in" and "unreleased changes in" still answer, with "Everything on main is released." when nothing is unreleased

## Phrases to answer

- "release status of puddle-works/obsidian-task-scan": For @puddleworks/obsidian-task-scan: version on main and on the registry, visibility, main's latest CI and publish job outcome, open PRs and issues, unmerged branches, and whether merged work is unreleased.
- "release status of mesgme/rave-swamp": The same for mesgme/rave-swamp: main and registry versions, CI and publish job, open PRs and issues, unmerged branches and unreleased work.

With nothing to show, the answer is: That repo has no extension manifest on main.

## The app as it is

Purpose: For a GitHub repository whose root manifest.yaml names a swamp extension, find the extension's latest published version and the newest commit on main that set it, and list what is on main after that commit and not yet released.

Out of scope today:

- Publishing, tagging or bumping versions
- Repositories with several manifests or no manifest.yaml at the root (reported as not supported)
- Comparing packed archive contents (a separate request)

## What it affects

- Agree with the user any change to the purpose, inputs, settings, output, out of scope or delivery in spec/app-spec.json; do not guess. Something this request puts in scope may be on the app's out-of-scope list today: agree taking it off.
- Write a test (or a manual check) for each acceptance criterion first. The reviewer maps them in spec/requests/b382c32a-44f4-4a34-997e-03cddb30f1f9/acceptance.json; the requests before this one keep their own maps.
- A phrase needs a recipe that answers it: a recipe workflow of its own for a new method, listed in the manifest, or a wider pattern on one that is there. Readiness checks this request's phrases, and its build result reports the recipes that answer them.
- Update the app's section of CLAUDE.md (purpose, inputs, settings, out of scope) and the README to match.
- Keep release-provenance.app-definition.json, at the repo's root, in step with the app's settings: it lists each one and whether it is secret, ships in the package (the manifest's additionalFiles), and readiness checks it against the type. An app built before app definitions has none: write it as docs/contracts/app-definition.md in the Factory says, and list it in additionalFiles.
- Bump the manifest's version.
- Change the finished code only where this request needs it; keep everything else as it is.
