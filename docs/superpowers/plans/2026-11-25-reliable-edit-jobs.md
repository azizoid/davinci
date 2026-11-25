# Reliable Edit Jobs Implementation Plan

**Goal:** Produce a reproducible talking-head cut with matching captions, chapters, and Resolve deliverables, with a record of the checks that passed.

**Architecture:** A job owns its source reference, saved decisions, and output revision. The CLI calls a shared workflow. The workflow compiles one timeline and hands it to the selected output adapters.

**Stack:** Node ESM, FFmpeg, FCPXML, and the existing Python Resolve bridge. No new runtime dependencies. See [workflow](../../../specs/autonomous-workflow.md) and [edit plan](../../../specs/analysis-and-edit-plan.md).

## Phase 1 — Source identity and revision isolation

- [x] In `src/lib/workspace.mjs`, centralize job paths, generate collision-resistant IDs, and store the copied source path relative to the project plus its SHA-256 in each job.
- [x] Resolve and verify media against the selected job before reusing analysis. For older manifests with only a digest, recover a matching file from `raw/`. Stop with an actionable error if the digest cannot be recovered.
- [x] Write each job's visible artifacts to `projects/<slug>/edits/<job-id>/` and keep analysis in `.work/<job-id>/`. Update `project.json` atomically after successful delivery. Preserve existing project root outputs and source copies.
- [x] Verify that a job still uses its first recording after another recording is edited under the same project name. Check that missing media or a failed render leaves the previous published job selected.
- [x] Update the current artifact layout in README and specs. Commit this plan and the phase as `fix: isolate edit jobs and pin their source media`.

## Phase 2 — Shared workflow and checkpoints

- [x] Move orchestration into `src/lib/pipeline.mjs` so the CLI only loads configuration, parses options, dispatches, and reports errors. Consolidate shared manifest, checkpoint, plan, and handoff writes.
- [x] Record delivery settings and the last successful stage. Save the editorial response before waveform generation. `replan` creates a new revision from verified analysis and prepares an FCPXML handoff. `resume` reuses saved work and finishes the configured delivery without another model call. Older jobs retain the FCPXML default.
- [x] Verify that incomplete jobs resume from a saved editorial plan and completed jobs can be reopened without rewriting their published files. Confirm failures preserve the previous checkpoint and published revision.
- [x] Commit as `refactor: share the edit job workflow`.

## Phase 3 — Canonical timeline and adapters

- [x] Make `edit-plan.json` the saved description of ordered frame ranges, chapter positions, and per-segment framing. Keep format-specific audio and title treatments explicit in each adapter's delivery result.
- [x] Make FCPXML and the FFmpeg preview use planned framing. Send the Resolve bridge one timeline request containing target, timing, framing, and segments, with optional render settings. Record which transformations the bridge applies or skips.
- [x] Resume from the saved canonical plan when available. Allow older plans to be upgraded deterministically from their saved segments. Verify fractional frame rates and confirm the same segment framing reaches all three adapters.
- [x] Commit as `refactor: derive delivery outputs from one timeline plan`.

## Phase 4 — Delivery checks

- [x] Check plan continuity and source bounds before output. Verify that the FCPXML handoff has the expected clip ranges and source reference, and keep its status distinct from confirmed import.
- [x] Compare the bridge snapshot to the planned source ranges and timeline positions. Probe a requested render for audio, video, and expected duration. Persist check results and an output inventory before publishing a revision.
- [x] Verify that a mismatched bridge snapshot or bad render fails delivery, and that valid FCPXML and preview outputs produce the right report. Exercise Resolve with a disposable project if a suitable runtime is available.
- [x] Commit as `feat: verify timeline and render delivery`.

## Verification record

The fixture workflow verified source and revision isolation, resume after a failed render, the FCPXML file, and publication after valid preview and bridge results. It also verified that a bad render duration or mismatched bridge snapshot leaves the previous revision selected. The delivery check tests pass independently. The full suite has three existing editorial timing failures reproduced on checkpoint `721769c`. The installed Resolve scripting runtime returned no live connection, and the local Docker daemon was unavailable.
