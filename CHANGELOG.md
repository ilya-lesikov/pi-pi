# Changelog

Changes to pi-pi per release, grouped as commits were made. Version headings match `package.json`, so the host can show a release's entries after an update.

## [1.19.0] - 2026-12-11

### Changed
- workers batch independent tool calls, and explore workers only locate
- twins send the main agent's prompt cache key to OpenAI
- add bug-fix and feature rules that workers can be given
- start a worker as a twin of the main agent's conversation
- say what a worker brief carries, and send review fixes back to the same worker
- remind the main agent of free worker slots while checklist items are unstarted
- always preload the code rules into task workers
- give workers the project's AGENTS.md and CLAUDE.md context
- start queued workers at least two seconds apart
- show worker slot counts in spawn results and worker updates
- end agent_wait on any worker's result or question, not only the listed ones
- add pp-docs-work for writing and updating user documentation
- summarize the oldest prose before it outgrows the window, and compact in chunks
- remind the agent to use edit when bash rewrites files in place
- trust a git worktree whose main checkout pi trusts
- ask_user and confirm ask at the end of the turn, under the final message
- pp- skill names, pi's skill folders, and extending or replacing pi-pi's skills in /pp
- offer the quick agent to bb for thread titles and commit messages
- answer one prompt on the quick model with pi -p --pp-agent quick
- add the quick agent role for one-shot text tasks
- pi-pi's status line, cards and /pp menu in bb
- fold images a few user messages old, attached ones included
- stop hung bash commands in the main agent and workers
- show ask_user, confirm and worker questions as bb plugin forms
- add a bb plugin showing pi-pi's tasks and workers
- mirror tasks and workers into bb thread storage
- move the worker picker shortcut from ctrl+n to alt+w
- say what the main agent is doing in the footer, and show other extensions' statuses
- pick and act on a worker with ctrl+n
- redesign the task and worker panels as fixed sections
- show the task list in task tool results, and as Paseo's todo card
- honour the model pi was started with, including models pi-pi provides
- keep autonomous work inside the host's turn outside the terminal
- keep worker transcripts and show workers in hosts outside the terminal
- make /pp reports, workers and menus work outside the terminal
- redesign ask_user for every host and add a confirm tool
- route pi-pi notices to a surface every host shows
- replace the vendored pi-lsp with a built-in lsp tool
- replace the vendored pi-ask-user with a built-in ask_user
- replace the vendored pi-tasks with built-in task tools
- let the parent judge workers by their current step instead of limits
- run subagents on pi-pi's own non-blocking workers
- rebuild the bundled skill catalog around kinds of work
- preload shareable skills into subagent spawns
- bundle a feature-work skill grounded in real-world implementations
- name the provider in the footer and flag paid LLM API turns
- route roles through model slots and an ordered provider list
- pass a search objective through to Exa
- make the review skill commission reviews rather than write them
- let a reviewer be assigned one scope of a larger change
- bundle the review skill
- make skill-work native to pi-pi and mandate a cold review
- make skill-work settle host coupling before searching
- route GPT work through a personal ChatGPT subscription
- turn the subscription tiers on by default and route astra like any other family
- carry the learned byte-to-token ratio across processes
- fold only tool results, never their arguments
- steer shelled-out searches to ripgrep
- merge skill derivation into skill-scout, and make references reachable
- add a skill-scout that reads candidates before recommending them
- report what the session is actually running in the doctor
- install the binaries the agent is told to prefer
- make reviewers examine the premise, not only the diff
- name the call a fold notice stands for
- empty a request of its images when the provider refuses its size
- hold a prompt's images to a budget the token one cannot see
- encode a tool result image at the quality a screenshot needs
- ask the flant gateway to pin a session to one upstream
- shrink tool result images to the size the model will use
- ask Anthropic to hold the prompt cache for an hour
- report what each fold rewrote, not just what it saved
- raise pi's provider retry ceiling when the user has set none
- inherit mid-conversation effort now that the gateway carries its betas
- resume a rate-limited worker on the tier the fallback moved to
- route around a rate limit on a tier other than the subscription
- default every on-demand pool to Astra Pro and latest Fable
- classify GPT Astra as its own top-tier family
- expose fold headroom and depth, and report dangling signatures
- let a multi-question ask be walked, and say where in it you are
- replace summarizing compaction with prompt folding
- re-read a folded call from the session, and size the prompt from what it costs
- hold the prompt in the model's window by folding old tool calls

