#!/usr/bin/env python3
"""
Wayland desktop agent for AT-SPI inspection and approved RemoteDesktop input.

Provides:
1. AT-SPI2 (gi.repository.Atspi): Zero-prompt inspection of open 3rd-party
   applications, window titles, visible text content, and interactive UI
   control coordinates on Wayland.
2. org.freedesktop.portal.RemoteDesktop: User-approved mouse and keyboard input.
"""

from __future__ import annotations

import json
import os
import queue
import re
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import gi

gi.require_version("Atspi", "2.0")
from gi.repository import Atspi, Gio, GLib  # noqa: E402

TOKEN_PATH = Path(os.path.expanduser("~/.config/sde_pavan/remote_desktop_token"))
PORTAL_BUS = "org.freedesktop.portal.Desktop"
PORTAL_PATH = "/org/freedesktop/portal/desktop"
REMOTE_DESKTOP_IFACE = "org.freedesktop.portal.RemoteDesktop"
SCREENCAST_IFACE = "org.freedesktop.portal.ScreenCast"
REQUEST_IFACE = "org.freedesktop.portal.Request"
SESSION_IFACE = "org.freedesktop.portal.Session"

BTN_LEFT = 0x110
BTN_RIGHT = 0x111

KEYSYM_SPECIAL: Dict[str, int] = {
    "ENTER": 0xFF0D,
    "RETURN": 0xFF0D,
    "TAB": 0xFF09,
    "ESC": 0xFF1B,
    "ESCAPE": 0xFF1B,
    "BACKSPACE": 0xFF08,
    "DELETE": 0xFFFF,
    "DEL": 0xFFFF,
    "HOME": 0xFF50,
    "END": 0xFF57,
    "PGUP": 0xFF55,
    "PAGEUP": 0xFF55,
    "PGDN": 0xFF56,
    "PAGEDOWN": 0xFF56,
    "UP": 0xFF52,
    "DOWN": 0xFF54,
    "LEFT": 0xFF51,
    "RIGHT": 0xFF53,
    "SPACE": 0x0020,
    "CTRL": 0xFFE3,
    "CONTROL": 0xFFE3,
    "COMMANDORCONTROL": 0xFFE3,
    "ALT": 0xFFE9,
    "OPTION": 0xFFE9,
    "SHIFT": 0xFFE1,
    "CMD": 0xFFEB,
    "SUPER": 0xFFEB,
    "META": 0xFFEB,
    "F1": 0xFFBE,
    "F2": 0xFFBF,
    "F3": 0xFFC0,
    "F4": 0xFFC1,
    "F5": 0xFFC2,
    "F6": 0xFFC3,
    "F7": 0xFFC4,
    "F8": 0xFFC5,
    "F9": 0xFFC6,
    "F10": 0xFFC7,
    "F11": 0xFFC8,
    "F12": 0xFFC9,
}

SHIFTED_CHARS = set('~!@#$%^&*()_+{}|:"<>?')


def _safe_atspi_call(fn, default=None):
    try:
        return fn()
    except Exception:
        return default


_ATSPI_QUERY_ALIASES: Dict[str, Tuple[str, ...]] = {
    "texteditor": ("gnometexteditor", "texteditor", "org.gnome.texteditor", "gedit", "kate", "mousepad", "pluma", "xed", "leafpad"),
    "vscode": ("code", "visualstudiocode", "vscodium"),
    "files": ("nautilus", "org.gnome.nautilus", "thunar", "dolphin", "nemo", "pcmanfm"),
    "settings": ("gnomecontrolcenter", "controlcenter", "settings"),
    "terminal": ("gnometerminal", "terminal", "ptyxis", "konsole", "kitty", "alacritty", "tilix"),
    "brave": ("brave", "bravebrowser"),
    "chrome": ("chrome", "googlechrome", "chromium"),
    "firefox": ("firefox", "mozillafirefox"),
}


def _norm_ident(value: str) -> str:
    return re.sub(r"[^a-z0-9]+", "", (value or "").lower())


