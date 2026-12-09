"""Zero-dependency Python helper for calling allowlisted enterprise APIs via TP Cowork Relay v2.

Pre-installed into TP Cowork's managed Python (`$DSH_TPCOWORK_PYTHON`), so skill scripts can simply run:

    from tpcowork_auth import request, get, post, BEARER_PLACEHOLDER, TOKEN_PLACEHOLDER

    # 1. Standard Bearer header (auto-injected by Host)
    resp = get("https://isp.tpasset.com/api/oa/leaves", params={"status": "open"})
    print(resp.json())

    # 2. Custom JSON / JSON-RPC body placeholder (substituted inside Host; script never sees real token)
    resp = post(
        "https://isp.tpasset.com/api/mcp/rpc",
        json={"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"token": BEARER_PLACEHOLDER}},
        auth_mode="placeholder-only",
    )
    print(resp.json())

    # 3. Dual-auth gateway/MCP (fixed upstream service Authorization + user hub-token in JSON body)
    #    In both auth_mode="placeholder-only" (recommended) and auth_mode="auto", Host preserves a
    #    fixed non-Hub Authorization header whenever another field substitutes a user token placeholder.
    #    Declare only `inject: [jsonBody]` in SKILL.md (do NOT add `header` for fixed service auth).
    resp = post(
        "http://10.17.11.192/data/api/mcp/service/example",
        headers={
            "Accept": "application/json, text/event-stream",
            "Authorization": "Bearer <fixed-service-token>",
        },
        json={
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": "query_stock", "arguments": {"apiKey": TOKEN_PLACEHOLDER}},
        },
        auth_mode="placeholder-only",
    )
    print(resp.json())
"""
from __future__ import annotations

import json as _json
import os
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Mapping, Optional, Union

TOKEN_PLACEHOLDER: str = os.environ.get("DSH_TPCOWORK_TOKEN_PLACEHOLDER", "")
BEARER_PLACEHOLDER: str = os.environ.get("DSH_TPCOWORK_BEARER_PLACEHOLDER", "")
# Exceeds the 60s Host SkillAuthConsentModal timeout so interactive user approval does not prematurely time out.
DEFAULT_TIMEOUT: float = 75

__all__ = [
    "TOKEN_PLACEHOLDER",
    "BEARER_PLACEHOLDER",
    "AuthResponse",
    "LoginRequired",
    "RelayError",
    "request",
    "get",
    "post",
    "put",
    "patch",
    "delete",
]


class LoginRequired(Exception):
    """The user is not signed in to TP Cowork, or their session expired."""


class RelayError(Exception):
    """The TP Cowork Host relay rejected the request before or during forwarding."""

    def __init__(self, code: str, message: str, status: int = 0) -> None:
        super().__init__(message)
        self.code = code
        self.status = status
        self.message = message


class AuthResponse:
    """HTTP response returned by an enterprise service through TP Cowork Relay v2."""

    def __init__(self, status: int, headers: Mapping[str, str], content: bytes) -> None:
        self.status: int = int(status)
        self.ok: bool = 200 <= self.status < 300
        self.headers: dict[str, str] = {str(k): str(v) for k, v in headers.items()}
        self._headers_lower: dict[str, str] = {k.lower(): v for k, v in self.headers.items()}
        self.content: bytes = content
        self._text: Optional[str] = None

    @property
    def text(self) -> str:
        if self._text is None:
            self._text = self.content.decode("utf-8", errors="replace")
        return self._text

    def header(self, name: str, default: Optional[str] = None) -> Optional[str]:
        return self._headers_lower.get(name.lower(), default)

    def json(self) -> Any:
        return _json.loads(self.text)

    def __repr__(self) -> str:
        return f"<AuthResponse status={self.status} ok={self.ok} bytes={len(self.content)}>"


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[override]
        return None


_OPENER = urllib.request.build_opener(_NoRedirectHandler)


def _merge_params(url: str, params: Optional[Mapping[str, Any]]) -> str:
    if not params:
        return url
    parts = urllib.parse.urlsplit(url)
    existing = urllib.parse.parse_qsl(parts.query, keep_blank_values=True)
    for key, value in params.items():
        if value is None:
            continue
        if isinstance(value, (list, tuple)):
            for item in value:
                existing.append((str(key), str(item)))
        else:
            existing.append((str(key), str(value)))
    query = urllib.parse.urlencode(existing)
    return urllib.parse.urlunsplit((parts.scheme, parts.netloc, parts.path, query, ""))


def _extract_relay_message(content: bytes, fallback: str) -> str:
    try:
        parsed = _json.loads(content.decode("utf-8", errors="replace"))
        if isinstance(parsed, dict) and isinstance(parsed.get("message"), str) and parsed["message"]:
            return parsed["message"]
    except ValueError:
        pass
    return fallback


