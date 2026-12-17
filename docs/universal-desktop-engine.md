# Universal Desktop Control Engine

This document describes the app-agnostic automation engine in `frontend/desktop`.
It replaces per-application automation with a reusable foundation; individual
applications are supported through adapters, not hardcoded branches.

## Layers

1. **Native / CLI / D-Bus / MCP** — desktop-entry discovery, process inspection,
   `xdg-open`, shell command execution, MPRIS media control, verified filesystem
   operations.
2. **AT-SPI accessibility** — window enumeration, visible text, and controls via
   `wayland_desktop_agent.py`. Accessibility is always preferred for inspection
   and clicking labelled controls.
3. **Visual / OCR fallback** — `visualInteraction.ts` reads captured frames with
   `tesseract` when it is installed. When capture or OCR is unavailable the layer
   reports the limitation and never claims a visual match.

Input (mouse, keyboard, scrolling) goes through the existing Wayland
RemoteDesktop portal helper; no fixed-coordinate-only automation is assumed.
The first action that needs input asks for the system RemoteDesktop permission
on demand and reports clearly if it is declined, so a previously unseen portal
prompt never looks like a silent failure.

Both portal grants are remembered: ScreenCast capture and RemoteDesktop input
request `persist_mode: 2` and store the returned restore token under
`~/.config/sde_pavan/screencast_token` and
`~/.config/sde_pavan/remote_desktop_token`. Later sessions reuse the token, so
the system dialog appears only once until the user revokes the grant in
GNOME Settings → Privacy → Screen Sharing / Remote Desktop. A stale token is
transparently discarded and re-requested rather than failing permanently.

## Modules

| File | Responsibility |
| --- | --- |
| `applicationDiscovery.ts` | Procfs process enumeration, desktop-entry/process/window matching, stable window ids. |
| `applicationRegistry.ts` | Unified running/installed application records, adapter resolution, ambient context, crash tracking. |
| `applicationContext.ts` | Per-application workspace/file/directory/terminal/browser context and clarification on ambiguity. |
| `adapters/` | IDE, browser, file manager, terminal, office, media, settings, calculator and generic adapters. |
| `desktopPermissions.ts` | Restriction/Safe/Turbo modes, confirmation prompts, audit trail, security-prompt detection. |
| `universalFileSystem.ts` | Create/read/edit/rename/move/copy/search/stat/delete/open/extract with verification. |
| `desktopActionManager.ts` | Single serialized queue so concurrent requests cannot fight over windows or files. |
| `visualInteraction.ts` | Frame OCR, text search, dialog detection, graceful degradation. |
| `applicationControl.ts` | `UniversalDesktopControlEngine`: discovery, focus/launch/close, adapter action planning, step execution and verification. |

## Adding an adapter

Register an object implementing `ApplicationAdapter` in
`frontend/desktop/adapters/` (or call `registry.register(...)` at runtime):

```ts
{
  id: 'my-app',
  priority: 50,
  capabilities: ['inspect'],
  supports: (app) => app.categories.includes('MyCategory'),
  planAction: (request) => ({ steps: [{ type: 'focus' }] }),
}
```

Adapters describe intent as generic plan steps (`focus`, `launch`, `click`,
`hotkey`, `file`, `run_command`, `verify_window_title`, ...). The central engine
executes them, so adapters cannot bypass permissions, verification or auditing.

Code tasks do not name an IDE. When the assistant does not specify one, the
desktop chooses the preferred installed application whose adapter is `ide`
(preferring an IDE that is already running) and launches it with the source
file. Spoken-name normalization in the backend only produces hints; the
desktop adapter registry remains the authority on which application a request
actually maps to.

## Permission modes

| Mode | Behaviour |
| --- | --- |
| `restriction` | Read/inspect/focus only. Input, writes, deletes, commands and installs are denied. |
| `safe` (default) | Low-risk actions run; consequential writes, delete, publish, install, purchase and security changes ask first. |
| `turbo` | Routine actions auto-approve and are audited; purchases, installs, private uploads and security changes still confirm. |

Authentication, CAPTCHA, MFA and security prompts are never automated in any
mode; the engine refuses and asks the user to complete them.

## IPC surface

The renderer can call (via `window.desktopAPI`):

- `listApplications`, `getAutomationStatus`, `resolveApplication`
- `inspectApplicationState`, `readAppContent`, `findUiElements`
- `performApplicationAction`, `switchApplication`, `reopenApplication`
- `getApplicationContexts`
- `getPermissionMode`, `setPermissionMode`, `getAuditTrail`
- `performUniversalFileOperation`
- `getVisualStatus`, `readScreenText`, `findVisualText`
- `getActionManagerStatus`, `resumeActions`
- `executeAgentSteps` (now also accepts `app_action`, `file_operation`,
  `switch_app`, `run_command` and `launch_app.filePath`)

## HUD resilience

The mini-HUD must never be able to wedge itself in an "Analyzing..." state or
refuse text input:

- Every backend call made by the renderer goes through
  `TypedVoicebotClient.withTimeout` (5 s health, 15 s session/approval, 30 s
  transcription, 60 s assistant/context/pipeline). A stalled provider therefore
  surfaces as a normal error instead of an endless spinner.
- A command owns an `AbortController`. Submitting, cancelling, or starting a new
  command aborts the previous request, and the `finally` block only clears the
  busy flag when it still owns that controller, so overlapping commands cannot
  clobber each other.
- The HUD input stays editable while a command is in flight; "Cancel" (or
  `Escape` in the input) aborts the request immediately.
- Each new command clears the previous answer, the previous on-screen
  "Issue/Fix" card, and the last watched issue. Only fresh per-command context
  (active window plus AT-SPI text) is sent to the model — the previous screen
  observation is never reused as `visible_text`, so a command can't be answered
  with the topic of the command before it. A passive visual observation that
  finishes while a command is in flight is discarded instead of overwriting the
  reply.
- Screen questions (for example "what's on my screen") send the latest captured
  frame with consent when Screen Context is on, instead of asking the user to
  enable capture that is already running.

## Focusing an existing window over Wayland

AT-SPI `bounds` for Wayland-native maximized windows are reported as
`(0, 0, clientWidth, clientHeight)` rather than global coordinates, so a
title-bar click at `y≈24` lands on the GNOME top bar (stealing focus) and a
coordinate click can hit the always-on-top HUD. Window identity is therefore
pid-based (browser/editor titles change with the active tab or document), and
maximized windows are raised through the GNOME switcher rather than coordinates.
The switcher holds Alt down while pressing Tab 1..N times and verifies the
foreground pid after each release, because separate Alt+Tab chords only toggle
between the two most-recent windows. The persisted RemoteDesktop token is reused,
so switching never re-prompts.
- Screen capture runs at 2 fps (1 fps preview) and is stopped as soon as screen
  context consent is revoked, which keeps the GPU/capture pipeline from starving
  the UI thread. On machines where the XWayland window still layers correctly,
  `SDE_DESKTOP_HARDWARE_GL=1` switches Electron off software SwiftShader
  rendering.

## Known environment limitations

- Snap-packaged browsers (for example Brave) may be blocked by AppArmor from
  exposing AT-SPI data. The engine reports the limitation instead of fabricating
  controls.
- Chromium-based browsers expose little or no accessibility content unless their
  accessibility mode is enabled. Launch them with
  `--force-renderer-accessibility` when the window is visible but no controls are
  reported.
- OCR requires `tesseract` on `PATH`; when missing, accessibility text remains
  the only text source.
- A minimized window is restored through the GNOME window switcher; if it is not
  present there, the engine returns focus to the original window and reports
  failure.
