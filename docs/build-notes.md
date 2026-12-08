# First build: brief and decisions

Build a runnable Pi 1.8 extension that turns a user-selected brief and explicit source excerpts into a reviewed plan. No application edits, automatic repository indexing, autonomous subagents, auto-installs, or commits. The PDF is the product proposal; this file describes the smaller first release.

## Evidence and plan

- Pi's installed `examples/extensions/qna.ts` uses `ctx.modelRegistry.complete(ctx.model, context, options)`. Use this API with a fresh context and no tools for each stage. This avoids inheriting unrelated chat history or executing instructions from a file.
- Pi packages declare extensions under `pi.extensions`. Keep the adapter thin; inject the model callback into the controller for offline tests.
- Draft: distill numbered requirements and produce design + work units with checks. Reject missing coverage, unknown references, and cycles in code.
- Review: pass the actual source snapshot, design, and plan, not the draft conversation. Permit one targeted design revision. Missing evidence is a blocker.
- Persistence: save each completed stage, tie approval to artifact digests, guard concurrent writers, and distinguish rejected plans from failed executions.
- Observe: run offline controller and command tests, then check command discovery through the installed Pi CLI.

## Verification and handoff

- `npm test`: 16 passing offline tests, including provider error handling, rejection routing, stale outputs, simultaneous writers, and a child process exiting mid-review before another process resumes.
- The Pi smoke test (now `node test/pi-smoke.ts`) passed using the installed Pi 1.8.0 CLI, a temporary profile and a loopback model fixture. Confirmed command dispatch, quoted brief paths, tool-free model requests, distinct review instructions and a ready handoff.
- Design check: validation covers requirements *listed in the plan*. Detecting requirements omitted from the brief-to-plan translation is the reviewer's job, not a property of the graph checker.
- Deliberate scope limit: no paid-provider quality evaluation or formal proof was run. Next useful check: run a real project brief, read `REVIEW.md`, and judge whether the reviewer catches a meaningful omission before adding more stages.

This is a manual bootstrap record, not a claim that PiPilot reviewed its own implementation.
