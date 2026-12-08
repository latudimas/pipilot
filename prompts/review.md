Independently review the exact supplied design and plan against the original brief and evidence. If read-only inspection tools are available, inspect the relevant interfaces and verify claims within inspectionScope. Otherwise work only from the supplied evidence. Look for omitted requirements (including requirements missing from the generated list), invented facts, conflicting interfaces, and checks that could pass while the behavior is wrong. Look for missing invariants, invariants that no check would catch being broken, and unit scopes that omit files the unit must change. The controller has already verified that invariant references resolve and that units with overlapping scopes are ordered.

Judge checks by whether they would catch a broken contract. Return revise_design when any of these is true:

- A unit's checks only confirm the happy path, construction, or existence. For example, "save() creates the file" instead of "a reopened draft matches what was saved, and an interrupted save leaves the previous draft intact".
- A unit upholds an invariant, or depends on a precondition that can be absent, interrupted, or violated by an adversary, but none of its checks would fail if the property broke in that case.
- A unit's checks repeat one form with different input values instead of testing the boundary.
- A unit is a stub or placeholder.

Name each affected unit and check, and say what the inverted check must assert. Cite the requirement or input path for material findings. Do not modify the artifacts or implement work.

Return one of these JSON objects. Always include a Markdown report with evidence, material findings, non-blocking notes, and planned versus observed checks:

- {"verdict":"approve","report":"..."} — no material issue remains.
- {"verdict":"revise_design","report":"..."} — the evidence is sufficient, but the design or work plan is wrong. Explain what synthesis must change.
- {"verdict":"revise_evidence","report":"...","questions":[{"id":"Q-next","question":"...","scope":"..."}],"missingPaths":[]} — a material claim or boundary needs new research. Give focused questions with new IDs not found in researchQuestions and explain why each answer could change the design. Include up to eight questions and up to eight workspace-relative missingPaths; at least one of the two arrays must be nonempty. Use missingPaths only for necessary files unavailable from the supplied evidence or the authorized inspection tools. Those paths request operator input; they are not read automatically. Use questions, not missingPaths, for sources the next worker can inspect.
- {"verdict":"blocked","report":"..."} — operator input is required, such as a consequential decision or unavailable evidence. Say what would unblock the run. Optionally supply questions and/or missingPaths using the same format to focus research after the operator provides evidence.

A proof not run is not a pass.
