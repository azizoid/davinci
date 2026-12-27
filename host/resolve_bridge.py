#!/usr/bin/env python3
"""Authenticated adapter for native Resolve timeline and project exports."""

import json
import hmac
import os
import secrets
import time
from fractions import Fraction
from threading import Lock
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import DaVinciResolveScript as dvr_script
from drt_verify import verify_drt


HOST_PROJECT_ROOT = Path(
    os.environ.get("DAVINCHI_DATA_DIR") or os.environ.get("HOST_PROJECT_ROOT") or Path.cwd() / "Videos"
).resolve()
PORT = int(os.environ.get("RESOLVE_BRIDGE_PORT", "8787"))
TOKEN_PATH = HOST_PROJECT_ROOT / ".work" / "resolve-bridge.token"


def create_bridge_token() -> str:
    TOKEN_PATH.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    token = secrets.token_urlsafe(32)
    descriptor = os.open(TOKEN_PATH, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as token_file:
        token_file.write(token)
    os.chmod(TOKEN_PATH, 0o600)
    return token


BRIDGE_TOKEN = None
EXECUTION_LOCK = Lock()


def resolve_path(container_path: str) -> Path:
    if container_path.startswith("/workspace/"):
        candidate = HOST_PROJECT_ROOT / container_path.removeprefix("/workspace/")
    else:
        candidate = Path(container_path)
    candidate = candidate.resolve()
    try:
        candidate.relative_to(HOST_PROJECT_ROOT)
    except ValueError as error:
        raise ValueError(f"Path is outside HOST_PROJECT_ROOT: {container_path}") from error
    return candidate


def connect_resolve():
    resolve = dvr_script.scriptapp("Resolve")
    if resolve is None:
        raise RuntimeError(
            "Could not connect to DaVinci Resolve. Open Resolve and enable external scripting in Preferences."
        )
    return resolve


def snapshot_timeline(timeline):
    items = []
    for track_type in ("video", "audio"):
        try:
            track_items = timeline.GetItemListInTrack(track_type, 1) or []
        except Exception:
            track_items = []
        for item in track_items:
            media = item.GetMediaPoolItem()
            media_path = media.GetClipProperty("File Path") if media else None
            items.append(
                {
                    "track_type": track_type,
                    "name": item.GetName(),
                    "start_frame": item.GetStart(),
                    "end_frame": item.GetEnd(),
                    "duration_frames": item.GetDuration(),
                    "source_start_frame": item.GetSourceStartFrame(),
                    "source_end_frame": item.GetSourceEndFrame(),
                    "source_path": str(Path(media_path).resolve()) if media_path else None,
                }
            )
    return {
        "timeline_name": timeline.GetName(),
        "timeline_id": timeline.GetUniqueId(),
        "start_frame": timeline.GetStartFrame(),
        "frame_rate": frame_rate(timeline),
        "items": items,
    }


def choose_render_codec(project):
    formats = project.GetRenderFormats() or {}
    format_name = "mp4" if "mp4" in formats else next(iter(formats), None)
    if not format_name:
        raise RuntimeError("Resolve reported no render formats.")

    codecs = project.GetRenderCodecs(format_name) or {}
    codec_name = None
    for key, value in codecs.items():
        if "h264" in str(key).lower() or "h264" in str(value).lower():
            codec_name = value if isinstance(value, str) else key
            break
    if codec_name:
        project.SetCurrentRenderFormatAndCodec(format_name, codec_name)
    return format_name, codec_name


def frame_rate(host_object):
    get_settings = getattr(host_object, "GetSettings", None)
    if callable(get_settings):
        return get_settings().get("timelineFrameRate")
    return host_object.GetSetting("timelineFrameRate")


def set_frame_rate(project, rate):
    value = f"{float(Fraction(rate)):.3f}".rstrip("0").rstrip(".")
    set_settings = getattr(project, "SetSettings", None)
    if callable(set_settings):
        return set_settings({"timelineFrameRate": value})
    return project.SetSetting("timelineFrameRate", value)


def ensure_timeline_size(project, size, new_project):
    settings = {
        "timelineResolutionWidth": str(int(size["width"])),
        "timelineResolutionHeight": str(int(size["height"])),
    }
    if new_project:
        set_settings = getattr(project, "SetSettings", None)
        if callable(set_settings):
            set_settings(settings)
        else:
            for name, value in settings.items():
                project.SetSetting(name, value)
    get_settings = getattr(project, "GetSettings", None)
    actual = get_settings() if callable(get_settings) else {name: project.GetSetting(name) for name in settings}
    if any(str(actual.get(name)) != value for name, value in settings.items()):
        raise RuntimeError("Resolve could not match the requested resolution. Use the exported FCPXML timeline.")


def find_timeline(project, name):
    for index in range(1, project.GetTimelineCount() + 1):
        timeline = project.GetTimelineByIndex(index)
        if timeline and timeline.GetName() == name:
            return timeline
    return None


def apply_framing(timeline, segments, reuse):
    items = sorted(timeline.GetItemListInTrack("video", 1) or [], key=lambda item: item.GetStart())
    applied, skipped = [], []
    for index, segment in enumerate(segments):
        scale = segment["framing"]["scale"]
        if scale == 1:
            continue
        try:
            item = items[index] if len(items) == len(segments) else None
            if item is None or reuse:
                skipped.append(segment["segment_id"])
                continue
            set_properties = getattr(item, "SetProperties", None)
            if callable(set_properties):
                success = set_properties({"ZoomX": scale, "ZoomY": scale})
            else:
                success = item.SetProperty("ZoomX", scale) and item.SetProperty("ZoomY", scale)
            (applied if success else skipped).append(segment["segment_id"])
        except Exception:
            skipped.append(segment["segment_id"])
    return {"reframed_segments": applied, "skipped_segments": skipped, "chapter_markers": "sidecar"}


def execute(plan):
    native = plan["schema_version"] == "1.2"
    if not native and plan["schema_version"] != "1.1":
        raise ValueError("Unsupported timeline request version.")
    target = plan["target"]
    source_path = resolve_path(target["source_path"])
    output_path = resolve_path(target["render_path"]) if target.get("render_path") else None
    project_export_path = resolve_path(target["timeline_export_path" if native else "project_export_path"])
    if native and (project_export_path.suffix.lower() != ".drt" or project_export_path.exists()):
        raise ValueError("A new DRT export path is required.")
    project_export_path.parent.mkdir(parents=True, exist_ok=True)
    if not source_path.is_file():
        raise RuntimeError(f"Resolve source does not exist: {source_path}")
    segments = plan["segments"]
    if not segments:
        raise RuntimeError("Timeline request contains no kept source segments.")

    resolve = connect_resolve()
    project_manager = resolve.GetProjectManager()
    project_name = target["project_name"]
    existing_names = project_manager.GetProjectListInCurrentFolder() or []
    if project_name in existing_names:
        project = project_manager.LoadProject(project_name)
    else:
        project = project_manager.CreateProject(project_name)
        if project and not set_frame_rate(project, plan["timeline_timebase"]):
            current = str(frame_rate(project)).split()[0]
            if abs(float(current) - float(Fraction(plan["timeline_timebase"]))) > 0.005:
                raise RuntimeError("Resolve could not set the requested timeline frame rate.")
    if not project:
        raise RuntimeError(f"Could not create or load Resolve project: {project_name}")
    size = target.get("size") if native else target.get("portrait_size")
    if size:
        ensure_timeline_size(project, size, project_name not in existing_names)

    timeline_name = target["timeline_name"]
    timeline = find_timeline(project, timeline_name)
    if native and timeline is not None:
        # A previous attempt may be partially assembled or manually edited.
        timeline_name += " " + secrets.token_hex(4)
        timeline = None
    reused = timeline is not None
    if not reused:
        media_pool = project.GetMediaPool()
        imported = media_pool.ImportMedia([{"FilePath": str(source_path)}])
        if not imported:
            raise RuntimeError(f"Resolve could not import source media: {source_path}")
        timeline = media_pool.CreateEmptyTimeline(timeline_name)
        if timeline is None:
            raise RuntimeError(f"Could not create Resolve timeline: {timeline_name}")
        if not project.SetCurrentTimeline(timeline) or project.GetCurrentTimeline().GetUniqueId() != timeline.GetUniqueId():
            raise RuntimeError("Could not activate the new Resolve timeline.")
        if native and plan.get("fairlight_preset") and not project.ApplyFairlightPresetToCurrentTimeline(plan["fairlight_preset"]):
            raise RuntimeError("Could not apply the requested Fairlight preset.")
        origin = timeline.GetStartFrame()
        clips = [
            {
                "mediaPoolItem": imported[0],
                "startFrame": segment["source_start_frame"],
                "endFrame": segment["source_end_frame"] if native else segment["source_end_frame"] - 1,
                "recordFrame": origin + segment["timeline_start_frame"],
            }
            for segment in segments
        ]
        if not media_pool.AppendToTimeline(clips):
            raise RuntimeError("Could not append the planned source ranges to the Resolve timeline.")

    treatments = apply_framing(timeline, segments, reused)
    project.SetCurrentTimeline(timeline)
    if native:
        if treatments["skipped_segments"]:
            raise RuntimeError("Resolve could not apply the planned framing.")
        items = timeline.GetItemListInTrack("video", 1) or []
        if len(items) != len(segments) or not all(item.SetCDL(plan["grade"]) for item in items):
            raise RuntimeError("Resolve could not grade every video clip.")
        for chapter in plan.get("chapters", []):
            timeline.AddMarker(chapter["timeline_start_frame"], "Blue", chapter["title"], "", 1)
        if not project_manager.SaveProject():
            raise RuntimeError("Resolve did not save its generated project.")
        temporary = project_export_path.with_name(f"timeline-{secrets.token_hex(8)}.drt")
        try:
            if not timeline.Export(str(temporary), resolve.EXPORT_DRT):
                raise RuntimeError("Resolve could not export a native timeline.")
            verification = verify_drt(temporary, segments, source_path, require_color=True, require_leveler=bool(plan.get("fairlight_preset")))
            temporary.replace(project_export_path)
        finally:
            temporary.unlink(missing_ok=True)
        return {
            "project_name": project_name, "timeline_name": timeline_name,
            "source_path": str(source_path), "timeline_export_path": str(project_export_path),
            "verification": verification, "treatments": treatments, "timeline_snapshot": snapshot_timeline(timeline),
        }
    voice_isolation = {
        "requested": True,
        "applied": False,
        "track_index": 1,
        "amount": 70,
        "message": None,
    }
    try:
        if timeline.GetTrackCount("audio") < 1:
            voice_isolation["message"] = "Timeline has no audio track."
        else:
            applied = timeline.SetVoiceIsolationState(
                1,
                {"isEnabled": True, "amount": voice_isolation["amount"]},
            )
            voice_isolation["applied"] = bool(applied)
            if not applied:
                voice_isolation["message"] = (
                    "Resolve did not enable Voice Isolation. Confirm DaVinci Resolve Studio 20.1 or later."
                )
    except Exception as error:
        voice_isolation["message"] = (
            "Could not enable native Voice Isolation. Confirm DaVinci Resolve Studio 20.1 or later "
            f"and scripting access is enabled: {error}"
        )
    project_manager.SaveProject()
    if not project_manager.ExportProject(project_name, str(project_export_path), True):
        raise RuntimeError(f"Resolve could not export project: {project_export_path}")

    result = {
        "project_name": project_name,
        "timeline_name": timeline_name,
        "project_export_path": str(project_export_path),
        "source_path": str(source_path),
        "voice_isolation": voice_isolation,
        "treatments": treatments,
        "timeline_snapshot": snapshot_timeline(timeline),
    }
    if output_path is not None:
        output_path.parent.mkdir(parents=True, exist_ok=True)
        format_name, codec_name = choose_render_codec(project)
        render_settings = {
            "SelectAllFrames": True,
            "TargetDir": str(output_path.parent),
            "CustomName": output_path.stem,
            "ExportVideo": True,
            "ExportAudio": True,
            "VideoQuality": "Best",
            "AudioCodec": "aac",
            "ReplaceExistingFilesInPlace": True,
        }
        if not project.SetRenderSettings(render_settings):
            raise RuntimeError("Resolve rejected the render settings.")
        render_job_id = project.AddRenderJob()
        if not render_job_id:
            raise RuntimeError("Resolve could not create the render job.")
        if not project.StartRendering([render_job_id]):
            raise RuntimeError("Resolve could not start the render job.")
        while project.IsRenderingInProgress():
            time.sleep(1)
        status = project.GetRenderJobStatus(render_job_id) or {}
        if status.get("JobStatus") != "Complete":
            raise RuntimeError(f"Resolve render failed: {status}")
        if not output_path.exists():
            raise RuntimeError(f"Resolve reported completion but output is missing: {output_path}")
        result.update({
            "render_path": str(output_path),
            "render_format": format_name,
            "render_codec": codec_name,
            "render_status": status,
        })
    return result


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format_string, *args):
        print(format_string % args, flush=True)

    def send_json(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def is_authorized(self):
        supplied = self.headers.get("Authorization", "")
        expected = f"Bearer {BRIDGE_TOKEN}"
        return hmac.compare_digest(supplied, expected)

    def do_GET(self):
        if not self.is_authorized():
            self.send_json(401, {"error": "unauthorized"})
            return
        if self.path == "/health":
            try:
                resolve = connect_resolve()
                self.send_json(200, {"ok": True, "resolve_version": resolve.GetVersion()})
            except Exception as error:
                self.send_json(503, {"ok": False, "error": str(error)})
            return
        self.send_json(404, {"error": "not found"})

    def do_POST(self):
        if not self.is_authorized():
            self.send_json(401, {"error": "unauthorized"})
            return
        if self.path != "/execute":
            self.send_json(404, {"error": "not found"})
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
            plan = json.loads(self.rfile.read(size))
            with EXECUTION_LOCK:
                result = execute(plan)
            self.send_json(200, result)
        except Exception as error:
            self.send_json(500, {"ok": False, "error": str(error)})


if __name__ == "__main__":
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    BRIDGE_TOKEN = create_bridge_token()
    print(f"Resolve bridge listening on 127.0.0.1:{PORT} with token authentication", flush=True)
    print(f"Project root: {HOST_PROJECT_ROOT}", flush=True)
    try:
        server.serve_forever()
    finally:
        server.server_close()
        TOKEN_PATH.unlink(missing_ok=True)
