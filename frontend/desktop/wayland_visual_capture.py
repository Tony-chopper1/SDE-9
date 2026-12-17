#!/usr/bin/env python3
"""User-authorized, continuous XDG Portal ScreenCast capture for GNOME Wayland."""

from __future__ import annotations

import base64
import json
import logging
import os
import queue
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import gi

gi.require_version("Gst", "1.0")
from gi.repository import Gio, GLib, Gst  # noqa: E402

Gst.init(None)

PORTAL_BUS = "org.freedesktop.portal.Desktop"
PORTAL_PATH = "/org/freedesktop/portal/desktop"
SCREENCAST_IFACE = "org.freedesktop.portal.ScreenCast"
SESSION_IFACE = "org.freedesktop.portal.Session"
REQUEST_IFACE = "org.freedesktop.portal.Request"
MAX_FRAME_BYTES = 960_000
PORTAL_RESPONSE_TIMEOUT_MS = 120_000
TOKEN_PATH = Path(os.path.expanduser("~/.config/sde_pavan/screencast_token"))
logging.basicConfig(
    level=logging.WARNING,
    format="%(asctime)s %(levelname)s %(name)s %(message)s",
    stream=sys.stderr,
)
logger = logging.getLogger("wayland_visual_capture")


class PortalCancelled(Exception):
    pass


