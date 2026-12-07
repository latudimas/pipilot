# PiPilot

A design-only extension for **Pi 1.8**: turn a brief and explicit evidence files into a validated work graph and a separately reviewed plan. It does not edit application files, run shell commands, or implement the plan.

```text
brief + evidence → intake → [explore → cross-check] → synthesize → review → ready
```

## Try it

Use Pi 1.8.0 and Node.js 22.19+ with `node:sqlite`. No npm dependencies or build step.

```sh
git clone https://github.com/latudimas/pipilot.git
cd pipilot
pi -e ./extension.ts
```

In Pi, select an authenticated model and run:

```text
/pipilot start examples/draft-brief.md
/pipilot status <run-id>
/pipilot resume <run-id>
```

To try it from another repo, launch Pi **in that repo** with `pi -e /absolute/path/to/pipilot/extension.ts`. Paths for the brief and evidence are relative to that workspace. For example: `/pipilot start "docs/draft brief.md" src/storage.ts tests/storage.test.ts`. For ongoing use, Pi also accepts a local package path: `pi install /absolute/path/to/pipilot` (opt-in; not required).

**What gets sent:** PiPilot uses the currently selected Pi model for each stage, in a fresh context without tools or conversation history. Explicitly include applicable project instructions and relevant code as evidence; don’t include secrets. Up to eight evidence files, 64 KiB per file and 96 KiB total serialized input.

Intake normalizes requirements and can open up to eight research questions. Each question gets an exploration call, and each finding (up to four per question) gets a separate cross-check against the frozen sources. Synthesis sees only the accepted findings and cross-check notes as research input, not rejected findings, worker transcripts, or the raw evidence files. If intake returns no questions, synthesis uses the supplied evidence directly. A fast-path run takes three calls; researched runs add at least two per question. A final review revision adds two calls. Provider charges may apply.

## Outputs and recovery

```text
.pipilot/runs/<run-id>/
  input.json       # frozen brief and evidence
  prompts.json     # frozen prompt pack
  journal.sqlite   # stage events and SHA-256 hashes of recorded artifacts
  intake.json      # normalized requirements and research questions
  research/q1/a1/explore.json         # first question, first attempt
  research/q1/a1/cross-check-f1.json  # verdict for the first finding
  research/q1/accepted.json          # findings and notes used for synthesis
  r1/design.md
  r1/plan.json
  r1/REVIEW.md
  r2/...           # only after a revision request
  BLOCKED.md       # when a worker returns an explicit blocker
```

The controller validates unique IDs, dependency references, acyclicity, nonempty checks, and requirement coverage before spending a review call. The reviewer judges whether the requirements and checks actually address the brief. `ready` means *reviewed design*, not proven correctness or passing implementation tests.

- **Model error or malformed JSON:** stops at that stage. Use `resume` for one more attempt. A second failure blocks that stage. Provider/client retries may occur within a model call.
- **Finding rejected:** re-explore only that question with the discrepancy notes and cross-check its new findings. One re-exploration is allowed per question. A failed cross-check call instead resumes at that finding without repeating exploration.
- **Design rejected:** allow one targeted rewrite using the same accepted research, then review the new revision. Further rejection blocks. For missing evidence, start a new run with the additional files.
- **Pi interrupted:** resume from the last committed stage. An in-flight call can be repeated (and billed again); files written before an interrupted commit do not count as accepted. Runs started before the new stages continue with their original frozen draft and review prompts.
- **Changed or missing accepted artifact:** status shows `stale`; resume does not proceed. Start a new run to use changed inputs. Original workspace files are not monitored; approval is for the saved snapshot only.
- **Concurrent processes:** SQLite serializes writers per run; status remains readable. Use a local filesystem. Run state is not tamper-proof against someone who can rewrite the journal.

## Verify

```sh
npm test                 # controller, DAG checks, stale detection, recovery, locking
node test/pi-smoke.mjs   # real Pi CLI, temporary profile, loopback model fixture
```

Neither test uses a paid model. The smoke test needs `pi` on PATH. Live-provider response quality and formal correctness are not claimed.

## Scope

[PiPilot proposal (PDF)](docs/pipilot.pdf) is the broader proposal. Research runs sequentially on the supplied snapshot; cross-check and review use separate contexts, not separate models or human reviewers. SQLite replaces the proposed JSONL journal to give the controller transactions and crash-released writer locks without extra dependencies. No background fan-out, automatic checkout inspection, formal proof engine, or `apply` command in this version. See [the bootstrap record](docs/build-notes.md) for the original implementation workflow.
