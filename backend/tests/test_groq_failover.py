import pytest
from unittest.mock import patch, MagicMock
from groq import AuthenticationError, RateLimitError
try:
    from backend.app.core.config import settings
    from backend.app.core.nlp_engine import groq_key_manager, call_llm, _mask_key, llm_client
except ImportError:
    from app.core.config import settings
    from app.core.nlp_engine import groq_key_manager, call_llm, _mask_key, llm_client


def test_groq_keys_loaded_from_settings():
    keys = settings.get_groq_api_keys()
    assert isinstance(keys, list)
    for k in keys:
        assert isinstance(k, str)


def test_mask_key():
    assert _mask_key("") == "***"
    assert _mask_key("gsk_1234567890abcdef") == "gsk_1234...cdef"


NLP_MODULE = groq_key_manager.__module__


def test_groq_failover_on_authentication_error(monkeypatch):
    monkeypatch.setattr(groq_key_manager, "keys", ["test-key-1", "test-key-2"])
    monkeypatch.setattr(groq_key_manager, "current_index", 0)
    monkeypatch.setattr(groq_key_manager, "invalid_keys", set())
    monkeypatch.setattr(llm_client, "api_key", llm_client.api_key)

    mock_completion = MagicMock()
    mock_completion.choices = [
        MagicMock(message=MagicMock(content='{"subject": "i", "object": "apple", "tense": "PRESENT", "negation": false, "sentence_type": "statement", "normalized_verb": "eat", "adjective": null, "important_phrases": [], "has_explicit_time_word": false, "requires_time_marker": false, "confidence": 90}'))
    ]
    mock_completion.usage = None

    auth_err = AuthenticationError("Invalid API Key", response=MagicMock(status_code=401), body={})

    with patch(f"{NLP_MODULE}.llm_client.chat.completions.create", side_effect=[auth_err, mock_completion]) as mock_create:
        with patch("time.sleep", return_value=None):
            result = call_llm("test prompt")
            assert result["subject"] == "i"
            assert mock_create.call_count == 2
            # Verify key was marked invalid and rotated
            assert len(groq_key_manager.invalid_keys) >= 1


def test_groq_failover_on_rate_limit_error():
    groq_key_manager.current_index = 0
    groq_key_manager.invalid_keys.clear()

    mock_completion = MagicMock()
    mock_completion.choices = [
        MagicMock(message=MagicMock(content='{"subject": "you", "object": null, "tense": "PRESENT", "negation": false, "sentence_type": "statement", "normalized_verb": "go", "adjective": null, "important_phrases": [], "has_explicit_time_word": false, "requires_time_marker": false, "confidence": 90}'))
    ]
    mock_completion.usage = None

    rate_err = RateLimitError("Rate limit reached: tokens per minute (TPM)", response=MagicMock(status_code=429), body={})

    with patch(f"{NLP_MODULE}.llm_client.chat.completions.create", side_effect=[rate_err, mock_completion]) as mock_create:
        with patch("time.sleep", return_value=None):
            result = call_llm("test prompt")
            assert result["subject"] == "you"
            assert mock_create.call_count == 2


def test_all_keys_exhausted_raises_error():
    groq_key_manager.current_index = 0
    groq_key_manager.invalid_keys.clear()

    auth_err = AuthenticationError("Invalid API Key", response=MagicMock(status_code=401), body={})

    with patch(f"{NLP_MODULE}.llm_client.chat.completions.create", side_effect=auth_err):
        with patch("time.sleep", return_value=None):
            with pytest.raises(ValueError, match="LLM call failed after"):
                call_llm("test prompt")


def test_gpt_oss_uses_low_reasoning_effort():
    groq_key_manager.current_index = 0
    groq_key_manager.invalid_keys.clear()
    completion = MagicMock()
    completion.choices = [
        MagicMock(
            message=MagicMock(
                content='{"result": "ok"}',
                reasoning="internal reasoning",
            )
        )
    ]
    completion.usage = None

    with patch.object(settings, "GROQ_MODEL", "openai/gpt-oss-20b"):
        with patch(f"{NLP_MODULE}.llm_client.chat.completions.create", return_value=completion) as create:
            assert call_llm("return json") == {"result": "ok"}
            assert create.call_args.kwargs["reasoning_effort"] == "low"


def test_reasoning_is_not_used_as_final_response_content():
    groq_key_manager.current_index = 0
    groq_key_manager.invalid_keys.clear()
    completion = MagicMock()
    completion.choices = [
        MagicMock(
            message=MagicMock(
                content="",
                reasoning='{"result": "not final content"}',
            )
        )
    ]
    completion.usage = None

    with patch(f"{NLP_MODULE}.llm_client.chat.completions.create", return_value=completion):
        with patch("time.sleep", return_value=None):
            with pytest.raises(ValueError, match="LLM call failed after"):
                call_llm("return json")
