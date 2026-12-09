# PiPilot

An extension for **Pi 1.8** that turns a brief, optional evidence files, and optional scoped repository inspection into a validated work graph and a separately reviewed plan. `/pipilot apply` then implements the reviewed plan one unit at a time and commits each unit after it passes the gates. Planning never edits files or runs commands.

```text
brief + evidence → intake → [explore → cross-check] → synthesize → review → ready
  → apply: per unit (implement → gates → audit → commit), then a final check of the whole change
```

## Try it

Use Pi 1.8.0 and Node.js 22.19+ with `node:sqlite`. Install the pinned Effect runtime before loading the extension. Pi supplies its host APIs, and Node runs the controller’s TypeScript directly without a build.

```sh
git clone https://github.com/latudimas/pipilot.git
cd pipilot
npm ci --omit=dev
pi -e ./extension.ts
```

In Pi, select an authenticated model and run:

```text
/pipilot start examples/draft-brief.md
/pipilot list
/pipilot status <run-id>
/pipilot resume <run-id>
/pipilot resume <run-id> "docs/storage decision.md"
```

`/pipilot start` runs the stages right away and reports where the run stopped. `/pipilot list`, or `/pipilot status` without an ID, shows this workspace's runs, newest first, so you can find a run ID again after restarting Pi. To try it from another repo, launch Pi **in that repo** with `pi -e /absolute/path/to/pipilot/extension.ts`. Paths for the brief and evidence are relative to that workspace. For example: `/pipilot start "docs/draft brief.md" src/storage.ts tests/storage.test.ts`. For ongoing use, Pi also accepts a local package path: `pi install /absolute/path/to/pipilot` (opt-in; not required).

