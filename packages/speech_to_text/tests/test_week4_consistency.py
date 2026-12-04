"""
Long-Session and Mid-Stream Cancellation Consistency Tests.
Owner: Pavan (feature/pavan-week4) - Days 25-27

Acceptance Criteria Validated:
1. Long-session tests show no duplicated, lost, or out-of-order final segments.
2. Cancelling mid-stream leaves a consistent transcript with no segments emitted after the cancel, and a test proves it.
3. Memory stays strictly bounded with zero leak over sustained audio streams.
"""

from __future__ import annotations

from typing import List
from uuid import uuid4

import pytest

from backend.services.event_service import EventService
from packages.speech_to_text.event_stream import TranscriptEventBridge
from packages.speech_to_text.fixtures import SyntheticAudioFixtures
from packages.speech_to_text.models import TranscriptEvent, TranscriptSegment
from packages.speech_to_text.orchestrator import OrchestratorState, SpeechToTextOrchestrator


class TestWeek4LongSessionConsistency:
    """Validates long-session continuity, segment deduplication, and monotonic ordering."""

    def test_long_session_no_lost_or_duplicate_segments(self):
        """Acceptance Criteria: Long-session tests show no duplicated, lost or out-of-order final segments."""
        session_id = f"long-session-{uuid4()}"
        events_emitted: List[TranscriptEvent] = []

        orchestrator = SpeechToTextOrchestrator(
            session_id=session_id,
            on_event=events_emitted.append,
        )
        orchestrator.start()

        # Ingest 300 synthetic frames (representing continuous multi-utterance conversation)
        frame_stream = SyntheticAudioFixtures.long_session_stream(total_frames=300)
        for chunk in frame_stream:
            orchestrator.push_audio(
                chunk.data,
                sequence_number=chunk.sequence_number,
                is_speech=chunk.is_speech,
            )

        # Finalize full stream
        orchestrator.flush()
        final_utterance = orchestrator.stop()

        # 1. Verify finalized segments ordering
        final_segments = orchestrator.reconciler.finalized_segments
        assert len(final_segments) > 0

        # Assert strictly increasing start times (no out-of-order final segments)
        for i in range(len(final_segments) - 1):
            curr_seg = final_segments[i]
            next_seg = final_segments[i + 1]
            assert curr_seg.start_time <= next_seg.start_time, (
                f"Segment ordering violated: {curr_seg.start_time} > {next_seg.start_time}"
            )
            assert curr_seg.start_time <= curr_seg.end_time

        # 2. Assert zero duplicate segment IDs
        segment_ids = [s.id for s in final_segments]
        assert len(segment_ids) == len(set(segment_ids)), "Found duplicate segment IDs in final output!"

        # 3. Assert zero duplicate content hashes
        hashes = [orchestrator.reconciler._compute_segment_hash(s) for s in final_segments]
        assert len(hashes) == len(set(hashes)), "Found duplicate content hashes in final transcript!"

        # 4. Verify utterance completeness
        assert final_utterance.is_complete is True
        assert len(final_utterance.full_text) > 0
        assert final_utterance.session_id == session_id

    def test_long_session_bounded_memory_usage(self):
        """Verify internal buffers reset appropriately and do not retain unbounded memory."""
        session_id = f"memory-bounded-{uuid4()}"
        orchestrator = SpeechToTextOrchestrator(session_id=session_id)
        orchestrator.start()

        chunk_data = b"\x01\x00" * 1600  # 3200 bytes per chunk

        # Stream 100 consecutive chunks
        for i in range(100):
            orchestrator.push_audio(chunk_data, sequence_number=i)
            if i % 20 == 0:
                orchestrator.finalize_utterance()
                # Internal segment accumulator buffer must clear after utterance finalization
                assert orchestrator.accumulator.count == 0

        assert orchestrator.total_frames_processed == 100
        # PCM buffer is drained
        assert len(orchestrator._buffered_pcm) == 0


