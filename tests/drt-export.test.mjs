import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const pythonAvailable = spawnSync("python3", ["--version"]).status === 0;

// Synthetic archives exercise private Resolve XML shapes without including user media or project state.
const program = String.raw`
import json, struct, sys, tempfile, zipfile, zlib
from pathlib import Path
sys.path.insert(0, str(Path.cwd() / 'host'))
from drt_verify import verify_drt
mode = sys.argv[1]
plan = [dict(source_start_frame=120, source_end_frame=180, timeline_start_frame=0),
        dict(source_start_frame=240, source_end_frame=330, timeline_start_frame=60)]
source = Path('/private/tmp/drt-test-source.mp4')
def track(kind):
    clips = []
    for i, segment in enumerate(plan):
        offset = 3600 + segment['timeline_start_frame']
        duration = segment['source_end_frame'] - segment['source_start_frame']
        start = segment['source_start_frame']
        path = str(source)
        correction = '<pLmVerTable><ListMgt::LmVersionTable><Locals><ListMgt::LmVersion><HasCorrection>true</HasCorrection></ListMgt::LmVersion></Locals></ListMgt::LmVersionTable></pLmVerTable>'
        if mode == 'ungraded' and i == 1: correction = correction.replace('true', 'false')
        if mode == 'audio-offset' and kind == 'Audio' and i == 1: offset += 1
        if mode == 'audio-origin' and kind == 'Audio': offset += 1
        if mode == 'wrong-duration' and kind == 'Video' and i == 1: duration -= 1
        if mode == 'wrong-source' and i == 1: path = '/private/tmp/other.mp4'
        if mode == 'empty-source' and i == 1: path = ''
        if mode == 'malformed-time' and i == 1: duration = 'nan'
        if mode == 'subframe' and i == 1: duration = str(duration - 1) + '|ffffffffffffef3f'
        clips.append(f'<Element><Sm2Ti{kind}Clip><Start>{offset}</Start><In>{start}</In><Duration>{duration}</Duration><MediaFilePath>{path}</MediaFilePath>{correction}</Sm2Ti{kind}Clip></Element>')
    if mode == 'missing-audio' and kind == 'Audio': clips.pop()
    return f'<{kind}TrackVec><Element><Sm2TiTrack><Items>{"".join(clips)}</Items></Sm2TiTrack></Element></{kind}TrackVec>'
xml = '<Sm2SequenceContainer>' + track('Video') + track('Audio') + '</Sm2SequenceContainer>'
if mode == 'entity': xml = '<!DOCTYPE foo [<!ENTITY x "a">]>' + xml
with tempfile.TemporaryDirectory() as directory:
    path = Path(directory) / 'timeline.drt'
    with zipfile.ZipFile(path, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr('project.xml', '<Project/>')
        model = b"bmd:Dialogue Leveler:fixture"
        for key in [b"UI_ADV_RIDER_ON", b"UI_BAS_LIFTER_ON", b"UI_BAS_CLEANER_ON"]:
            enabled = not (mode == 'disabled-cleaner' and key == b"UI_BAS_CLEANER_ON")
            model += key.ljust(64, b'\0') + struct.pack('<f', enabled)
        payload = struct.pack('>I', len(model)) + zlib.compress(model)
        fields = 'FLStudioModelBA'.encode('utf-16be') + bytes(5) + struct.pack('>I', len(payload)) + payload
        if mode == 'invalid-fairlight': fields = fields[:-8]
        rate = struct.pack('<d', 30 if mode == 'wrong-rate' else 60).hex()
        archive.writestr('MediaPool/Master/MpFolder.xml', f'<MpFolder><Sm2Sequence><FrameRate>{rate}</FrameRate><FieldsBlob>{fields.hex()}</FieldsBlob></Sm2Sequence></MpFolder>')
        archive.writestr('SeqContainer/test.xml', xml)
        if mode == 'ambiguous-sequence': archive.writestr('SeqContainer/other.xml', xml)
    if mode == 'invalid-plan': plan[1]['timeline_start_frame'] = 61
    try:
        result = verify_drt(path, dict(segments=plan, timeline_timebase="60/1"), source, require_color=True, require_leveler=True)
        print(json.dumps(result))
    except ValueError as error:
        print(str(error), file=sys.stderr)
        sys.exit(2)
`;

function run(mode) {
  return spawnSync("python3", ["-c", program, mode], { encoding: "utf8" });
}

for (const mode of ["valid", "subframe"]) {
  test(`native DRT verifies matching cuts and color (${mode})`, { skip: !pythonAvailable }, () => {
    const result = run(mode);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.clips, 2);
    assert.equal(report.graded_clips, 2);
    assert.equal(report.frames, 150);
    assert.equal(report.frame_rate, 60);
    assert.equal(report.leveler_state_verified, true);
    assert.equal(report.audio_origin, 3600);
    assert.equal(report.video_origin, 3600);
    assert.match(report.sha256, /^[a-f0-9]{64}$/u);
    assert.ok(report.bytes > 0);
    assert.equal(report.playback_verified, false);
  });
}

for (const mode of ["disabled-cleaner", "invalid-fairlight", "wrong-rate", "ungraded", "audio-offset", "audio-origin", "wrong-duration", "wrong-source", "empty-source", "malformed-time", "missing-audio", "ambiguous-sequence", "entity", "invalid-plan"]) {
  test(`native DRT rejects ${mode}`, { skip: !pythonAvailable }, () => {
    const result = run(mode);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.ok(result.stderr.trim());
  });
}
