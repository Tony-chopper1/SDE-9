# Screen perception migration

## What changed

The desktop application now uses a dedicated `wayland_visual_capture.py`
process for continuous screen observation. It requests a non-persistent
XDG ScreenCast session, receives authorized PipeWire frames through
GStreamer `pipewiresrc`/`appsink`, and publishes bounded JPEG samples to the
Electron main process. The renderer selects frames by visual change and sends
them to the backend for local-only Ollama/Qwen analysis.

The old one-shot `ScreenCaptureManager`/Electron `desktopCapturer` path and
the old helper's `CAPTURE` command, PipeWire pipeline, and `captureFrame()` API
were removed. The shared Wayland agent remains for AT-SPI window reading and
user-approved RemoteDesktop input; its ScreenCast source selection is used
only to provide stream geometry for absolute pointer events and it no longer
opens or reads a PipeWire stream.

Text-only visual observations are optionally retained in a per-user SQLite
database. Raw images are not stored. Retention defaults to one day and can be
configured from zero to 30 days with `VISUAL_CONTEXT_RETENTION_DAYS`; zero
disables persistence and clears saved observations. `VISUAL_CONTEXT_DB_PATH`
overrides the database location. Revoking screen context clears that
session's saved observations. Set `VISUAL_CONTEXT_EXCLUDED_APPS` to a
comma-separated list of case-insensitive app-name/window-title substrings to
skip frame analysis and exclude matching saved observations.

## Preserved behavior

- Existing AT-SPI window metadata, visible text, and controls.
- Explicit RemoteDesktop mouse and keyboard interaction.
- Existing assistant, conversation, and Ollama integration.
- Screen observation controls in the existing desktop UI.

## Ubuntu GNOME Wayland prerequisites

Install system GI/GStreamer and portal components (package names can vary by
Ubuntu release):

```sh
sudo apt install python3-gi gir1.2-gstreamer-1.0 gir1.2-gst-plugins-base-1.0 \
  gstreamer1.0-tools gstreamer1.0-pipewire gstreamer1.0-plugins-base \
  gstreamer1.0-plugins-good xdg-desktop-portal xdg-desktop-portal-gnome
```

Install the project's Python requirements into its backend environment, then
ensure Ollama is running with `qwen2.5vl:3b` available. Tesseract OCR is
optional; install `tesseract-ocr` to enable it. Run the Electron desktop
application from the GNOME Wayland session and explicitly enable Screen
Context; GNOME will display its permission chooser.

From `frontend/`, build with `npm run build && npm run desktop:build`, then
launch the desktop application using the project's normal desktop start
command.

## Validation status

Static Python compilation, backend unit/API tests, frontend unit tests, and
the frontend/Electron builds are run during development. A real portal
authorization, live desktop preview, restart/recovery session, and
15-minute capture run require an interactive GNOME session and user approval;
they have not been claimed as verified by this migration report.
