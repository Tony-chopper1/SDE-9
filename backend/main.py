
"""
SDK-9 AI Voice Co-Pilot - Backend Gateway
Week 3: Health aggregation, rate limiting, request tracing,
hybrid LLM routing, chat API, and local model warmup.
"""

import importlib.util
import logging
import os
import threading
import time
from collections import deque
from contextlib import asynccontextmanager
from uuid import uuid4

import httpx
from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from backend.api.assistant import assistant_router
from backend.api.sessions import router as session_router
from backend.api.events import router as event_router
from backend.api.pipeline import router as pipeline_router
from backend.api.approvals import router as approvals_router
from backend.api.context import router as context_router
from backend.api.stt import router as stt_router
from backend.api.tts import tts_router

from backend.services.stt_service import warmup_local_whisper
from backend.services.tts_service import tts_service

from backend.schemas.api_schemas import (
    StandardResponse,
    APIError,
    ChatRequest,
    ChatResponseData,
)

from packages.context_reasoning import (
    HybridLLMRouter,
    MockReasoningService,
    ReasoningRequest,
)

load_dotenv()

mock_mode_value = os.getenv("MOCK_MODE", "true").strip().lower()

if mock_mode_value not in {
    "true",
    "1",
    "yes",
    "false",
    "0",
    "no",
}:
    raise ValueError("MOCK_MODE must be true or false")


def mock_mode_enabled() -> bool:
    return os.getenv("MOCK_MODE", "true").strip().lower() in {
        "true",
        "1",
        "yes",
        "on",
    }


logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("backend.gateway")


# ---------------------------------------------------------
# Local model startup warmup
# ---------------------------------------------------------

