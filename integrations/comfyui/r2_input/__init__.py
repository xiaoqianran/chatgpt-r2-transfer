"""Optional ComfyUI adapter for signed transfer-Worker image URLs."""

import hashlib
import hmac
import os
import re
import tempfile
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from aiohttp import ClientSession, ClientTimeout, web
from PIL import Image, UnidentifiedImageError

import folder_paths
from server import PromptServer

HOST = "chatgpt-file-transfer-mcp.wangran.workers.dev"
R2_HOST = "f863e42ff2096d089d4d4129197abd17.r2.cloudflarestorage.com"
PATH = re.compile(r"^/download/chatgpt/[0-9a-f-]{36}/[A-Za-z0-9._-]{1,100}$")
MAX_BYTES = 512 * 1024 * 1024
MAX_PIXELS = 36_000_000
FORMATS = {"PNG": ".png", "JPEG": ".jpg", "WEBP": ".webp"}


@PromptServer.instance.routes.post("/inputs/from_url")
async def import_r2_image(request):
    secret = os.environ.get("R2_IMPORT_TOKEN", "")
    provided = request.headers.get("X-Import-Key", "")
    if len(secret) < 24 or not hmac.compare_digest(secret, provided):
        raise web.HTTPUnauthorized(text="Import authentication required")
    try:
        payload = await request.json()
        url = payload["url"]
        if not isinstance(url, str):
            raise ValueError("url must be a string")
        parsed = urlsplit(url)
        query = parse_qs(parsed.query)
        if (parsed.scheme != "https" or parsed.port not in (None, 443)
                or parsed.username or parsed.password or parsed.fragment
                or any(len(values) != 1 for values in query.values())):
            raise ValueError("not a supported signed URL")
        worker = (parsed.hostname == HOST and PATH.fullmatch(parsed.path)
                  and set(query) == {"expires", "sig"}
                  and re.fullmatch(r"[0-9]+", query["expires"][0])
                  and re.fullmatch(r"[a-f0-9]{64}", query["sig"][0]))
        required = {"X-Amz-Algorithm", "X-Amz-Credential", "X-Amz-Date",
                    "X-Amz-Expires", "X-Amz-SignedHeaders", "X-Amz-Signature"}
        direct = (parsed.hostname == R2_HOST
                  and PATH.fullmatch("/download/" + parsed.path.removeprefix("/chatgpt-transfer/"))
                  and parsed.path.startswith("/chatgpt-transfer/")
                  and required <= set(query)
                  and query["X-Amz-Algorithm"][0] == "AWS4-HMAC-SHA256"
                  and re.fullmatch(r"[a-f0-9]{64}", query["X-Amz-Signature"][0]))
        if not (worker or direct):
            raise ValueError("not a supported signed URL")
        expected = payload.get("sha256")
        if expected is not None and (not isinstance(expected, str) or not re.fullmatch(r"[a-fA-F0-9]{64}", expected)):
            raise ValueError("invalid sha256")
        if direct and expected is None:
            raise ValueError("native R2 downloads require sha256")
    except (ValueError, KeyError, TypeError):
        raise web.HTTPBadRequest(text="Expected a signed transfer URL")

    input_dir = Path(folder_paths.get_input_directory())
    input_dir.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256()
    temp_path = None
    try:
        with tempfile.NamedTemporaryFile(dir=input_dir, suffix=".part", delete=False) as tmp:
            temp_path = Path(tmp.name)
            total = 0
            timeout = ClientTimeout(total=1800, connect=30, sock_read=120)
            async with ClientSession(timeout=timeout, trust_env=False) as session:
                async with session.get(url, allow_redirects=False) as response:
                    if response.status != 200:
                        raise web.HTTPBadRequest(text=f"Transfer download HTTP {response.status}")
                    if expected is None:
                        expected = response.headers.get("X-Content-SHA256")
                    if not expected or not re.fullmatch(r"[a-fA-F0-9]{64}", expected):
                        raise web.HTTPBadRequest(text="Missing expected SHA-256")
                    if response.content_length is not None and response.content_length > MAX_BYTES:
                        raise web.HTTPRequestEntityTooLarge(max_size=MAX_BYTES, actual_size=response.content_length)
                    async for chunk in response.content.iter_chunked(65536):
                        total += len(chunk)
                        if total > MAX_BYTES:
                            raise web.HTTPRequestEntityTooLarge(max_size=MAX_BYTES, actual_size=total)
                        tmp.write(chunk)
                        digest.update(chunk)
        if not hmac.compare_digest(digest.hexdigest(), expected.lower()):
            raise web.HTTPBadRequest(text="SHA-256 mismatch")
        try:
            with Image.open(temp_path) as img:
                if img.format not in FORMATS or img.width * img.height > MAX_PIXELS:
                    raise web.HTTPBadRequest(text="Unsupported or oversized image")
                fmt = img.format
                img.verify()
        except (UnidentifiedImageError, OSError, ValueError, Image.DecompressionBombError):
            raise web.HTTPBadRequest(text="Invalid image content")
        name = f"r2_{digest.hexdigest()}{FORMATS[fmt]}"
        destination = input_dir / name
        if not destination.is_file():
            os.replace(temp_path, destination)
            temp_path = None
        return web.json_response({"name": name, "subfolder": "", "type": "input"})
    finally:
        if temp_path is not None:
            temp_path.unlink(missing_ok=True)


NODE_CLASS_MAPPINGS = {}
