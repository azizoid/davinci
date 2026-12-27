"""Verify native Resolve timeline archives without modifying their private payloads."""

import argparse
import hashlib
from fractions import Fraction
import json
import math
from pathlib import Path
import re
import struct
import xml.etree.ElementTree as ET
import zipfile
import zlib


MAX_ENTRY_BYTES = 64 * 1024 * 1024
MAX_TOTAL_BYTES = 128 * 1024 * 1024


def _xml(data):
    if b"<!DOCTYPE" in data.upper() or b"<!ENTITY" in data.upper():
        raise ValueError("DRT XML may not contain entity declarations.")
    # Resolve serializes C++ names with ::, which standard XML parsers reject.
    data = re.sub(rb"(<\/?[A-Za-z_][\w:.-]*)(?=[\s>/])", lambda m: m[0].replace(b"::", b"__"), data)
    try:
        return ET.fromstring(data)
    except ET.ParseError as error:
        raise ValueError("DRT contains malformed XML.") from error


def _frames(text):
    """Resolve stores subframes as integer|little-endian float64 hexadecimal."""
    try:
        integer, separator, fraction = str(text).partition("|")
        if not re.fullmatch(r"-?\d+", integer):
            raise ValueError()
        number = int(integer)
        if separator:
            if not re.fullmatch(r"[a-fA-F0-9]{16}", fraction):
                raise ValueError()
            number += struct.unpack("<d", bytes.fromhex(fraction))[0]
        if not math.isfinite(number):
            raise ValueError()
        return number
    except (ValueError, struct.error) as error:
        raise ValueError("DRT contains an invalid frame value.") from error


def _has_dialogue_leveler(pool):
    # Resolve 21 serializes the Fairlight model as a Qt-compressed byte array.
    # Inspect the track state only. The string table also lists disabled FX.
    try:
        fields = bytes.fromhex(pool.findtext(".//Sm2Sequence/FieldsBlob") or "")
        key = "FLStudioModelBA".encode("utf-16be")
        pos = fields.index(key) + len(key)
        size = int.from_bytes(fields[pos+5:pos+9], "big")
        payload = fields[pos+9:pos+9+size]
        expected = int.from_bytes(payload[:4], "big")
        if not 0 < expected <= MAX_ENTRY_BYTES or len(payload) != size:
            return False
        decoder = zlib.decompressobj()
        model = decoder.decompress(payload[4:], expected + 1)
        if not decoder.eof or len(model) != expected:
            return False
        # Resolve 21.1 uses 64-byte parameter names followed by float32 values.
        # Merely finding the plugin name is insufficient when controls are off.
        start = model.index(b"bmd:Dialogue Leveler:")
        flags = (b"UI_ADV_RIDER_ON", b"UI_BAS_LIFTER_ON", b"UI_BAS_CLEANER_ON")
        return all(struct.unpack_from("<f", model, model.index(key, start) + 64)[0] == 1 for key in flags)
    except (ValueError, struct.error, zlib.error):
        return False


