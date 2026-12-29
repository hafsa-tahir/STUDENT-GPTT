"""Request authentication helpers for the StudentGPT Space (pure functions, unit-testable without torch/gradio)."""
import hmac

MAX_PROMPT_CHARS = 60_000
MAX_MESSAGES = 40


def verify_secret(provided, expected) -> bool:
    """Constant-time comparison. Reject requests if a secret is not configured."""
    if not isinstance(expected, str) or not expected:
        return False
    if not isinstance(provided, str) or not provided:
        return False
    return hmac.compare_digest(provided.encode("utf-8"), str(expected).encode("utf-8"))


def input_within_limits(raw: str) -> bool:
    """Cheap guard so a caller cannot burn the (limited) ZeroGPU quota with huge prompts."""
    return isinstance(raw, str) and len(raw) <= MAX_PROMPT_CHARS

