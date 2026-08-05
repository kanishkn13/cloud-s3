#!/usr/bin/env python3
"""Cloud S3 — universal web console for any S3-compatible object storage."""

from __future__ import annotations

import os
import secrets
from pathlib import Path
from typing import Any, Optional
from urllib.parse import quote

import boto3
from botocore.client import Config
from botocore.exceptions import BotoCoreError, ClientError
from fastapi import FastAPI, File, Form, Request, UploadFile
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from starlette.middleware.sessions import SessionMiddleware
from starlette.middleware.base import BaseHTTPMiddleware
import hashlib
import json
from datetime import datetime, timezone

ROOT = Path(__file__).resolve().parent
# Org default — others can change this in the UI for any S3-compatible cloud
DEFAULT_ENDPOINT = "http://127.0.0.1:9000"  # MinIO / local; change in UI for AWS, GCS, etc.
SETTINGS_PATH = Path.home() / ".cloud-s3" / "settings.json"
REGION = "us-east-1"
DEFAULT_BUCKET = ""  # no hardcoded default selection
LOCAL_BASE = Path.home()
PAGE_SIZE = 50
TEXT_PREVIEW_MAX = 256 * 1024  # 256 KB
SEARCH_PAGE_SIZE = 50
SEARCH_SCAN_CAP = 2000  # max keys scanned per search request
IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg", ".ico"}
VIDEO_EXTS = {".mp4", ".webm", ".ogg", ".mov", ".m4v"}
AUDIO_EXTS = {".mp3", ".wav", ".ogg", ".m4a", ".aac", ".flac"}
PDF_EXTS = {".pdf"}
TEXT_EXTS = {
    ".txt",
    ".md",
    ".json",
    ".csv",
    ".log",
    ".xml",
    ".yaml",
    ".yml",
    ".html",
    ".htm",
    ".css",
    ".js",
    ".ts",
    ".py",
    ".sh",
    ".env",
    ".ini",
    ".cfg",
    ".toml",
}
S3_CONFIG = Config(
    signature_version="s3v4",
    s3={"addressing_style": "path"},
    connect_timeout=5,
    read_timeout=20,
    retries={"max_attempts": 2, "mode": "standard"},
    max_pool_connections=20,
)
PROFILES_DEFAULT = [
    {"id": "default", "label": "Default"},
    {"id": "dev", "label": "Development"},
    {"id": "staging", "label": "Staging"},
    {"id": "prod", "label": "Production"},
]

# Default UI login (overridden by UI_PASSWORD.txt when present)
DEFAULT_UI_USER = "demo"
DEFAULT_UI_EMAIL = "demo@example.com"
DEFAULT_UI_PASSWORD = "demo@123"
PASSWORD_FILE = ROOT / "UI_PASSWORD.txt"

# Reuse clients across requests (creating boto3 clients is relatively expensive)
_client_cache: dict[str, Any] = {}

app = FastAPI(title="Cloud S3")
app.mount("/static", StaticFiles(directory=str(ROOT / "static")), name="static")
templates = Jinja2Templates(directory=str(ROOT / "templates"))


def file_ext(key: str) -> str:
    name = key.rsplit("/", 1)[-1].lower()
    if "." not in name:
        return ""
    return "." + name.rsplit(".", 1)[-1]


def classify_file(key: str) -> str:
    ext = file_ext(key)
    if ext in IMAGE_EXTS:
        return "image"
    if ext in PDF_EXTS:
        return "pdf"
    if ext in VIDEO_EXTS:
        return "video"
    if ext in AUDIO_EXTS:
        return "audio"
    if ext in TEXT_EXTS:
        return "text"
    return "other"


def guess_media_type(key: str, content_type: Optional[str] = None) -> str:
    if content_type and content_type != "application/octet-stream":
        return content_type
    ext = file_ext(key)
    return {
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".gif": "image/gif",
        ".webp": "image/webp",
        ".bmp": "image/bmp",
        ".svg": "image/svg+xml",
        ".pdf": "application/pdf",
        ".mp4": "video/mp4",
        ".webm": "video/webm",
        ".mov": "video/quicktime",
        ".mp3": "audio/mpeg",
        ".wav": "audio/wav",
        ".m4a": "audio/mp4",
        ".json": "application/json",
        ".txt": "text/plain",
        ".md": "text/markdown",
        ".csv": "text/csv",
        ".html": "text/html",
        ".css": "text/css",
        ".js": "text/javascript",
        ".xml": "application/xml",
        ".yaml": "text/yaml",
        ".yml": "text/yaml",
    }.get(ext, "application/octet-stream")