### Fixed
- skills separate bugs from design decisions, weigh ready-made tools first, and state the tradeoff of each default
- release agent_wait on any news the parent has not seen, once per news, and space new workers' first prompts
- twins copy the request as sent, size it with the main agent's tools, and know they are twins
- keep twins' calibration, seed and routing true to the main agent's request
- skills prefer proper root fixes, decide review fan-out up front, and hand users one diagnostic script
- plain wording, proper fixes over workarounds, and fewer repeated questions in the main prompt
- renew a ChatGPT login the server rejected before its stored expiry
- keep workers alive under bb, recover their results after a restart, and retry a worker's transient provider error
- count queued workers apart from running ones in the bb Workers card
- keep a question open through other bb threads' messages and bb's notices
- check workload and timers before an expensive performance run
- make reviewers say that test discrimination was not verified by a run
- start unblocked independent work instead of idling with it in the checklist
- list hidden child threads too, and keep git's non-repository variables when checking a worktree
- let an in-run continuation claim a queued one of the same text in either visibility
- compare the worktree folders, not their .git files, when checking the link back
- narrow the in-place edit match and promise only what edit does everywhere
- count only children that will report back, queued ones included, as awaited
- carry a parked reroute into the failed run, and end the run when the request has to wait
- ask git about the transcript folder itself, which no rule can re-include from
- trust a worktree only when both ends of its git link agree, and ignore GIT_* overrides
- leave what a request or issue leaves open to the user in pp-feature-work
- outside the terminal, reroute a rate-limited request inside the failed run so hosts do not report it failed
- let a turn that only waits for child threads end without an automatic continuation
- ask git whether .pp/workers is ignored before warning that it is not
- read pi 1.4's retry lists, and leave its new spent-quota markers alone
- hold tools for a carried answer until a copy of it is in the run
- decide on a steered answer left after its run by what the next run does, and cover pi's gateway payload
- restore pi-pi's prompt only where providers put the system prompt, and confirm an answer's run by its message
- keep a steered answer that a stopped run never took in
- hold tools for an answer steered after a compaction, and confirm an answer's run by its start
- keep pi-pi's system prompt in runs pi starts from a message, and start answer runs that way
- let the quick agent's kill test report the grandchild only once it ignores SIGTERM
- settle the skills review's last minor findings
- settle the skills review's second round
- settle the skills review's findings
- wait for kills already under way when the quick agent's bb service stops
- keep the quick agent's status through bb timeouts, and wait out the kill on shutdown
- end every run of the quick agent's bb service, including on shutdown
- exit the quick agent on a failed request or start instead of retrying or falling back
- install the bb plugin on stable bb 0.46.1
- start next to another extension that replaces bash
- build the bb plugin release with bb's command line, not the desktop app
- index attachments sharing an id without copying
- resume a main request once per interruption, checked when it resumes
- end a worker's pending retry on resume, and resume a stopped main request once
- replay folded attachments in one pass
- never run a bb command already reported as not run
- let Stop, Kill and the recovery deadline cancel a worker's pending retry
- copy notices raised during a run into bb's chat while pi-pi's menu is open
- keep pi-pi's bb menu from holding the agent while it works
- keep the user's cancel of a bb form over a reply typed after it
- keep the full-output path when a stopped bash call returns early
- name an attachment by its timestamp alone, folding those that share it together
- retry a rate-limited worker in place when the model switch it waited for fails
- age images by their place in the conversation, and name each attachment apart
- return a stopped bash call even when something it started survives
- keep an untrusted project's settings from choosing workers' packages
- make pi-pi's menu reachable in bb, from a labelled button
- keep a submitted bb form's answer, and fall back when bb refuses a form
- keep pi-pi's bb bridge to its own thread and run each command once
- keep tests from reaching the app they are run from
- keep worker updates out of bb's chat
- switch models on a rate limit instead of waiting out pi's retries
- show only the running tool's name in the footer status
- answer a multi-select ask_user with the option picked in host dialogs
- keep the bb bridge to the thread's own pi and survive failing commands
- select workers in the panel itself instead of an overlay
- keep the tool started under a dialog for when the dialog closes
- count overlapping dialog reports in the footer status too
- hide worker screens by dialog balance so swapped prompt reports cannot strand them
- keep the picker within short terminals and the question status while another tool's dialog is open
- step worker screens aside for questions instead of closing them
- close worker screens top-down when a question opens, and guard todo only under Paseo
- fit the worker picker to its overlay and close it before a question opens
- keep the worker picker alive under other dialogs, and tighten the footer status
- acknowledge a worker's failure only once that failure was opened
- keep a --model session through settings changes, and show stopped workers as stopped
- keep the status, picker and panels honest under live changes
- report each worker run to Paseo with its own status and file, in order
- reserve transcript names in flight, keep Submit first, and bound confirm details
- hold for undecided recoveries, deliver silent results outside the terminal, and rotate resumed transcripts
- stop re-holding for a silent worker, and keep dangerous confirms from being auto-approved
- close the host-compatibility gaps the first review found
- mark recall hits that matched only on their files
- let provisioning install a tool shipped as a bare binary
- keep the worker panel inside its row and width budget
- survive a file closing mid-wait and a failing taskkill in lsp
- keep lsp results tied to the file's current content
- keep hung-request recovery off parallel tools and on the submit reminder
- recover model requests that hang without failing
- re-send a dropped worker update only once the root run has settled
- close the delivery and wait gaps review found in workers
- let the current request's wait replace a stale one on the same pause
- keep subscription recovery and waiting requests consistent
- close routing gaps found in review
- raise the spoofed Claude Code version to one that supports opus-5-5
- stop folding from hiding a live tool call in a discarded turn
- recapture the model catalog when a tier's credential appears mid-session
- drop the author-email tiebreaker from the review skill
- correct what skill-work claims about subagents and reading
- check independent provider credentials even when the gateway is off
- renew an expired ChatGPT credential instead of disabling the tier
- treat the ChatGPT subscription's quota wording as a rate limit
- declare host-provided typebox as a peer, not a dependency
- keep a dying CBM daemon from taking pi down with it
- keep a fold ceiling above the floor it can never fold past
- let a call leave a turn that also carries prose
- carry a session past a model refusal instead of losing the turn
- stop paying for every skill description twice
- let a host binary outrank a provisioned one
- make provisioning work on the platform it was written for
- land a provisioned binary across filesystems
- drive the task reminder from observed work, not turn count
- detect LSP servers with the lookup Windows actually has
- hold the oversized-request recovery to what it can actually change
- hold an unreadable image header to the patch budget too
- stop a new user turn from rewriting the prompt on its own
- say where an expanded recall entry was cut
- let the hour-long cache be turned back off mid-session
- bound what a session recall hands back
- take a sub model's window from pi's catalog, not the fallback
- refuse a fold that cannot pay for the cache miss it causes
- let a folded argument go whole rather than severed
- hold a user's answer out of the fold
- stop a keyless web tier locking every worker out
- hold the retry patch to the pi users actually run
- retry a turn the gateway closed with 499
- let a question be answered instead of processed
- let a model declare what an image costs it
- count a Copilot turn as flat-rate in usage
- fold the reasoning of a turn that made no tool call
- count an image by what it costs, not by the base64 carrying it
- point recall at the tool that can actually reach a dropped call
- stop the prompt ceiling climbing with the calls a session makes
- stop the phases competing with the autonomy constraint
- age out completed tasks individually instead of as a batch
- show why a spawn was rejected instead of inventing a turn limit
- close the remaining races around resumed workers and parked switches
- queue parked model switches instead of replacing them
- make a resumed worker stoppable, awaitable and correctly attributed
- stop advertising model and thinking when the host pins them
- rebuild worker definitions when the provider tier moves
- honor a pool name the roster renamed under the caller
- name pool agents by model instead of provider
- make the message before the ask mandatory, not optional
- require the written proposal alongside the ask, not inside it
- bar astra from copilot promotion without overriding a copilot pin
- keep Astra off Copilot so the pools get the SKU they ask for
- stop inheriting a beta the gateway will not carry
- let folding reach the signature, not just the reasoning it certifies
- calibrate on the raw estimate, not on the corrected one
- name the fold fraction for what it keeps, and scale the diagnostic
- size the fold headroom in tokens, not as a share of the window
- let subscription Claude models report their thinking
- address review findings across the fold, recall, ask and policy paths
- keep unmanaged output and oversized widgets off the rendered screen
- make answering the user's question end the turn, not precede the work
- carry on after a provider refuses a request under its usage policy

## [1.18.0] - 2026-12-11

## [1.17.0] - 2026-10-26

## [1.16.0] - 2026-10-26

## [1.15.1] - 2026-10-22

## [1.15.0] - 2026-10-22

## [1.14.0] - 2026-10-21

## [1.13.0] - 2026-10-16

## [1.12.0] - 2026-10-15

## [1.11.0] - 2026-10-02

## [1.10.0] - 2026-09-26

## [1.9.0] - 2026-09-24

## [1.8.0] - 2026-09-21

## [1.7.0] - 2026-09-21

## [1.6.0] - 2026-09-20

## [1.5.0] - 2026-09-18

## [1.4.0] - 2026-09-16

## [1.3.0] - 2026-09-11

## [1.2.0] - 2026-09-10

## [1.1.0] - 2026-09-10
