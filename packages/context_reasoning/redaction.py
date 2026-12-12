"""Privacy & PII/Secret Redaction Utilities for Context & Reasoning.

Masks sensitive screen text (emails, API keys, bearer/JWT tokens, passwords,
and similar credentials) before content reaches LLM prompts, reasoning traces,
or application logs.
"""

from __future__ import annotations

import logging
import re
from typing import Any, Dict, List, Tuple

_REDACTION_RULES: Tuple[Tuple[re.Pattern[str], str], ...] = (
    # Email addresses
    (
        re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b"),
        "[REDACTED_EMAIL]",
    ),
    # Bearer / Authorization tokens
    (
        re.compile(r"(?i)\b(Bearer)\s+[A-Za-z0-9\-._~+/]+=*"),
        r"\1 [REDACTED_TOKEN]",
    ),
    # Well-known provider token prefixes (OpenAI, GitHub, Google API, Slack, AWS)
    (
        re.compile(
            r"\b(?:sk-[A-Za-z0-9_\-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|AIza[0-9A-Za-z_\-]{16,}|xox[baprs]-[A-Za-z0-9\-]{10,}|AKIA[0-9A-Z]{16})\b"
        ),
        "[REDACTED_TOKEN]",
    ),
    # JWT three-part base64url strings
    (
        re.compile(r"\beyJ[A-Za-z0-9_\-]{6,}\.[A-Za-z0-9_\-]{6,}\.[A-Za-z0-9_\-]{6,}\b"),
        "[REDACTED_TOKEN]",
    ),
    # Key-value secret assignments (e.g. token=..., api_key: "...", password=...)
    (
        re.compile(
            r"(?i)\b(api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|secret[_-]?key|password|passwd|secret|token)\b(\s*[:=]\s*)([\"']?)([^\s,;\"']+)\3"
        ),
        r"\1\2\3[REDACTED_SECRET]\3",
    ),
)


def redact_sensitive_text(text: str) -> str:
    """Mask emails, tokens, API keys, and credential assignments in *text*."""
    if not text:
        return text
    masked = text
    for pattern, replacement in _REDACTION_RULES:
        masked = pattern.sub(replacement, masked)
    return masked


def redact_mapping(data: Dict[str, Any]) -> Dict[str, Any]:
    """Return a shallow-redacted copy of *data*, masking string values recursively."""
    cleaned: Dict[str, Any] = {}
    for key, value in data.items():
        if isinstance(value, str):
            cleaned[key] = redact_sensitive_text(value)
        elif isinstance(value, dict):
            cleaned[key] = redact_mapping(value)
        elif isinstance(value, list):
            cleaned[key] = [
                redact_sensitive_text(v)
                if isinstance(v, str)
                else (redact_mapping(v) if isinstance(v, dict) else v)
                for v in value
            ]
        else:
            cleaned[key] = value
    return cleaned


def contains_sensitive_text(text: str) -> bool:
    """Return True if *text* matches any sensitive PII/token pattern."""
    if not text:
        return False
    return any(pattern.search(text) for pattern, _ in _REDACTION_RULES)


class RedactingLogFilter(logging.Filter):
    """Logging filter that redacts sensitive text from log records before emission."""

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.msg, str):
            record.msg = redact_sensitive_text(record.msg)
        if record.args:
            if isinstance(record.args, tuple):
                record.args = tuple(
                    redact_sensitive_text(a) if isinstance(a, str) else a
                    for a in record.args
                )
            elif isinstance(record.args, dict):
                record.args = {
                    k: (redact_sensitive_text(v) if isinstance(v, str) else v)
                    for k, v in record.args.items()
                }
        return True


def get_redacting_logger(name: str = "packages.context_reasoning") -> logging.Logger:
    """Return a logger with `RedactingLogFilter` attached once."""
    logger = logging.getLogger(name)
    if not any(isinstance(f, RedactingLogFilter) for f in logger.filters):
        logger.addFilter(RedactingLogFilter())
    return logger