def parse_iso_dt(value: str):
    if not value:
        return None
    from datetime import datetime, timezone

    raw = value.strip()
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(raw)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


def object_matches_filters(
    *,
    key: str,
    size: Optional[int],
    modified,
    uploader: str,
    q: str,
    file_type: str,
    min_size: Optional[int],
    max_size: Optional[int],
    modified_after,
    modified_before,
    uploader_q: str,
) -> bool:
    if key.endswith("/") and (size or 0) == 0:
        return False
    name = key.rsplit("/", 1)[-1]
    if q:
        needle = q.lower()
        if needle not in key.lower() and needle not in name.lower():
            return False
    kind = classify_file(key)
    if file_type and file_type != "all" and kind != file_type:
        return False
    if min_size is not None and (size or 0) < min_size:
        return False
    if max_size is not None and (size or 0) > max_size:
        return False
    if modified_after and (modified is None or modified < modified_after):
        return False
    if modified_before and (modified is None or modified > modified_before):
        return False
    if uploader_q and uploader_q.lower() not in (uploader or "").lower():
        return False
    return True


def err(message: str, status: int = 400) -> JSONResponse:
    return JSONResponse({"ok": False, "error": message}, status_code=status)


def ok(data: Optional[dict[str, Any]] = None) -> JSONResponse:
    payload: dict[str, Any] = {"ok": True}
    if data:
        payload.update(data)
    return JSONResponse(payload)


def normalize_endpoint(raw: str) -> str:
    endpoint = (raw or "").strip().rstrip("/")
    if not endpoint:
        return DEFAULT_ENDPOINT
    if not endpoint.startswith(("http://", "https://")):
        endpoint = f"https://{endpoint}"
    return endpoint.rstrip("/")


def load_settings() -> dict[str, Any]:
    import json

    if not SETTINGS_PATH.exists():
        return {}
    try:
        data = json.loads(SETTINGS_PATH.read_text())
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def save_settings(payload: dict[str, Any]) -> None:
    import json

    SETTINGS_PATH.parent.mkdir(parents=True, exist_ok=True)
    current = load_settings()
    current.update(payload)
    SETTINGS_PATH.write_text(json.dumps(current, indent=2) + "\n")


def normalize_profile(item: Any) -> Optional[dict[str, str]]:
    if not isinstance(item, dict):
        return None
    pid = str(item.get("id") or "").strip()
    label = str(item.get("label") or "").strip() or pid
    if not pid:
        return None
    if not all(c.isalnum() or c in "-_" for c in pid):
        return None
    return {"id": pid, "label": label}


def load_profiles() -> list[dict[str, str]]:
    data = load_settings()
    raw = data.get("profiles")
    profiles: list[dict[str, str]] = []
    seen: set[str] = set()
    if isinstance(raw, list) and raw:
        for item in raw:
            p = normalize_profile(item)
            if p and p["id"] not in seen:
                profiles.append(p)
                seen.add(p["id"])
    if not profiles:
        profiles = [dict(p) for p in PROFILES_DEFAULT]
        seen = {p["id"] for p in profiles}
    for d in PROFILES_DEFAULT:
        if d["id"] not in seen:
            profiles.append(dict(d))
            seen.add(d["id"])
    return profiles


def default_profile_id() -> str:
    profiles = load_profiles()
    return profiles[0]["id"] if profiles else "default"


def save_profiles(profiles: list[dict[str, str]]) -> None:
    cleaned = []
    seen = set()
    for item in profiles:
        p = normalize_profile(item)
        if p and p["id"] not in seen:
            cleaned.append(p)
            seen.add(p["id"])
    save_settings({"profiles": cleaned})


def profile_ids() -> set[str]:
    return {p["id"] for p in load_profiles()}


def hash_password(password: str, salt: str) -> str:
    return hashlib.sha256(f"{salt}:{password}".encode("utf-8")).hexdigest()


def load_password_file() -> dict[str, str]:
    """Read team login from UI_PASSWORD.txt (fallback if someone forgets the password)."""
    path = PASSWORD_FILE
    out = {
        "username": DEFAULT_UI_USER,
        "email": DEFAULT_UI_EMAIL,
        "password": DEFAULT_UI_PASSWORD,
    }
    if not path.exists():
        return out
    try:
        for raw in path.read_text(encoding="utf-8").splitlines():
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            key = key.strip().upper()
            value = value.strip().strip('"').strip("'")
            if key == "USERNAME" and value:
                out["username"] = value
            elif key == "EMAIL" and value:
                out["email"] = value
            elif key == "PASSWORD" and value:
                out["password"] = value
    except Exception as exc:
        print(f"warn: could not read {path}: {exc}")
    return out


