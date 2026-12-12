# Audio & Voice Activity Detection (VAD) Troubleshooting Guide

This guide provides practical diagnosis steps, root causes, and verified solutions for common operational issues encountered in the SDK-9 Audio & VAD module (`packages/audio/`).

All troubleshooting procedures reference the actual error codes, state machines, and lifecycle implementations in this repository.

---

## Quick Reference: Error Codes & Lifecycle States

### Error Codes (SDK-9 Error Envelope)
| Error Code | Exception Class | Description | Retryable |
| :--- | :--- | :--- | :---: |
| `AUDIO_DEVICE_NOT_FOUND` | `DeviceNotFoundError` | Requested audio device ID does not exist or is unavailable. | No |
| `AUDIO_PERMISSION_DENIED` | `DevicePermissionError` | Access denied or permission in `DENIED`/`UNAVAILABLE`/`PROMPT` state. | No |
| `AUDIO_DEVICE_ERROR` | `AudioDeviceError` | General device management or adapter failure. | Contextual |
| `AUDIO_SOURCE_ERROR` | `AudioSourceError` | I/O failure or streaming exception from the underlying audio source. | Yes |
| `AUDIO_FRAME_INVALID` | `AudioFrameValidationError`| Frame length, sequence, or PCM byte payload validation failed. | No |
| `AUDIO_CONFIG_INVALID` | `AudioConfigError` | Unsupported sample rate, frame duration, or channel configuration. | No |
| `AUDIO_VAD_ERROR` | `VADError` | Voice Activity Detection algorithm evaluation fault. | No |

### Stream Lifecycle States (`StreamState` & `CaptureState`)
```
[IDLE] -------- start() -------> [RUNNING] <====== reconnect() ====== [DEVICE_LOST]
  ^                                 |   ^                                  |
  |                                 |   |                                  |
  +-- stop() / cancel() --- [PAUSED]   +--- handle_device_loss() --------+
```

| `StreamState` | `CaptureState` (UI) | Description |
| :--- | :--- | :--- |
| `IDLE` | `"idle"` | Controller initialized; capture has not started. |
| `RUNNING` | `"recording"` | Audio is actively capturing and streaming frames. |
| `PAUSED` | `"paused"` | Capture temporarily suspended; frames dropped without advancing session. |
| `DEVICE_LOST` | `"error"` | Hardware disconnected during streaming; awaiting reconnection or fallback. |
| `STOPPED` | `"idle"` | Session closed; all sources and buffers drained and released. |
| `ERROR` | `"error"` | Fatal permission or adapter exception encountered during startup. |

---

## 1. No Audio Device Found

### Symptom
Calling `adapter.select_device(device_id)` or initializing a stream fails with:
```
packages.audio.exceptions.DeviceNotFoundError: [AUDIO_DEVICE_NOT_FOUND] Audio device '...' not found.
```

### Diagnosis
1. Query available capture devices using the active adapter:
   ```python
   from packages.audio.device import MockAudioDeviceAdapter
   adapter = MockAudioDeviceAdapter()
   devices = adapter.list_devices()
   print([(d.device_id, d.name, d.is_available) for d in devices])
   ```
2. Check if a default device is designated:
   ```python
   default_dev = adapter.get_default_device()
   if not default_dev:
       print("No default audio device is configured.")
   ```
3. Run the CLI demo to inspect auto-discovered devices:
   ```bash
   python packages/audio/cli.py --iterations 10
   ```

### Root Causes
- The requested `device_id` string does not match any detected hardware interface.
- Target device has `is_available=False` (e.g. disconnected, disabled in OS settings, or claimed exclusively by another application).
- No audio input interfaces are installed or enabled on the host system.

### Solutions
- **Use Default Device Fallback**: If no specific device ID is requested, omit the ID or pass `None` to automatically bind to the system default device:
  ```python
  controller = StreamLifecycleController(device_adapter=adapter)
  controller.start()  # Automatically selects adapter.get_default_device()
  ```
- **Filter for Available Devices**:
  ```python
  available = [d for d in adapter.list_devices() if d.is_available]
  if not available:
      raise RuntimeError("No available input devices found on system.")
  adapter.select_device(available[0].device_id)
  ```
- **Fallback to Mock Source**: In testing and containerized CI environments without physical audio hardware, use `MockAudioDeviceAdapter` or `MockMicrophoneSource`:
  ```python
  from packages.audio.mock_mic import MockMicrophoneSource
  source = MockMicrophoneSource(pattern="speech", duration_seconds=5.0)
  ```

