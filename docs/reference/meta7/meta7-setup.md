<!--
AGENT WRITING GUIDE — read this before editing any section of this file.

PURPOSE
This file explains how to set up and run meta7.prompt to a human who has no prior
knowledge of the system. Every section must stand alone. Do not cross-reference
other sections.

WHAT TO OMIT
Internal coordinator variable names, node IDs, wave labels, step numbers, state
machine field names, circuit breaker mechanics, verdict codes, back-arc labels,
and any coordinator-internal routing logic. The user does not need to know how
the coordinator works inside — only what to give it and what comes out.

WHAT TO INCLUDE
- Exact trigger syntax the user must type (EXECUTE, RESTART).
- Context file format with every field a user must write.
- Output files produced and where to find them.
- State log: what it is, that it is append-only.
- Simulation: interactions available in meta7.html, described in user terms.
- Impl mode trigger — user must know how to continue after the first run ends.

STYLE — ASD-STE100
- One idea per sentence.
- 20 words or fewer per sentence where possible.
- Active voice.
- Imperative mood for instructions.
- No compound relative clauses.
-->

# meta7 — Setup & Usage

Coordinators fail in the same way. A session fills up, stalls on a decision, or
hands the user a half-finished design and waits. meta7's answer is one idea:
**the coordinator owns the whole run**.

It drives exploration, research synthesis, design, formal verification, surface
design, pre-impl review, and implementation prompt generation without pausing
for human input. It retries every failure automatically. It never halts.

This document is the whole setup. Read it once before you boot the coordinator.

---

## 1. Prerequisites

- [Claude Code CLI](https://claude.ai/code) — `claude` in PATH
- A project directory with source code or a problem statement

---

## 2. Workspace layout

This is a workspace. One root directory holds N independent projects. Each
project lives under its own `<name>/` slot. Create these directories before
the first run.

```
<workspace-root>/
  projects/
    <name-a>/                  ← one slot per project
      .<name-a>.context        ← human or agent writes this: session context file
      .state.graph             ← coordinator writes this: append-only state log
      researchs/               ← coordinator writes: research synthesis documents
      designs/                 ← coordinator writes: system overview, app arch, surfaces
      REVIEW.md                ← coordinator writes: pre-impl review output
      .<NN>.impl               ← coordinator writes: implementation coordinator prompt
    <name-b>/                  ← another project, same structure
      ...
  scratchs/
    <name-a>/                  ← coordinator writes: intermediate work products
    <name-b>/
  ref/
    INDEX.md                   ← coordinator writes: consolidated reference index
  provness/                    ← recommended: formal verification workspace
    <name-a>/                  ← one workspace per project
      <invariant-name>/        ← one directory per invariant
        LAWS.bend
        PROOF.bend
        result.md
```

---

## 3. Formal verification (recommended)

`provness/` is a recommended workspace for formally verifying the coordinator's
structural properties. Each invariant lives in its own directory with
`LAWS.bend`, `PROOF.bend`, and `result.md`.

Run the proofs with the `bend` dev shell:

```sh
nix develop github:r17x/universe#bend

# verify all invariants in a workspace
for d in provness/<name>/*/; do
  [ -f "${d}PROOF.bend" ] || continue
  result=$(bend "${d}PROOF.bend" --verdict 2>&1 | grep -E "^ALL PROOFS|^SOME PROOFS")
  echo "$result  $d"
done
```

Expected: `ALL PROOFS CHECK` for every directory.

---

## 4. Context file

Create `projects/<name>/.<name>.context` before triggering the coordinator:

```
CURRENT_NAME  : <name>
EXTRA_REFS    : <path-to-codebase-root>

CONTEXT
───────
<problem statement, goals, constraints — free prose or structured notes>

END_CONTEXT
```

For a **greenfield project**: set `EXTRA_REFS` to a non-existent path or omit it.

For an **existing project**: set `EXTRA_REFS` to the repo root. The coordinator
detects the toolchain automatically.

---

## 5. Triggers

Paste `meta7.prompt` as the system prompt. Send one of these lines as the first
user message.

```
EXECUTE
```
Resolves context from `./projects/fpx/.fpx.context` (the default path).

```
EXECUTE CONTEXT=./projects/<name>/.<name>.context
```
Explicit context path.

```
EXECUTE CONTEXT=./projects/<name>/.<name>.context "additional context here"
```
With an additional payload folded into the run.

```
RESTART
```
Full fresh run. Ignores any existing state log.

### From the CLI

```sh
claude --system-prompt "$(cat meta7.prompt)" --message "EXECUTE CONTEXT=./projects/myapp/.myapp.context"
```

Or interactively:

```sh
claude
# paste meta7.prompt as system prompt, then:
> EXECUTE CONTEXT=./projects/myapp/.myapp.context
```

---

## 6. State log

`projects/<name>/.state.graph` is append-only. The last write for any key wins.
The full execution history is always recoverable.

The coordinator writes to the log at the start of the run, after every agent
completes, on every retry, and when the pipeline structure changes dynamically.

---

## 7. Interactive simulation

Open `meta7.html` in any browser. No server is needed.

- **Click any node** — inject a failure; the pipeline retries automatically
- **Click the REVIEW node** — choose the type of failure to route a back-arc
- **‹ button** — hide or show the sidebar
- **STATE log panel** — live append-only view of all coordinator writes
- **Event log** — full execution trace with stack frames

---

## 8. Impl mode

After the pipeline completes, it produces `.<NN>.impl`. Start a new Claude
session with the same system prompt and paste the contents of that file as the
first user message. The coordinator detects impl mode automatically and
drives the full implementation graph.
