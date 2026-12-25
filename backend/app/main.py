import os
import re
import copy
import logging
import time
import unicodedata
from collections import OrderedDict
from threading import Event
from typing import List, Dict, Any, Optional
from pathlib import Path
from urllib.parse import quote, unquote, urlparse

from contextlib import asynccontextmanager

from fastapi import FastAPI, Form, HTTPException, Response, Request, Query, UploadFile, File
from groq import APIConnectionError, APIStatusError
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from .core.config import settings
from .core.nlp_engine import (
    llm_client,
    process_text,
    suggest_sign_supported_gloss,
    reset_request_groq_tokens,
    get_request_groq_tokens,
    nlp,
)
from .services.word_lookup import word_lookup_service, WordLookupResult
from .services.semantic_search import semantic_search_service
from .services.translation_cache import translation_cache
from .services.multilingual_service import multilingual_service

logging.basicConfig(level=logging.INFO, format="%(levelname)s | %(message)s")
logger = logging.getLogger("main")
LOCAL_SIGML_DIR = Path(
    os.getenv(
        "SIGN_ASSET_DIR",
        str((settings.DATA_DIR.parent.parent / "data" / "Initial-sigml-files").resolve()),
    )
).resolve()
PROCESS_RATE_LIMIT = 10
PROCESS_RATE_WINDOW_SECONDS = 60
TRANSCRIBE_RATE_LIMIT = 4
TRANSCRIBE_RATE_WINDOW_SECONDS = 60
MAX_AUDIO_UPLOAD_BYTES = 10 * 1024 * 1024
_local_rate_limits: OrderedDict[str, tuple[float, int]] = OrderedDict()
_transcribe_rate_limits: OrderedDict[str, tuple[float, int]] = OrderedDict()


def _cors_allowed_origins(domain: Optional[str] = None) -> List[str]:
    configured_domain = (domain if domain is not None else os.getenv("DOMAIN", "")).strip()
    origins = [
        "https://localhost",
        "http://localhost:5173",
        "http://127.0.0.1:5173",
    ]
    if configured_domain and configured_domain != ":80":
        origins.insert(0, f"https://{configured_domain}")
    return origins


@asynccontextmanager
async def lifespan(app: FastAPI):
    logger.info("Initializing SignVision backend services...")
    translation_cache.connect()
    word_lookup_service.initialize()
    semantic_search_service.initialize()
    if nlp is not None:
        nlp("SignVision is ready.")
    logger.info(f"Loaded {word_lookup_service.get_word_count()} sign entries")
    yield
    logger.info("Shutting down SignVision backend services...")
    translation_cache.close()


app = FastAPI(
    title="SignVision API",
    description="API for converting speech/text to Indian Sign Language (ISL)",
    version="1.0.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=_cors_allowed_origins(),
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)




class TextPayload(BaseModel):
    text: str = Field(..., min_length=1, max_length=500)
    use_semantic_fallback: bool = True
    language: Optional[str] = "en"


class GlossResult(BaseModel):
    subject: Optional[str]
    object: Optional[str]
    verb: Optional[str]
    tense: str
    negation: bool
    question: bool
    gloss: List[str]


class SignLookup(BaseModel):
    word: str
    original_query: str
    found: bool
    s3_url: Optional[str]
    match_type: str
    similar_words: List[str]


class ProcessingResult(BaseModel):
    gloss: GlossResult
    signs: List[SignLookup]


class GroqTokens(BaseModel):
    input: int = 0
    output: int = 0
    overall: int = 0


class FullResponse(BaseModel):
    success: bool
    text: str
    original_text: Optional[str] = None
    detected_language: Optional[str] = None
    translated_text: Optional[str] = None
    results: List[ProcessingResult]
    error: Optional[str] = None
    groq_tokens: Optional[GroqTokens] = None