---

## 2. Microphone Permission Denied

### Symptom
Invoking `controller.start()` raises:
```
packages.audio.exceptions.DevicePermissionError: [AUDIO_PERMISSION_DENIED] Access to audio device '...' denied or unavailable.
```
The controller state transitions immediately to `StreamState.ERROR` (`controller.capture_state == "error"`).

### Diagnosis
1. Check the adapter's current permission status:
   ```python
   status = adapter.get_permission_status()
   print("Permission status:", status.value)  # 'GRANTED', 'DENIED', 'UNAVAILABLE', or 'PROMPT'
   ```
2. Verify if permission is in a non-granted state (`PermissionState.DENIED`, `PermissionState.PROMPT`, or `PermissionState.UNAVAILABLE`).

### Root Causes
- User declined the system microphone access prompt (`PermissionState.DENIED`).
- OS-level privacy settings (e.g. Windows Settings $\rightarrow$ Privacy $\rightarrow$ Microphone, or macOS System Preferences $\rightarrow$ Security & Privacy $\rightarrow$ Microphone) have blocked Python or terminal applications from accessing recording hardware.
- The permission request has not yet been resolved (`PermissionState.PROMPT`).
- The recording subsystem is locked or disabled (`PermissionState.UNAVAILABLE`).

### Solutions
- **Request Permission Explicitly**:
  ```python
  from packages.audio.device import PermissionState

  if adapter.get_permission_status() != PermissionState.GRANTED:
      new_status = adapter.request_permission()
      if new_status != PermissionState.GRANTED:
          raise PermissionError(f"Cannot capture audio: permission status is {new_status.value}")
  ```
- **Handle `DevicePermissionError` Cleanly in UI**:
  ```python
  try:
      controller.start()
  except DevicePermissionError as exc:
      ui.show_error(f"Microphone access required: {exc.message_safe_for_user}")
      ui.set_recording_indicator("error")
  ```
- **Testing Environments**: In automated unit tests, ensure the mock adapter is initialized with `PermissionState.GRANTED`:
  ```python
  adapter = MockAudioDeviceAdapter(initial_permission=PermissionState.GRANTED)
  ```

---

## 3. Device Unplugged During a Session

### Symptom
A USB headset or microphone is disconnected while streaming. Subsequent `controller.read_frame()` calls return `None`, but the stream has not normally concluded (EOF).

### Diagnosis
1. Inspect the lifecycle controller state:
   ```python
   print(controller.state)          # StreamState.DEVICE_LOST
   print(controller.is_device_lost) # True
   print(controller.capture_state)  # "error"
   ```
2. Inspect emitted event envelopes from `AudioEventDispatcher`:
   - An ongoing speech segment was interrupted: `audio.vad.speech_end` was emitted with payload `{"reason": "device_loss_interruption"}`.
   - Standardized loss event: `audio.device.lost` was emitted with payload `{"device_id": "...", "reason": "hardware_disconnect"}`.
3. Check sequence numbers: frames are paused; no corruption or frame gap occurs in the pipeline.

### Root Causes
- Physical USB or 3.5mm disconnection.
- Bluetooth headset battery depletion or out-of-range signal loss.
- Audio endpoint suspension by OS power management.

### Solutions
The module provides automated recovery and fallback through `StreamLifecycleController.reconnect()`:

#### Scenario A: Reconnect to Same Device (Plugged Back In)
```python
# 1. Hardware re-detected and restored
adapter.set_device_availability("primary-mic", True)

# 2. Reconnect on existing stream controller
success = controller.reconnect(target_device_id="primary-mic")
if success:
    # State transitions: DEVICE_LOST -> RUNNING
    # Emits 'audio.device.recovered' with same session_id and correlation_id
    print("Device restored successfully! Continuing stream...")
```

#### Scenario B: Fallback to Alternative Available Device
```python
# Find another available device
backup_devices = [d for d in adapter.list_devices() if d.is_available and d.device_id != controller.active_device_id]
if backup_devices:
    fallback_id = backup_devices[0].device_id
    success = controller.reconnect(target_device_id=fallback_id)
    if success:
        # Emits 'audio.device.recovered' with is_fallback=True
        print(f"Fell back to alternative device: {fallback_id}")
```