**What gets sent:** By default, PiPilot uses the currently selected Pi model and thinking level for each stage, in a fresh context without conversation history. See [per-stage models](#per-stage-models) to choose a different model or thinking level for a stage. By default it sends only the supplied files and stage inputs. Explicitly include applicable project instructions and relevant code as evidence; don’t include secrets. Up to eight evidence files, 64 KiB per file and 96 KiB total serialized input.

Intake normalizes requirements and can open up to eight research questions. Each question gets an exploration stage, and each finding (up to four per question) gets a separate cross-check against the available sources. Synthesis sees only the accepted findings and cross-check notes as research input, not rejected findings, worker transcripts, or the raw evidence files. If intake returns no questions, synthesis uses the supplied evidence directly. A fast-path run takes three calls; researched runs add at least two per question. A design-only revision adds a synthesis and review call; an evidence revision also adds calls for its new research. Provider charges may apply.

## Per-stage models

Each stage runs as an isolated worker inside the extension. Tool-free stages make a single model completion. Stages with inspection tools run an in-memory Pi agent session. Pi has no built-in subagents, so PiPilot dispatches these workers itself, and you can give any stage its own model or thinking level when you start a run:

```text
/pipilot start --model review=anthropic/claude-opus-5-5:high --thinking synthesize=high brief.md
/pipilot start --model explore=openai/gpt-5-mini --model cross-check=openai/gpt-5-mini --inspect src brief.md
```

- Stages: `intake`, `explore`, `cross-check`, `synthesize`, `review`, and for `apply`, `implement` and `audit`. Thinking levels: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`.
- `--model` takes an exact `provider/model-id`, as shown by `/model`, with an optional `:<thinking>` suffix. A model must have configured credentials when the run starts.
- A stage without settings uses whichever model and thinking level are selected in Pi when that stage runs, including after a `resume`.
- Settings are frozen with the run. `resume` refuses to continue if a dispatched model is no longer available, and no retry is spent. Providers can clamp a thinking level the model does not support.
- A different model for `review` gives an independent second opinion, rather than the same model grading its own design.

The journal records which model and thinking level produced each artifact (`producedBy`) and the most recent worker call, including failed ones (`lastWorker`). `REVIEW.md` names the design and review models, and `/pipilot status` shows them for the current revision. Records list the thinking level PiPilot requested, which the provider may have clamped.

## Apply a reviewed plan

```text
/pipilot apply <run-id> --verify "npm run typecheck" --verify "npm test"
/pipilot apply <run-id> --verify "cargo test" --verify-timeout 1200 --model implement=anthropic/claude-opus-5-5:high --model audit=openai/gpt-5.5
/pipilot apply <run-id>
```

`apply` works on a run at `ready`. Like Meta7, it writes directly to the project repository on whatever branch is checked out. It does not check the branch and does not create one, so check out the branch you want first. It refuses to start if the working tree has uncommitted changes outside `.pipilot/`, and lists them. Run it from the repository root. The run's plan must include unit write scopes, which runs started before scopes were added don't have.

For each unit, in dependency order:

1. **Implement.** A fresh in-memory Pi session gets the brief, the approved design, the unit (requirements, invariants, scope and planned checks), and summaries of the units already finished. Its tools can read any visible workspace file up to 256 KiB, and can write, edit, or delete files only inside the unit's scope. Hidden paths such as `.git/` and `.pipilot/` are off limits. With verify commands, it also gets `run_checks`, which runs exactly those commands and returns their exit codes and the end of their output, so it can fix failures before it replies; it can call `run_checks` at most 8 times per attempt. It has no other way to run commands. There are at most 160 tool calls per attempt.
2. **Gate.** PiPilot checks the result in code, not with a model:
   - Scope: every changed file must be inside the unit's scope.
   - Manifest: a dependency manifest or lockfile can change only if the scope lists its exact path.
   - Static: added lines must not contain `TODO`, `FIXME`, `HACK`, `XXX`, stubs such as "not implemented", or lint and type-check suppressions such as `@ts-ignore` and `eslint-disable`.
   - Leakage: added lines and the commit message must not mention the planning tool. A plan ID in the commit message fails the gate; a plan ID in code only warns, because names like `R1` can be legitimate.
   - Run: PiPilot runs each `--verify` command itself, in order, from the repository root, and every one must exit 0. It stops at the first failure. The worker's claims about tests are not trusted; only this run counts. A failure's exit code and the end of its output go back to the worker as a finding.
3. **Audit.** A separate, read-only Pi session reviews the uncommitted change. It gets the unit's requirements, invariants and planned checks, the implementer's summary, the diff, and the verify results. It can read workspace files, but cannot write or run anything. It judges what the code gates can't:
   - each requirement is implemented for real;
   - each planned check, including inverted checks, is backed by a test that would fail if the behavior broke;
   - those tests were among what the verify commands ran;
   - the invariants hold, with extra care for security invariants;
   - user-facing docs in scope are updated.

   It replies pass or fail. A failure lists concrete findings for the implementer.
4. **Repair or block.** If a gate or the audit fails, the worker gets one more attempt with the findings. If the second attempt also fails, the apply is blocked and the unit's changes stay in the working tree for you to inspect. A change outside the scope blocks at once, because the worker cannot undo it.
5. **Commit.** If the gates and the audit pass, PiPilot stages only the unit's files and commits them with the worker's message. Your git hooks run. The journal records the intended message before committing, so a commit that landed just before an interruption is recognized on the next run, not made twice.

After the last unit, a **final check** covers everything committed since apply started:

- Your verify commands run again on the final tree.
- The static and leakage scan covers the whole diff, and every commit message in the range is checked for mentions of the planning tool.
- If those pass, the audit model reviews the combined change against all requirements and invariants, and checks that the units fit together.

If the final check fails, the apply is blocked with a report in `apply/final-N.json`. No unit is reopened, because a problem across units has no single owner. Fix it yourself and commit, then run `/pipilot apply <run-id>` again; only the final check reruns. It refuses to run while there are uncommitted changes.

A unit whose code already does what it requires can be skipped without a commit. Run `/pipilot apply <run-id>` again to continue after an interruption, a provider error, or a block; committed units never run again. The models for `implement` and `audit` can be set at `start` or on the first `apply`. Choosing a different model for `audit` than for `implement` gives a more independent review. The `--verify` commands and `--verify-timeout` (in seconds, default 600, at most 3600) are given on the first `apply`. All of these are then fixed for the run: a later `apply` with different settings is refused, so run it without flags to continue. Artifacts go to `apply/<unit>/` in the run directory. For each attempt there is the worker's report; the gate results, including each verify command's exit code, duration, output size and digest, and the last 8 KiB of its output; and the audit's verdict and notes.

### Parallel units

```text
/pipilot apply <run-id> --parallel 3 --verify "npm test"
```

By default, units run one at a time. With `--parallel <n>` (at most 8, fixed for the run), apply works in waves:

- A wave is up to `n` units whose dependencies are all committed or skipped. Units already in progress come first.
- The implement sessions of a wave run at the same time, and so do its audit sessions. Each worker writes only inside its own scope. The plan already guarantees that units without a dependency between them have separate scopes.
- When every session in the wave has finished, PiPilot takes the results one at a time, in plan order. It runs each unit's gates, records the outcome in the journal, and commits the units that pass, one commit per unit. Commits stay in a stable order.
- If one unit blocks, the units from the same wave that passed are still committed, and the apply then stops.

All units share your checkout. Nothing is copied into separate worktrees. This has consequences:

- **Verify commands see the whole wave.** When they run for one unit, the other units' uncommitted files are in the tree too. A test failure caused by another unit can be blamed on this one. The finding lists the other units' files that were present, so the implementer can tell. Verify commands never run at the same time, including the workers' `run_checks` calls.
- **`run_checks` can see half-written work.** A worker that calls `run_checks` mid-wave may see another worker's files in progress.
- **An interruption loses the wave's model replies, not its files.** The wave's results are recorded together, after every session finishes. If you interrupt it, the next apply continues each unit from the files it already wrote.
- **Parallel runs cost the same.** They make the same number of model calls as sequential runs; they finish sooner only when the plan has independent units.

### Verify commands

- Give each command as one quoted argument. It runs through your shell from the repository root, with `CI=1` and colors turned off. Use at most 8.
- They run on your machine with your permissions, exactly as if you typed them, and they are not sandboxed. Test and build scripts in the repository, including ones the worker just wrote, run with them. Give only commands you would run yourself on this checkout.
- When a command times out, PiPilot stops it and every process it started, and the gate fails.
- A command that leaves files outside the unit's scope, such as coverage reports or build output, blocks the unit. Ignore such files in `.gitignore`.
- Choose commands that finish in reasonable time. They run after every attempt of every unit, and the worker may run them too.

`applied` means each unit passed the gates and its audit and was committed, and the whole change then passed the final check. Without `--verify`, nothing ran your tests; each gate report warns about it, and the audit can judge the tests only by reading them. The audit is a model, not a human reviewer, so review the commits yourself before you merge them.

## Scoped repository inspection

```text
/pipilot start --inspect src "docs/draft brief.md" AGENTS.md
```

`--inspect <directory>` authorizes exploration, cross-check, and final review workers to inspect that workspace-relative directory (`.` explicitly authorizes the workspace). The scope is frozen for `resume`; intake and synthesis stay tool-free. Each inspecting worker is a fresh in-memory Pi SDK session with only `list_dir` (one level), `read_file` (UTF-8 text, up to 64 KiB), and `search_text` (literal search within one file). Hidden paths, symlinks, traversal outside the scope, shell commands, and write tools are unavailable. There are at most 24 tool calls and 192 KiB of inspected input per worker, and 128 distinct recorded paths per run. These are application checks, not an OS sandbox.

Tool results are sent to the selected model. Grant only the directory you want the model to see; regular files can still contain secrets. The SDK workers use the active Pi profile for credentials and model configuration, without loading other extensions or workspace context automatically. Providers registered only by another extension may not be available in these workers. Scoped workers may make multiple model calls per stage.

## Outputs and recovery

```text
.pipilot/runs/<run-id>/
  input.json       # frozen brief and initial evidence
  input-s1.json    # new cumulative evidence snapshot after an operator supplement
  prompts.json     # frozen prompt pack
  journal.sqlite   # stage events, artifact hashes, inspected path digests, and model provenance
  intake.json      # normalized requirements and research questions
  research/q1/a1/explore.json         # first question, first attempt
  research/q1/a1/cross-check-f1.json  # verdict for the first finding
  research/q1/accepted.json          # findings and notes used for synthesis
  r1/design.md
  r1/plan.json
  r1/REVIEW.md
  r1/review-result.json # structured verdict and any evidence payload
  r2/...           # next reviewed revision after reopening design or evidence
  apply/implement.md          # frozen implementation prompt
  apply/<unit>/report-1.md    # worker summary for the first attempt
  apply/<unit>/gates-1.json   # gate findings, warnings, and verify command results for that attempt
  apply/<unit>/audit-1.json   # audit verdict, findings, and notes for that attempt
  apply/audit.md              # frozen audit prompt
  apply/final-1.json          # final check of the whole change
  BLOCKED.md       # first recorded blocker, later ones in blockers/
```

The controller validates unique IDs, dependency references, acyclicity, nonempty checks, and requirement coverage before spending a review call. Plans also list invariants, the properties that must never break, optionally tagged `security`. Each unit names the invariants it upholds and its write `scope`: the workspace-relative files or directories it changes. Every invariant must be upheld by at least one unit. Two units with overlapping scopes (the same path, or one nested inside the other) must be ordered through `dependsOn`, so a later implementer never has two independent units writing the same files. Runs started before this contract keep their original plan shape. Synthesis plans checks by inverting each requirement or invariant's contract: a behavioral check when the precondition holds, and a check that the property still holds, or fails safely, when the precondition is absent, interrupted, or adversarial. The reviewer judges whether the requirements and checks actually address the brief, and requests a design revision for units whose checks only cover the happy path or existence. `ready` means *reviewed design*, not proven correctness or passing implementation tests.

- **Model error or malformed JSON:** stops at that stage. Use `resume` for one more attempt. A second failure blocks that stage. Provider/client retries may occur within a model call. A reply wrapped in a single Markdown code fence (` ```json `) is accepted. Anything else around the JSON object is still rejected.
- **Reply cut off at the output limit:** stops at that stage without spending a retry, because repeating the same call would be cut off again. Before resuming, narrow the brief, lower the thinking level, raise the model's `maxTokens` in the Pi profile, or switch to a model with a larger output limit. If you set the stage's model or thinking level with `--model` or `--thinking`, those settings are frozen for the run, so only `maxTokens` or a new run can change them.
- **Finding rejected:** re-explore only that question with the discrepancy notes and cross-check its new findings. One re-exploration is allowed per question. A failed cross-check call instead resumes at that finding without repeating exploration.
- **Design revision (`revise_design`):** return to synthesis with the existing accepted research and review feedback, then review the new revision.
- **Evidence revision (`revise_evidence`):** append targeted questions, cross-check their findings, then synthesize and review a new revision. Earlier accepted research is retained. If review requests a file not already supplied or inspected, it pauses for operator input rather than reading the requested path automatically. There is one automatic revision per route.
- **Blocked pending operator input:** use `/pipilot resume <run-id> <new-evidence-file> [...]` with missing evidence or a text file recording your decision. PiPilot snapshots the new files before running another stage, preserves the original snapshots and accepted work, and keeps the original inspection scope. Supply new paths only; up to eight files per resume, sixteen evidence files and 192 KiB of serialized input including the brief overall. At most two operator supplements are allowed. Retry-budget blocks, stale runs, and old terminal blocks without a recovery checkpoint cannot be reopened this way.
- **Pi interrupted:** resume from the last committed stage. Cancelling an in-flight stage rolls back its transaction without spending a retry. The model call can be repeated (and billed again); files written before an interrupted commit do not count as accepted. Runs started before the new stages continue with their original frozen draft and review prompts.
- **Changed or missing artifact or inspected evidence:** status shows `stale`; resume does not proceed. The journal pins the contents of files read or searched (including searches with no hits) and visible directory listings. Changing an explicit seed file only matters if it was also inspected; otherwise the frozen copy is authoritative. Start a new run to use changed inputs.
- **Concurrent processes:** SQLite serializes writers per run; status remains readable. Use a local filesystem. Run state is not tamper-proof against someone who can rewrite the journal.

