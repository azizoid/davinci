# Autonomous AI Video Editing

Drop your recording into **Videos**, then open the project in Codex and say **“Edit this video.”** [Start here for the first edit](START-HERE.md).

The editor runs through Docker and exports an editable timeline to Final Cut Pro, DaVinci Resolve, or both, including cuts, punch-ins, and chapter markers. Add `--captions` for a separate SRT file or `--render-final` for an MP4 preview.

## First E2E Slice

The current implementation performs:

1. Source copy and media probing in Docker.
2. Analysis-audio extraction with FFmpeg in Docker.
3. ElevenLabs Scribe v2 transcription with optional source-specific vocabulary hints.
4. Compact transcript and observation view for the editorial planner.
5. Structured content selection for hook, context, main points, redundancy, tangents, and conclusion.
6. Safe filler, repetition, and pause cleanup within selected content.
7. A saved frame-aware edit plan that drives the FCPXML, optional preview, and Resolve bridge.
8. Speaker-paced cut timing, AI chapter data, optional captions, and private execution artifacts.

The editorial planner uses a hosted text model. Only transcript text, timestamps, and observations are sent to it; the raw video stays local.

## Set Up And Run The Editor

### Prerequisites

- Final Cut Pro for Mac with FCPXML 1.10 support, or DaVinci Resolve, to open the timeline
- Docker Desktop running
- An ElevenLabs API key with Speech to Text access
- An OpenAI API key with Responses API access for editorial planning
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

Run these commands from the repository root:

```sh
cp .env.example .env
```

Edit `.env`. You must set the API key and confirm the workspace rights attestation:

```env
ELEVENLABS_API_KEY=your_elevenlabs_key
OPENAI_API_KEY=your_openai_key
WORKSPACE_RIGHTS_ATTESTED=true
```

These values already have defaults and normally do not need to be changed:

```env
TRANSCRIBER=elevenlabs
LANGUAGE_CODE=
EDITOR_PROVIDER=openai
EDITOR_MODEL=gpt-5.6
EXPORT_TARGET=both
RESOLVE_BRIDGE_URL=http://host.docker.internal:8787
```

Set `LANGUAGE_CODE=eng` when the recording is English, or use the appropriate ISO language code for another known language.

`WORKSPACE_RIGHTS_ATTESTED=true` means you confirmed that you have permission to process the supplied media. Never commit `.env` or put the API key in source control.

Drop your source video directly into **Videos**:

```text
Videos/<your-video>.mov
```

For product names or other terms Scribe may miss, optionally add a sibling `<video-name>.terms.txt` file with one term per line.

To add a music bed, place a track you have permission to use in `work/music/` under the data folder. Leave one track there or pass `--music /video-data/work/music/track.mp3`. The renderer loops it as needed and ducks it under dialogue.

The source is copied unchanged into `projects/<video-slug>/raw/` under the data folder before processing.

### Export an editable timeline

New edits export both timelines by default. To choose a preferred editor, set `EXPORT_TARGET=final-cut-pro` or `EXPORT_TARGET=resolve` in `.env`. Use `EXPORT_TARGET=both` to export both timelines. With the default `RESOLVE_MODE=fcpxml`, you can run the export with both apps closed.

From the repository root:

```sh
docker compose build
docker compose run --rm editor edit
```

To override the setting for one run, use `docker compose run --rm editor edit --target final-cut-pro`, substituting `resolve` or `both` as needed. The command prints the path for each selected editor.