class WaylandVisualCapture:
    def __init__(self) -> None:
        self._bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        self._lock = threading.RLock()
        self._emit_lock = threading.Lock()
        self._frame_ready = threading.Condition()
        self._commands: "queue.Queue[Optional[Dict[str, Any]]]" = queue.Queue()
        self._state = "IDLE"
        self._session_handle: Optional[str] = None
        self._session_subscription: Optional[int] = None
        self._streams: List[Dict[str, Any]] = []
        self._selected_stream = 0
        self._pipeline: Optional[Gst.Pipeline] = None
        self._pipeline_bus: Any = None
        self._remote_fd: Optional[int] = None
        self._latest_frame: Optional[Dict[str, Any]] = None
        self._frame_sequence = 0
        self._last_frame_emitted_sequence = 0
        self._last_frame_emitted = 0.0
        self._capture_fps = 5
        self._emit_fps = 1
        self._max_width = 1280
        self._max_height = 720
        self._jpeg_quality = 62
        self._cancel_start = threading.Event()
        self._stopping = threading.Event()
        self._start_worker: Optional[threading.Thread] = None

    def _emit(self, payload: Dict[str, Any]) -> None:
        with self._emit_lock:
            print(json.dumps(payload, separators=(",", ":")), flush=True)

    def _set_state(self, state: str, **details: Any) -> None:
        with self._lock:
            self._state = state
            payload = {"type": "status", "state": state, **details}
        self._emit(payload)

    @staticmethod
    def _token(prefix: str) -> str:
        return f"{prefix}_{uuid.uuid4().hex}"

    def _read_saved_token(self) -> Optional[str]:
        try:
            if TOKEN_PATH.is_file():
                token = TOKEN_PATH.read_text(encoding="utf-8").strip()
                return token or None
        except OSError:
            return None
        return None

    def _save_token(self, token: str) -> None:
        if not token:
            return
        try:
            TOKEN_PATH.parent.mkdir(parents=True, exist_ok=True)
            TOKEN_PATH.write_text(token, encoding="utf-8")
            os.chmod(TOKEN_PATH, 0o600)
        except OSError:
            logger.warning("Could not persist the ScreenCast restore token.", exc_info=True)

    def _clear_token(self) -> None:
        try:
            TOKEN_PATH.unlink(missing_ok=True)
        except OSError:
            pass

    def _portal_request(
        self,
        interface: str,
        method: str,
        signature: str,
        args: Tuple[Any, ...],
        handle_token: str,
    ) -> Tuple[int, Dict[str, Any]]:
        unique_name = (self._bus.get_unique_name() or "").lstrip(":").replace(".", "_")
        expected_path = f"/org/freedesktop/portal/desktop/request/{unique_name}/{handle_token}"
        response: Dict[str, Any] = {}
        context = GLib.MainContext.new()
        context.push_thread_default()
        loop = GLib.MainLoop.new(context, False)

        def on_response(_connection: Any, _sender: str, _path: str, _interface: str,
                        _signal: str, parameters: GLib.Variant, *_args: Any) -> None:
            code, values = parameters.unpack()
            response["code"] = int(code)
            response["values"] = dict(values or {})
            if loop.is_running():
                loop.quit()

        subscription = self._bus.signal_subscribe(
            PORTAL_BUS,
            REQUEST_IFACE,
            "Response",
            expected_path,
            None,
            Gio.DBusSignalFlags.NONE,
            on_response,
            None,
        )
        timeout_source = GLib.timeout_source_new(PORTAL_RESPONSE_TIMEOUT_MS)
        timeout_source.set_callback(
            lambda *_: (response.setdefault("code", 2), loop.quit() if loop.is_running() else None, False)[-1]
        )
        timeout_source.attach(context)
        cancel_source = GLib.timeout_source_new(100)
        request_path = expected_path

        def check_cancelled(*_args: Any) -> bool:
            if self._cancel_start.is_set():
                response.setdefault("code", 2)
                if loop.is_running():
                    loop.quit()
                return False
            return True

        cancel_source.set_callback(check_cancelled)
        cancel_source.attach(context)
        try:
            returned = self._bus.call_sync(
                PORTAL_BUS,
                PORTAL_PATH,
                interface,
                method,
                GLib.Variant(signature, args),
                None,
                Gio.DBusCallFlags.NONE,
                20_000,
                None,
            )
            request_path = str(returned.unpack()[0] or "")
            if request_path and request_path != expected_path and "code" not in response:
                self._bus.signal_unsubscribe(subscription)
                subscription = self._bus.signal_subscribe(
                    PORTAL_BUS,
                    REQUEST_IFACE,
                    "Response",
                    request_path,
                    None,
                    Gio.DBusSignalFlags.NONE,
                    on_response,
                    None,
                )
            while "code" not in response and not self._cancel_start.is_set():
                loop.run()
            if self._cancel_start.is_set():
                try:
                    self._bus.call_sync(
                        PORTAL_BUS,
                        request_path,
                        REQUEST_IFACE,
                        "Close",
                        None,
                        None,
                        Gio.DBusCallFlags.NONE,
                        1000,
                        None,
                    )
                except Exception:
                    pass
                raise PortalCancelled("Screen sharing was stopped before authorization completed.")
        finally:
            timeout_source.destroy()
            cancel_source.destroy()
            self._bus.signal_unsubscribe(subscription)
            context.pop_thread_default()
        return int(response.get("code", 2)), dict(response.get("values") or {})

    @staticmethod
    def _dict_variant(values: Dict[str, GLib.Variant]) -> Dict[str, GLib.Variant]:
        return values

    def _create_session(self) -> str:
        session_token = self._token("visual_session")
        handle_token = self._token("visual_request")
        code, result = self._portal_request(
            SCREENCAST_IFACE,
            "CreateSession",
            "(a{sv})",
            (self._dict_variant({
                "handle_token": GLib.Variant("s", handle_token),
                "session_handle_token": GLib.Variant("s", session_token),
            }),),
            handle_token,
        )
        if code != 0:
            raise RuntimeError(f"ScreenCast session creation was cancelled (response {code}).")
        session_handle = result.get("session_handle")
        if not isinstance(session_handle, str) or not session_handle:
            raise RuntimeError("The ScreenCast portal returned no session handle.")
        self._session_handle = session_handle
        self._session_subscription = self._bus.signal_subscribe(
            PORTAL_BUS,
            SESSION_IFACE,
            "Closed",
            session_handle,
            None,
            Gio.DBusSignalFlags.NONE,
            self._on_session_closed,
            None,
        )
        return session_handle

    def _on_session_closed(self, *_args: Any) -> None:
        if self._state not in {"STOPPING", "IDLE"}:
            self._set_state("ERROR", error="The GNOME ScreenCast session closed.")
            self._release_pipeline()
            self._session_handle = None
            self._streams = []
            if self._session_subscription is not None:
                self._bus.signal_unsubscribe(self._session_subscription)
                self._session_subscription = None

    def _select_sources(self, session_handle: str) -> None:
        restore_token = self._read_saved_token()
        attempts: List[Optional[str]] = [restore_token] if restore_token else [None]
        if restore_token:
            # A stale token must not leave the app permanently unusable.
            attempts.append(None)
        last_code = 2
        for token_value in attempts:
            token = self._token("visual_sources")
            options = {
                "handle_token": GLib.Variant("s", token),
                "types": GLib.Variant("u", 3),  # monitor and window sources
                "multiple": GLib.Variant("b", False),
                "cursor_mode": GLib.Variant("u", 2),  # embedded cursor when supported
                # 2 = remember the grant until the user revokes it, so the
                # system dialog is not shown on every capture session.
                "persist_mode": GLib.Variant("u", 2),
            }
            if token_value:
                options["restore_token"] = GLib.Variant("s", token_value)
            try:
                last_code, _ = self._portal_request(
                    SCREENCAST_IFACE,
                    "SelectSources",
                    "(oa{sv})",
                    (session_handle, self._dict_variant(options)),
                    token,
                )
            except PortalCancelled:
                raise
            except Exception:
                if not token_value:
                    raise
                # The portal rejected the stored grant outright.
                logger.info(
                    "The saved ScreenCast grant was rejected; requesting fresh authorization.",
                    exc_info=True,
                )
                self._clear_token()
                continue
            if last_code == 0:
                return
            if token_value:
                # A stale token must not leave the app permanently unusable.
                logger.info(
                    "The saved ScreenCast grant failed (%s); requesting fresh authorization.",
                    last_code,
                )
                self._clear_token()
                if last_code == 1:
                    # The user cancelled the fallback prompt; do not ask twice.
                    break
        raise RuntimeError(f"ScreenCast source selection was cancelled (response {last_code}).")

    def _start_session(self, session_handle: str) -> List[Dict[str, Any]]:
        token = self._token("visual_start")
        code, result = self._portal_request(
            SCREENCAST_IFACE,
            "Start",
            "(osa{sv})",
            (session_handle, "", self._dict_variant({"handle_token": GLib.Variant("s", token)})),
            token,
        )
        if code != 0:
            raise RuntimeError(f"ScreenCast authorization was cancelled (response {code}).")
        restore_token = result.get("restore_token")
        if isinstance(restore_token, GLib.Variant):
            restore_token = restore_token.unpack()
        if isinstance(restore_token, str) and restore_token:
            self._save_token(restore_token)
        raw_streams = result.get("streams")
        streams: List[Dict[str, Any]] = []
        for node_id, properties in raw_streams or []:
            props = dict(properties or {})
            size = props.get("size")
            dimensions = size.unpack() if isinstance(size, GLib.Variant) else size
            width = int(dimensions[0]) if dimensions and len(dimensions) == 2 else 0
            height = int(dimensions[1]) if dimensions and len(dimensions) == 2 else 0
            source_type = props.get("source_type", 0)
            if isinstance(source_type, GLib.Variant):
                source_type = source_type.unpack()
            position = props.get("position", (0, 0))
            if isinstance(position, GLib.Variant):
                position = position.unpack()
            streams.append({
                "nodeId": int(node_id),
                "width": width,
                "height": height,
                "sourceType": int(source_type),
                "position": list(position),
            })
        if not streams:
            raise RuntimeError("The ScreenCast portal did not return any authorized streams.")
        return streams

    def _open_pipewire_fd(self, session_handle: str) -> int:
        response, fd_list = self._bus.call_with_unix_fd_list_sync(
            PORTAL_BUS,
            PORTAL_PATH,
            SCREENCAST_IFACE,
            "OpenPipeWireRemote",
            GLib.Variant("(oa{sv})", (session_handle, self._dict_variant({}))),
            None,
            Gio.DBusCallFlags.NONE,
            20_000,
            Gio.UnixFDList.new(),
            None,
        )
        handle_index = int(response.unpack()[0])
        return fd_list.get(handle_index)

    def _scaled_size(self, source: Dict[str, Any]) -> Tuple[int, int]:
        width = source["width"] or self._max_width
        height = source["height"] or self._max_height
        scale = min(1.0, self._max_width / width, self._max_height / height)
        return max(1, round(width * scale)), max(1, round(height * scale))

    def _start_pipeline(self, index: int) -> None:
        session_handle = self._session_handle
        if not session_handle:
            raise RuntimeError("No authorized ScreenCast session is active.")
        if index < 0 or index >= len(self._streams):
            raise ValueError(f"Source index {index} is not available.")
        self._release_pipeline()
        source = self._streams[index]
        width, height = self._scaled_size(source)
        remote_fd = self._open_pipewire_fd(session_handle)
        pipeline_desc = (
            f"pipewiresrc fd={remote_fd} path={source['nodeId']} always-copy=true do-timestamp=true ! "
            "queue leaky=downstream max-size-buffers=1 ! videoconvert ! videoscale ! "
            f"video/x-raw,format=I420,width={width},height={height} ! "
            f"jpegenc quality={self._jpeg_quality} ! "
            "appsink name=visual_sink emit-signals=true max-buffers=1 drop=true sync=false"
        )
        pipeline: Optional[Gst.Pipeline] = None
        try:
            parsed = Gst.parse_launch(pipeline_desc)
            if not isinstance(parsed, Gst.Pipeline):
                raise RuntimeError("GStreamer did not create a capture pipeline.")
            pipeline = parsed
            sink = pipeline.get_by_name("visual_sink")
            if sink is None:
                raise RuntimeError("GStreamer appsink is missing.")
            sink.connect("new-sample", self._on_new_sample)
            self._pipeline_bus = pipeline.get_bus()
            result = pipeline.set_state(Gst.State.PLAYING)
            if result == Gst.StateChangeReturn.FAILURE:
                raise RuntimeError("GStreamer could not start the PipeWire pipeline.")
            self._pipeline = pipeline
            self._remote_fd = remote_fd
            self._selected_stream = index
            self._set_state(
                "STREAMING",
                selectedSource=source,
                availableSources=self._streams,
                captureFps=self._capture_fps,
                frameWidth=width,
                frameHeight=height,
            )
            threading.Thread(target=self._watch_pipeline, daemon=True, name="wayland-gst-bus").start()
        except Exception:
            if pipeline is not None:
                pipeline.set_state(Gst.State.NULL)
            os.close(remote_fd)
            raise

    def _on_new_sample(self, sink: Any) -> Gst.FlowReturn:
        sample = sink.emit("pull-sample")
        if sample is None:
            return Gst.FlowReturn.ERROR
        buffer = sample.get_buffer()
        caps = sample.get_caps()
        if buffer is None:
            return Gst.FlowReturn.ERROR
        ok, mapped = buffer.map(Gst.MapFlags.READ)
        if not ok:
            return Gst.FlowReturn.ERROR
        try:
            jpeg = bytes(mapped.data)
            if len(jpeg) < 4 or len(jpeg) > MAX_FRAME_BYTES:
                return Gst.FlowReturn.OK
            if not (jpeg.startswith(b"\xff\xd8") and jpeg.endswith(b"\xff\xd9")):
                return Gst.FlowReturn.OK
            width = height = 0
            if caps and caps.get_size() > 0:
                structure = caps.get_structure(0)
                has_width, cap_width = structure.get_int("width")
                has_height, cap_height = structure.get_int("height")
                width = int(cap_width) if has_width else 0
                height = int(cap_height) if has_height else 0
            with self._frame_ready:
                self._frame_sequence += 1
                self._latest_frame = {
                    "type": "frame",
                    "sequence": self._frame_sequence,
                    "capturedAt": int(time.time() * 1000),
                    "timestampNs": int(buffer.pts) if buffer.pts != Gst.CLOCK_TIME_NONE else None,
                    "sourceIndex": self._selected_stream,
                    "width": width,
                    "height": height,
                    "mimeType": "image/jpeg",
                    "byteLength": len(jpeg),
                    "imageBase64": base64.b64encode(jpeg).decode("ascii"),
                }
                self._frame_ready.notify()
        finally:
            buffer.unmap(mapped)
        return Gst.FlowReturn.OK

    def _watch_pipeline(self) -> None:
        pipeline = self._pipeline
        bus = self._pipeline_bus
        if pipeline is None or bus is None:
            return
        while self._pipeline is pipeline and self._state not in {"STOPPING", "IDLE", "PAUSED"}:
            message = bus.timed_pop_filtered(
                500 * Gst.MSECOND,
                Gst.MessageType.ERROR | Gst.MessageType.EOS,
            )
            if message is None:
                continue
            error = message.parse_error()[0] if message.type == Gst.MessageType.ERROR else "PipeWire stream ended."
            self._set_state("ERROR", error=str(error))
            self._release_pipeline()
            return

    def _release_pipeline(self) -> None:
        with self._lock:
            pipeline = self._pipeline
            remote_fd = self._remote_fd
            self._pipeline = None
            self._pipeline_bus = None
            self._remote_fd = None
        if pipeline is not None:
            pipeline.set_state(Gst.State.NULL)
        if remote_fd is not None:
            try:
                os.close(remote_fd)
            except OSError:
                pass

    def _close_session(self) -> None:
        session_handle = self._session_handle
        self._session_handle = None
        subscription = self._session_subscription
        self._session_subscription = None
        if subscription is not None:
            self._bus.signal_unsubscribe(subscription)
        if session_handle:
            try:
                self._bus.call_sync(
                    PORTAL_BUS,
                    session_handle,
                    SESSION_IFACE,
                    "Close",
                    None,
                    None,
                    Gio.DBusCallFlags.NONE,
                    3000,
                    None,
                )
            except Exception:
                pass

    def _start_authorized_capture(self, payload: Dict[str, Any]) -> None:
        try:
            self._capture_fps = max(1, min(15, int(payload.get("captureFps", 5))))
            self._emit_fps = max(1, min(2, int(payload.get("previewFps", 1))))
            self._max_width = max(320, min(1920, int(payload.get("maxWidth", 1280))))
            self._max_height = max(240, min(1080, int(payload.get("maxHeight", 720))))
            self._jpeg_quality = max(35, min(90, int(payload.get("jpegQuality", 62))))
            self._cancel_start.clear()
            self._set_state("REQUESTING_PERMISSION")
            had_saved_token = bool(self._read_saved_token())
            session_handle = self._create_session()
            if self._cancel_start.is_set():
                raise PortalCancelled("Screen sharing was stopped before authorization completed.")
            self._set_state("INITIALIZING")
            self._select_sources(session_handle)
            if self._cancel_start.is_set():
                raise PortalCancelled("Screen sharing was stopped before authorization completed.")
            try:
                self._streams = self._start_session(session_handle)
            except Exception:
                if not had_saved_token or self._cancel_start.is_set():
                    raise
                logger.info("Stored ScreenCast grant failed on Start; clearing token and retrying fresh authorization.")
                self._clear_token()
                self._close_session()
                session_handle = self._create_session()
                self._select_sources(session_handle)
                if self._cancel_start.is_set():
                    raise PortalCancelled("Screen sharing was stopped before authorization completed.")
                self._streams = self._start_session(session_handle)
            self._start_pipeline(int(payload.get("sourceIndex", 0)))
        except PortalCancelled:
            self._release_pipeline()
            self._close_session()
            self._streams = []
            self._set_state("IDLE")
        except Exception as exc:
            logger.exception("ScreenCast session startup failed")
            self._release_pipeline()
            self._close_session()
            self._streams = []
            err_msg = str(exc)
            if "cancelled" in err_msg.lower():
                self._set_state("IDLE", error="Screen sharing permission was cancelled.")
            else:
                self._set_state("ERROR", error=err_msg or type(exc).__name__)

    def _emit_frames(self) -> None:
        frame_interval = 1.0 / self._emit_fps
        while not self._stopping.is_set():
            with self._frame_ready:
                self._frame_ready.wait(timeout=0.5)
                frame = self._latest_frame
            if (
                not frame
                or frame["sequence"] <= self._last_frame_emitted_sequence
                or self._state != "STREAMING"
            ):
                continue
            now = time.monotonic()
            if now - self._last_frame_emitted < frame_interval:
                continue
            self._last_frame_emitted = now
            self._last_frame_emitted_sequence = frame["sequence"]
            self._emit(frame)

    def _start(self, payload: Dict[str, Any]) -> None:
        if self._start_worker is not None and self._start_worker.is_alive():
            if self._state in {"REQUESTING_PERMISSION", "INITIALIZING"} and not self._cancel_start.is_set():
                return
            self._cancel_start.set()
            self._start_worker.join(timeout=2.5)
            if self._start_worker.is_alive():
                self._emit({
                    "type": "command",
                    "ok": False,
                    "error": "The previous ScreenCast authorization is still shutting down.",
                })
                return
        if self._state == "STREAMING" and self._streams:
            source = self._streams[self._selected_stream]
            width, height = self._scaled_size(source)
            self._set_state(
                "STREAMING",
                selectedSource=source,
                availableSources=self._streams,
                captureFps=self._capture_fps,
                frameWidth=width,
                frameHeight=height,
            )
            return
        if self._state == "PAUSED" and self._streams:
            self._start_pipeline(self._selected_stream)
            return
        self._cancel_start.clear()
        self._start_worker = threading.Thread(
            target=self._start_authorized_capture,
            args=(payload,),
            daemon=True,
            name="wayland-portal-start",
        )
        self._start_worker.start()

    def _command(self, payload: Dict[str, Any]) -> None:
        command = str(payload.get("command", "")).upper()
        try:
            if command == "START":
                self._start(payload)
            elif command == "PAUSE":
                if self._state == "STREAMING":
                    self._release_pipeline()
                    self._set_state("PAUSED", selectedSource=self._streams[self._selected_stream])
                else:
                    raise RuntimeError("Observation is not streaming.")
            elif command == "RESUME":
                if self._state != "PAUSED":
                    raise RuntimeError("Observation is not paused.")
                self._start_pipeline(self._selected_stream)
            elif command == "SELECT_SOURCE":
                index = int(payload.get("sourceIndex", -1))
                if self._state != "STREAMING":
                    raise RuntimeError("Sources can only be changed while streaming.")
                self._start_pipeline(index)
            elif command == "RESTART":
                if self._state in {"REQUESTING_PERMISSION", "INITIALIZING"}:
                    self._cancel_start.set()
                    if self._start_worker is not None:
                        self._start_worker.join(timeout=3)
                        if self._start_worker.is_alive():
                            self._set_state(
                                "ERROR",
                                error="The previous ScreenCast authorization is still shutting down.",
                            )
                            return
                self._set_state("STOPPING")
                self._release_pipeline()
                self._close_session()
                self._streams = []
                self._latest_frame = None
                if payload.get("clearToken"):
                    self._clear_token()
                self._set_state("IDLE")
                self._start(payload)
            elif command == "STOP":
                if self._state in {"REQUESTING_PERMISSION", "INITIALIZING"}:
                    self._cancel_start.set()
                    if self._start_worker is not None and self._start_worker.is_alive():
                        self._start_worker.join(timeout=3.0)
                self._set_state("STOPPING")
                self._release_pipeline()
                self._close_session()
                self._streams = []
                self._latest_frame = None
                if payload.get("clearToken"):
                    self._clear_token()
                self._set_state("IDLE")
            elif command == "QUIT":
                self._stopping.set()
                self._cancel_start.set()
                self._release_pipeline()
                self._close_session()
            else:
                raise ValueError(f"Unsupported visual capture command: {command}")
            self._emit({"type": "command", "ok": True, "command": command})
        except Exception as exc:
            self._emit({"type": "command", "ok": False, "command": command, "error": str(exc)})

    def run(self) -> int:
        threading.Thread(target=self._emit_frames, daemon=True, name="visual-frame-publisher").start()
        self._emit({"type": "ready", "backend": "xdg-portal-pipewire"})
        try:
            for line in sys.stdin:
                if not line.strip():
                    continue
                try:
                    payload = json.loads(line)
                    if not isinstance(payload, dict):
                        raise ValueError("Commands must be JSON objects.")
                    self._command(payload)
                    if str(payload.get("command", "")).upper() == "QUIT":
                        break
                except (json.JSONDecodeError, ValueError) as exc:
                    self._emit({"type": "command", "ok": False, "error": str(exc)})
        finally:
            self._stopping.set()
            self._cancel_start.set()
            self._release_pipeline()
            self._close_session()
        return 0


if __name__ == "__main__":
    raise SystemExit(WaylandVisualCapture().run())