def _process_and_lookup(
    text: str,
    use_semantic_fallback: bool = False,
    pre_extracted_frame: Optional[Dict[str, Any]] = None,
    degraded_fallback: Optional[Event] = None,
) -> List[Dict[str, Any]]:
    gloss_results = process_text(
        text,
        pre_extracted_frame=pre_extracted_frame,
        degraded_fallback=degraded_fallback,
    )

    output = []
    for gloss_result in gloss_results:
        gloss_tokens = gloss_result.get("gloss", [])
        named_entities = gloss_result.get("named_entities", [])

        sign_lookups = word_lookup_service.lookup_gloss_sequence(
            gloss_tokens,
            use_semantic_fallback=use_semantic_fallback,
            named_entities=named_entities,
        )

        missing_signs = [sign for sign in sign_lookups if not sign.found]
        if missing_signs and settings.ENABLE_GROQ_SIGN_REPAIR and settings.get_groq_api_keys():
            alternatives = {
                sign.original_query.upper(): word_lookup_service.suggest_available_signs(
                    sign.original_query, limit=5
                )
                for sign in missing_signs
            }
            alternatives = {k: v for k, v in alternatives.items() if v}
            if alternatives:
                try:
                    supported_tokens = [sign.original_query.upper() for sign in sign_lookups if sign.found]
                    revised_tokens = suggest_sign_supported_gloss(
                        text,
                        gloss_tokens,
                        supported_tokens,
                        alternatives,
                    )
                    if revised_tokens:
                        revised_signs = word_lookup_service.lookup_gloss_sequence(
                            revised_tokens,
                            use_semantic_fallback=use_semantic_fallback,
                            named_entities=named_entities,
                        )
                        if sum(sign.found for sign in revised_signs) > sum(sign.found for sign in sign_lookups):
                            gloss_result["gloss"] = revised_tokens
                            sign_lookups = revised_signs
                except Exception as e:
                    logger.debug("LLM sign fallback failed (%s); keeping original gloss", type(e).__name__)

        # Tier 3: fingerspell remaining short unknown tokens/acronyms (e.g. VIT) when semantic fallback is active
        if use_semantic_fallback:
            expanded_lookups = []
            for sign in sign_lookups:
                q_clean = (sign.original_query or sign.word).strip().upper()
                if (
                    not sign.found
                    and 2 <= len(q_clean) <= 12
                    and q_clean.isalnum()
                    and word_lookup_service.is_eligible_for_fingerspelling(q_clean, named_entities=None)
                ):
                    letters = word_lookup_service.lookup_fingerspell(q_clean)
                    if letters and any(letter.found for letter in letters):
                        expanded_lookups.extend(letters)
                        continue
                expanded_lookups.append(sign)
            sign_lookups = expanded_lookups

        output.append(
            {
                "gloss": gloss_result,
                "signs": [lookup.to_dict() for lookup in sign_lookups],
            }
        )

    return output


def _with_local_sign_assets(response_data: Dict[str, Any]) -> Dict[str, Any]:
    """Return local static paths and mark dictionary entries without local assets unavailable."""
    result = copy.deepcopy(response_data)
    for sentence in result.get("results", []):
        for sign in sentence.get("signs", []):
            remote_url = sign.get("s3_url")
            if not sign.get("found") or not remote_url:
                continue
            local_url = _local_sign_url(remote_url)
            if local_url:
                sign["s3_url"] = local_url
            else:
                sign.update(found=False, s3_url=None, match_type="none")
    return result


def _local_sign_url(remote_url: str) -> Optional[str]:
    filename = Path(unquote(urlparse(remote_url).path)).name
    local_file = (LOCAL_SIGML_DIR / filename).resolve()
    if local_file.parent == LOCAL_SIGML_DIR and local_file.is_file():
        return f"/signs/{quote(filename, safe='')}"
    return None


def _log_request_groq_tokens() -> Dict[str, int]:
    """Return Groq token usage without logging request content or per-call details."""
    tokens = get_request_groq_tokens()
    inp = int(tokens.get("input", 0))
    out = int(tokens.get("output", 0))
    tot = int(tokens.get("overall", inp + out))
    return {"input": inp, "output": out, "overall": tot}


def _allow_local_request(client_ip: str) -> bool:
    now = time.monotonic()
    started_at, count = _local_rate_limits.get(client_ip, (now, 0))
    if now - started_at >= PROCESS_RATE_WINDOW_SECONDS:
        started_at, count = now, 0

    count += 1
    _local_rate_limits[client_ip] = (started_at, count)
    _local_rate_limits.move_to_end(client_ip)
    while len(_local_rate_limits) > 1024:
        _local_rate_limits.popitem(last=False)
    return count <= PROCESS_RATE_LIMIT