def ensure_ui_auth() -> dict[str, Any]:
    file_creds = load_password_file()
    username = file_creds["username"]
    email = file_creds["email"]
    password = file_creds["password"]
    emails = list({username, email, DEFAULT_UI_USER, DEFAULT_UI_EMAIL})

    data = load_settings()
    auth = data.get("ui_auth")
    if not isinstance(auth, dict) or not auth.get("password_hash") or not auth.get("salt"):
        salt = secrets.token_hex(16)
        auth = {
            "username": username,
            "emails": emails,
            "salt": salt,
            "password_hash": hash_password(password, salt),
            "password_file": str(PASSWORD_FILE),
        }
        save_settings({"ui_auth": auth})
        return auth

    # Keep login in sync with UI_PASSWORD.txt so forgetting = open that file
    salt = str(auth.get("salt") or secrets.token_hex(16))
    expected = hash_password(password, salt)
    changed = (
        auth.get("password_hash") != expected
        or auth.get("username") != username
        or set(auth.get("emails") or []) != set(emails)
    )
    if changed:
        auth["username"] = username
        auth["emails"] = emails
        auth["salt"] = salt
        auth["password_hash"] = expected
        auth["password_file"] = str(PASSWORD_FILE)
        save_settings({"ui_auth": auth})
    else:
        auth.setdefault("username", username)
        auth.setdefault("emails", emails)
    return auth


def ui_login_matches(username: str, password: str) -> bool:
    auth = ensure_ui_auth()
    name = (username or "").strip().lower()
    allowed = {str(x).strip().lower() for x in (auth.get("emails") or [])}
    allowed.add(str(auth.get("username") or "").strip().lower())
    if name not in allowed:
        return False
    salt = str(auth.get("salt") or "")
    expected = str(auth.get("password_hash") or "")
    got = hash_password(password, salt)
    return secrets.compare_digest(got, expected)


class UIAuthMiddleware(BaseHTTPMiddleware):
    PUBLIC_PREFIXES = (
        "/static",
        "/login",
        "/api/ui-login",
    )

    async def dispatch(self, request: Request, call_next):
        path = request.url.path
        if any(path == p or path.startswith(p + "/") for p in self.PUBLIC_PREFIXES):
            return await call_next(request)
        if path.startswith("/api/"):
            if not request.session.get("ui_user"):
                return err("UI login required", 401)
            return await call_next(request)
        if not request.session.get("ui_user"):
            return RedirectResponse(url="/login", status_code=302)
        return await call_next(request)


app.add_middleware(UIAuthMiddleware)
app.add_middleware(
    SessionMiddleware,
    secret_key=os.environ.get("CLOUDS3_SECRET", secrets.token_hex(32)),
    same_site="lax",
    https_only=False,
)

ensure_ui_auth()


def load_saved_endpoint() -> str:
    try:
        data = load_settings()
        saved = normalize_endpoint(str(data.get("endpoint") or ""))
        if saved:
            return saved
    except Exception:
        pass
    return DEFAULT_ENDPOINT


def save_endpoint(endpoint: str) -> None:
    save_settings({"endpoint": normalize_endpoint(endpoint)})


def session_endpoint(request: Request) -> str:
    return normalize_endpoint(request.session.get("endpoint") or load_saved_endpoint())


def public_url(bucket: str, key: str, endpoint: str) -> str:
    base = normalize_endpoint(endpoint)
    return f"{base}/{bucket}/{quote(key, safe='/')}"


def make_s3_client(
    access_key: str,
    secret_key: str,
    endpoint: str,
    *,
    force_new: bool = False,
):
    endpoint = normalize_endpoint(endpoint)
    cache_key = f"{endpoint}|{access_key}:{secret_key}"
    if force_new:
        _client_cache.pop(cache_key, None)
    client = _client_cache.get(cache_key)
    if client is None:
        client = boto3.client(
            "s3",
            endpoint_url=endpoint,
            aws_access_key_id=access_key,
            aws_secret_access_key=secret_key,
            region_name=REGION,
            config=S3_CONFIG,
        )
        _client_cache[cache_key] = client
    return client


