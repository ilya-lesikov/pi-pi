---
name: pp-docs-work
description: Load BEFORE writing or updating documentation that users read — a README, a guide, a migration guide, reference pages, docs for a feature you just built, an article's technical facts — "update the README", "document this", "write a migration guide", "fix the docs", "add docs for X", "обнови README", "напиши доку", "гайд по миграции". Covers deciding what the page covers and leaves out, documenting only current behaviour, checking every example against the code, keeping translations in step, and having a cold reader test it. Not for code comments, commit and PR text, or changelogs and release notes (pp-git-work); reviewing a finished doc is pp-review, with this skill for what the page should say.
---

Documentation mostly goes wrong by saying too much. The corrections maintainers make to an agent's docs are mostly deletions: the history of a removed version, a field nobody needs to set, an internal file path, a section about a feature that was never meant for this audience. Decide what the page is for before writing a line of it, and check every claim it makes against the code.

## Decide what the page covers

- Name the reader and the task they come with: installing, migrating, looking up a flag, deciding whether this tool fits.
- Write down what the change covers and what it leaves out before drafting, from the request, the card, and the existing page. "Add what is missing" is not a scope: list the features and sections, and put deprecated, internal and rarely used ones on the leave-out side unless the request names them. When what belongs is genuinely unclear and the answer changes the page, ask once, with the list.
- An existing page keeps its structure, voice and order. Change what is wrong or out of date; do not restructure, re-voice or "improve" the parts nobody asked about. A maintainer who has to say "return how it was" is undoing your diff.

## Document what is, not how it got here

- Describe the current behaviour of the release the page is for (on a versioned docs site, the version you are editing) as if it had always been so. No "since 2.85", no "in earlier versions", no early or withdrawn versions, no changelog in the page — unless the page is itself a migration guide or a changelog.
- A migration guide lists what the reader must do, in the order they do it, for the version they are moving to. Each step says what changes for them and how to check it worked. Do not recommend a path the project is about to close (a gated preview, a deprecated flag) as the way through.
- Name versions only where the reader needs one to act ("requires Kubernetes 1.30 or later"). "Upgrade to the latest version" ages better than a number.
- Leave out implementation detail the reader does not act on: internal components, source file paths, sample files in the repository, Go or library API changes in user docs.

## Examples are claims

- Every example is the smallest one that works: only the fields the reader must set, defaults left out, values a reader would really use. Each extra line is something the reader will think they need.
- Check each one against the code before it goes in: required versus optional fields from the schema or the parser, defaults from the code, flag names from the CLI definition. An example copied from tests, samples or another page is unchecked until you checked it. Run it where you can, in a disposable environment and never on the user's cluster or machine without asking (pp-ops-work); say which ones you could not run.
- Commands and output in the page match what the current build prints. Re-run them rather than editing old output by hand.

## Keep it in step

- When the project keeps the same page in several languages, change all of them in the same change, with the same structure. A translation you cannot write well is flagged in the report, not left silently stale.
- Search for other pages that state the same fact (the README and the site, a reference page and a guide) and update them together, or say which ones disagree.
- Follow the project's docs tooling: its build, link checker and preview. Build the site when the project has one, and fix the warnings your change introduced.

## Let a cold reader test it

- For a new page or section, or a change to what the reader must do, give the finished page, and nothing else, to a fresh subagent with three to five questions the target reader would come with ("how do I install it into my existing cluster?"), and ask it to answer from the page alone and name what was unclear or assumed. A reviewer who has read your context finds what you meant, not what you wrote.
- Fix the gaps it finds by changing the page, then re-ask the questions it got wrong. A one-line correction, a deletion or a typo needs no cold reader.

## When the user writes it

- A page or an article the user is writing themselves gets facts, an outline, examples and checks from you, not rewritten prose. Once they say the style is theirs, keep to that for the rest of the work.
- Review comments on a draft are applied as asked, one by one; a comment phrased as a question ("is this the best namespace?") is answered before anything is changed for it.
- What the maintainer deleted stays deleted: when told "don't mention X", remove it, do not paraphrase it back elsewhere on the page, and do not reintroduce it in a later edit.

## Report

- What the page now covers and what it deliberately leaves out, the examples you checked and how, the ones you could not run, the cold reader's questions and what changed because of them, and other pages that still state something different.