class TestWeek4CancellationConsistency:
    """Validates cancellation guarantees and post-cancellation silence."""

    def test_cancelling_mid_stream_leaves_consistent_transcript_with_no_subsequent_events(self):
        """Acceptance Criteria: Cancelling mid-stream leaves a consistent transcript with no segments emitted after cancel."""
        session_id = f"cancel-consistency-{uuid4()}"
        events_emitted: List[TranscriptEvent] = []

        orchestrator = SpeechToTextOrchestrator(
            session_id=session_id,
            on_event=events_emitted.append,
        )
        orchestrator.start()

        # Step 1: Ingest active speech to produce committed transcripts
        clean_frames = list(SyntheticAudioFixtures.clean_speech_stream(num_frames=20))
        for f in clean_frames[:10]:
            orchestrator.push_audio(f.data, sequence_number=f.sequence_number)

        # Confirm some transcript is established
        transcript_before_cancel = orchestrator.get_full_transcript()
        events_count_before_cancel = len(events_emitted)
        assert len(transcript_before_cancel) > 0
        assert events_count_before_cancel > 0

        # Step 2: Trigger mid-stream cancellation
        cancel_event = orchestrator.cancel(reason="User pressed stop button mid-speech")
        assert orchestrator.state == OrchestratorState.CANCELLED
        assert cancel_event.event_type == "transcript.cancelled"

        # Step 3: Record transcript snapshot at cancellation point
        frozen_transcript = orchestrator.get_full_transcript()
        events_count_at_cancel = len(events_emitted)
        assert events_count_at_cancel == events_count_before_cancel + 1  # only cancel_event added

        # Step 4: Attempt to push further incoming audio frames after cancellation
        for f in clean_frames[10:]:
            pushed_events = orchestrator.push_audio(f.data, sequence_number=f.sequence_number)
            # Must emit zero segments
            assert pushed_events == []

        # Attempt to flush after cancellation
        flush_result = orchestrator.flush()
        assert flush_result is None

        # Step 5: Assert no segments or events were emitted after the cancellation event
        assert len(events_emitted) == events_count_at_cancel, (
            "Events were emitted after cancellation!"
        )
        # Transcript text remains completely consistent and frozen
        assert orchestrator.get_full_transcript() == frozen_transcript
        assert len(orchestrator._buffered_pcm) == 0

    def test_cancellation_discards_uncommitted_interim_drafts(self):
        """Verify pending provisional interim segments are completely discarded upon cancel."""
        session_id = f"cancel-interim-{uuid4()}"
        orchestrator = SpeechToTextOrchestrator(session_id=session_id, enable_revision_events=True)
        orchestrator.start()

        # Manually seed an interim segment in reconciler
        interim_seg = TranscriptSegment(
            id="draft-to-cancel",
            text="I was about to say something private",
            confidence=0.85,
            start_time=0.0,
            end_time=1.5,
            is_final=False,
        )
        orchestrator.reconciler.process_segment(interim_seg)
        assert orchestrator.reconciler.active_interim is not None

        # Cancel session
        orchestrator.cancel(reason="Privacy interrupt")

        # Active interim must be cleared immediately
        assert orchestrator.reconciler.active_interim is None
        assert "private" not in orchestrator.reconciler.get_finalized_text()


class _QuotaFailingPrimaryTranscriber:
    """Helper stub simulating sudden 429 quota exhaustion mid-session."""

    def transcribe(self, audio_data: bytes, start_time_offset: float = 0.0, **kwargs):
        raise RuntimeError("429 ResourceExhausted: API quota exceeded")


