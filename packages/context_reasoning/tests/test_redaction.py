"""Redaction tests proving sensitive screen text is masked before prompts and logs."""

from __future__ import annotations

import logging
from typing import List

from packages.context_reasoning import (
    BaseLLMClient,
    ContextBuilder,
    ContextBuilderConfig,
    ContextItem,
    ContextManager,
    GroundedReasoner,
    LLMAdapter,
    Observation,
    ReasoningRequest,
    ScreenContext,
    SourceReference,
    VersionedPromptManager,
    get_redacting_logger,
    redact_sensitive_text,
)


class _SpyLLMClient(BaseLLMClient):
    """Captures the exact prompt text sent to the LLM client."""

    def __init__(self) -> None:
        self.captured_prompts: List[str] = []

    def complete(self, prompt: str, timeout: float = 5.0) -> str:
        self.captured_prompts.append(prompt)
        return (
            '{"intent": "DEFAULT_CONVERSATION", "requires_tool": false, '
            '"direct_response": "Processed safely.", "confidence": 0.9}'
        )


def test_redaction_masks_emails_and_tokens_before_prompt() -> None:
    raw_screen = (
        "Contact admin@acme-corp.io for access.\n"
        "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload123.sig456\n"
        "GITHUB_TOKEN=ghp_1234567890abcdef123456\n"
        "OPENAI_KEY=sk-proj1234567890abcdef"
    )

    pm = VersionedPromptManager()
    rendered = pm.render_prompt(
        version="v1.0",
        snippet=raw_screen,
        query="Send report to alice.doe@example.com with api_key=supersecret99",
        history="User: password=my_pw_123",
    )

    # Sensitive values must never reach the rendered prompt
    for secret in (
        "admin@acme-corp.io",
        "alice.doe@example.com",
        "eyJhbGciOiJIUzI1NiJ9.payload123.sig456",
        "ghp_1234567890abcdef123456",
        "sk-proj1234567890abcdef",
        "supersecret99",
        "my_pw_123",
    ):
        assert secret not in rendered

    assert "[REDACTED_EMAIL]" in rendered
    assert "[REDACTED_TOKEN]" in rendered
    assert "[REDACTED_SECRET]" in rendered


def test_redaction_masks_sensitive_screen_text_in_context_builder_and_llm_call() -> None:
    cm = ContextManager(session_id="redaction-e2e")
    cm.set_capture_enabled(True)
    frame = ScreenContext.create_synthetic(
        capture_enabled=True,
        visible_text="ERROR for dev@company.org token=secret_xyz_999",
    )
    cm.update_screen_context(frame)
    cm.add_context_item(ContextItem(content="Secondary key sk-abcdef1234567890"))
    raw_ctx = cm.update_user_query("Explain error for dev@company.org")

    builder = ContextBuilder(ContextBuilderConfig(token_budget=1024))
    req = builder.build_context(raw_ctx)

    assert "dev@company.org" not in (req.screen_context.visible_text or "")
    assert "secret_xyz_999" not in (req.screen_context.visible_text or "")
    assert "dev@company.org" not in req.query

    spy = _SpyLLMClient()
    adapter = LLMAdapter(client=spy)
    adapter.invoke(
        f"Query: {req.query}\nScreen: {req.screen_context.visible_text}\nLeak: secret@leak.io Bearer tok_abc1234567890"
    )

    assert len(spy.captured_prompts) == 1
    sent = spy.captured_prompts[0]
    assert "dev@company.org" not in sent
    assert "secret@leak.io" not in sent
    assert "secret_xyz_999" not in sent
    assert "tok_abc1234567890" not in sent


def test_redaction_masks_sensitive_text_in_logs_and_reasoner(caplog) -> None:
    logger = get_redacting_logger("packages.context_reasoning.test_audit")
    with caplog.at_level(logging.INFO):
        logger.info("Screen leak check: user@example.com token=top_secret_value")

        reasoner = GroundedReasoner()
        obs = Observation(
            source=SourceReference(source_id="frame-pii", source_type="screen", is_trusted=False),
            content="Timeout error for ops@example.com with api_key=key_123456",
        )
        result = reasoner.reason(
            ReasoningRequest(
                session_id="pii-log-1",
                query="What timeout error happened?",
                observations=[obs],
            )
        )

    assert "ops@example.com" not in (result.direct_response or "")
    assert "key_123456" not in (result.direct_response or "")
    assert "[REDACTED_EMAIL]" in (result.direct_response or "")

    log_output = caplog.text
    assert "user@example.com" not in log_output
    assert "top_secret_value" not in log_output
    assert "ops@example.com" not in log_output
    assert "[REDACTED_EMAIL]" in log_output
    assert redact_sensitive_text("Bearer abc.def.ghi") == "Bearer [REDACTED_TOKEN]"


def test_grounded_reasoner_process_redacts_email_and_tokens() -> None:
    res = GroundedReasoner.process("Contact me at user@example.com with token=abc_123.")
    assert "user@example.com" not in res.processed_text
    assert "abc_123" not in res.processed_text
    assert "[REDACTED_EMAIL]" in res.processed_text
    assert "[REDACTED_SECRET]" in res.processed_text