def _warmup_local_models() -> None:
    """Load local Whisper and Kokoro models in the background."""

    try:
        if warmup_local_whisper():
            logger.info("Local Whisper warmup completed")
        else:
            logger.info("Local Whisper warmup skipped")
    except Exception:
        logger.exception("Local Whisper warmup failed")

    try:
        if tts_service.warmup():
            logger.info("Local Kokoro TTS warmup completed")
        else:
            logger.info("Local Kokoro TTS warmup skipped")
    except Exception:
        logger.exception("Local Kokoro TTS warmup failed")


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Start local model warmup without blocking API startup."""

    should_warmup = (
        not mock_mode_enabled()
        and not os.getenv("PYTEST_CURRENT_TEST")
    )

    if should_warmup:
        warmup_thread = threading.Thread(
            target=_warmup_local_models,
            name="sdk9-model-warmup",
            daemon=True,
        )

        warmup_thread.start()

        logger.info("Local model warmup started in background")
    else:
        logger.info(
            "Local model warmup skipped: mock mode or pytest"
        )

    yield


# ---------------------------------------------------------
# FastAPI application
# ---------------------------------------------------------

app = FastAPI(
    title="SDK-9 Voicebot API",
    version="1.1.0",
    description="API Gateway for AI Voice Co-Pilot",
    lifespan=lifespan,
)

app.state.mock_mode = mock_mode_enabled()
app.state.rate_limit_requests = {}
app.state.rate_limit_max = 120
app.state.rate_limit_window = 60


# ---------------------------------------------------------
# Provider telemetry
# ---------------------------------------------------------

def get_stt_provider() -> str:
    """Resolve the configured STT provider."""

    if mock_mode_enabled():
        return "mock"

    provider = os.getenv("STT_PROVIDER", "auto").strip().lower()

    if provider == "auto":
        if os.getenv("OPENAI_API_KEY", "").strip():
            return "openai"
        return "local_whisper"

    if provider in {"local_whisper", "openai", "mock"}:
        return provider

    return "unknown"


def is_cloud_api_configured() -> bool:
    """Check cloud API configuration without exposing API keys."""

    return bool(
        os.getenv("OPENAI_API_KEY", "").strip()
        or os.getenv("GEMINI_API_KEY", "").strip()
    )


def check_ollama_reachable() -> bool:
    """Check whether the local Ollama service is reachable."""

    base_url = (
        os.getenv("OLLAMA_BASE_URL")
        or os.getenv("OLLAMA_HOST")
        or "http://localhost:11434"
    ).strip().rstrip("/")

    if base_url.endswith("/api/tags"):
        health_url = base_url
    else:
        health_url = f"{base_url}/api/tags"

    try:
        response = httpx.get(
            health_url,
            timeout=0.5,
        )
        return response.status_code == 200
    except Exception:
        return False


def get_provider_telemetry() -> dict:
    """Return safe provider status information."""

    is_mock = mock_mode_enabled()
    cloud_configured = is_cloud_api_configured()

    if is_mock:
        routing_mode = "mock"
    elif cloud_configured:
        routing_mode = "hybrid"
    else:
        routing_mode = "local_only"

    return {
        "stt_provider": get_stt_provider(),
        "ollama_reachable": check_ollama_reachable(),
        "cloud_api_configured": cloud_configured,
        "routing_mode": routing_mode,
    }


# ---------------------------------------------------------
# Error response handling
# ---------------------------------------------------------

def create_error_response(
    request: Request,
    status_code: int,
    code: str,
    message: str,
    retryable: bool = False,
    details: dict | None = None,
):
    correlation_id = getattr(
        request.state,
        "correlation_id",
        str(uuid4()),
    )

    error = APIError(
        code=code,
        message_safe_for_user=message,
        retryable=retryable,
        correlation_id=correlation_id,
        details_redacted=details,
    )

    return JSONResponse(
        status_code=status_code,
        content=StandardResponse(
            success=False,
            error=error,
        ).model_dump(mode="json"),
        headers={
            "X-Correlation-ID": correlation_id,
            "X-Request-ID": getattr(
                request.state,
                "request_id",
                correlation_id,
            ),
        },
    )


# ---------------------------------------------------------
# Request logging and rate limiting
# ---------------------------------------------------------

@app.middleware("http")
async def request_logging_middleware(
    request: Request,
    call_next,
) -> Response:

    start_time = time.perf_counter()

    request_id = (
        request.headers.get("X-Request-ID")
        or str(uuid4())
    )

    correlation_id = (
        request.headers.get("X-Correlation-ID")
        or request_id
    )

    request.state.request_id = request_id
    request.state.correlation_id = correlation_id

    response = None

    if request.url.path == "/api/v1/pipeline/process":

        client_ip = (
            request.client.host
            if request.client
            else "unknown"
        )

        now = time.monotonic()

        requests = app.state.rate_limit_requests.setdefault(
            client_ip,
            deque(),
        )

        window = app.state.rate_limit_window

        while requests and now - requests[0] >= window:
            requests.popleft()

        if len(requests) >= app.state.rate_limit_max:

            response = create_error_response(
                request=request,
                status_code=429,
                code="RATE_LIMIT_EXCEEDED",
                message="Too many pipeline requests. Please try again later.",
                retryable=True,
            )

            response.headers["Retry-After"] = str(window)

        else:
            requests.append(now)

    if response is None:
        response = await call_next(request)

    duration_ms = (
        time.perf_counter() - start_time
    ) * 1000

    logger.info(
        "request_completed method=%s path=%s status=%s "
        "duration_ms=%.2f request_id=%s correlation_id=%s",
        request.method,
        request.url.path,
        response.status_code,
        duration_ms,
        request_id,
        correlation_id,
    )

    response.headers["X-Response-Time"] = f"{duration_ms:.2f}ms"
    response.headers["X-Request-ID"] = request_id
    response.headers["X-Correlation-ID"] = correlation_id

    return response


# ---------------------------------------------------------
# Exception handlers
# ---------------------------------------------------------

@app.exception_handler(HTTPException)
async def http_exception_handler(
    request: Request,
    exc: HTTPException,
):

    safe_messages = {
        400: "Bad request",
        401: "Authentication required",
        403: "Access denied",
        404: "Resource not found",
        409: "Request conflicts with the current resource state",
        410: "Approval request has expired",
        422: "Request validation failed",
        429: "Too many requests",
        501: "This feature is not implemented yet",
        503: "The requested service is temporarily unavailable",
    }

    return create_error_response(
        request=request,
        status_code=exc.status_code,
        code=f"HTTP_{exc.status_code}",
        message=safe_messages.get(
            exc.status_code,
            "The request could not be completed",
        ),
        retryable=(
            exc.status_code == 429
            or exc.status_code >= 500
        ),
    )


@app.exception_handler(RequestValidationError)
async def validation_exception_handler(
    request: Request,
    exc: RequestValidationError,
):

    safe_errors = [
        {
            "location": [
                str(part)
                for part in item.get("loc", [])
            ],
            "type": item.get(
                "type",
                "validation_error",
            ),
        }
        for item in exc.errors()
    ]

    return create_error_response(
        request=request,
        status_code=422,
        code="VALIDATION_ERROR",
        message="Request validation failed",
        retryable=False,
        details={"errors": safe_errors},
    )


@app.exception_handler(Exception)
async def unexpected_exception_handler(
    request: Request,
    exc: Exception,
):

    correlation_id = getattr(
        request.state,
        "correlation_id",
        "unknown",
    )

    logger.error(
        "unexpected_server_error correlation_id=%s",
        correlation_id,
    )

    return create_error_response(
        request=request,
        status_code=500,
        code="INTERNAL_SERVER_ERROR",
        message="An unexpected server error occurred",
        retryable=True,
    )


# ---------------------------------------------------------
# CORS and routers
# ---------------------------------------------------------

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(session_router)
app.include_router(event_router)
app.include_router(pipeline_router)
app.include_router(approvals_router)
app.include_router(context_router)
app.include_router(stt_router)
app.include_router(tts_router)
app.include_router(assistant_router)


# ---------------------------------------------------------
# Component health
# ---------------------------------------------------------

def get_component_health():

    components = {
        "audio": "packages.audio",
        "speech_to_text": "packages.speech_to_text",
        "context_reasoning": "packages.context_reasoning",
        "agentic_workflow": "packages.agentic_workflow",
        "pipeline": "backend.services.pipeline_service",
    }

    results = {}

    for name, module_name in components.items():

        try:
            available = (
                importlib.util.find_spec(module_name)
                is not None
            )
        except (
            ImportError,
            ModuleNotFoundError,
            ValueError,
        ):
            available = False

        results[name] = (
            "healthy"
            if available
            else "unavailable"
        )

    return results


# ---------------------------------------------------------
# OpenAPI examples
# ---------------------------------------------------------

HEALTH_EXAMPLE = {
    "success": True,
    "data": {
        "status": "healthy",
        "service": "sdk-9-voicebot",
        "mock_mode": True,
        "components": {
            "audio": "healthy",
            "speech_to_text": "healthy",
            "context_reasoning": "healthy",
            "agentic_workflow": "healthy",
            "pipeline": "healthy",
        },
        "stt_provider": "mock",
        "ollama_reachable": False,
        "cloud_api_configured": False,
        "routing_mode": "mock",
    },
    "error": None,
    "timestamp": 1795590000.0,
}


READY_EXAMPLE = {
    "success": True,
    "data": {
        "status": "ready",
        "service": "sdk-9-voicebot",
        "mock_mode": True,
        "components": {
            "audio": "healthy",
            "speech_to_text": "healthy",
            "context_reasoning": "healthy",
            "agentic_workflow": "healthy",
            "pipeline": "healthy",
        },
    },
    "error": None,
    "timestamp": 1795590000.0,
}


CHAT_EXAMPLE = {
    "success": True,
    "data": {
        "request_id": "123e4567-e89b-12d3-a456-426614174001",
        "status": "completed",
        "response": "Example assistant response",
        "requires_approval": False,
    },
    "error": None,
    "timestamp": 1795590000.0,
}


# ---------------------------------------------------------
# Health endpoint
# ---------------------------------------------------------

@app.get(
    "/api/v1/health",
    response_model=StandardResponse,
    summary="Check service health",
    description="Checks backend components and provider telemetry.",
    responses={
        200: {
            "description": "Health status and provider telemetry",
            "content": {
                "application/json": {
                    "example": HEALTH_EXAMPLE,
                }
            },
        },
    },
)
def health_check():

    components = get_component_health()
    telemetry = get_provider_telemetry()

    all_healthy = all(
        status == "healthy"
        for status in components.values()
    )

    return StandardResponse(
        success=all_healthy,
        data={
            "status": (
                "healthy"
                if all_healthy
                else "degraded"
            ),
            "service": "sdk-9-voicebot",
            "mock_mode": mock_mode_enabled(),
            "components": components,
            **telemetry,
        },
    )


# ---------------------------------------------------------
# Readiness endpoints
# ---------------------------------------------------------

@app.get(
    "/api/v1/ready",
    response_model=StandardResponse,
    summary="Check API readiness",
    description="Checks whether all required components are ready.",
    responses={
        200: {
            "description": "Readiness status",
            "content": {
                "application/json": {
                    "example": READY_EXAMPLE,
                }
            },
        },
    },
)
@app.get(
    "/ready",
    response_model=StandardResponse,
    summary="Check API readiness",
    description="Checks whether all required components are ready.",
)
def readiness_check():

    components = get_component_health()

    all_ready = all(
        status == "healthy"
        for status in components.values()
    )

    return StandardResponse(
        success=all_ready,
        data={
            "status": (
                "ready"
                if all_ready
                else "not_ready"
            ),
            "service": "sdk-9-voicebot",
            "mock_mode": mock_mode_enabled(),
            "components": components,
        },
    )


# ---------------------------------------------------------
# Chat endpoint
# ---------------------------------------------------------

@app.post(
    "/api/v1/ai/chat",
    response_model=StandardResponse,
    summary="Send a chat message",
    description=(
        "Processes a chat message using mock "
        "or hybrid LLM reasoning."
    ),
    openapi_extra={
        "requestBody": {
            "content": {
                "application/json": {
                    "examples": {
                        "chat_request": {
                            "summary": "Send a message",
                            "value": {
                                "session_id": (
                                    "123e4567-e89b-12d3-a456-426614174000"
                                ),
                                "message": (
                                    "Hello, how can you help me?"
                                ),
                                "context_id": None,
                            },
                        }
                    }
                }
            }
        }
    },
    responses={
        200: {
            "description": "Successful chat response",
            "content": {
                "application/json": {
                    "example": CHAT_EXAMPLE,
                }
            },
        },
        422: {
            "description": "Invalid chat request",
        },
        503: {
            "description": "The reasoning service is unavailable",
        },
    },
)
def chat_endpoint(req: ChatRequest):

    request_id = str(uuid4())

    try:

        if mock_mode_enabled():

            reasoning_service = MockReasoningService()

            reasoning_result = reasoning_service.reason(
                ReasoningRequest(
                    session_id=req.session_id,
                    query=req.message,
                )
            )

            assistant_response = (
                reasoning_result.direct_response
                or "I understood your message. How can I help?"
            )

            requires_approval = bool(
                reasoning_result.requires_tool
            )

        else:

            router = HybridLLMRouter.from_env()

            outcome = router.complete_with_metadata(
                prompt=(
                    "Respond helpfully to the user's request:\n"
                    f"{req.message}"
                ),
                query=req.message,
                timeout=30.0,
            )

            assistant_response = outcome.content
            requires_approval = False

            logger.info(
                "chat_completed request_id=%s provider=%s route_reason=%s",
                request_id,
                outcome.provider_used,
                outcome.route_reason,
            )

    except Exception:
        logger.warning(
            "chat_service_unavailable request_id=%s",
            request_id,
        )

        raise HTTPException(
            status_code=503,
            detail="The reasoning service is temporarily unavailable",
        )

    chat_data = ChatResponseData(
        request_id=request_id,
        status="completed",
        response=assistant_response,
        requires_approval=requires_approval,
    )

    return StandardResponse(
        success=True,
        data=chat_data,
    )


# ---------------------------------------------------------
# Application launcher
# ---------------------------------------------------------

if __name__ == "__main__":

    from backend.launcher import run_server

    run_server()