def save_profile_credentials(profile: str, access_key: str, secret_key: str) -> None:
    """Persist keys to ~/.aws so other profiles work with 'Use saved keys' next time."""
    import configparser

    cred_path = Path.home() / ".aws" / "credentials"
    cfg_path = Path.home() / ".aws" / "config"
    cred_path.parent.mkdir(parents=True, exist_ok=True)

    creds = configparser.ConfigParser()
    if cred_path.exists():
        creds.read(cred_path)
    if not creds.has_section(profile):
        creds.add_section(profile)
    creds.set(profile, "aws_access_key_id", access_key)
    creds.set(profile, "aws_secret_access_key", secret_key)
    with cred_path.open("w") as fh:
        creds.write(fh)

    cfg = configparser.ConfigParser()
    if cfg_path.exists():
        cfg.read(cfg_path)
    section = f"profile {profile}" if profile != "default" else "default"
    if not cfg.has_section(section):
        cfg.add_section(section)
    cfg.set(section, "region", REGION)
    cfg.set(section, "output", "json")
    with cfg_path.open("w") as fh:
        cfg.write(fh)


def format_boto_error(exc: Exception) -> str:
    if isinstance(exc, ClientError):
        err_obj = (exc.response or {}).get("Error") or {}
        code = err_obj.get("Code") or "Error"
        msg = err_obj.get("Message") or str(exc)
        return f"{code}: {msg}"
    return str(exc)


def profile_saved_access_key(profile: str) -> Optional[str]:
    try:
        session = boto3.Session(profile_name=profile)
        creds = session.get_credentials()
        if creds is None:
            return None
        frozen = creds.get_frozen_credentials()
        return frozen.access_key or None
    except Exception:
        return None


def s3_client_from_session(request: Request):
    access_key = request.session.get("access_key")
    secret_key = request.session.get("secret_key")
    if not access_key or not secret_key:
        return None
    return make_s3_client(access_key, secret_key, session_endpoint(request))


def require_client(request: Request):
    client = s3_client_from_session(request)
    if client is None:
        return None, err("Not connected. Enter credentials first.", 401)
    return client, None


def serialize_buckets(client) -> list[dict[str, Any]]:
    """Only buckets returned by ListBuckets for the connected key."""
    resp = client.list_buckets()
    return [
        {
            "name": b["Name"],
            "created": b.get("CreationDate").isoformat() if b.get("CreationDate") else None,
        }
        for b in resp.get("Buckets", [])
    ]


def serialize_objects(page: dict[str, Any], prefix: str, bucket: str, endpoint: str) -> list[dict[str, Any]]:
    objects: list[dict[str, Any]] = []
    for common in page.get("CommonPrefixes") or []:
        objects.append({"key": common["Prefix"], "type": "folder", "size": None, "modified": None})
    for obj in page.get("Contents") or []:
        key = obj["Key"]
        # Skip the folder placeholder object itself (e.g. "docs/")
        if key == prefix or (key.endswith("/") and (obj.get("Size") or 0) == 0):
            continue
        objects.append(
            {
                "key": key,
                "type": "file",
                "size": obj.get("Size"),
                "modified": obj.get("LastModified").isoformat() if obj.get("LastModified") else None,
                "public_url": public_url(bucket, key, endpoint),
            }
        )
    # Folders first, then files by name for stable browsing
    objects.sort(key=lambda o: (0 if o["type"] == "folder" else 1, o["key"].lower()))
    return objects


@app.get("/login", response_class=HTMLResponse)
def login_page(request: Request):
    if request.session.get("ui_user"):
        return RedirectResponse(url="/", status_code=302)
    return templates.TemplateResponse("login.html", {"request": request})


@app.post("/api/ui-login")
async def ui_login(request: Request):
    body = await request.json()
    username = (body.get("username") or "").strip()
    password = body.get("password") or ""
    if not ui_login_matches(username, password):
        return err("Invalid username or password", 401)
    request.session["ui_user"] = username.lower()
    return ok({"user": username.lower(), "default_profile": default_profile_id()})


@app.post("/api/ui-logout")
async def ui_logout(request: Request):
    request.session.pop("ui_user", None)
    request.session.clear()
    return ok()


@app.get("/", response_class=HTMLResponse)
def index(request: Request):
    connected = bool(request.session.get("access_key"))
    endpoint = session_endpoint(request) if connected else load_saved_endpoint()
    session_profile = request.session.get("profile", "")
    profiles = load_profiles()
    profile_ids_set = {p["id"] for p in profiles}
    profile = session_profile if session_profile in profile_ids_set else default_profile_id()
    return templates.TemplateResponse(
        "index.html",
        {
            "request": request,
            "profiles": profiles,
            "endpoint": endpoint,
            "default_endpoint": DEFAULT_ENDPOINT,
            "local_base": str(LOCAL_BASE),
            "connected": connected,
            "profile": profile,
        },
    )


