from fastapi.testclient import TestClient

from backend.app.main import _cors_allowed_origins, app


def test_cors_origins_are_limited_to_domain_and_supported_clients():
    assert _cors_allowed_origins("signvision.example") == [
        "https://signvision.example",
        "https://localhost",
        "http://localhost:5173",
        "http://127.0.0.1:5173",
    ]


def test_cors_preflight_rejects_unconfigured_origin():
    response = TestClient(app).options(
        "/process",
        headers={
            "Origin": "https://untrusted.example",
            "Access-Control-Request-Method": "POST",
        },
    )
    assert "access-control-allow-origin" not in response.headers