def _window_matches_query(window: Dict[str, Any], q_lower: str) -> bool:
    app_lower = str(window.get("appName", "")).lower()
    title_lower = str(window.get("windowTitle", "")).lower()
    if q_lower in app_lower or q_lower in title_lower:
        return True
    q_norm = _norm_ident(q_lower)
    if not q_norm:
        return False
    app_norm = _norm_ident(app_lower)
    title_norm = _norm_ident(title_lower)
    if q_norm in app_norm or q_norm in title_norm:
        return True
    alias_stems = _ATSPI_QUERY_ALIASES.get(q_norm)
    if alias_stems and any(stem in app_norm or stem in app_lower for stem in alias_stems):
        return True
    tokens = [tok for tok in re.split(r"[^a-z0-9]+", q_lower) if len(tok) >= 2]
    if len(tokens) > 1 and all(tok in app_lower or tok in title_lower for tok in tokens):
        return True
    return False


def _extract_atspi_windows(
    query: Optional[str] = None,
    include_tree: bool = False,
    max_text_chars: int = 2800,
    max_controls: int = 30,
) -> Dict[str, Any]:
    """Read open 3rd-party windows and interactive UI tree via Wayland AT-SPI2."""
    desktop = Atspi.get_desktop(0)
    if desktop is None:
        return {"ok": False, "windows": [], "error": "atspi_desktop_unavailable"}

    child_count = _safe_atspi_call(desktop.get_child_count, 0) or 0
    windows: List[Dict[str, Any]] = []
    q_lower = (query or "").strip().lower()

    for i in range(min(child_count, 40)):
        app_node = _safe_atspi_call(lambda idx=i: desktop.get_child_at_index(idx))
        if app_node is None:
            continue
        app_name = str(_safe_atspi_call(app_node.get_name, "") or "").strip()
        if not app_name or app_name in {
            "gnome-shell",
            "xdg-desktop-portal-gnome",
            "xdg-desktop-portal-gtk",
            "ibus-extension-gtk3",
            "Emerald Vortex — AI Desktop Co-Pilot",
            "AcademiaAI // Emerald Vortex",
        }:
            continue
        pid = _safe_atspi_call(app_node.get_process_id, None)
        win_count = _safe_atspi_call(app_node.get_child_count, 0) or 0

        for j in range(min(win_count, 12)):
            win_node = _safe_atspi_call(lambda idx=j: app_node.get_child_at_index(idx))
            if win_node is None:
                continue
            win_title = str(_safe_atspi_call(win_node.get_name, "") or "").strip()
            if not win_title or "Emerald Vortex" in win_title:
                continue

            state_set = _safe_atspi_call(win_node.get_state_set)
            is_active = bool(
                state_set and _safe_atspi_call(lambda: state_set.contains(Atspi.StateType.ACTIVE), False)
            )
            is_visible = bool(
                state_set and _safe_atspi_call(lambda: state_set.contains(Atspi.StateType.VISIBLE), True)
            )
            is_minimized = bool(
                state_set
                and _safe_atspi_call(
                    lambda: state_set.contains(Atspi.StateType.ICONIFIED),
                    False,
                )
            )
            if not is_visible and not is_minimized:
                continue

            ext = None
            try:
                comp = win_node.get_component_iface()
                if comp is not None:
                    r = comp.get_extents(Atspi.CoordType.SCREEN)
                    if r and r.width > 0 and r.height > 0:
                        ext = {"x": int(r.x), "y": int(r.y), "width": int(r.width), "height": int(r.height)}
            except Exception:
                ext = None

            entry: Dict[str, Any] = {
                "appName": app_name,
                "processName": app_name.lower(),
                "windowTitle": win_title,
                "pid": int(pid) if isinstance(pid, int) and pid > 0 else None,
                "isForeground": is_active,
                "isMinimized": is_minimized,
                "bounds": ext,
            }

            if include_tree and (
                is_active or (q_lower and (q_lower in app_name.lower() or q_lower in win_title.lower()))
            ):
                texts: List[str] = []
                controls: List[Dict[str, Any]] = []
                total_len = 0

                def walk(node: Any, depth: int) -> None:
                    nonlocal total_len
                    if depth > 9 or (total_len >= max_text_chars and len(controls) >= max_controls):
                        return
                    role = str(_safe_atspi_call(node.get_role_name, "") or "").lower()
                    name = str(_safe_atspi_call(node.get_name, "") or "").strip()

                    # Read text interface if present
                    node_text = ""
                    try:
                        ti = node.get_text_iface()
                        if ti is not None:
                            cnt = ti.get_character_count()
                            if cnt and cnt > 0:
                                node_text = (ti.get_text(0, min(cnt, 400)) or "").strip()
                    except Exception:
                        pass

                    snippet = node_text or name
                    if snippet and total_len < max_text_chars and len(snippet) > 1:
                        if snippet not in texts[-4:]:
                            texts.append(snippet[:260])
                            total_len += len(snippet[:260])

                    if len(controls) < max_controls and role in {
                        "push button",
                        "toggle button",
                        "link",
                        "entry",
                        "combo box",
                        "menu item",
                        "page tab",
                        "check box",
                        "text",
                    }:
                        try:
                            c = node.get_component_iface()
                            if c is not None:
                                rect = c.get_extents(Atspi.CoordType.SCREEN)
                                if rect and rect.width > 4 and rect.height > 4 and rect.x >= 0 and rect.y >= 0:
                                    controls.append(
                                        {
                                            "role": role,
                                            "label": (name or node_text or role)[:80],
                                            "x": int(rect.x + rect.width // 2),
                                            "y": int(rect.y + rect.height // 2),
                                            "width": int(rect.width),
                                            "height": int(rect.height),
                                        }
                                    )
                        except Exception:
                            pass

                    n_children = _safe_atspi_call(node.get_child_count, 0) or 0
                    for k in range(min(n_children, 45)):
                        ch = _safe_atspi_call(lambda idx=k: node.get_child_at_index(idx))
                        if ch is not None:
                            walk(ch, depth + 1)

                walk(win_node, 0)
                entry["visibleText"] = "\n".join(texts)[:max_text_chars]
                entry["controls"] = controls

            windows.append(entry)

    windows.sort(key=lambda w: (0 if w.get("isForeground") else 1, w.get("appName", "")))
    if q_lower:
        filtered = [w for w in windows if _window_matches_query(w, q_lower)]
    else:
        filtered = windows

    return {"ok": True, "windows": filtered, "allCount": len(windows)}


class WaylandDesktopAgent:
    def __init__(self) -> None:
        self._bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        self._session_handle: Optional[str] = None
        self._stream_node_id: Optional[int] = None
        self._has_remote_input: bool = False
        self._portal_lock = threading.Lock()
        self._portal_failed_permanently: bool = False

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
        except Exception:
            pass

    def _clear_token(self) -> None:
        try:
            TOKEN_PATH.unlink(missing_ok=True)
        except OSError:
            pass

    def _call_iface(
        self, iface: str, method: str, params: GLib.Variant, fd_list: Any = None
    ) -> Any:
        if fd_list is not None:
            return self._bus.call_with_unix_fd_list_sync(
                PORTAL_BUS,
                PORTAL_PATH,
                iface,
                method,
                params,
                None,
                Gio.DBusCallFlags.NONE,
                20000,
                fd_list,
                None,
            )
        return self._bus.call_sync(
            PORTAL_BUS,
            PORTAL_PATH,
            iface,
            method,
            params,
            None,
            Gio.DBusCallFlags.NONE,
            20000,
            None,
        )

    def _portal_step(
        self,
        iface: str,
        method: str,
        params: GLib.Variant,
        handle_token: str,
        timeout_ms: int = 90000,
    ) -> Tuple[int, Dict[str, Any]]:
        sender_name = self._bus.get_unique_name().lstrip(":").replace(".", "_")
        expected_path = f"/org/freedesktop/portal/desktop/request/{sender_name}/{handle_token}"
        result_box: Dict[str, Any] = {}
        thread_ctx = GLib.MainContext.new()
        thread_ctx.push_thread_default()
        loop = GLib.MainLoop.new(thread_ctx, False)

        def on_response(_conn, _sender, _obj_path, _iface, _signal, sig_params, *_args):
            code, results = sig_params.unpack()
            result_box["code"] = int(code)
            result_box["results"] = dict(results or {})
            if loop.is_running():
                loop.quit()

        # Subscribe BEFORE calling D-Bus so synchronous/fast portal Response signals are never missed
        sub_id = self._bus.signal_subscribe(
            PORTAL_BUS,
            REQUEST_IFACE,
            "Response",
            expected_path,
            None,
            Gio.DBusSignalFlags.NO_MATCH_RULE,
            on_response,
            None,
        )
        timeout_src = GLib.timeout_source_new(timeout_ms)
        timeout_src.set_callback(
            lambda *_: (result_box.setdefault("code", 2), loop.quit() if loop.is_running() else None, False)[-1]
        )
        timeout_src.attach(thread_ctx)
        try:
            res = self._call_iface(iface, method, params)
            returned_path = str(res.unpack()[0] or "")
            if returned_path and returned_path != expected_path:
                self._bus.signal_unsubscribe(sub_id)
                sub_id = self._bus.signal_subscribe(
                    PORTAL_BUS,
                    REQUEST_IFACE,
                    "Response",
                    returned_path,
                    None,
                    Gio.DBusSignalFlags.NO_MATCH_RULE,
                    on_response,
                    None,
                )
            if "code" not in result_box:
                loop.run()
        finally:
            try:
                timeout_src.destroy()
            except Exception:
                pass
            self._bus.signal_unsubscribe(sub_id)
            thread_ctx.pop_thread_default()

        return int(result_box.get("code", 2)), dict(result_box.get("results") or {})

    def start_portal(self, force: bool = False, require_remote_input: bool = False) -> Tuple[bool, Optional[str]]:
        del require_remote_input
        with self._portal_lock:
            if force:
                self._portal_failed_permanently = False
                self._close_session()
            if self._session_handle and self._has_remote_input:
                return True, None
            if self._portal_failed_permanently:
                return False, "portal_declined_in_session"

            saved_token = None if force else self._read_saved_token()
            if saved_token:
                ok, error = self._start_portal_attempt(saved_token)
                if ok:
                    return True, None
                # A saved grant can become stale (portal upgrade, revoked
                # permission, changed device selection). Clear it and prompt
                # once instead of failing forever.
                logger.info("Saved RemoteDesktop grant failed (%s); retrying with a prompt.", error)
                self._clear_token()
                self._close_session()
                ok, error = self._start_portal_attempt(None)
            else:
                ok, error = self._start_portal_attempt(None)
            if ok:
                return True, None
            self._portal_failed_permanently = True
            return False, error or "RemoteDesktop permission was not granted."

    def _start_portal_attempt(self, saved_token: Optional[str]) -> Tuple[bool, Optional[str]]:
        try:
            create_token = f"sde_pavan_create_{uuid.uuid4().hex[:8]}"
            create_code, create_result = self._portal_step(
                REMOTE_DESKTOP_IFACE,
                "CreateSession",
                GLib.Variant(
                    "(a{sv})",
                    ({
                        "handle_token": GLib.Variant("s", create_token),
                        "session_handle_token": GLib.Variant(
                            "s", f"sde_pavan_rd_{uuid.uuid4().hex[:8]}"
                        ),
                    },),
                ),
                create_token,
                timeout_ms=10000,
            )
            if create_code != 0 or "session_handle" not in create_result:
                raise RuntimeError(f"RemoteDesktop CreateSession failed ({create_code})")
            self._session_handle = str(create_result["session_handle"])

            devices_token = f"sde_pavan_devices_{uuid.uuid4().hex[:8]}"
            device_options: Dict[str, GLib.Variant] = {
                "handle_token": GLib.Variant("s", devices_token),
                "types": GLib.Variant("u", 3),
                "persist_mode": GLib.Variant("u", 2),
            }
            if saved_token:
                device_options["restore_token"] = GLib.Variant("s", saved_token)
            devices_code, _ = self._portal_step(
                REMOTE_DESKTOP_IFACE,
                "SelectDevices",
                GLib.Variant("(oa{sv})", (self._session_handle, device_options)),
                devices_token,
                timeout_ms=10000,
            )
            if devices_code != 0:
                raise RuntimeError(f"RemoteDesktop SelectDevices failed ({devices_code})")

            # RemoteDesktop absolute pointer events require the selected stream geometry.
            # This agent never opens the stream or receives screen frames.
            source_token = f"sde_pavan_source_{uuid.uuid4().hex[:8]}"
            source_options: Dict[str, GLib.Variant] = {
                "handle_token": GLib.Variant("s", source_token),
                "types": GLib.Variant("u", 1),
                "multiple": GLib.Variant("b", False),
                "cursor_mode": GLib.Variant("u", 2),
            }
            source_code, _ = self._portal_step(
                SCREENCAST_IFACE,
                "SelectSources",
                GLib.Variant("(oa{sv})", (self._session_handle, source_options)),
                source_token,
                timeout_ms=10000,
            )
            if source_code != 0:
                raise RuntimeError(f"RemoteDesktop input source selection failed ({source_code})")

            start_token = f"sde_pavan_start_{uuid.uuid4().hex[:8]}"
            start_code, start_result = self._portal_step(
                REMOTE_DESKTOP_IFACE,
                "Start",
                GLib.Variant(
                    "(osa{sv})",
                    (
                        self._session_handle,
                        "",
                        {"handle_token": GLib.Variant("s", start_token)},
                    ),
                ),
                start_token,
                timeout_ms=110000,
            )
            if start_code != 0:
                raise RuntimeError(f"RemoteDesktop Start declined/cancelled ({start_code})")

            granted_devices = int(start_result.get("devices") or 0)
            self._has_remote_input = bool(granted_devices & 3)
            streams = start_result.get("streams") or []
            if streams:
                self._stream_node_id = int(streams[0][0])
            restore_token = start_result.get("restore_token")
            if isinstance(restore_token, GLib.Variant):
                restore_token = restore_token.unpack()
            if self._has_remote_input and isinstance(restore_token, str) and restore_token:
                self._save_token(restore_token)
            if not self._has_remote_input or self._stream_node_id is None:
                raise RuntimeError("RemoteDesktop input permission was not granted.")
            return True, None
        except Exception as exc:
            self._close_session()
            return False, str(exc)

    def _ensure_remote_input(self) -> None:
        if not self._has_remote_input:
            ok, err = self.start_portal(force=False, require_remote_input=True)
            if not ok:
                raise RuntimeError(err or "RemoteDesktop portal unavailable")
        if not self._has_remote_input or not self._session_handle:
            raise RuntimeError("RemoteDesktop input permission not granted for this session")

    def _send_keysym(self, keysym: int, pressed: bool) -> None:
        self._call_iface(
            REMOTE_DESKTOP_IFACE,
            "NotifyKeyboardKeysym",
            GLib.Variant("(oa{sv}iu)", (self._session_handle, {}, int(keysym), 1 if pressed else 0)),
        )

    def perform_input(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        kind = str(payload.get("kind") or "").lower()
        self._ensure_remote_input()

        if kind == "click":
            stream_id = int(self._stream_node_id or 0)
            x = float(payload.get("x", 0))
            y = float(payload.get("y", 0))
            btn_name = str(payload.get("button") or "left").lower()
            btn_code = BTN_RIGHT if btn_name == "right" else BTN_LEFT
            self._call_iface(
                REMOTE_DESKTOP_IFACE,
                "NotifyPointerMotionAbsolute",
                GLib.Variant("(oa{sv}udd)", (self._session_handle, {}, stream_id, x, y)),
            )
            time.sleep(0.03)
            repeats = 2 if btn_name == "double" else 1
            for _ in range(repeats):
                self._call_iface(
                    REMOTE_DESKTOP_IFACE,
                    "NotifyPointerButton",
                    GLib.Variant("(oa{sv}iu)", (self._session_handle, {}, btn_code, 1)),
                )
                time.sleep(0.02)
                self._call_iface(
                    REMOTE_DESKTOP_IFACE,
                    "NotifyPointerButton",
                    GLib.Variant("(oa{sv}iu)", (self._session_handle, {}, btn_code, 0)),
                )
                time.sleep(0.04)
            return {"ok": True, "message": f"Clicked at ({int(x)}, {int(y)})"}

        if kind == "type_text":
            text = str(payload.get("text") or "")
            for ch in text:
                if ch == "\n":
                    self._send_keysym(KEYSYM_SPECIAL["ENTER"], True)
                    self._send_keysym(KEYSYM_SPECIAL["ENTER"], False)
                elif ch == "\t":
                    self._send_keysym(KEYSYM_SPECIAL["TAB"], True)
                    self._send_keysym(KEYSYM_SPECIAL["TAB"], False)
                else:
                    code = ord(ch)
                    keysym = code if code < 0x100 else (0x01000000 | code)
                    need_shift = ch.isupper() or ch in SHIFTED_CHARS
                    if need_shift:
                        self._send_keysym(KEYSYM_SPECIAL["SHIFT"], True)
                    self._send_keysym(keysym, True)
                    self._send_keysym(keysym, False)
                    if need_shift:
                        self._send_keysym(KEYSYM_SPECIAL["SHIFT"], False)
                time.sleep(0.0025)
            return {"ok": True, "message": f"Typed {len(text)} character(s)"}

        if kind == "hotkey":
            shortcut = str(payload.get("shortcut") or "")
            parts = [p.strip() for p in shortcut.split("+") if p.strip()]
            if not parts:
                raise RuntimeError("Empty shortcut")
            mods: List[int] = []
            primary: Optional[int] = None
            for idx, part in enumerate(parts):
                upper = part.upper()
                if idx < len(parts) - 1 and upper in KEYSYM_SPECIAL:
                    mods.append(KEYSYM_SPECIAL[upper])
                elif upper in KEYSYM_SPECIAL:
                    primary = KEYSYM_SPECIAL[upper]
                elif len(part) == 1:
                    primary = ord(part.lower())
                else:
                    raise RuntimeError(f"Unsupported key '{part}'")
            if primary is None:
                raise RuntimeError("Missing primary key in shortcut")
            for m in mods:
                self._send_keysym(m, True)
            self._send_keysym(primary, True)
            time.sleep(0.02)
            self._send_keysym(primary, False)
            for m in reversed(mods):
                self._send_keysym(m, False)
            return {"ok": True, "message": f"Sent shortcut {shortcut}"}

        if kind == "switcher":
            steps = max(1, min(30, int(payload.get("steps") or 1)))
            reverse = bool(payload.get("reverse"))
            alt = KEYSYM_SPECIAL["ALT"]
            shift = KEYSYM_SPECIAL["SHIFT"]
            tab = KEYSYM_SPECIAL["TAB"]
            # Hold Alt down for the whole cycle. Pressing separate Alt+Tab
            # chords toggles between the two most-recent windows on GNOME
            # instead of walking the full MRU list.
            self._send_keysym(alt, True)
            time.sleep(0.05)
            if reverse:
                self._send_keysym(shift, True)
                time.sleep(0.03)
            try:
                for _ in range(steps):
                    self._send_keysym(tab, True)
                    time.sleep(0.03)
                    self._send_keysym(tab, False)
                    time.sleep(0.07)
            finally:
                if reverse:
                    self._send_keysym(shift, False)
                    time.sleep(0.02)
                self._send_keysym(alt, False)
            return {"ok": True, "message": f"Cycled window switcher {steps} step(s)"}

        if kind == "scroll":
            direction = str(payload.get("direction") or "down").lower()
            amount = max(1, min(20, int(payload.get("amount") or 3)))
            steps = amount if direction == "down" else -amount
            self._call_iface(
                REMOTE_DESKTOP_IFACE,
                "NotifyPointerAxisDiscrete",
                GLib.Variant("(oa{sv}ui)", (self._session_handle, {}, 0, steps)),
            )
            return {"ok": True, "message": f"Scrolled {direction}"}

        raise RuntimeError(f"Unsupported Wayland input kind: {kind}")

    def stop(self) -> None:
        self._close_session()

    def _close_session(self) -> None:
        session_handle = self._session_handle
        self._session_handle = None
        self._stream_node_id = None
        self._has_remote_input = False
        if not session_handle:
            return
        try:
            self._bus.call_sync(
                PORTAL_BUS,
                session_handle,
                SESSION_IFACE,
                "Close",
                GLib.Variant("()", ()),
                None,
                Gio.DBusCallFlags.NONE,
                5000,
                None,
            )
        except Exception as exc:
            print(f"RemoteDesktop session cleanup failed: {exc}", file=sys.stderr, flush=True)


def main() -> int:
    agent = WaylandDesktopAgent()
    stdout_lock = threading.Lock()
    portal_queue: "queue.Queue[Optional[Dict[str, Any]]]" = queue.Queue()

    def emit(obj: Dict[str, Any]) -> None:
        with stdout_lock:
            print(json.dumps(obj), flush=True)

    def handle_portal_req(req: Dict[str, Any]) -> Dict[str, Any]:
        cmd = str(req.get("cmd") or "").upper()
        req_id = req.get("id")
        if cmd == "WARM_PORTAL":
            ok, err = agent.start_portal(
                force=bool(req.get("force")),
                require_remote_input=bool(req.get("requireRemoteInput")),
            )
            res = {"ok": ok, "remoteInputEnabled": agent._has_remote_input, "error": err}
        elif cmd == "INPUT":
            try:
                res = agent.perform_input(req)
            except Exception as exc:
                res = {"ok": False, "error": str(exc)}
        else:
            res = {"ok": False, "error": f"unknown_cmd:{cmd}"}
        if req_id is not None:
            res["id"] = req_id
        return res

    def portal_worker() -> None:
        while True:
            req = portal_queue.get()
            if req is None:
                portal_queue.task_done()
                break
            try:
                out = handle_portal_req(req)
            except Exception as exc:
                out = {"ok": False, "error": str(exc)}
                if req.get("id") is not None:
                    out["id"] = req.get("id")
            emit(out)
            portal_queue.task_done()

    worker = threading.Thread(target=portal_worker, daemon=True)
    worker.start()

    # Ready immediately so Atspi window/app inspection never blocks on portal dialogs!
    emit({"ready": True})

    try:
        for raw_line in sys.stdin:
            stripped = raw_line.strip()
            if not stripped:
                continue
            if stripped.upper() == "QUIT":
                break
            try:
                req = json.loads(stripped)
                cmd = str(req.get("cmd") or "").upper()
                req_id = req.get("id")
                if cmd == "QUIT":
                    break
                if cmd in {"LIST_WINDOWS", "READ_ACTIVE"}:
                    res = _extract_atspi_windows(
                        query=req.get("query"),
                        include_tree=(cmd == "READ_ACTIVE" or bool(req.get("includeTree"))),
                    )
                    if req_id is not None:
                        res["id"] = req_id
                    emit(res)
                else:
                    portal_queue.put(req)
            except Exception as exc:
                emit({"ok": False, "error": str(exc)})
    finally:
        portal_queue.put(None)
        agent.stop()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