def verify_drt(path, segments, source_path, require_color=False, require_leveler=False):
    """Check native export against the saved plan. This does not certify playback.

    Audio treatment must additionally be observed through the native API or UI.
    Resolve keeps track effect states in opaque version-specific binary payloads.
    """
    source_path = Path(source_path).resolve()
    rate = None
    if isinstance(segments, dict):
        rate = segments.get("timeline_timebase")
        segments = segments.get("segments", [])
    if not segments:
        raise ValueError("Cannot verify a DRT without planned segments.")
    cursor = 0
    for segment in segments:
        start, end, offset = (segment.get(k) for k in ("source_start_frame", "source_end_frame", "timeline_start_frame"))
        if any(type(n) is not int for n in (start, end, offset)) or start < 0 or end <= start or offset != cursor:
            raise ValueError("Cannot verify an invalid edit plan.")
        cursor += end - start
    try:
        with zipfile.ZipFile(path) as archive:
            entries = archive.infolist()
            names = [entry.filename for entry in entries]
            if len(names) != len(set(names)):
                raise ValueError("DRT contains duplicate archive members.")
            if "project.xml" not in names or "MediaPool/Master/MpFolder.xml" not in names:
                raise ValueError("DRT is missing its project or media pool.")
            sequence_names = [name for name in names if re.fullmatch(r"SeqContainer/[^/]+\.xml", name)]
            if len(sequence_names) != 1:
                raise ValueError("DRT must contain exactly one sequence.")
            if any(entry.file_size > MAX_ENTRY_BYTES for entry in entries) or sum(e.file_size for e in entries) > MAX_TOTAL_BYTES:
                raise ValueError("DRT exceeds archive size limits.")
            roots = {name: _xml(archive.read(name)) for name in names if name.endswith(".xml")}
    except (zipfile.BadZipFile, OSError, RuntimeError) as error:
        raise ValueError("Could not read the native DRT export.") from error
    root = roots[sequence_names[0]]
    if root.tag != "Sm2SequenceContainer":
        raise ValueError("DRT has an unsupported sequence structure.")
    checked = {}
    if rate:
        encoded = roots["MediaPool/Master/MpFolder.xml"].findtext(".//Sm2Sequence/FrameRate")
        try:
            actual = struct.unpack_from("<d", bytes.fromhex(encoded or ""))[0]
            if not math.isfinite(actual) or abs(float(Fraction(rate)) - actual) > 0.005:
                raise ValueError()
        except (ValueError, TypeError, struct.error, ZeroDivisionError) as error:
            raise ValueError("DRT frame rate differs from the edit plan.") from error
        checked["frame_rate"] = actual
    graded = 0
    for kind in ("Video", "Audio"):
        tracks = root.findall(f"{kind}TrackVec/Element/Sm2TiTrack")
        if len(tracks) != 1:
            raise ValueError(f"DRT must contain one planned {kind.lower()} track.")
        clips = tracks[0].findall(f"Items/Element/Sm2Ti{kind}Clip")
        if len(clips) != len(segments):
            raise ValueError(f"DRT {kind.lower()} clip count differs from the edit plan.")
        clips.sort(key=lambda c: _frames(c.findtext("Start")))
        origin = _frames(clips[0].findtext("Start"))
        for clip, segment in zip(clips, segments):
            expected = {
                "Start": origin + segment["timeline_start_frame"],
                "In": segment["source_start_frame"],
                "Duration": segment["source_end_frame"] - segment["source_start_frame"],
            }
            for field, frames in expected.items():
                if abs(_frames(clip.findtext(field)) - frames) > 1e-5:
                    raise ValueError(f"DRT {kind.lower()} {field} differs from the edit plan.")
            media_path = clip.findtext("MediaFilePath")
            if not media_path or Path(media_path).resolve() != source_path:
                raise ValueError("DRT references different source media.")
            if kind == "Video":
                has_grade = clip.findtext(".//HasCorrection") == "true"
                graded += int(has_grade)
                if require_color and not has_grade:
                    raise ValueError("DRT lacks a color correction on a video clip.")
        checked[kind.lower() + "_clips"] = len(clips)
        checked[kind.lower() + "_origin"] = origin
    if checked["video_origin"] != checked["audio_origin"]:
        raise ValueError("DRT audio and video timeline origins differ.")
    if require_leveler and not _has_dialogue_leveler(roots["MediaPool/Master/MpFolder.xml"]):
        raise ValueError("DRT lacks the expected Fairlight Dialogue Leveler state.")
    content = Path(path).read_bytes()
    return {"status": "passed", "clips": len(segments), "graded_clips": graded,
            "sha256": hashlib.sha256(content).hexdigest(), "bytes": len(content),
            "frames": cursor, **checked, "leveler_state_verified": bool(require_leveler), "color_verified": bool(require_color), "playback_verified": False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("drt")
    parser.add_argument("plan")
    parser.add_argument("source")
    parser.add_argument("--require-color", action="store_true")
    parser.add_argument("--require-leveler", action="store_true")
    options = parser.parse_args()
    plan = json.loads(Path(options.plan).read_text())
    try:
        report = verify_drt(options.drt, plan, options.source, options.require_color, options.require_leveler)
    except ValueError as error:
        parser.error(str(error))
    print(json.dumps(report))


if __name__ == "__main__":
    main()
