# PiPilot agent guide

## Scope

- PiPilot is a Pi extension that turns a brief and explicitly provided evidence into a validated, reviewed plan, then applies it with `/pipilot apply`.
- Keep planning stages (intake through review) free of implementation, shell execution, and workspace write tools.
- Keep repository inspection opt-in, read-only, and limited to the authorized directory.
- Apply writes directly to the checked-out branch, as Meta7 does. Do not add branch checks or worktrees unless asked.
- Apply workers write only inside their unit's scope through `lib/editing.ts`. Git runs only from the controller (`lib/git.ts`), with fixed arguments and no shell. Gates are code, and a unit is committed only after they pass.
- The only shell commands are the operator's `--verify` commands (`lib/verify.ts`), frozen when apply starts. Workers may run exactly those through `run_checks`, never other commands. The run gate's own results decide, not the worker's claims.
- The audit model (`prompts/audit.md`) is read-only. It judges each unit before its commit, and the whole change once all units are committed. A failed final check blocks the apply, and the operator fixes it.
- `--parallel` runs the implement and audit sessions of a wave concurrently, in the shared checkout. Workers only return replies. The controller settles them in plan order, one transaction per wave: gates, journal records, and commits. Verify commands never overlap.

## Code conventions

- Use strict TypeScript **7.0.2**.
- Do not write or introduce `any` types. Use `unknown` and narrow untrusted data at the boundary.
- Keep TypeScript source and tests comment-free. Use descriptive names, and put explanations in docs.
- Keep the extension runnable as native, erasable TypeScript with no build step.
- Do not add `scripts/`, `vendor/`, or custom check tooling.
- Import `effect` directly from the pinned npm dependency. Do not bundle or vendor it.
- Keep changes scoped. Update tests and user-facing docs when behavior changes.

## Effect reference

- PiPilot pins `effect` **4.2.1**. Use Effect 4 APIs only, not Effect 3 patterns.
- Before writing Effect code, read `node_modules/effect/AGENTS.md`, the guide that ships with the installed version.
- For examples, read `node_modules/effect/ai-docs/`.
- For API details and signatures, read `node_modules/effect/src/`.
- Search tools skip `node_modules` by default, so open these paths explicitly.
- Prefer these files over web results or other copies of Effect.
- Treat these files as read-only. Import from `effect` as usual, never from `node_modules/effect/src/`.
- If the paths are missing, run `npm ci`.
- Decode untrusted data (worker replies, stored state, artifacts) with `Schema`. Do not hand-write validators or cast parsed JSON.
- Fail with the tagged errors in `lib/errors.ts`. Do not throw or fail with plain `Error`.
- Write reusable effectful functions with `Effect.fn` or `Effect.fnUntraced`, not functions that return `Effect.gen`.
- Use `Predicate` for runtime type checks and `DateTime` or `Clock` for time.
- Keep `Effect.runSync` and `Effect.runPromise` at boundaries: the exported sync and Promise wrappers, Pi tools, and the command handler.

## Where to work

- `extension.ts`: `/pipilot` commands and Pi integration.
- `lib/run.ts`: workflow transitions, artifacts, resume, and the `StageWorker` and `RunObserver` services.
- `lib/journal.ts`: SQLite journal access, the writer lock, and schemas for stored run state.
- `lib/contract.ts`: worker reply schemas and plan validation.
- `lib/errors.ts`: tagged errors shared by all modules.
- `lib/inspection.ts` and `lib/worker.ts`: scoped file access and isolated Pi workers.
- `lib/dispatch.ts`: per-stage model and thinking settings, and the model provenance schemas.
- `lib/apply.ts`: `/pipilot apply` controller, unit order, gates, commits, and the `UnitWorker` service.
- `lib/editing.ts` and `lib/git.ts`: scoped write tools for apply workers, and the controller's git calls.
- `lib/verify.ts`: runs the operator's verify commands with a timeout, process-group kill, and bounded output.
- `prompts/`: stage prompts. Existing runs resume with their snapshotted prompt packs. `apply` snapshots `implement.md` and `audit.md` when it starts.

## Journal invariants

- Each run has its own SQLite journal and artifact directory.
- The run ID is a UUID. `events.seq` is a SQLite-assigned integer within that run.
- For same-run updates, acquire the writer lock before reading the checkpoint, and hold it through the stage commit.
- Cancellation must release the lock without spending a retry.
- Resume must preserve accepted work.
- If you add parallel workers within a run, have them return results to a controller that validates and merges them. A unique sequence number alone does not prevent lost updates.

## Verification

- Requirements: Node 22.19+ with `node:sqlite`, and Pi 1.8.0 on `PATH`.
- Run these in order:

  ```sh
  npm ci
  npm run typecheck
  npm test
  node test/pi-smoke.ts
  ```

- The smoke test uses a temporary Pi profile and a loopback model fixture.
- Do not use live model calls for routine verification or benchmarks.
- For a runtime-only checkout, run `npm ci --omit=dev` before loading the extension.

## Git

- Check the current branch first.
- Follow the operator's instructions on pushing and merging.
- `plain-ts` is the pre-Effect backup. Do not move it.
- Keep changes for an open PR on its head branch unless asked otherwise.
