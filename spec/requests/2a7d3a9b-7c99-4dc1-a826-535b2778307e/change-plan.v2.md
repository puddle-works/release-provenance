# Change plan: release-provenance, spec version 1 to 2

Request: http://127.0.0.1:3002/requests/2a7d3a9b-7c99-4dc1-a826-535b2778307e

Why it changed: The second example phrase named puddle-works/capture, which GitHub does not have; it now names the real repository, puddle-works/puddleworks-capture. Nothing else changed.

## What changed

- recipe.examples, added: unreleased changes in puddle-works/puddleworks-capture
- recipe.examples, removed: unreleased changes in puddle-works/capture

## What it affects

- recipe.examples: spec/app-spec.json's recipe now follows it. Widen or narrow the recipe workflow's pattern; readiness checks each phrase again.

## Every revision

- Agree with the user any change to inputs, settings, output or delivery in spec/app-spec.json; do not guess.
- Update the app's section of CLAUDE.md (purpose, inputs, settings, out of scope) and the README to match.
- Keep release-provenance.app-definition.json, at the repo's root, in step with the app's settings: it lists each one and whether it is secret, ships in the package (the manifest's additionalFiles), and readiness checks it against the type. An app built before app definitions has none: write it as docs/contracts/app-definition.md in the Factory says, and list it in additionalFiles.
- Bump the manifest's version.
- Change the finished code only where this plan says; keep everything else as it is.
