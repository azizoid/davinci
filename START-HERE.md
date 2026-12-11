# Edit your first video

## Where to put your video

Clone this repository from GitHub, then drop your recording straight into the **Videos** folder. For example, **`Videos/my-video.mp4`**.

Use a video with an audio track. If there are several recordings in **Videos**, tell Codex which filename to edit.

## Set up the editor once

Have Docker Desktop running and choose Final Cut Pro or DaVinci Resolve to review the edit. If you haven't created `.env` yet, make a copy of `.env.example` named `.env`. Add your own ElevenLabs and OpenAI keys in that file. Set `WORKSPACE_RIGHTS_ATTESTED=true` once you've confirmed you have permission to edit the recording. See the [setup guide](README.md#configure-the-project) for details.

## Start the edit in Codex

Open the whole project folder in Codex and say:

> Edit this video and give me a Final Cut Pro timeline.

Choose your default in `.env` with `EXPORT_TARGET=final-cut-pro`, `EXPORT_TARGET=resolve`, or `EXPORT_TARGET=both`. You can also name the editor in your request to Codex or pass `--target` to the edit command for a single run.

In Final Cut Pro, choose **File > Import > XML** and select `timeline.fcpxmld`. For Resolve, import `resolve/timeline.fcpxml`. The timelines are saved inside **Videos** by default. Ask for subtitles if you also want an SRT file.

The editor preserves your original recording. Git ignores your recordings and edit files. See [where files live](README.md#where-your-files-live) for an option to keep your data outside the project folder.