#### Scenario C: Coordinated Cancellation if No Devices Left
If no devices are available to recover, cleanly cancel the session:
```python
if not controller.reconnect():
    # Atomically cancel ongoing session
    controller.cancel(reason="all_devices_unavailable")
    # State transitions: DEVICE_LOST -> STOPPED (capture_state="idle")
    # Emits 'audio.stream.cancelled'
```

---

## 4. No Speech Detected (False Silence)

### Symptom
Audio frames are streaming normally (`audio.chunk` envelopes emitted, frame count increases), but the VAD engine continuously reports `VADState.SILENCE` (`is_speech=False`). No `audio.vad.speech_start` events are emitted despite user speaking.

### Diagnosis
1. Run the CLI demo with the visual audio meter to inspect input energy:
   ```bash
   python packages/audio/cli.py --iterations 50 --frame-ms 20 --vad-engine energy
   ```
   Inspect the `RMS` and `dBFS` columns:
   - If `RMS` is `0.0` and `dBFS` is `-100.0`, the microphone is muted or sending pure zero-byte buffers.
   - If `dBFS` is around `-55.0 dBFS` and the default threshold is `-42.0 dBFS`, speech is too quiet to exceed the threshold.
2. Inspect the current VAD detector configuration:
   ```python
   vad = EnergyVAD(threshold_db=-42.0, trigger_frames=2, hangover_frames=10)
   print("Threshold:", vad.threshold_db)
   print("Trigger frames:", vad.trigger_frames)
   print("Min speech duration:", vad.min_speech_duration_ms)
   ```

### Root Causes
- **VAD Threshold Too High**: `threshold_db` is set to `-35.0 dBFS`, while normal speech levels in the environment peak at `-45.0 dBFS`.
- **Microphone Input Gain Too Low**: Operating system input volume slider is low, keeping audio levels near the noise floor.
- **Hardware/Software Mute**: Microphone physical switch is off, or sending silence frames (`b"\x00" * frame_bytes`).
- **Transient Utterance Filtered Out**: `min_speech_duration_ms` is set higher than brief spoken commands (e.g. "Yes", "Stop").
- **High `trigger_frames`**: If `trigger_frames` is set to 5 (100–150 ms) and utterance is very short or broken by silence, speech start will not trigger.

### Solutions
- **Lower the VAD Threshold**: Adjust `threshold_db` to match ambient acoustics:
  ```python
  # Default is -42.0 dBFS; lower to -48.0 or -50.0 dBFS for quiet microphones
  vad = EnergyVAD(threshold_db=-48.0, trigger_frames=2, hangover_frames=8)
  ```
- **CLI Parameter Override**: Test with lower threshold via command line:
  ```bash
  python packages/audio/cli.py --threshold-db -48.0 --iterations 100 --profile
  ```
- **Validate Microphone Capture**: Ensure audio frames contain non-zero byte payloads:
  ```python
  frame = controller.read_frame()
  if frame and frame.calculate_rms() < 10.0:
      print("Warning: Input audio signal is silent or near zero. Check microphone gain.")
  ```
- **Tune Minimum Speech Duration**: If brief commands are ignored, reduce `min_speech_duration_ms`:
  ```python
  vad = EnergyVAD(threshold_db=-42.0, min_speech_duration_ms=0.0)
  ```

---

## 5. Diagnostic Commands Summary

| Task | Command |
| :--- | :--- |
| **Verify All Audio Tests** | `pytest packages/audio/tests/ -v` |
| **Test Device Recovery & Loss** | `pytest packages/audio/tests/test_device_recovery.py -v` |
| **Test Buffer & Backpressure** | `pytest packages/audio/tests/test_buffer.py -v` |
| **Test Privacy (Zero Disk Write)** | `pytest packages/audio/tests/test_privacy.py -v` |
| **Run Real-Time CLI Meter** | `python packages/audio/cli.py --iterations 100 --vad-engine energy` |
| **Run Benchmark Profiler (30ms)** | `python packages/audio/cli.py --iterations 200 --profile` |
| **Run Benchmark Profiler (20ms)** | `python packages/audio/cli.py --iterations 200 --frame-ms 20 --profile` |
| **Check Code Coverage** | `pytest packages/audio/tests/ --cov=packages.audio --cov-report=term-missing` |
| **Verify TypeScript Parity** | `node --experimental-strip-types packages/audio/tests/test_types.ts` |