@app.get("/api/status")
def status(request: Request):
    profile = request.session.get("profile", "")
    connected = bool(request.session.get("access_key"))
    return ok(
        {
            "connected": connected,
            "profile": profile,
            "endpoint": session_endpoint(request) if connected else load_saved_endpoint(),
            "default_endpoint": DEFAULT_ENDPOINT,
            "local_base": str(LOCAL_BASE),
            "has_saved_keys": False,  # secrets stay in the browser only
            "profiles": load_profiles(),
        }
    )


@app.get("/api/profiles")
def list_profiles():
    return ok({"profiles": load_profiles()})


@app.post("/api/profiles")
async def add_profile(request: Request):
    body = await request.json()
    profile = normalize_profile(
        {"id": body.get("id"), "label": body.get("label") or body.get("id")}
    )
    if not profile:
        return err("Profile id is required (letters, numbers, - and _ only)")
    profiles = load_profiles()
    if any(p["id"] == profile["id"] for p in profiles):
        return err(f"Profile '{profile['id']}' already exists")
    profiles.append(profile)
    save_profiles(profiles)
    return ok({"profiles": profiles, "profile": profile})


@app.put("/api/profiles/{profile_id}")
async def edit_profile(profile_id: str, request: Request):
    body = await request.json()
    profiles = load_profiles()
    idx = next((i for i, p in enumerate(profiles) if p["id"] == profile_id), None)
    if idx is None:
        return err("Unknown profile", 404)

    new_id = str(body.get("id") or profile_id).strip()
    new_label = str(body.get("label") or "").strip() or new_id
    updated = normalize_profile({"id": new_id, "label": new_label})
    if not updated:
        return err("Invalid profile id (letters, numbers, - and _ only)")
    if updated["id"] != profile_id and any(p["id"] == updated["id"] for p in profiles):
        return err(f"Profile '{updated['id']}' already exists")

    profiles[idx] = updated
    save_profiles(profiles)
    if request.session.get("profile") == profile_id:
        request.session["profile"] = updated["id"]
    return ok({"profiles": profiles, "profile": updated})


@app.delete("/api/profiles/{profile_id}")
async def remove_profile(profile_id: str, request: Request):
    profiles = load_profiles()
    if not any(p["id"] == profile_id for p in profiles):
        return err("Unknown profile", 404)
    if len(profiles) <= 1:
        return err("Keep at least one profile")
    profiles = [p for p in profiles if p["id"] != profile_id]
    save_profiles(profiles)
    if request.session.get("profile") == profile_id:
        request.session["profile"] = profiles[0]["id"] if profiles else ""
    return ok({"profiles": profiles})


@app.post("/api/connect")
async def connect(request: Request):
    body = await request.json()
    profile = (body.get("profile") or "").strip()
    access_key = (body.get("access_key") or "").strip()
    secret_key = (body.get("secret_key") or "").strip()
    endpoint = normalize_endpoint(body.get("endpoint") or load_saved_endpoint())

    if profile not in profile_ids():
        return err("Select a valid profile")
    if not access_key or not secret_key:
        return err("Access key and secret key are required")

    # Always rebuild client when connecting so a corrected secret isn't stuck in cache
    client = make_s3_client(access_key, secret_key, endpoint, force_new=True)
    try:
        buckets = serialize_buckets(client)
    except (ClientError, BotoCoreError) as exc:
        return err(f"Connection failed: {format_boto_error(exc)}")

    # Privacy: never write keys to server ~/.aws — secrets stay in the user's browser only.
    try:
        save_endpoint(endpoint)
    except Exception as exc:
        print(f"warn: could not save endpoint: {exc}")

    request.session["profile"] = profile
    request.session["access_key"] = access_key
    request.session["secret_key"] = secret_key
    request.session["endpoint"] = endpoint
    return ok({"profile": profile, "endpoint": endpoint, "buckets": buckets})


@app.post("/api/disconnect")
def disconnect(request: Request):
    request.session.clear()
    return ok()


@app.get("/api/buckets")
def list_buckets(request: Request):
    client, error = require_client(request)
    if error:
        return error
    try:
        return ok({"buckets": serialize_buckets(client)})
    except (ClientError, BotoCoreError) as exc:
        return err(format_boto_error(exc), 502)


