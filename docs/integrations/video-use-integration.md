# video-use ideas for DaVinci Edit

## Purpose

Use the useful editing and review techniques from `video-use` to improve `davinchi-edit`, while keeping the app's Node, Docker, job, Resolve bridge, and FCPXML architecture. This roadmap records the decisions for each phase. Write and review a separate implementation plan for each phase before coding it.

The job handles routine edits, checks, and supported corrections automatically. The operator supplies the recording and receives the result. Ask for input when ambiguity could materially change meaning or an escalation condition prevents the job from continuing. [Autonomous workflow](../../specs/autonomous-workflow.md#escalation-policy).

## Phase 1 — Technique map and fit

This comparison uses the original [video-use skill at `43cfc56`](https://github.com/browser-use/video-use/blob/43cfc566833548093455c9d4a46bd69913b7e552/SKILL.md) and the current DaVinci code. Resolve import and playback checks belong to the follow-on phases.

| Video-use technique | Status | DaVinci behavior and selected work |
| --- | --- | --- |
| Audio-first cuts | Already covered | Scribe word timings and the editorial view drive content selection. [Transcription](../../src/lib/transcribe.mjs), [planner](../../src/lib/editor.mjs). |
| Word-safe cut boundaries | Adapt for Resolve | The compiler aligns ranges to source frames. Verify that rounding preserves whole words, including at fractional frame rates. Send a cut to review if every candidate frame crosses retained speech. [Compiler](../../src/lib/plan.mjs), [Phase 3](https://github.com/azizoid/davinci/issues/3). |
| Silence gaps as cut candidates | Already covered | The planner derives thresholds from the recording's cadence and retains room around outlier pauses. A gap between transcript words can contain audible activity. Phase 3 covers preserving meaningful sounds and pauses. [Observations](../../src/lib/plan.mjs). |
| Padding and handles | Adapt for Resolve | Dead-air trimming keeps pause margins. Verify handles at other cuts against nearby speech and source bounds, including tight gaps and the first and last frames. Treat upstream timings as reference values. [Compiler](../../src/lib/plan.mjs), [Phase 3](https://github.com/azizoid/davinci/issues/3). |
| Speaker pauses and handoffs | Adapt for Resolve | The planner accounts for recording-level cadence. The default Scribe request disables diarization. Preserve meaningful pauses and use speaker handoff evidence where available, with cadence as the fallback. [Planner](../../src/lib/editor.mjs), [transcription](../../src/lib/transcribe.mjs), [Phase 3](https://github.com/azizoid/davinci/issues/3). |
| Punchlines, reactions, and audio events | Adapt for Resolve | The planner values emotional and rhetorical beats. Transcription retains audio-event markers, while observations use timed words. Evaluate audio-event evidence and verify that meaningful reactions in a speech gap survive compilation. [Planner](../../src/lib/editor.mjs), [transcription](../../src/lib/transcribe.mjs), [observations](../../src/lib/plan.mjs), [Phase 3](https://github.com/azizoid/davinci/issues/3). |
| Short audio fades | Adapt for Resolve | Explicit edit fades are preview-only at 12 ms. Check fade support in all three paths, including on short clips. Treat upstream's 30 ms as a reference value. [Preview](../../src/lib/render.mjs), [FCPXML](../../src/lib/fcpxml.mjs), [bridge](../../host/resolve_bridge.py), [Phase 3](https://github.com/azizoid/davinci/issues/3). |
| Output-timeline caption timing | Already covered | The SRT builder maps kept dialogue from source frames to output offsets. Check timing across joins, removed dialogue, and fractional frame rates. [Caption builder](../../src/lib/plan.mjs), [Phase 3](https://github.com/azizoid/davinci/issues/3). |
| Caption visibility above overlays | Adapt for Resolve | Captions ship as an SRT sidecar. The preview draws chapter cards, FCPXML emits chapter markers, and the bridge builds its timeline independently of SRT. Record each path's caption mode and verify visibility over active overlays where captions are composited. [Pipeline](../../src/lib/pipeline.mjs), [preview](../../src/lib/render.mjs), [FCPXML](../../src/lib/fcpxml.mjs), [Resolve request](../../src/lib/resolve-client.mjs), [Phase 3](https://github.com/azizoid/davinci/issues/3). |
| Transcript reuse | Already covered | `resume` and `replan` verify the pinned source and reuse saved analysis. A fresh `edit` transcribes. Keep reuse scoped to the job and its revisions. [Pipeline](../../src/lib/pipeline.mjs), [source custody](../../src/lib/workspace.mjs). |
| On-demand visual cut review | Skip | Existing private waveforms and the saved edit plan provide source-level evidence for diagnosis. Phase 4 collects the additional frames and audio it needs around cuts in the rendered output. [Audio review](../../src/lib/audio-review.mjs), [original visual proposal](https://github.com/azizoid/davinci/issues/2). |
| Rendered-output self-evaluation | Adapt for Resolve | The [render review](../../src/lib/render-review.mjs) follows duration and stream checks. Inspect actual playback around joins and at the beginning, middle, and end. Record frames, audio, captions, and source context with each finding's time range, confidence, review status, and check type. [Delivery checks](../../src/lib/delivery-checks.mjs), [Phase 4](https://github.com/azizoid/davinci/issues/4). |
| Bounded repair | Adapt for Resolve | Jobs already have checkpoints and revisions. Link findings to the edit, source and output ranges, and affected caption or audio element. Apply supported reversible fixes, keep revision history and evidence, and expose unresolved findings after at most three passes. [Pipeline](../../src/lib/pipeline.mjs), [workspace](../../src/lib/workspace.mjs), [Phase 5](https://github.com/azizoid/davinci/issues/5). |
| Project and style memory | Defer | Jobs preserve execution history and identify the latest revision. See the [Phase 6 assessment](#phase-6--treatments-and-project-memory) for when project preferences would help. |
| Mandatory strategy confirmation for every edit | Skip | Routine edits use DaVinci's default profile and documented escalation conditions. [Autonomy policy](../../specs/autonomous-workflow.md#default-decision-policy). |
| Upstream Python helpers, renderer, EDL, and session layout | Skip | Keep the Node/Docker pipeline, saved frame-based edit plan, FCPXML handoff, preview renderer, and optional native bridge. Store review evidence in the existing private job artifacts. [Runtime boundary](../../specs/runtime-deployment.md), [artifact layout](../../specs/project-artifact-structure.md). |

## Phase 3 — Resolve editing rules

All paths use half-open source frame intervals and contiguous output offsets. These checks cover files, requests and synthetic previews. Live Resolve import and playback require a host session.

- Round retained words outward using their exact times. Omit only complete frames or a fully authorized word. Keep overlapping word groups together. A skipped speech collision gets `review_recommended` in the private decision list. This technical flag leaves routine edits autonomous.
- At keep-list omissions, retain up to two spare frames beside speech, bounded by neighboring words and the physical source. Explicit cleanup ranges stay precise. Natural pacing retains its recording-based margins. Tight pacing uses measured quiet windows and punctuation. Both preserve tagged reactions and known changes of speaker during pause shortening. Missing speaker IDs leave cadence in control.
- Use `protected_ranges` for intentional beats and `review_ranges` for meaning uncertainty. Both protect source frames on compilation and resume. Older plans without protected ranges still load. Under [ID-018](../../specs/implementation-decisions.md#id-018-ambiguous-meaning-blocks-the-master), any outstanding meaning review creates a labeled private XML draft and blocks live delivery, including an interrupted publish. Technical QC can pass while publication remains blocked.
- Optional SRT cues follow kept words on the output clock, including across joins at fractional rates. Validate cue order, text, non-overlap, duration and timing within one frame. No path composites subtitles, so overlay stacking stays with the importing editor or player.

| Path | Dialogue fades | Captions and titles |
| --- | --- | --- |
| Resolve FCPXML and Final Cut bundle | No explicit fade automation | SRT sidecar and chapter markers |
| Resolve bridge and native timeline | No requested clip fades | SRT sidecar, no subtitle track request |
| FFmpeg preview | Up to 576 samples per edge at 48 kHz, capped at half the clip | SRT sidecar and rendered chapter cards |

Regression coverage lives in the plan, pause protection, pacing, delivery checks and render audio latency suites. The 30 ms upstream fade is a reference. Native fade automation and rendered playback analysis remain outside this phase.

## Phase 4 — Rendered review

The private report links each finding to a window by output frame number. Each source span maps one contiguous part of that window back to the edit plan. Audio sample offsets and video change indices are relative to the window. Signals are computed from the finished mix and picture, so they also reflect grading and music.

- Compare consecutive 64 × 36 grayscale frames. Flag a mean absolute difference of at least 30% of full scale.
- Inspect 48 kHz mono samples. Flag jumps of at least 0.8 full scale and runs below 0.001 full scale for at least 200 ms. Missing audio in a window also warrants inspection.
- Treat these thresholds as heuristics with nominal confidence 0.5. Sidecar validation failures and scheduled preview card overlaps are deterministic checks with confidence 1. Visual legibility and actual overlay placement require human review. No external model receives samples.
- Private draft findings carry the planner’s reason and mapped source and output frames. Editorial confidence is unknown. The draft timeline is the evidence until uncertainty is resolved.

## Phase 5 — Bounded review and repair

The [repair controller](../../src/lib/repair.mjs) runs only after a requested render has passed technical verification. It shares the active job lock and saved delivery checkpoint with resume. The journal binds the job to its plan and transcript. Numbered reports and JPEG paths keep earlier evidence readable. The first review of an unfinished Phase 4 job retains its previous report as `render-review-legacy.json`.

Each finding identifies a plan, segment and decision where available. Its half-open output interval maps to one or more source spans. Audio findings include absolute 48 kHz sample intervals, picture findings identify the change frame, and title overlaps identify their chapter indices. Caption findings carry a cue index or the output frame of the first missing word when known. Draft meaning findings remain private and cannot enter automatic repair.

There are at most three inspection slots, including interrupted attempts. Passes one and two can each stage one correction. Each correction type can run once. Verify an absent requested SRT before exclusive installation, or shorten overlapping generated preview cards without moving their starts. Preview replacement requires matching plan and render hashes, a verified candidate and a checked backup. Native timelines, audio, dialogue choices and manually changed files remain outside automatic correction.

A retry compares input fingerprints with the last pass and reconciles an interrupted installation using the candidate checksum. Matching reports can be reused. Changed inputs need a remaining inspection slot. Unresolved findings stay visible in the final report, journal and delivery warnings. Failed technical checks continue to block publication. The journal and pass evidence are private and separate from the public inventory.

## Phase 6 — Treatments and project memory

[Issue #6](https://github.com/azizoid/davinci/issues/6) asks which techniques fit the existing exports. The assessment used `7089ef2` as its baseline. The first implementation covers safe placement of preview titles.

| Candidate | Decision | Rationale and export mapping |
| --- | --- | --- |
| Grading | Accepted | Keep one bounded [SDR correction](../../src/lib/grade.mjs) per recording to avoid color shifts at dialogue cuts. The [DRT builder](../../src/lib/drt.mjs) applies the same editable CDL to node 1 on each clip. Keep per-cut looks and automatic HDR grading out of scope. The other exports do not reproduce this grade. |
| Captions | Accepted | Keep the optional [SRT sidecar](../../src/lib/plan.mjs) across exports. [Delivery checks](../../src/lib/delivery-checks.mjs) can verify text and timing against retained speech. The player or editor controls placement. Defer styling and burn-in. A future Resolve subtitle track would need an import and re-export test for cue timing and text. |
| Titles | Accepted | Keep frame-based chapter metadata so editors can navigate without committing to a graphic. The [native DRT path](../../host/finish.lua) requests timeline markers, [FCPXML](../../src/lib/fcpxml.mjs) writes chapter markers and the [standard bridge](../../host/resolve_bridge.py) leaves chapters in `chapters.json`. Only the requested [MP4 preview](../../src/lib/render.mjs) draws cards. Defer generated Resolve title clips until a visible, editable title is required. |
| Automatic animation | Rejected | The current framing controls apply a static transform per segment. Baking motion graphics into a preview would leave the editable timelines without matching controls. Reconsider editable Fusion clips only for a specific motion design brief. |
| Safe areas | Accepted | Measure the text and background before adding each preview card. Timeline markers occupy no picture area. Future native titles would need their own placement checks. |
| Project and style memory | Deferred | A job already records its settings and revisions can reuse saved analysis. Revisit opt-in preferences if users repeatedly apply the same overrides within a project. A running session log would retain unrelated material and could silently alter later edits. |

### Preview title placement

The [title layout](../../src/lib/preview-titles.mjs) measures the padded card with FFprobe on synthetic frames using the same `drawtext` geometry as the MP4 preview. It uses the dimensions after rotation and tries up to three font sizes down to a minimum of 12 px. If a single line does not fit, it tests up to five two-line layouts, starting at the word boundary nearest the middle. This covers every break in the planner’s usual two-to-six-word titles and limits the work for longer titles. The entire card must fit in the lower part of the picture with at least 5% clearance from every edge. Title text is literal, including percent signs.

If no candidate fits, the preview omits the card. The delivery records its zero-based chapter index and a warning. The original chapters, timeline markers and SRT cues stay intact. [Review](../../src/lib/render-review.mjs) and [repair](../../src/lib/repair.mjs) use the saved selection before checking overlaps or shortening cards. For older previews without a saved selection, review flags overlaps and leaves the picture unchanged.

[Preview tests](../../tests/preview-titles.test.mjs) check decoded frames for text, background, margins and start time. [Repair tests](../../tests/repair.test.mjs) cover omissions, timing and resume. Playback with the intended subtitle settings is still needed to judge readability, face coverage and overlap with captions.

### If project preferences become useful

[Publication](../../src/lib/workspace.mjs) replaces `project.json` on each successful edit. A future versioned `projects/<slug>/style.json` could sit beside it. Limit the file to explicit preferences such as pacing and caption inclusion. Exclude transcripts, credentials, planner selection, rights confirmation and permission to render.

For a new edit, explicit options would take precedence over opted-in preferences, then defaults. Save the resolved values and preference version in the settings of [`.work/<job-id>/job.json`](../../specs/project-artifact-structure.md). [Resume and replan](../../src/lib/pipeline.mjs) would use that snapshot even if the style file changed. A replan could override individual values for its new revision.

## Phases

| Phase | Scope | GitHub issue |
| --- | --- | --- |
| [1. Technique map and fit](#phase-1--technique-map-and-fit) | Record the technique crosswalk and selected scope. | [#1](https://github.com/azizoid/davinci/issues/1) |
| 2. Standalone cut review and summary | Skipped. The saved edit plan already records source ranges for diagnosis. Phase 4 gathers its own evidence for automated review. | [#2 (original visual proposal)](https://github.com/azizoid/davinci/issues/2) |
| 3. Resolve editing craft rules | Adapt selected rules such as word-safe boundaries, frame alignment, useful padding, cadence-aware pauses, meaningful audio events, short fades, and caption timing/order. Check the FCPXML, bridge, and preview paths, and encode only invariants that are missing. Keep uncertain, meaning-changing cuts reviewable. | [#3](https://github.com/azizoid/davinci/issues/3) |
| 4. Rendered-timeline review | Apply the Phase 3 rules to the finished render. Locate cut boundaries from the saved edit plan and collect frames, audio evidence, captions, and source context at cuts and representative points. Record findings with source and output ranges and distinguish deterministic checks from model or human judgment. | [#4](https://github.com/azizoid/davinci/issues/4) |
| 5. Bounded review and repair | Connect review findings to edits and source/output ranges. Apply only supported, reversible corrections, preserve revisions and resumable job state, and cap automatic review/repair at three passes. Leave unresolved findings visible for a person. Depends on Phase 4. | [#5](https://github.com/azizoid/davinci/issues/5) |
| [6. Optional treatments and project memory](#phase-6--treatments-and-project-memory) | Keep SDR correction, SRT and chapter metadata. Fit preview titles inside safe margins, defer style memory and skip automatic animation. | [#6](https://github.com/azizoid/davinci/issues/6) |

## Sequence and guardrails

1. Phase 1 records the selected scope. Phase 2 is skipped.
2. Start Phase 3 from the existing frame-based edit plan and Resolve delivery paths.
3. Build Phase 4 on the Phase 3 rules and the saved edit plan. Phase 4 collects its own evidence from the render and corresponding source ranges.
4. Start Phase 5 after Phase 4 produces traceable findings. Keep the three-pass limit and human review of unresolved or meaning-changing edits.
5. Use the Phase 6 decisions to scope optional changes after the core review loop. Plan and review each new behavior before implementation.

For each phase, first use a higher-capability model to produce a detailed implementation plan, review that plan, then implement and verify that phase before planning the next one. Do not transplant video-use's Python stack; port only techniques that fit the existing DaVinci app and its user-control model.
