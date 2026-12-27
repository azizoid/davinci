# Edit your first video

## If you already have the editor

After `git pull`, open the updated project folder in a new local Codex session. Your existing `.env` stays in place. Start Docker Desktop and run `docker compose build editor` once to install the updated dependencies.

For direct Codex editing, replace the existing `EDITOR_PROVIDER=openai` line in `.env` with `EDITOR_PROVIDER=codex`. Keep your ElevenLabs key and your other settings. If you prefer to leave the file unchanged, ask Codex to use `--editor-provider codex` for each edit and revision.

Older setups use `RESOLVE_MODE=fcpxml`. This produces an XML timeline you can import into Resolve. To create a timeline directly in the open Resolve project, set `RESOLVE_MODE=drt`, run `node host/install-resolve.mjs` on your Mac and follow the [Resolve instructions](host/README.md).

## Where to put your video

Unzip the editor or clone the repository. Drop your recording straight into the **Videos** folder. For example, **`Videos/my-video.mp4`**.

Use a video with an audio track. If there are several recordings in **Videos**, specify which filename to edit.

## Set up the editor once

Start Docker Desktop. Open the whole editor folder in Codex on your computer. If you haven't created `.env` yet, run these commands from that folder.

```sh
cp -n .env.example .env
chmod 600 .env
```

In your text editor, open `.env`. Remove the leading `#` to enable a setting. Keep your keys private.

1. Enable `TRANSCRIBER=elevenlabs` and fill in `ELEVENLABS_API_KEY` with your own Speech to Text key. ElevenLabs receives the audio and may charge for transcription.
2. For **direct Codex editing**, enable `EDITOR_PROVIDER=codex`. Leave `OPENAI_API_KEY` and `ANTHROPIC_API_KEY` blank. Codex reads the transcript and chooses cuts using your active session. Your normal Codex usage limits apply.
3. Choose `EXPORT_TARGET=resolve` for DaVinci Resolve, or `EXPORT_TARGET=final-cut-pro` for Final Cut Pro.
4. Set `WORKSPACE_RIGHTS_ATTESTED=true` only if you have permission to edit the recordings in this workspace and share their audio and transcripts with the selected services. This confirms your permission to process the footage. It grants no computer or YouTube access.
5. Save the file and run `docker compose build`. For Resolve, also run `node host/install-resolve.mjs` on your Mac from this folder. Open a project at the recording’s frame rate and choose **Workspace > Scripts > Start AI Edit** once per session. [Resolve setup](host/README.md) explains how to enable editable Fairlight processing.

For **API editing**, choose just one planner instead of the Codex setting. Use `EDITOR_PROVIDER=openai` with your own restricted `OPENAI_API_KEY` (**Responses API → Write** only), or `EDITOR_PROVIDER=anthropic` with `ANTHROPIC_API_KEY`.

See the [setup guide](README.md#configure-the-project) for key permissions and model settings or try an [offline dry run](README.md#dry-run).

## Start the edit

Ask Codex for an edit in the open project.

> Edit my-video.mp4 in this Codex session and give me a DaVinci Resolve timeline with subtitles.

Codex handles the plan and resumes the job for you. If you started the command in Terminal and see `awaiting_codex`, paste the printed instructions into Codex in this folder and ask it to finish that job. Keep your keys in `.env`.

Choose your default in `.env` with `EXPORT_TARGET=final-cut-pro`, `EXPORT_TARGET=resolve`, or `EXPORT_TARGET=both`. You can also name the editing app in your request or pass `--target` to the edit command for a single run. To try Claude for one edit, use `docker compose run --rm editor edit --editor-provider anthropic` with your Anthropic API key configured.

In Final Cut Pro, choose **File > Import > XML** and select `timeline.fcpxmld`. For Resolve, the finished timeline opens in the active project. Import `resolve/timeline.drt` to open it again later. Keep the linked media in place. Pass `--resolve-mode fcpxml` to work with Resolve closed or `--pacing natural` for more space between words. The timelines are saved under `DAVINCHI_DATA_DIR` if configured, or inside **Videos** by default. Ask for subtitles if you also want an SRT file.

The editor preserves your original recording. Git ignores your recordings and edit files. See [where files live](README.md#where-your-files-live) for an option to keep your data outside the project folder.