@app.get("/api/objects")
def list_objects(
    request: Request,
    bucket: str,
    prefix: str = "",
    continuation_token: str = "",
):
    client, error = require_client(request)
    if error:
        return error
    bucket = bucket.strip()
    if not bucket:
        return err("Bucket name is required")
    try:
        kwargs = {
            "Bucket": bucket,
            "Prefix": prefix,
            "Delimiter": "/",
            "MaxKeys": PAGE_SIZE,
        }
        if continuation_token:
            kwargs["ContinuationToken"] = continuation_token

        page = client.list_objects_v2(**kwargs)
        objects = serialize_objects(page, prefix, bucket, session_endpoint(request))
        return ok(
            {
                "bucket": bucket,
                "prefix": prefix,
                "objects": objects,
                "is_truncated": bool(page.get("IsTruncated")),
                "next_token": page.get("NextContinuationToken") or "",
            }
        )
    except (ClientError, BotoCoreError) as exc:
        return err(format_boto_error(exc), 502)


@app.post("/api/upload")
async def upload(
    request: Request,
    bucket: str = Form(...),
    key: str = Form(""),
    prefix: str = Form(""),
    file: UploadFile = File(...),
):
    client, error = require_client(request)
    if error:
        return error
    bucket = bucket.strip()
    if not bucket:
        return err("Bucket name is required")

    prefix = prefix.strip().lstrip("/")
    if prefix and not prefix.endswith("/"):
        prefix = f"{prefix}/"

    # Prefer explicit key from UI; otherwise use basename of uploaded file under prefix
    explicit = key.strip().lstrip("/")
    filename = (file.filename or "upload.bin").replace("\\", "/").split("/")[-1].strip() or "upload.bin"

    if explicit:
        # If UI already sent a full path, keep it; if only a name, put under prefix
        object_key = explicit if "/" in explicit else f"{prefix}{explicit}"
    else:
        object_key = f"{prefix}{filename}"

    try:
        data = await file.read()
        if not data:
            return err("Upload body was empty (0 bytes)")
        extra = {}
        if file.content_type and file.content_type != "application/octet-stream":
            extra["ContentType"] = file.content_type
        uploader = (request.session.get("profile") or "").strip()
        if uploader:
            extra["Metadata"] = {"uploader": uploader}
        client.put_object(Bucket=bucket, Key=object_key, Body=data, **extra)
        head = client.head_object(Bucket=bucket, Key=object_key)
        size = int(head.get("ContentLength") or len(data))
        if size <= 0:
            return err(f"Upload verification failed for key '{object_key}' (0 bytes)")
        return ok(
            {
                "bucket": bucket,
                "key": object_key,
                "size": size,
                "etag": (head.get("ETag") or "").strip('"'),
                "public_url": public_url(bucket, object_key, session_endpoint(request)),
                "prefix": prefix,
            }
        )
    except (ClientError, BotoCoreError) as exc:
        return err(format_boto_error(exc), 502)


@app.get("/api/download")
def download(request: Request, bucket: str, key: str):
    client, error = require_client(request)
    if error:
        return error
    try:
        obj = client.get_object(Bucket=bucket, Key=key)
        filename = key.rsplit("/", 1)[-1]
        return StreamingResponse(
            obj["Body"],
            media_type=obj.get("ContentType") or "application/octet-stream",
            headers={"Content-Disposition": f'attachment; filename="{filename}"'},
        )
    except (ClientError, BotoCoreError) as exc:
        return err(format_boto_error(exc), 502)


@app.get("/api/preview-meta")
def preview_meta(request: Request, bucket: str, key: str):
    client, error = require_client(request)
    if error:
        return error
    bucket = bucket.strip()
    key = key.strip()
    if not bucket or not key:
        return err("Bucket and key are required")
    try:
        head = client.head_object(Bucket=bucket, Key=key)
        size = int(head.get("ContentLength") or 0)
        content_type = guess_media_type(key, head.get("ContentType"))
        kind = classify_file(key)
        previewable = kind in {"image", "pdf", "video", "audio", "text"}
        if kind == "text" and size > TEXT_PREVIEW_MAX:
            previewable = False
        meta = head.get("Metadata") or {}
        return ok(
            {
                "bucket": bucket,
                "key": key,
                "size": size,
                "content_type": content_type,
                "kind": kind,
                "previewable": previewable,
                "uploader": meta.get("uploader") or "",
                "max_text_bytes": TEXT_PREVIEW_MAX,
            }
        )
    except (ClientError, BotoCoreError) as exc:
        return err(format_boto_error(exc), 502)


