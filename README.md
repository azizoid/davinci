# Autonomous AI Video Editing

Drop your recording into **Videos**, then open the project in Codex or Claude Code and say **“Edit this video.”** [Start here for the first edit](START-HERE.md).

The editor runs through Docker and exports an editable timeline to Final Cut Pro, DaVinci Resolve, or both, including cuts, punch-ins, and chapter markers. Add `--captions` for a separate SRT file or `--render-final` for an MP4 preview.

## Editing pipeline

1. Source copy and media probing in Docker.
2. Analysis-audio extraction with FFmpeg in Docker.
3. ElevenLabs Scribe v2 transcription with optional source-specific vocabulary hints.
4. Compact transcript and observation view for the editorial planner.
5. Structured content selection for hook, context, main points, redundancy, tangents, and conclusion.
6. Shortening quiet gaps within retained takes using word timestamps and all channels of the chosen dialogue track.
7. A saved frame-accurate edit plan for the XML handoffs, native timeline, optional captions and preview.
8. For Resolve, dialogue cleanup and a color correction based on retained frames, followed by native DRT export and archive validation.

For normal edits, ElevenLabs receives the analysis audio and any vocabulary hints. The selected planner receives transcript text, timestamps and observations. In Codex mode these enter the active Codex session. In API mode the editor calls OpenAI or Anthropic directly. The raw video stays local. Use [an offline dry run](#dry-run) to test the pipeline without sending anything to a provider.

## Set Up And Run The Editor

### Prerequisites

- Final Cut Pro for Mac with FCPXML 1.10 support, or DaVinci Resolve, to open the timeline
- Docker Desktop running
- Node.js 22 or newer on the Mac for automatic Final Cut Pro import
- An ElevenLabs API key with Speech to Text access
- A signed-in Codex session with access to the project folder, or an OpenAI or Anthropic API key for editorial planning
- One raw video with an audio track
- Permission to process the recording

### Where Your Files Live

A fresh setup stores your files in **Videos**. Git ignores the recordings and edit files, and Docker excludes the folder from its build context.

```text
Videos/
|-- my-video.mp4     # drop your recording directly into Videos
|-- work/music/       # optional music
|-- projects/         # copied sources, edit timelines, renders, and job history
`-- .work/           # optional Resolve bridge state
```

For a workspace that survives replacing the checkout, give `DAVINCHI_DATA_DIR` an absolute path in `.env`, for example `DAVINCHI_DATA_DIR="/Users/you/Movies/davinchi-data"`. Use the same folder in a fresh checkout. Keep a separate backup of that folder. Ignored files are local only and can still be removed by deleting the checkout or cleaning ignored files.

Existing setups with `HOST_PROJECT_ROOT` keep using that folder unless `DAVINCHI_DATA_DIR` is set. If you already store edits in `local/`, point `DAVINCHI_DATA_DIR` at that folder to continue using it. You can still drop your next recording in **Videos**. If **Videos** is empty, the editor also checks the configured data folder and its original inbox. Previously generated Resolve timelines may still use their original absolute media paths.

### Configure The Project

For a new checkout, create a local configuration without overwriting existing keys.

```sh
cp -n .env.example .env
chmod 600 .env
```

For hosted editing, set up transcription and confirm recording rights in `.env`. The ElevenLabs key needs Speech to Text access.

```env
TRANSCRIBER=elevenlabs
ELEVENLABS_API_KEY=your_elevenlabs_key
WORKSPACE_RIGHTS_ATTESTED=true
```

Choose one `EDITOR_PROVIDER` in the same file. Launching the command in Codex respects this setting. The editor never switches providers on failure.

**Direct Codex** uses the session you already have open. Sign in with ChatGPT in Codex and open the project folder locally. Leave both planner API keys blank. ElevenLabs transcription still requires its own key.

```env
EDITOR_PROVIDER=codex
```

Ask Codex to edit the recording. It reads a private request file, selects takes and chapters, writes the decisions and resumes the job. The session's normal usage limits apply. The editor makes no separate model API request and never needs your ChatGPT credentials. Choose the model in Codex. The editor ignores the API model settings in this mode.

**Anthropic Claude** uses the [Messages API](https://platform.claude.com/docs/en/api/messages/create). Use an Anthropic API key with access to the [selected model](https://platform.claude.com/docs/en/models/overview).

```env
EDITOR_PROVIDER=anthropic
ANTHROPIC_API_KEY=your_anthropic_key
ANTHROPIC_MODEL=claude-sonnet-5-5
```

**OpenAI** uses a **Restricted** [OpenAI project key](https://platform.openai.com/api-keys) with **Responses API → Write** (`api.responses.write`). The editor only calls `POST /v1/responses` with `store: false`. Leave other permissions at **None**. **List models → Read** is optional for manual discovery. The project role must also allow [creating responses](https://developers.openai.com/api/docs/guides/terraform/service-accounts) and the project must have access to the selected model.

```env
EDITOR_PROVIDER=openai
OPENAI_API_KEY=your_openai_key
EDITOR_MODEL=gpt-6.3-astra
```

Both API model settings are optional and default to the values shown above. The timeout covers each hosted request through the end of its response, with a default of 15 minutes. A timeout ends the job without automatically resubmitting a billable request.

```env
LANGUAGE_CODE=
PROVIDER_TIMEOUT_MS=900000
EXPORT_TARGET=both
PACING=tight
RESOLVE_MODE=drt
RESOLVE_VOICE=ffmpeg
RESOLVE_BRIDGE_URL=http://host.docker.internal:8787
```

Set `LANGUAGE_CODE=eng` when the recording is English, or use the appropriate ISO language code for another known language.

`WORKSPACE_RIGHTS_ATTESTED=true` confirms you have permission to process recordings in this workspace, including sharing the audio and transcript with the configured services. It grants no account or device permissions. Never commit `.env` or put an API key in source control.

Drop your source video directly into **Videos**:

```text
Videos/<your-video>.mov
```

For product names or other terms Scribe may miss, optionally add a sibling `<video-name>.terms.txt` file with one term per line.

To add a music bed, place a track you have permission to use in `work/music/` under the data folder. Leave one track there or pass `--music /video-data/work/music/track.mp3`. The renderer loops it as needed and ducks it under dialogue.

The source is copied unchanged into `projects/<video-slug>/raw/` under the data folder before processing.

### Export an editable timeline

New edits target both editors by default. Set `EXPORT_TARGET=resolve` or `EXPORT_TARGET=final-cut-pro` to choose just one. Native Resolve exports require a running Resolve instance. For XML alone with both applications closed, choose `--resolve-mode fcpxml` or a Final Cut Pro target.

For **Resolve on Mac**, run `node host/install-resolve.mjs` from the checkout on the Mac after configuring the data folder. Open a project at the recording’s frame rate. Choose **Workspace > Scripts > Start AI Edit** once. Leave the project open. The script processes jobs for this project until you switch projects, quit Resolve or reach four hours. Select the command again for another session. [Resolve setup and troubleshooting](host/README.md) covers the optional Fairlight preset and Studio bridge.

The default `--pacing tight` shortens verified quiet gaps from 480 ms, or 560 ms after sentence endings. It aims to retain about 245 ms between words, 300 ms after commas and 380 ms between sentences. Frame rounding, minimum shot lengths, transients, audio events and protected review ranges can leave longer pauses. Use `--pacing natural` for the older cadence-based timing. The editor checks that the pacing pass preserves every selected word and keeps punch-ins stable within each take.

From the repository root:

```sh
docker compose build
docker compose run --rm editor edit
```

To change the planner for one edit or revision, pass `--editor-provider`. API planners also accept `--editor-model`. Each new planning run uses the current configuration unless you override it. The job records the chosen provider and model, using `active-session` for Codex. Resume keeps that choice.

```sh
docker compose run --rm editor edit --editor-provider codex
docker compose run --rm editor edit --editor-provider anthropic
docker compose run --rm editor replan --project my-video --job JOB_ID --editor-provider anthropic --editor-model claude-opus-5-5
```

Replace `my-video` and `JOB_ID` with the project and job you want to revise. Use `--editor-provider openai` to run a revision with OpenAI or `--editor-provider codex` to have Codex reconsider the cached transcript.

To override the setting for one run, use `docker compose run --rm editor edit --target final-cut-pro`, substituting `resolve` or `both` as needed. The command prints the path for each selected editor.

- **Final Cut Pro** — [Codex on Mac can open the finished timeline](#automatic-final-cut-pro-import). For manual import, choose **File > Import > XML** and select **timeline.fcpxmld**. [Apple’s XML import guide](https://support.apple.com/guide/final-cut-pro/verdbd66ae/mac)
- **DaVinci Resolve** — the Lua command creates a new timeline in the open project. To bring it into another project, import **resolve/timeline.drt**. Keep the referenced media available. The separate `resolve/timeline.fcpxml` carries cuts, framing and chapters.

The native DRT uses one editable CDL grade across the recording, based on brightness and neutral colors from up to five retained frames. The automatic grade targets SDR. Use XML for HDR footage. With `RESOLVE_VOICE=ffmpeg` the pipeline copies video without re-encoding and processes dialogue into a linked 48 kHz PCM MOV. Keep `resolve/dialogue-*.mov` with that edit. With `RESOLVE_VOICE=fairlight`, the native timeline links to editing media and applies the [saved Dialogue Leveler configuration](host/README.md) to A1. Check **Fairlight > A1 > Inspector > Track**.

Pass `--render-final` to create a separate FFmpeg preview with its own audio processing. Render the DRT inside Resolve to include its grade and Fairlight settings.

For a specific source:

```sh
docker compose run --rm editor edit --source /workspace/Videos/your-video.mov
```

For recordings with multiple audio tracks, the editor uses the first track marked as default, or the first audio track if no track is marked default. Choose a different track using its zero-based audio ordinal. In a two-track recording, pass `--audio-track 0` for the first audio track or `--audio-track 1` for the second.

```sh
docker compose run --rm editor edit --source /workspace/Videos/your-video.mov --audio-track 1
```

The analysis WAV uses the selected dialogue track. For multitrack recordings, the editable timeline and preview use its full-quality copy in `projects/<video-slug>/media/<job-id>/edit.mov`. Run a fresh `edit` to change the track.

Both XML exports link to media in the project’s `raw/` or `media/` folder. Keep the referenced files accessible to the editing app. For recordings with a 90° or 270° rotation tag, the timeline and preview follow the displayed orientation. Final Cut Pro must support the linked media’s container and codecs. [Supported media formats](https://support.apple.com/guide/final-cut-pro/ver2833f855/mac)

### Automatic Final Cut Pro import

Open the repository in a local Codex session on the Mac with Final Cut Pro and Node.js 22 or newer. Ask Codex to edit for Final Cut Pro or set `EXPORT_TARGET=final-cut-pro`. Codex runs the Mac import step automatically after delivery. Ask for files only to skip it. With `both`, explicitly ask Codex to open Final Cut Pro. Dry runs skip import.

The Mac helper checks the completed job, timeline and linked media. It sends a separate copy with [Apple's import options](https://developer.apple.com/documentation/professional-video-applications/import-options) targeting `~/Movies/AI Edits.fcpbundle`. Final Cut Pro can create the library if needed. To use a different library, set `FINAL_CUT_LIBRARY` in `.env` to an absolute path ending in `.fcpbundle` in an existing folder. Keep the linked media available.

Docker alone prints the command for the Mac. For an existing delivery, run it from the repository root using the actual project and job ID.

```sh
node host/import-final-cut.mjs --project my-video --job JOB_ID
```

“Submitted” means macOS accepted the request. Look for `AI Edit - JOB_ID` in Final Cut Pro to confirm import. Permissions or conflicts can require a response. Repeating the command skips an already submitted job. If Final Cut Pro rejected the import and the project is missing, append `--retry` to submit again. This step uses no provider calls.

### Resume or revise an edit

If planning stops after saving `plan/editorial-plan.json`, resume that job without retranscribing or calling the planner again.

```sh
docker compose run --rm editor resume --project <video-slug> --job <job-id>
```

**Continuing a Codex job.** Both `edit` and `replan` stop at `awaiting_codex` after saving verified analysis. The command exits and prints paths on your computer and the exact resume command. The project instructions in [AGENTS.md](AGENTS.md) tell Codex to finish the job in the same session. A standalone Terminal command cannot start that session. If interrupted, give Codex the printed instructions or run the same resume command to see the paths again.

The request in `analysis/codex-request.md` includes the editorial rules, job ID, phrase IDs and word timing. Codex writes `plan/codex-response.json` with the matching `job_id`, `keep_ranges`, `remove_ranges`, `protected_ranges`, `review_ranges`, `chapters`, `summary` and `warnings`. Resume checks the saved media and transcript and validates the selection with the same checks as API plans. If a response is rejected, correct that file and resume the same job. After acceptance, the editor saves `plan/editorial-plan.json` and subsequent resumes use that plan. Use `replan` for further changes.

Subtitles are optional. If a requested SRT fails validation, the editor delivers the timeline and records a warning in `delivery.json`. Word boundaries are checked on every edit. New revisions inherit the caption setting, and `replan --captions` enables it for a revision.

Resume uses the job's saved delivery settings. It prints the existing output paths for a completed job. An interrupted job from before target selection resumes with Resolve and keeps any Final Cut Pro bundle recorded in its delivery.

Use `replan --project <video-slug> --job <job-id>` to make a new revision with the recorded track and cached transcription. Revisions inherit the saved target, or use the configured default for older jobs without that setting. Add `--target` to choose another editor for the revision. For older jobs with multiple audio tracks, replan checks that the saved analysis WAV matches the current selection before reusing its transcription. If verification fails on a normal job, replan can request a new transcription.

To apply a new pace and native finish to an existing verified selection without calling either provider, run the following command. The new job keeps the source and review decisions. An invalid cache stops the revision.

```sh
docker compose run --rm editor replan --project my-video --job JOB_ID --reuse-editorial --resolve-mode drt --pacing tight
```

### Optional Studio Bridge

The native bridge can build the timeline directly in Resolve and apply Voice Isolation to the dialogue track when Resolve is a selected target. The Final Cut Pro target skips the bridge and uses FFmpeg for a requested preview. Voice Isolation automation requires DaVinci Resolve Studio 20.1 or later.

Open Resolve, enable **System > General > External scripting > Local**, and leave Resolve running. Start the bridge:

```sh
DAVINCHI_DATA_DIR="$PWD/Videos" \
  "/Applications/DaVinci Resolve/DaVinci Resolve.app/Contents/Applications/ResolvePython" \
  host/resolve_bridge.py
```

Use the same data folder as Docker Compose. If you configured a custom or original workspace in `.env`, substitute its absolute path for `"$PWD/Videos"`. Keep Resolve and the bridge process running, then run:

```sh
docker compose run --rm -e RESOLVE_MODE=bridge editor edit --target resolve --source /workspace/Videos/your-video.mov --project your-video
```

Bridge mode creates and saves an editable Resolve project and timeline, then applies native Voice Isolation to audio track 1 at 70%. It does not render an MP4 unless `--render-final` is added. If Voice Isolation is unavailable in the installed edition or version, the timeline is still created and the command reports that the effect was skipped.

FCPXML, the FFmpeg preview, and bridge mode read the saved cuts and punch-ins from `plan/edit-plan.json`. Chapter titles are written to `chapters.json`. FCPXML includes chapter markers. Bridge mode records whether Resolve applied the requested punch-ins and Voice Isolation.

In an FFmpeg preview, the editor sizes each chapter card for the displayed frame after rotation. It can wrap the title onto two lines and keeps the text and background at least 5% from each edge. If a card cannot fit at a readable size, the editor skips that card and warns in `delivery.json`. The original chapter stays in `chapters.json` and the editable timelines keep their markers. Check the preview with your preferred subtitle settings to judge readability.

The planner uses `protected_ranges` for deliberate pauses and reactions. When uncertainty could change meaning, `review_ranges` keep those passages and stop a live job at **review_required**. The private XML timeline and `review.json` are in `projects/<video-slug>/.work/<job-id>/review-draft/`. If an interrupted job already wrote delivery files, the editor moves them into the same private job directory under `withdrawn-output/` and renames the inventory to `previous-delivery.json`. Resolve automation, rendering and publication wait for a new editorial decision. After resolving the ambiguity, use `replan` with a fresh selection. Reusing the same editorial plan preserves its review requirement.

[Editing rules and delivery checks](docs/integrations/video-use-integration.md#phase-3--resolve-editing-rules) describe how the compiler handles cuts, fades and captions. Word-labeled waveform images are saved under each job's `analysis/audio-cut-reviews/` folder. Filler words and repetitions are not removed by an unconditional post-processing rule.

### Outputs

For a source named `your-video.mov`, these paths are relative to your data folder:

```text
projects/your-video/
|-- raw/your-video.mov
|-- media/<job-id>/edit.mov           # editing copy for variable-rate or multitrack recordings
|-- project.json                      # latest published edit
|-- .publication.lock                 # shared by jobs updating project.json
|-- edits/<job-id>/
|   |-- final.mp4                     # when rendering is requested
|   |-- captions.srt                  # when --captions is requested and export succeeds
|   |-- chapters.json
|   |-- delivery.json                 # output inventory and status
|   |-- assets/chapter-*.txt
|   |-- final-cut-pro/timeline.fcpxmld # when Final Cut Pro is selected
|   |-- resolve/timeline.drt           # native Resolve delivery
|   |-- resolve/dialogue-*.mov         # linked media in FFmpeg voice mode
|   `-- resolve/timeline.fcpxml        # Resolve XML handoff
`-- .work/<job-id>/
    |-- analysis/editorial-view.md
    |-- plan/editorial-plan.json
    |-- validation/qc-report.json
    |-- validation/render-review.json # requested renders only
    |-- validation/render-review-N.json # snapshot for pass N
    |-- validation/render-frames/pass-N/ # private JPEG samples
    |-- validation/repair-history.json # bounded review and correction log
    |-- validation/repairs/           # staged changes and preview backups
    `-- resolve/
```

The `.work/` directory contains private analysis, plans, and Resolve execution artifacts. Each job records the source copy and its SHA-256. Older jobs can recover the copy by matching their saved checksum. `project.json` points to the latest published edit, and earlier output folders stay available.

### Reviewing a requested render

After checking a requested preview or Resolve bridge render, the editor samples the actual MP4 at every join, the beginning, quarter points, middle and end. The editor also samples the start of each visible preview card. Each window extends up to half a second on either side. On resume the editor verifies the outputs and can reuse a matching completed review. Timeline-only jobs and dry runs skip it.

Open the private `validation/render-review.json` beside `qc-report.json`. Match a finding’s `window` to an `anchor` in `windows` to see the JPEGs, audio measurements, SRT cues, source words and segment IDs. Frame intervals start at zero and exclude the end frame. Frame paths are relative to the validation directory. An invalid sidecar without a usable cue time is flagged for the whole timeline.

A warning calls for inspection. Hard cuts and intentional pauses can trigger flags. The checks do not read text from pixels or confirm an edit’s meaning. Compare the frames and captions, then play the flagged passage. If evidence collection fails, publication stops. Meaning uncertainty still stops before rendering and maps to the private draft in `review-draft/review.json`.

### Automatic corrections and recovery

The first inspection counts toward a **three-pass limit per job**. Each correction requires a follow-up inspection. The third pass never changes the output. The editor stops early when no safe action remains.

- If a requested caption file is missing, the editor can restore it from the saved words and edit plan. It leaves existing files alone, including invalid or manually edited ones.
- If chapter cards overlap in an unchanged FFmpeg preview, the editor can shorten the earlier card to end just before the next one. Before encoding a replacement, it checks that the same chapter cards still fit. If the selection changes, it keeps the original and reports the overlap. Otherwise it encodes and verifies the replacement and saves the original. This requires space for both files. Previews with external music, unknown ownership, simultaneous title starts or no saved card selection stay unchanged. No correction requests another Resolve render.

Open the job’s private `validation/repair-history.json` for the pass numbers, evidence paths, repeated findings and unresolved IDs. Each numbered report links the affected segment, source and output frames to the picture, audio samples, title or caption. A failed inspection consumes a pass. Resume keeps the same budget. If the outputs have changed after three passes, inspect the saved evidence and use a new revision for further work.

To compare or reverse a title correction, use the saved `repairs/<pass>/original.mp4` under `validation/`. Check its SHA-256 against that pass’s `inputs.media` and keep the two versions separate. To undo a subtitle restoration, set the restored SRT aside only if its checksum still matches `repair.after_sha256`. Keep the job’s files and history together. Changing a published output would invalidate its recorded review.

For variable-frame-rate recordings, the editor makes a constant-frame-rate ProRes MOV and uses it for the timeline, captions, and preview. It uses the recording's nominal rate when it matches a standard edit rate, otherwise it uses 30 fps. The ProRes copy can take substantially more space than the original. Keep `media/<job-id>/edit.mov` alongside the original for as long as any published timeline references it. Constant-frame-rate recordings with a single audio track can be edited directly from the original.

**Resolve DRT verified** means the exported archive contains the planned V1 and A1 timing and source paths, color corrections on every video clip and, in Fairlight mode, the expected Dialogue Leveler state. Review the cut and sound in Resolve before publishing a video.

**Handoff ready** means the editor parsed the written XML and checked its structure, media link, frame rate, dimensions, clip timing, punch-ins and chapter markers against the source and saved plan. When both editors are selected, it also compares the two timelines byte for byte. Import the timeline in your editing app to review playback. Bridge mode verifies the observed audio and video cuts before publishing. Preview and Resolve render checks confirm audio and video streams and compare duration with the plan.

### Dry Run

With Docker running, the image built and rights confirmed, test the pipeline offline even when all keys are present.

```sh
docker compose run --rm editor edit --source /workspace/Videos/your-video.mov --dry-run
```

The dry run keeps the entire video by default. Add `--mock-transcript /workspace/tests/fixtures/mock-transcript.json` to exercise word timing. The editor saves test timelines and analysis locally. It skips hosted requests, the Resolve bridge, rendering and publication as the latest edit. Run a fresh `edit` for hosted processing. Only `edit` accepts `--dry-run`.

To run the test suite, use `docker compose run --rm --entrypoint npm editor test`. For local development outside Docker, run `npm ci` with Node.js 22 or newer and install FFmpeg, FFprobe and Python 3 with Unix `fcntl` support for media checks, DRT verification and project locking.

### Troubleshooting

- `ELEVENLABS_API_KEY is required`: check `.env` and rerun Compose from the repository root.
- If an editorial key is missing, check `EDITOR_PROVIDER` and any `--editor-provider` override. Choose `codex` for the active session, or add `ANTHROPIC_API_KEY` for Anthropic or `OPENAI_API_KEY` for OpenAI in `.env`.
- `No video found`: drop an `.mp4`, `.mov`, `.m4v`, `.mkv`, or `.avi` file into **Videos**.
- `More than one video`: tell Codex the filename or use `--source` with the container path `/workspace/Videos/<file>`.
- `Could not connect to DaVinci Resolve`: check the optional Studio bridge. In Resolve Free, use **Start AI Edit** and stop any stale bridge process.
- `FCPXML import cannot find media`: check that Compose and your editing app can access the configured data folder. If you moved it after exporting, relink the media in the app.
- If the DRT export times out, check the project rate and preset in Resolve. Start the script and run the printed `resume` command to finish the saved job.

## Directories

- `specs/`: product requirements, editorial policy, workflow, architecture decisions, and unresolved questions.
- `src/`: containerized intake, probing, transcription, observation, planning, and Resolve bridge client code.
- `host/`: Resolve menu script, DRT archive checks and optional Studio bridge.
- `Videos/`: drop folder and default location for recordings, assets, job history, and deliverables.
- `tests/`: planner and artifact tests.

Start with [`specs/README.md`](specs/README.md).
