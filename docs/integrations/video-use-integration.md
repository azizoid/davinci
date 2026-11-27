# video-use ideas for DaVinci Edit

## Purpose

Use the useful editing and review techniques from `video-use` to improve `davinchi-edit`, while keeping the app's Node, Docker, job, Resolve bridge, and FCPXML architecture. This is a roadmap only. Write and review a separate implementation plan for each phase before coding it.

## Phases

| Phase | Scope | GitHub issue |
| --- | --- | --- |
| 1. Technique map and fit | Crosswalk video-use editing craft, production rules, and workflow against what `davinchi-edit` already does. Mark each idea as covered, adapt, defer, or skip; identify the Resolve-specific behavior and rationale. | [#1](https://github.com/azizoid/davinci/issues/1) |
| 2. On-demand visual cut reviews | Give reviewers synchronized filmstrip frames, waveform, transcript word labels, and silence context for selected ranges. Reuse the saved edit plan and keep review assets in private job artifacts. This phase adds evidence for decisions; it does not change edit decisions. | [#2](https://github.com/azizoid/davinci/issues/2) |
| 3. Resolve editing craft rules | Adapt selected rules such as word-safe boundaries, frame alignment, useful padding, cadence-aware pauses, meaningful audio events, short fades, and caption timing/order. Check the FCPXML, bridge, and preview paths, and encode only invariants that are missing. Keep uncertain, meaning-changing cuts reviewable. | [#3](https://github.com/azizoid/davinci/issues/3) |
| 4. Rendered-timeline review | Review the finished render at cut boundaries and representative points from beginning to end. Combine frames, audio evidence, captions, and source context. Report visual discontinuities, audio pops or gaps, caption/overlay issues, and uncertain edits; distinguish deterministic checks from model or human judgment. | [#4](https://github.com/azizoid/davinci/issues/4) |
| 5. Bounded review and repair | Connect review findings to edits and source/output ranges. Apply only supported, reversible corrections, preserve revisions and resumable job state, and cap automatic review/repair at three passes. Leave unresolved findings visible for a person. Depends on Phase 4. | [#5](https://github.com/azizoid/davinci/issues/5) |
| 6. Optional treatments and project memory | After the core review loop, assess grading, captions, titles, animation, safe areas, and concise style/project memory. Adopt only ideas that fit Resolve-native structures; record what is deferred or out of scope. | [#6](https://github.com/azizoid/davinci/issues/6) |

## Sequence and guardrails

1. Complete Phase 1 to choose and explain the scope.
2. Work on Phases 2 and 3 next; they can be planned independently and should preserve the existing Resolve workflows.
3. Build Phase 4 on the review evidence and rules selected in Phases 2 and 3.
4. Start Phase 5 only after Phase 4 can produce traceable findings. Keep the three-pass limit and human review of unresolved or meaning-changing edits.
5. Treat Phase 6 as optional and defer it until the core review loop is useful.

For each phase, first use a higher-capability model to produce a detailed implementation plan, review that plan, then implement and verify that phase before planning the next one. Do not transplant video-use's Python stack; port only techniques that fit the existing DaVinci app and its user-control model.