@app.get("/api/preview")
def preview(request: Request, bucket: str, key: str):
    """Stream object inline for in-browser preview (no forced download)."""
    client, error = require_client(request)
    if error:
        return error
    bucket = bucket.strip()
    key = key.strip()
    if not bucket or not key:
        return err("Bucket and key are required")
    try:
        head = client.head_object(Bucket=bucket, Key=key)
        size = int(head.get("ContentLength") or 0)
        kind = classify_file(key)
        if kind not in {"image", "pdf", "video", "audio", "text"}:
            return err("This file type cannot be previewed. Use Download.", 415)
        if kind == "text" and size > TEXT_PREVIEW_MAX:
            return err(
                f"Text preview limited to {TEXT_PREVIEW_MAX // 1024} KB. Use Download for larger files.",
                413,
            )
        obj = client.get_object(Bucket=bucket, Key=key)
        media = guess_media_type(key, obj.get("ContentType") or head.get("ContentType"))
        filename = key.rsplit("/", 1)[-1]
        return StreamingResponse(
            obj["Body"],
            media_type=media,
            headers={
                "Content-Disposition": f'inline; filename="{filename}"',
                "Cache-Control": "private, max-age=60",
            },
        )
    except (ClientError, BotoCoreError) as exc:
        return err(format_boto_error(exc), 502)


@app.get("/api/search")
def search_objects(
    request: Request,
    bucket: str,
    scope: str = "folder",
    prefix: str = "",
    q: str = "",
    file_type: str = "all",
    min_size: str = "",
    max_size: str = "",
    modified_after: str = "",
    modified_before: str = "",
    uploader: str = "",
    continuation_token: str = "",
):
    """Search/filter objects. scope=folder uses current prefix recursively; scope=bucket scans whole bucket."""
    client, error = require_client(request)
    if error:
        return error
    bucket = bucket.strip()
    if not bucket:
        return err("Bucket name is required")
    scope = (scope or "folder").strip().lower()
    if scope not in {"folder", "bucket"}:
        return err("scope must be 'folder' or 'bucket'")

    search_prefix = "" if scope == "bucket" else prefix.strip().lstrip("/")
    if search_prefix and not search_prefix.endswith("/"):
        search_prefix = f"{search_prefix}/"

    min_sz = int(min_size) if str(min_size).strip().isdigit() else None
    max_sz = int(max_size) if str(max_size).strip().isdigit() else None
    after_dt = parse_iso_dt(modified_after)
    before_dt = parse_iso_dt(modified_before)
    q = (q or "").strip()
    uploader_q = (uploader or "").strip()
    file_type = (file_type or "all").strip().lower()

    matches: list[dict[str, Any]] = []
    scanned = 0
    token = continuation_token or None
    next_token = ""
    truncated_scan = False
    endpoint = session_endpoint(request)

    try:
        while len(matches) < SEARCH_PAGE_SIZE and scanned < SEARCH_SCAN_CAP:
            kwargs: dict[str, Any] = {
                "Bucket": bucket,
                "Prefix": search_prefix,
                "MaxKeys": min(1000, SEARCH_SCAN_CAP - scanned),
                "FetchOwner": True,
            }
            if token:
                kwargs["ContinuationToken"] = token
            try:
                page = client.list_objects_v2(**kwargs)
            except (ClientError, BotoCoreError):
                # Some S3-compatible stores reject FetchOwner
                kwargs.pop("FetchOwner", None)
                page = client.list_objects_v2(**kwargs)

            contents = page.get("Contents") or []
            scanned += len(contents)
            for obj in contents:
                key = obj["Key"]
                size = obj.get("Size")
                modified = obj.get("LastModified")
                owner = obj.get("Owner") or {}
                uploader_val = owner.get("DisplayName") or owner.get("ID") or ""
                # Prefer custom metadata when available (requires head; skip for speed unless uploader filter set)
                if uploader_q and not uploader_val:
                    try:
                        head = client.head_object(Bucket=bucket, Key=key)
                        uploader_val = (head.get("Metadata") or {}).get("uploader") or uploader_val
                    except (ClientError, BotoCoreError):
                        pass

                if not object_matches_filters(
                    key=key,
                    size=size,
                    modified=modified,
                    uploader=uploader_val,
                    q=q,
                    file_type=file_type,
                    min_size=min_sz,
                    max_size=max_sz,
                    modified_after=after_dt,
                    modified_before=before_dt,
                    uploader_q=uploader_q,
                ):
                    continue

                matches.append(
                    {
                        "key": key,
                        "type": "file",
                        "size": size,
                        "modified": modified.isoformat() if modified else None,
                        "public_url": public_url(bucket, key, endpoint),
                        "kind": classify_file(key),
                        "uploader": uploader_val or "—",
                    }
                )
                if len(matches) >= SEARCH_PAGE_SIZE:
                    break

            if len(matches) >= SEARCH_PAGE_SIZE:
                if page.get("IsTruncated"):
                    next_token = page.get("NextContinuationToken") or ""
                break

            if page.get("IsTruncated"):
                token = page.get("NextContinuationToken")
                if not token:
                    break
                if scanned >= SEARCH_SCAN_CAP:
                    truncated_scan = True
                    next_token = token
                    break
            else:
                break
        else:
            if scanned >= SEARCH_SCAN_CAP and token:
                truncated_scan = True
                next_token = token or next_token

        scope_label = (
            f"entire bucket s3://{bucket}/"
            if scope == "bucket"
            else f"current folder s3://{bucket}/{search_prefix}"
        )
        return ok(
            {
                "bucket": bucket,
                "scope": scope,
                "scope_label": scope_label,
                "prefix": search_prefix,
                "objects": matches,
                "scanned": scanned,
                "is_truncated": bool(next_token),
                "next_token": next_token,
                "scan_capped": truncated_scan,
            }
        )
    except (ClientError, BotoCoreError) as exc:
        return err(format_boto_error(exc), 502)


