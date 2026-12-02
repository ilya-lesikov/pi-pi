---
name: pp-feature-rules
description: For a worker handed a feature to build or extend — "add X", "implement Y", "support Z", "add tests for". Covers checking it is not already there, mirroring the closest existing feature, wiring it in everywhere, tests, and what to report. The main agent loads pp-feature-work instead and passes this one to the workers it hands a feature.
audience: any
---

## Before you write

- Search for the capability under several names. Features are often half-built under another name or behind a flag. If it already exists, report that instead of building it again.
- If existing software already does the whole job (a tool, a library, a service), report it before building the thing from scratch.
- Find the existing feature closest in behaviour, not in filename, and trace it end to end: entry point, data shape, error handling, config keys, tests and docs. Mirror its spelling, casing, error shape and test layout.
- List every place the feature must be wired in (registration, config schema, help text, docs, changelog, completion, migrations), and cover each one or say in your report which you left out.

## Shape

- Build the design your brief describes, in the shape the next change can extend. A bigger diff is not a cost in itself.
- When what you find does not fit the brief's design, or the proper version is substantially bigger than the brief implies, stop and report the options with their size instead of building a bigger design.
- Take user-facing values (names, flags, config keys, defaults, error messages, output shape) from the brief. List every one you had to decide yourself, and give each default you chose its tradeoff in one line: what it costs whoever relies on it, and why it is still the right one.

## Tests

- Write the test before the code where a test is feasible, and watch it fail for the reason you expect.
- Test behaviour through the surface the user touches, with the cases the closest existing feature's tests cover plus the edge cases of yours.
- Where no automated test is feasible, verify it the way your brief says and report exactly what you ran.

## Report

- What you built, the existing feature you mirrored (`path:line`), and where you deliberately differ from it.
- Every user-visible value you decided on your own.
- What the tests cover and what they do not.