def _allow_transcribe_request(client_ip: str) -> bool:
    now = time.monotonic()
    started_at, count = _transcribe_rate_limits.get(client_ip, (now, 0))
    if now - started_at >= TRANSCRIBE_RATE_WINDOW_SECONDS:
        started_at, count = now, 0

    count += 1
    _transcribe_rate_limits[client_ip] = (started_at, count)
    _transcribe_rate_limits.move_to_end(client_ip)
    while len(_transcribe_rate_limits) > 1024:
        _transcribe_rate_limits.popitem(last=False)
    return count <= TRANSCRIBE_RATE_LIMIT


def _needs_hindi_transcription_retry(text: str) -> bool:
    for character in text:
        if not character.isalpha():
            continue
        script = unicodedata.name(character, "")
        if "LATIN" not in script and "DEVANAGARI" not in script:
            return True
    return False


def _transcribe_audio(audio: bytes, filename: str, content_type: str, language: Optional[str] = None) -> str:
    lang_clean = (language or "").strip().lower()
    explicit_lang = lang_clean if lang_clean in {"en", "hi", "mr"} else None
    kwargs: Dict[str, Any] = {
        "file": (filename, audio, content_type),
        "model": "whisper-large-v3",
        "response_format": "json",
        "prompt": "English, हिन्दी, मराठी.",
    }
    if explicit_lang:
        kwargs["language"] = explicit_lang

    response = llm_client.with_options(timeout=30.0).audio.transcriptions.create(**kwargs)
    transcript = (response.text or "").strip()
    if not explicit_lang and transcript and _needs_hindi_transcription_retry(transcript):
        response = llm_client.with_options(timeout=30.0).audio.transcriptions.create(
            file=(filename, audio, content_type),
            model="whisper-large-v3",
            response_format="json",
            language="hi",
            prompt="हिन्दी, मराठी.",
        )
        transcript = (response.text or "").strip()
    return transcript


@app.middleware("http")
async def process_request_metrics(request: Request, call_next):
    is_process = request.url.path in ("/process", "/api/process")
    started_at = time.perf_counter()
    try:
        response = await call_next(request)
    except Exception:
        if is_process:
            logger.info("request route=process via=local status=500 duration_ms=%.2f", (time.perf_counter() - started_at) * 1000)
        raise

    if is_process:
        route_taken = response.headers.get("X-Process-Route", "local")
        logger.info(
            "request route=process via=%s status=%d duration_ms=%.2f",
            route_taken,
            response.status_code,
            (time.perf_counter() - started_at) * 1000,
        )
    return response


@app.post("/process")
async def process_endpoint(payload: TextPayload, response: Response, request: Request):
    reset_request_groq_tokens()
    client_ip = request.client.host if request.client else "unknown"
    redis_allowed = await run_in_threadpool(
        translation_cache.check_rate_limit,
        client_ip,
        PROCESS_RATE_LIMIT,
        PROCESS_RATE_WINDOW_SECONDS,
    )
    if redis_allowed is None:
        redis_allowed = _allow_local_request(client_ip)
    if not redis_allowed:
        raise HTTPException(status_code=429, detail="Rate limit exceeded. Please wait before trying again.")

    text_stripped = payload.text.strip()
    if not text_stripped:
        response.headers["X-Translation-Cache"] = "BYPASS"
        response.headers["X-Process-Route"] = "local"
        groq_toks = _log_request_groq_tokens()
        return {
            "success": False,
            "text": payload.text,
            "original_text": payload.text,
            "results": [],
            "error": "Empty input text",
            "groq_tokens": groq_toks,
        }

    req_lang = payload.language or "auto"
    cache_key = translation_cache.generate_cache_key(
        text=payload.text,
        language=req_lang,
    )

    cached_data, cache_status = await run_in_threadpool(translation_cache.get, cache_key)
    if cached_data is not None:
        response.headers["X-Translation-Cache"] = "HIT"
        response.headers["X-Process-Route"] = "cache"
        groq_toks = _log_request_groq_tokens()
        result_copy = _with_local_sign_assets(cached_data)
        result_copy["original_text"] = payload.text
        result_copy["groq_tokens"] = groq_toks
        return result_copy

    async with translation_cache.inflight.lock(cache_key):
        cached_data, cache_status = await run_in_threadpool(translation_cache.get, cache_key)
        if cached_data is not None:
            response.headers["X-Translation-Cache"] = "HIT"
            response.headers["X-Process-Route"] = "cache"
            groq_toks = _log_request_groq_tokens()
            result_copy = _with_local_sign_assets(cached_data)
            result_copy["original_text"] = payload.text
            result_copy["groq_tokens"] = groq_toks
            return result_copy

        try:
            trans_result = await run_in_threadpool(
                multilingual_service.detect_and_translate,
                payload.text,
                source_lang=payload.language if payload.language != "auto" else None,
            )
            english_text = trans_result.translated_text
            detected_lang = trans_result.detected_language

            pre_extracted_frame = getattr(trans_result, "semantic_frame", None)
            degraded_fallback = Event()
            results = await run_in_threadpool(
                _process_and_lookup,
                english_text,
                use_semantic_fallback=payload.use_semantic_fallback,
                pre_extracted_frame=pre_extracted_frame,
                degraded_fallback=degraded_fallback,
            )
            groq_toks = _log_request_groq_tokens()
            response_data = {
                "success": True,
                "text": english_text,
                "original_text": payload.text,
                "detected_language": detected_lang,
                "translated_text": english_text,
                "results": results,
                "groq_tokens": groq_toks,
            }

            groq_used = groq_toks["overall"] > 0
            route_taken = "groq" if groq_used else "local"
            response.headers["X-Process-Route"] = route_taken
            if response_data["results"] and not degraded_fallback.is_set():
                await run_in_threadpool(translation_cache.set, cache_key, response_data)

            response.headers["X-Translation-Cache"] = cache_status
            return _with_local_sign_assets(response_data)
        except ValueError as ve:
            response.headers["X-Process-Route"] = (
                "groq" if _log_request_groq_tokens()["overall"] > 0 else "local"
            )
            return {
                "success": False,
                "text": payload.text,
                "original_text": payload.text,
                "results": [],
                "error": str(ve),
                "groq_tokens": _log_request_groq_tokens(),
            }
        except Exception as e:
            response.headers["X-Process-Route"] = "local"
            raise HTTPException(status_code=500, detail="Text processing failed.") from e