@app.post("/api/make-public")
async def make_public(request: Request):
    client, error = require_client(request)
    if error:
        return error
    body = await request.json()
    bucket = (body.get("bucket") or "").strip()
    key = (body.get("key") or "").strip()
    if not bucket:
        return err("Bucket name is required")
    if not key:
        return err("File name is required")
    try:
        client.put_object_acl(Bucket=bucket, Key=key, ACL="public-read")
        url = public_url(bucket, key, session_endpoint(request))
        return ok({"bucket": bucket, "key": key, "public_url": url})
    except (ClientError, BotoCoreError) as exc:
        return err(format_boto_error(exc), 502)


@app.get("/api/public-link")
def get_public_link(request: Request, bucket: str, key: str):
    bucket = bucket.strip()
    key = key.strip()
    if not bucket:
        return err("Bucket name is required")
    if not key:
        return err("File name is required")
    return ok(
        {
            "bucket": bucket,
            "key": key,
            "public_url": public_url(bucket, key, session_endpoint(request)),
        }
    )


@app.post("/api/presign")
async def presign(request: Request):
    client, error = require_client(request)
    if error:
        return error
    body = await request.json()
    bucket = (body.get("bucket") or "").strip()
    key = (body.get("key") or "").strip()
    expires = int(body.get("expires") or 3600)
    if not bucket:
        return err("Bucket name is required")
    if not key:
        return err("File name is required")
    try:
        url = client.generate_presigned_url(
            "get_object",
            Params={"Bucket": bucket, "Key": key},
            ExpiresIn=expires,
        )
        return ok({"bucket": bucket, "key": key, "presigned_url": url, "expires": expires})
    except (ClientError, BotoCoreError) as exc:
        return err(format_boto_error(exc), 502)


@app.post("/api/mkdir")
async def mkdir(request: Request):
    client, error = require_client(request)
    if error:
        return error
    body = await request.json()
    bucket = (body.get("bucket") or "").strip()
    name = (body.get("name") or "").strip().strip("/")
    prefix = (body.get("prefix") or "").strip()
    if not bucket:
        return err("Bucket name is required")
    if not name:
        return err("Folder name is required")
    if "/" in name or name in (".", ".."):
        return err("Folder name cannot contain '/' or be '.' / '..'")
    if prefix and not prefix.endswith("/"):
        prefix = f"{prefix}/"
    folder_key = f"{prefix}{name}/"
    try:
        client.put_object(Bucket=bucket, Key=folder_key, Body=b"")
        return ok({"bucket": bucket, "key": folder_key})
    except (ClientError, BotoCoreError) as exc:
        return err(format_boto_error(exc), 502)


@app.post("/api/delete")
async def delete_object(request: Request):
    client, error = require_client(request)
    if error:
        return error
    body = await request.json()
    bucket = (body.get("bucket") or "").strip()
    key = (body.get("key") or "").strip()
    if not bucket:
        return err("Bucket name is required")
    if not key:
        return err("File name is required")
    try:
        client.delete_object(Bucket=bucket, Key=key)
        return ok({"bucket": bucket, "key": key})
    except (ClientError, BotoCoreError) as exc:
        return err(format_boto_error(exc), 502)


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("main:app", host="127.0.0.1", port=8787, reload=True)
