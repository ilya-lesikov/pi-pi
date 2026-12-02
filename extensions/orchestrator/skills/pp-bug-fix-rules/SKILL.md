---
name: pp-bug-fix-rules
description: For a worker handed a fix — something that behaves wrongly, a crash, an error, wrong output, a regression, a flaky test, something that got slow. Covers settling that it is a bug, reproducing it first, the root cause, the regression test, measuring performance, and what to report. The main agent loads pp-bug-work instead and passes this one to the workers it hands a fix.
audience: any
---

## Settle that it is a bug

- Behaviour that surprises you may be a decision: an unsupported input, a deliberate default, a limitation the docs or history state. Call it a bug only on evidence that it was not intended (a contradicting doc or test, an issue, a commit that broke it, behaviour the code plainly tries and fails to achieve), and say which. Otherwise report it as "behaves this way, possibly by design", with what you found, and do not change it.
- The same goes for blaming a third party: "their hack" needs the upstream source or spec it departs from.

## Reproduce before you theorise

- Get a fast, deterministic pass/fail signal before forming any hypothesis: a failing test, a script, or a command and its output.
- Use the reported inputs, versions and environment first. Shrink the reproduction only after it has failed once.
- When it will not reproduce, list what you tried and how your environment differs. "Cannot reproduce" with no list is not a finding.
- For an intermittent failure, raise the failure rate (loop, parallel, load, perturbed timing) and measure it before and after the fix. One green run proves nothing.

## Find the root cause, not the place it surfaced

- Write down two or three competing hypotheses, and design each check to tell them apart.
- Trace the bad value backwards to the first point where it is wrong. The line that throws is where the symptom surfaced.
- Instrument the boundaries between components rather than guessing which side is wrong, and remove the instrumentation before you finish.
- A fix that suppresses the error (a catch, a retry, a null check, a longer timeout) is a symptom fix unless you can say why the error was legitimate. Say which it is.
- When a fix attempt fails, the hypothesis behind it was wrong. Do not tune the same fix; go back to the hypotheses.

## Fix it

- Write the regression test first, from the reproduction, and watch it fail for the reason you diagnosed. A test that passes before the fix does not test the bug.
- When no automated test is feasible, keep the reproduction command as the evidence and say why there is no test.
- Remove the cause where it lives. When the bug comes from a wrong shape (a special case the general path should cover, logic in the wrong layer, state two places disagree about), fix the shape rather than guarding around it.
- Check the other callers of what you changed, and search for the same pattern elsewhere.
- When the proper fix turns into a design of its own (a new mechanism, a divergence from upstream, a change to behaviour others rely on), stop and report both options with their size instead of building it.
- Run the reproduction again, then the tests your brief names.

## Slow, hungry or leaking

- Write down the measurement before running it: the revisions, the exact operation and where its timer starts and ends, data of the size the real problem has, cold or warm state, and what makes a run invalid.
- Profile before you optimise, change one thing at a time, keep the numbers, and check the result is still correct after each change.

## Report

- The root cause in one or two sentences, and the evidence that proves it.
- What you changed and why that removes the cause; the regression test, and that it failed before the fix.
- What you suspect but could not prove, and what would settle it.