@app.post("/process_text")
async def process_text_endpoint(payload: TextPayload):
    """Process text through NLP engine only (returns GLOSS without sign lookup)"""
    reset_request_groq_tokens()
    text_stripped = payload.text.strip()
    if not text_stripped:
        return {
            "success": False,
            "text": payload.text,
            "original_text": payload.text,
            "results": [],
            "error": "Empty input text",
            "groq_tokens": _log_request_groq_tokens(),
        }

    try:
        trans_result = await run_in_threadpool(
            multilingual_service.detect_and_translate,
            payload.text,
            source_lang=payload.language if payload.language != "auto" else None,
        )
        english_text = trans_result.translated_text
        pre_extracted_frame = getattr(trans_result, "semantic_frame", None)
        results = await run_in_threadpool(
            process_text,
            english_text,
            pre_extracted_frame=pre_extracted_frame,
        )
        return {
            "success": True,
            "text": english_text,
            "original_text": payload.text,
            "detected_language": trans_result.detected_language,
            "translated_text": english_text,
            "results": results,
            "groq_tokens": _log_request_groq_tokens(),
        }
    except ValueError as ve:
        return {
            "success": False,
            "text": payload.text,
            "original_text": payload.text,
            "results": [],
            "error": str(ve),
            "groq_tokens": _log_request_groq_tokens(),
        }
    except Exception as e:
        logger.error("NLP processing failed (%s)", type(e).__name__)
        raise HTTPException(status_code=500, detail="NLP processing failed.") from e


@app.post("/transcribe")
async def transcribe_audio(
    request: Request,
    file: UploadFile = File(...),
    language: Optional[str] = Form(default="auto"),
):
    client_ip = request.client.host if request.client else "unknown"
    if not _allow_transcribe_request(client_ip):
        raise HTTPException(status_code=429, detail="Speech transcription limit reached. Please wait before trying again.")

    suffix = Path(file.filename or "").suffix.lower()
    content_type = (file.content_type or "").split(";", 1)[0].strip().lower()
    supported_extensions = {".webm", ".mp4", ".m4a", ".mp3", ".mpeg", ".mpga", ".wav", ".ogg", ".oga", ".flac"}
    supported_content_types = {
        "audio/webm", "video/webm", "audio/mp4", "video/mp4", "audio/x-m4a",
        "audio/mpeg", "audio/mp3", "audio/wav", "audio/x-wav", "audio/ogg",
        "audio/oga", "audio/flac", "audio/x-flac",
    }
    if suffix not in supported_extensions or content_type not in supported_content_types:
        raise HTTPException(status_code=415, detail="Use a WebM, MP4, M4A, MP3, WAV, OGG, or FLAC recording.")

    try:
        audio = await file.read(MAX_AUDIO_UPLOAD_BYTES + 1)
    finally:
        await file.close()

    if not audio:
        raise HTTPException(status_code=422, detail="No audio was recorded. Try speaking and recording again.")
    if len(audio) > MAX_AUDIO_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="Audio recording exceeds the 10 MB limit.")
    if not llm_client.api_key:
        raise HTTPException(status_code=503, detail="Speech transcription is not configured.")

    try:
        transcript = await run_in_threadpool(
            _transcribe_audio,
            audio,
            f"recording{suffix}",
            content_type,
            language,
        )
    except (APIConnectionError, APIStatusError) as error:
        logger.warning("Speech transcription provider unavailable (%s)", type(error).__name__)
        raise HTTPException(status_code=503, detail="Speech transcription is busy or unavailable. Please retry shortly.") from error

    if not transcript:
        raise HTTPException(status_code=422, detail="No speech was detected. Try speaking closer to the microphone.")
    return {"success": True, "text": transcript}