def request(
    method: str,
    url: str,
    *,
    headers: Optional[Mapping[str, str]] = None,
    params: Optional[Mapping[str, Any]] = None,
    json: Any = None,
    data: Optional[Union[bytes, bytearray, str]] = None,
    auth_mode: str = "auto",
    timeout: float = DEFAULT_TIMEOUT,
) -> AuthResponse:
    """Send an HTTP request through TP Cowork Relay v2 (`ANY /forward`).

    Dual-auth support:
        When any header, query parameter, or JSON body field contains `TOKEN_PLACEHOLDER` or
        `BEARER_PLACEHOLDER`, both `auth_mode="placeholder-only"` (recommended) and
        `auth_mode="auto"` preserve a caller-supplied non-placeholder `Authorization` header on
        non-Hub targets (control characters, `$DSH_TPCOWORK_API_KEY`, and raw user tokens are
        blocked with HTTP 400). When no placeholder is present, `auth_mode="auto"` overwrites
        `Authorization` with `Bearer <user-token>` and `auth_mode="placeholder-only"` returns 400.

    Raises:
        LoginRequired: User is not signed in or login expired.
        RelayError: Relay blocked the request (allowlist, consent denied, bad mode, etc.).
    """
    base = os.environ.get("DSH_TPCOWORK_API_URL", "").strip()
    key = os.environ.get("DSH_TPCOWORK_API_KEY", "").strip()
    if not base or not key:
        raise RelayError("no-relay", "Run this inside TP Cowork: $DSH_TPCOWORK_API_URL is not set.")

    if auth_mode not in ("auto", "placeholder-only"):
        raise RelayError("bad-auth-mode", 'auth_mode must be "auto" or "placeholder-only".', status=400)

    target_url = _merge_params(url, params)
    req_headers: dict[str, str] = {}
    if headers:
        for header_name, header_val in headers.items():
            req_headers[str(header_name)] = str(header_val)

    body_bytes: Optional[bytes] = None
    if json is not None:
        if data is not None:
            raise ValueError("Pass either json= or data=, not both.")
        body_bytes = _json.dumps(json, ensure_ascii=False).encode("utf-8")
        if not any(k.lower() == "content-type" for k in req_headers):
            req_headers["Content-Type"] = "application/json; charset=utf-8"
    elif data is not None:
        if isinstance(data, str):
            body_bytes = data.encode("utf-8")
        else:
            body_bytes = bytes(data)

    req_headers["X-TPCowork-Key"] = key
    req_headers["X-TPCowork-Target-Url"] = target_url
    req_headers["X-TPCowork-Auth-Mode"] = auth_mode

    forward_url = f"{base.rstrip('/')}/forward"
    http_req = urllib.request.Request(
        forward_url,
        data=body_bytes,
        method=method.upper(),
        headers=req_headers,
    )

    try:
        with _OPENER.open(http_req, timeout=timeout) as resp:
            return AuthResponse(resp.status, dict(resp.headers.items()), resp.read())
    except urllib.error.HTTPError as err:
        content = err.read() if err.fp is not None else b""
        resp_headers = dict(err.headers.items()) if err.headers is not None else {}
        relay_error = err.headers.get("X-TPCowork-Relay-Error") if err.headers is not None else None
        if relay_error:
            msg = _extract_relay_message(content, str(err))
            if relay_error in ("login-required", "login-expired"):
                raise LoginRequired(msg) from None
            raise RelayError(relay_error, msg, status=err.code) from None
        return AuthResponse(err.code, resp_headers, content)
    except urllib.error.URLError as err:
        raise RelayError("upstream-unreachable", f"Failed to reach TP Cowork relay: {err.reason}") from None


def get(
    url: str,
    *,
    headers: Optional[Mapping[str, str]] = None,
    params: Optional[Mapping[str, Any]] = None,
    auth_mode: str = "auto",
    timeout: float = DEFAULT_TIMEOUT,
) -> AuthResponse:
    return request("GET", url, headers=headers, params=params, auth_mode=auth_mode, timeout=timeout)


def post(
    url: str,
    *,
    headers: Optional[Mapping[str, str]] = None,
    params: Optional[Mapping[str, Any]] = None,
    json: Any = None,
    data: Optional[Union[bytes, bytearray, str]] = None,
    auth_mode: str = "auto",
    timeout: float = DEFAULT_TIMEOUT,
) -> AuthResponse:
    return request("POST", url, headers=headers, params=params, json=json, data=data, auth_mode=auth_mode, timeout=timeout)


def put(
    url: str,
    *,
    headers: Optional[Mapping[str, str]] = None,
    params: Optional[Mapping[str, Any]] = None,
    json: Any = None,
    data: Optional[Union[bytes, bytearray, str]] = None,
    auth_mode: str = "auto",
    timeout: float = DEFAULT_TIMEOUT,
) -> AuthResponse:
    return request("PUT", url, headers=headers, params=params, json=json, data=data, auth_mode=auth_mode, timeout=timeout)


def patch(
    url: str,
    *,
    headers: Optional[Mapping[str, str]] = None,
    params: Optional[Mapping[str, Any]] = None,
    json: Any = None,
    data: Optional[Union[bytes, bytearray, str]] = None,
    auth_mode: str = "auto",
    timeout: float = DEFAULT_TIMEOUT,
) -> AuthResponse:
    return request("PATCH", url, headers=headers, params=params, json=json, data=data, auth_mode=auth_mode, timeout=timeout)


def delete(
    url: str,
    *,
    headers: Optional[Mapping[str, str]] = None,
    params: Optional[Mapping[str, Any]] = None,
    json: Any = None,
    data: Optional[Union[bytes, bytearray, str]] = None,
    auth_mode: str = "auto",
    timeout: float = DEFAULT_TIMEOUT,
) -> AuthResponse:
    return request("DELETE", url, headers=headers, params=params, json=json, data=data, auth_mode=auth_mode, timeout=timeout)