## Verify

```sh
npm ci
npm run typecheck        # strict TypeScript, no compiler emit
npm test                 # controller, validation, recovery, locking, cancellation
node test/pi-smoke.ts    # real Pi CLI, temporary profile, loopback model fixture
```

Neither test uses a paid model. The smoke test needs `pi` on PATH. Live-provider response quality and formal correctness are not claimed.

## Scope

PiPilot is inspired by [Meta7](https://gist.github.com/r17x/fb5d68381fa4cc4630b42740f72a1225), r17x's design workflow (a reference copy is in [docs/reference/meta7](docs/reference/meta7/)). The staged pipeline, the separate cross-check and review, the plan invariants and write scopes, and the inverted-contract check rules are adapted from it. `apply` follows Meta7's implementation mode: it writes directly to the repository and commits after gates. It runs one unit at a time, and gates mostly in code, with one read-only audit model per unit and one for the whole change instead of Meta7's gate agents. Meta7 assigns a fixed model tier to each wave. PiPilot does not hard-code model tiers, because Pi works with many providers; you set a model per stage instead. [PiPilot proposal (PDF)](docs/pipilot.pdf) is the broader proposal. Research runs sequentially on the supplied snapshot and any explicitly authorized inspection scope; cross-check and review use separate contexts, and they use the same model unless you set per-stage models. They are not human reviewers. SQLite replaces the proposed JSONL journal to give the controller transactions and crash-released writer locks without extra dependencies. No background fan-out, unrestricted checkout scan, or formal proof engine in this version. `apply` runs units one at a time unless you pass `--parallel`. Parallel units share one checkout rather than separate worktrees. See [the bootstrap record](docs/build-notes.md) for the original implementation workflow.
