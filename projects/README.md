# Video Projects

Each processed source gets a project folder. The generated editor currently creates this shape:

```text
projects/<video-slug>/
|-- raw/                 # immutable source copy
|-- project.json         # latest published edit
|-- edits/<job-id>/
|   |-- resolve/         # visible Resolve import/export handoffs
|   |-- final.mp4        # optional render
|   |-- captions.srt
|   `-- chapters.json
`-- .work/<job-id>/      # private resumable pipeline artifacts
```

The job manifest records the relative source path and SHA-256. The pipeline verifies that copy before reusing job analysis. Source media, generated revisions, and private artifacts are ignored by Git.