@app.get("/lookup/{word}")
async def lookup_word_endpoint(word: str, use_semantic_fallback: bool = True):
    """Lookup a single word and get its sign URL (with cosine + fingerspelling fallback)."""
    result = await run_in_threadpool(
        word_lookup_service.lookup,
        word,
        use_semantic_fallback=use_semantic_fallback,
    )
    result_data = result.to_dict()
    if result_data["found"] and result_data["s3_url"]:
        local_url = _local_sign_url(result_data["s3_url"])
        if local_url:
            result_data["s3_url"] = local_url
        else:
            result_data.update(found=False, s3_url=None, match_type="none")

    if (
        not result_data["found"]
        and use_semantic_fallback
        and 1 <= len(word.strip()) <= 12
        and word_lookup_service.is_eligible_for_fingerspelling(word.strip(), named_entities=None)
    ):
        letters = await run_in_threadpool(word_lookup_service.lookup_fingerspell, word.strip())
        resolved_letters = []
        for letter in letters:
            d = letter.to_dict()
            if d["found"] and d["s3_url"]:
                local_url = _local_sign_url(d["s3_url"])
                if local_url:
                    d["s3_url"] = local_url
                else:
                    d.update(found=False, s3_url=None, match_type="none")
            resolved_letters.append(d)
        if resolved_letters and any(item["found"] for item in resolved_letters):
            first_playable = next(item for item in resolved_letters if item["found"])
            result_data["found"] = True
            result_data["match_type"] = "fingerspell"
            result_data["s3_url"] = first_playable["s3_url"]
            result_data["signs"] = resolved_letters

    return result_data


@app.get("/search")
async def semantic_search_endpoint(query: str, limit: int = Query(5, ge=1, le=20)):
    """Search for semantically similar words"""
    results = await run_in_threadpool(semantic_search_service.search, query, top_k=limit)
    return {
        "success": True,
        "query": query,
        "results": [{"word": word, "similarity": score} for word, score in results],
    }


@app.get("/health")
async def health_check():
    if nlp is None:
        raise HTTPException(status_code=503, detail="spaCy en_core_web_sm is not loaded.")
    if not word_lookup_service._initialized:
        word_lookup_service.initialize()
    if not word_lookup_service.get_word_count():
        raise HTTPException(status_code=503, detail="Sign dictionary is unavailable.")

    cache_ready = bool(translation_cache.enabled and translation_cache._client is not None)

    return {
        "status": "healthy",
        "word_count": word_lookup_service.get_word_count(),
        "services": {
            "nlp_spacy": "ready",
            "semantic_search": "ready" if semantic_search_service._initialized else "lazy",
            "translation_cache": "connected" if cache_ready else "disabled_or_offline",
        },
    }


@app.get("/")
async def root():
    return {
        "name": "SignVision API",
        "version": "1.0.0",
        "endpoints": [
            {
                "path": "/process",
                "method": "POST",
                "description": "Text -> GLOSS -> Sign URLs",
            },
            {
                "path": "/process_text",
                "method": "POST",
                "description": "Text -> GLOSS only",
            },
            {
                "path": "/lookup/{word}",
                "method": "GET",
                "description": "Single word lookup",
            },
            {"path": "/search", "method": "GET", "description": "Semantic search"},
            {"path": "/health", "method": "GET", "description": "Health check"},
        ],
    }