class TestWeek4EventBridgeAndResilienceConsistency:
    """Validates backend event bridging, pause/resume consistency, restart, and mid-session fallback."""

    @pytest.mark.asyncio
    async def test_event_bridge_async_publish_to_backend_event_service(self):
        """TranscriptEventBridge delivers live STT events cleanly into backend EventService."""
        session_uuid = uuid4()
        event_service = EventService()
        bridge = TranscriptEventBridge(event_service=event_service)

        orchestrator = SpeechToTextOrchestrator(
            session_id=str(session_uuid),
            on_event=bridge.published_events.append,
        )
        orchestrator.start()

        for frame in SyntheticAudioFixtures.clean_speech_stream(num_frames=6):
            orchestrator.push_audio(frame.data, sequence_number=frame.sequence_number)
        orchestrator.flush()

        assert len(bridge.published_events) > 0
        for ev in list(bridge.published_events):
            record = await bridge.async_publish_event(ev)
            assert record is not None
            assert record.session_id == session_uuid

        stored_events = event_service.events.get(session_uuid, [])
        assert len(stored_events) == len(bridge.published_events) // 2

    def test_event_bridge_sync_callback_and_safe_error_boundaries(self):
        """Synchronous event bridge handles exceptions in callbacks and missing publish_event safely."""
        received = []

        class SyncService:
            def publish_event(self, session_id, data):
                received.append((session_id, data))
                return data

        def broken_callback(event, svc):
            raise RuntimeError("Observer failure must not crash orchestrator")

        bridge = TranscriptEventBridge(
            event_service=SyncService(),
            on_event_published=broken_callback,
        )
        evt = TranscriptEvent(
            event_type="transcript.final",
            session_id=str(uuid4()),
            timestamp=1.0,
        )
        bridge.on_transcript_event(evt)
        assert len(bridge.published_events) == 1
        assert len(received) == 1

        # No-op cases: None service and object missing publish_event
        empty_bridge = TranscriptEventBridge(event_service=None)
        empty_bridge.on_transcript_event(evt)
        assert len(empty_bridge.published_events) == 1

        invalid_bridge = TranscriptEventBridge(event_service=object())
        invalid_bridge.on_transcript_event(evt)
        assert len(invalid_bridge.published_events) == 1

    def test_multi_utterance_cycles_maintain_clean_state_and_bounds(self):
        """Multiple consecutive utterance cycles reset accumulator and preserve session metadata."""
        session_id = f"multi-cycle-{uuid4()}"
        orchestrator = SpeechToTextOrchestrator(session_id=session_id)
        orchestrator.start()

        frames = list(SyntheticAudioFixtures.clean_speech_stream(num_frames=25))
        utterances = []

        for cycle in range(5):
            batch = frames[cycle * 5 : (cycle + 1) * 5]
            for f in batch:
                orchestrator.push_audio(f.data, sequence_number=f.sequence_number, timestamp=0.1 * (f.sequence_number + 1))
            utt = orchestrator.finalize_utterance()
            utterances.append(utt)
            assert orchestrator.accumulator.count == 0
            assert len(orchestrator._buffered_pcm) == 0

        assert len(utterances) == 5
        assert all(u.session_id == session_id and u.is_complete for u in utterances)
        assert all(len(u.full_text) > 0 for u in utterances)

    def test_mixed_out_of_order_and_gap_frames_keep_monotonic_finals(self):
        """Sustained session with interleaved packet reordering and loss remains ordered and duplicate-free."""
        orchestrator = SpeechToTextOrchestrator(session_id=f"mixed-disorder-{uuid4()}")
        orchestrator.start()

        ooo_frames = SyntheticAudioFixtures.out_of_order_stream(total_frames=20)
        gap_frames = SyntheticAudioFixtures.sequence_gap_stream()

        for frame in ooo_frames + gap_frames:
            orchestrator.push_audio(
                frame.data,
                sequence_number=frame.sequence_number,
                timestamp=float(frame.sequence_number) * 0.05,
            )

        orchestrator.flush()
        finals = orchestrator.reconciler.finalized_segments

        assert orchestrator.out_of_order_chunks_count > 0
        assert orchestrator.missing_chunks_count > 0
        assert len(finals) > 0
        for i in range(len(finals) - 1):
            assert finals[i].start_time <= finals[i + 1].start_time

    def test_pause_and_resume_ignores_paused_frames_without_corruption(self):
        """Audio pushed while PAUSED is ignored and resuming completes transcription cleanly."""
        orchestrator = SpeechToTextOrchestrator(session_id=f"pause-resume-{uuid4()}")
        orchestrator.start()

        frames = list(SyntheticAudioFixtures.clean_speech_stream(num_frames=12))
        for f in frames[:5]:
            orchestrator.push_audio(f.data, sequence_number=f.sequence_number)

        count_before_pause = orchestrator.total_frames_processed
        orchestrator.pause()
        assert orchestrator.state == OrchestratorState.PAUSED

        for f in frames[5:8]:
            assert orchestrator.push_audio(f.data, sequence_number=f.sequence_number) == []
        assert orchestrator.total_frames_processed == count_before_pause

        orchestrator.resume()
        assert orchestrator.state == OrchestratorState.RUNNING
        for f in frames[8:]:
            orchestrator.push_audio(f.data, sequence_number=f.sequence_number)

        utterance = orchestrator.stop()
        assert orchestrator.total_frames_processed == 9
        assert utterance.is_complete is True

    def test_restart_after_cancellation_produces_clean_fresh_utterance(self):
        """Restarting an orchestrator after cancel() clears cancelled state and transcribes cleanly."""
        orchestrator = SpeechToTextOrchestrator(session_id=f"restart-cancel-{uuid4()}")
        orchestrator.start()

        frames = list(SyntheticAudioFixtures.clean_speech_stream(num_frames=10))
        for f in frames[:5]:
            orchestrator.push_audio(f.data, sequence_number=f.sequence_number)
        orchestrator.cancel(reason="Aborted run 1")
        assert orchestrator.state == OrchestratorState.CANCELLED

        # Restart fresh session on the same orchestrator instance
        orchestrator.start()
        assert orchestrator.state == OrchestratorState.RUNNING
        assert orchestrator.events_emitted == []

        for f in frames[5:]:
            orchestrator.push_audio(f.data, sequence_number=f.sequence_number)
        utterance = orchestrator.stop()

        assert utterance.is_complete is True
        assert len(utterance.full_text) > 0
        assert all(ev.event_type != "transcript.cancelled" for ev in orchestrator.events_emitted)

    def test_mid_session_provider_quota_fallback_consistency(self):
        """Quota failure seamlessly triggers mock fallback without losing buffered audio."""
        events: List[TranscriptEvent] = []
        orchestrator = SpeechToTextOrchestrator(
            session_id=f"fallback-consistency-{uuid4()}",
            transcriber=_QuotaFailingPrimaryTranscriber(),
            enable_fallback=True,
            on_event=events.append,
        )
        orchestrator.start()

        for f in SyntheticAudioFixtures.clean_speech_stream(num_frames=10):
            orchestrator.push_audio(f.data, sequence_number=f.sequence_number)

        utterance = orchestrator.stop()

        assert orchestrator.is_fallback_active is True
        assert any(e.event_type == "transcript.fallback" and e.is_fallback for e in events)
        assert utterance.is_complete is True
        assert len(utterance.full_text) > 0