- **Final Cut Pro** — choose **File > Import > XML**, select the **timeline.fcpxmld** bundle, then choose a destination library if prompted. Open the imported project in its event to continue editing. [Apple’s XML import guide](https://support.apple.com/guide/final-cut-pro/verdbd66ae/mac)
- **DaVinci Resolve** — choose **File > Import Timeline > FCPXML** and select **resolve/timeline.fcpxml**.

To also create an optional MP4 preview, pass `--render-final`. Treat this as a convenience preview; the FCPXML timeline is the editable deliverable.

For a specific source:

```sh
docker compose run --rm editor edit --source /workspace/Videos/your-video.mov
```

For recordings with multiple audio tracks, the editor uses the first track marked as default, or the first audio track if no track is marked default. Choose a different track using its zero-based audio ordinal. In a two-track recording, pass `--audio-track 0` for the first audio track or `--audio-track 1` for the second.

```sh
docker compose run --rm editor edit --source /workspace/Videos/your-video.mov --audio-track 1
```

The analysis WAV uses the selected dialogue track. For multitrack recordings, the editable timeline and preview use its full-quality copy in `projects/<video-slug>/media/<job-id>/edit.mov`. Run a fresh `edit` to change the track.

Both exports link to media in the project’s `raw/` or `media/` folder. Keep the referenced files accessible to the editing app. Final Cut Pro must support the linked media’s container and codecs. [Supported media formats](https://support.apple.com/guide/final-cut-pro/ver2833f855/mac)

If planning stops after saving `plan/editorial-plan.json`, resume that job without retranscribing or calling the planner again:

```sh
docker compose run --rm editor resume --project <video-slug> --job <job-id>
```

Subtitles are optional. If a requested SRT fails validation, the editor delivers the timeline and records a warning in `delivery.json`. Word boundaries are checked on every edit. New revisions inherit the caption setting, and `replan --captions` enables it for a revision.

Resume uses the job's saved delivery settings. It prints the existing output paths for a completed job. Use `replan --project <video-slug> --job <job-id>` to make a new FCPXML revision with the recorded track and cached transcription. Revisions inherit the saved target, or use the configured default for older jobs without that setting. Add `--target` to choose another editor for the revision. For older jobs with multiple audio tracks, replan checks that the saved analysis WAV matches the current selection before reusing its transcription.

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

The current profile preserves the speaker's measured cadence and selects coherent thought-level content. FCPXML, the FFmpeg preview, and bridge mode read the saved cuts and punch-ins from `plan/edit-plan.json`. Chapter titles are written to `chapters.json`. FCPXML includes chapter markers, and previews include chapter cards. Bridge mode records whether Resolve applied the requested punch-ins and Voice Isolation.

The planner reviews word timestamps and neighboring gaps. Clear cleanup is applied, while ambiguous passages remain in the editable timeline and are recorded as review decisions rather than causing the run to fail. Word-labeled waveform images are saved under each job's `analysis/audio-cut-reviews/` folder. Filler words and repetitions are not removed by an unconditional post-processing rule.

### Outputs

For a source named `your-video.mov`, these paths are relative to your data folder:

```text
projects/your-video/
|-- raw/your-video.mov
|-- media/<job-id>/edit.mov           # editing copy for variable-rate or multitrack recordings
|-- project.json                      # latest published edit
|-- edits/<job-id>/
|   |-- final.mp4                     # when rendering is requested
|   |-- captions.srt                  # when --captions is requested and export succeeds
|   |-- chapters.json
|   |-- delivery.json                 # output inventory and status
|   |-- assets/chapter-*.txt
|   |-- final-cut-pro/timeline.fcpxmld # when Final Cut Pro is selected
|   `-- resolve/timeline.fcpxml        # when Resolve is selected
`-- .work/<job-id>/
    |-- analysis/editorial-view.md
    |-- plan/editorial-plan.json
    |-- validation/qc-report.json
    `-- resolve/
```

The `.work/` directory contains private analysis, plans, and Resolve execution artifacts. Each job records the source copy and its SHA-256. Older jobs can recover the copy by matching their saved checksum. `project.json` points to the latest published edit, and earlier output folders stay available.

For variable-frame-rate recordings, the editor makes a constant-frame-rate ProRes MOV and uses it for the timeline, captions, and preview. It uses the recording's nominal rate when it matches a standard edit rate, otherwise it uses 30 fps. The ProRes copy can take substantially more space than the original. Keep `media/<job-id>/edit.mov` alongside the original for as long as any published timeline references it. Constant-frame-rate recordings with a single audio track can be edited directly from the original.

**Handoff ready** means the FCPXML source reference and clip timing passed checks against the saved edit plan. When both editors are selected, the exporter also checks that the two timelines match. Import the timeline in your editing app to review playback. Bridge mode verifies the observed audio and video cuts before publishing. Preview and Resolve render checks confirm audio and video streams and compare duration with the plan.

### Dry Run

To test probing, audio extraction, artifact generation, and planning without ElevenLabs or Resolve, use the fixture transcript:

```sh
docker compose run --rm \
  -e WORKSPACE_RIGHTS_ATTESTED=true \
  -e TRANSCRIBER=mock \
  -e EDITOR_PROVIDER=heuristic \
  editor edit \
  --source /workspace/Videos/your-video.mov \
  --dry-run \
  --mock-transcript /workspace/tests/fixtures/mock-transcript.json
```

The dry run does not create a Resolve project or render a video.

### Troubleshooting

- `ELEVENLABS_API_KEY is required`: check `.env` and rerun Compose from the repository root.
- `OPENAI_API_KEY is required`: add the editorial-model key to `.env`; the normal run cannot apply content-selection rules without it.
- `No video found`: drop an `.mp4`, `.mov`, `.m4v`, `.mkv`, or `.avi` file into **Videos**.
- `More than one video`: tell Codex the filename or use `--source` with the container path `/workspace/Videos/<file>`.
- `Could not connect to DaVinci Resolve`: this only applies to `RESOLVE_MODE=bridge`; use the default `fcpxml` mode with regular Resolve.
- `FCPXML import cannot find media`: check that Compose and your editing app can access the configured data folder. If you moved it after exporting, relink the media in the app.
- The default path uses a Free-compatible FCPXML handoff. The direct native Resolve bridge is optional and remains a separate integration path.

## Directories

- `specs/`: product requirements, editorial policy, workflow, architecture decisions, and unresolved questions.
- `src/`: containerized intake, probing, transcription, observation, planning, and Resolve bridge client code.
- `host/`: native macOS Resolve scripting bridge.
- `Videos/`: drop folder and default location for recordings, assets, job history, and deliverables.
- `tests/`: planner and artifact tests.

Start with [`specs/README.md`](specs/README.md).
