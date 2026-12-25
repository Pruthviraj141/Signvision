from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from backend.app.main import app, _needs_hindi_transcription_retry


@pytest.fixture
def client():
    from backend.app import main

    main._transcribe_rate_limits.clear()
    return TestClient(app)


def test_transcribe_uses_whisper_without_a_language_hint(client):
    groq = MagicMock()
    groq.api_key = "configured"
    groq.with_options.return_value = groq
    groq.audio.transcriptions.create.return_value = SimpleNamespace(text="Thank you")

    with patch("backend.app.main.llm_client", groq):
        response = client.post(
            "/transcribe",
            files={"file": ("recording.webm", b"webm-audio", "audio/webm")},
        )

    assert response.status_code == 200
    assert response.json() == {"success": True, "text": "Thank you"}
    kwargs = groq.audio.transcriptions.create.call_args.kwargs
    assert kwargs["model"] == "whisper-large-v3"
    assert "language" not in kwargs
    assert kwargs["file"] == ("recording.webm", b"webm-audio", "audio/webm")


def test_transcribe_passes_explicit_marathi_language(client):
    groq = MagicMock()
    groq.api_key = "configured"
    groq.with_options.return_value = groq
    groq.audio.transcriptions.create.return_value = SimpleNamespace(text="नमस्कार")

    with patch("backend.app.main.llm_client", groq):
        response = client.post(
            "/transcribe",
            data={"language": "mr"},
            files={"file": ("recording.webm", b"webm-audio", "audio/webm")},
        )

    assert response.status_code == 200
    assert response.json() == {"success": True, "text": "नमस्कार"}
    assert groq.audio.transcriptions.create.call_args.kwargs["language"] == "mr"


def test_transcribe_retries_non_latin_non_devanagari_output_with_hindi(client):
    groq = MagicMock()
    groq.api_key = "configured"
    groq.with_options.return_value = groq
    groq.audio.transcriptions.create.side_effect = [
        SimpleNamespace(text="مرحبا"),
        SimpleNamespace(text="नमस्ते"),
    ]

    with patch("backend.app.main.llm_client", groq):
        response = client.post(
            "/transcribe",
            files={"file": ("recording.webm", b"webm-audio", "audio/webm")},
        )

    assert response.status_code == 200
    assert response.json()["text"] == "नमस्ते"
    assert "language" not in groq.audio.transcriptions.create.call_args_list[0].kwargs
    assert groq.audio.transcriptions.create.call_args_list[1].kwargs["language"] == "hi"


@pytest.mark.parametrize("text, expected", [
    ("hello नमस्ते", False),
    ("مرحبا", True),
    ("", False),
])
def test_script_retry_detection(text, expected):
    assert _needs_hindi_transcription_retry(text) is expected


def test_transcribe_rejects_unsupported_media(client):
    response = client.post(
        "/transcribe",
        files={"file": ("recording.xyz", b"audio", "audio/xyz")},
    )
    assert response.status_code == 415


def test_transcribe_rejects_empty_audio(client):
    response = client.post(
        "/transcribe",
        files={"file": ("recording.webm", b"", "audio/webm")},
    )
    assert response.status_code == 422


def test_transcribe_enforces_upload_size(client):
    from backend.app import main

    main.MAX_AUDIO_UPLOAD_BYTES = 3
    try:
        response = client.post(
            "/transcribe",
            files={"file": ("recording.webm", b"1234", "audio/webm")},
        )
    finally:
        main.MAX_AUDIO_UPLOAD_BYTES = 10 * 1024 * 1024
    assert response.status_code == 413


def test_transcribe_enforces_requests_per_minute(client):
    from backend.app import main

    main.TRANSCRIBE_RATE_LIMIT = 0
    try:
        response = client.post(
            "/transcribe",
            files={"file": ("recording.webm", b"audio", "audio/webm")},
        )
    finally:
        main.TRANSCRIBE_RATE_LIMIT = 4
    assert response.status_code == 429
