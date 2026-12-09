"""Call internal APIs as the user who is signed in to TP Cowork.

Supports both:
1. Relay v2 universal allowlisted forwarding (`forward()` with `$DSH_TPCOWORK_BEARER_PLACEHOLDER` /
   `$DSH_TPCOWORK_TOKEN_PLACEHOLDER`, also available built-in via `from tpcowork_auth import ...`).
2. Legacy alias routing (`call("hub", "/tpcoworkapi/convex/query", ...)` and static `tpcoworkhub.apis`).

Your script never sees the user's real login token. Only the Python standard library is used.
"""
import json as _json
import os
import urllib.error
import urllib.parse
import urllib.request

TOKEN_PLACEHOLDER = os.environ.get("DSH_TPCOWORK_TOKEN_PLACEHOLDER", "")
BEARER_PLACEHOLDER = os.environ.get("DSH_TPCOWORK_BEARER_PLACEHOLDER", "")


class LoginRequired(Exception):
    """The user is not signed in to TP Cowork, or their login expired. Ask them to click 连接使用."""


class RelayError(Exception):
    """The relay refused the request: unknown API, allowlist denial, consent denied, wrong key, or unreachable API."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


_OPENER = urllib.request.build_opener(_NoRedirectHandler)


def call(api, path, method="GET", params=None, json=None, headers=None, timeout=75):
    """Call `path` on the API registered as `api` (for example "hub" or "crm"), as the signed-in user.

    Returns (status, data): data is parsed JSON when the API answers with JSON, otherwise text.
    The API's own error statuses (403, 404, 500...) are returned, not raised.
    Raises LoginRequired when the user must sign in, RelayError when the relay itself refused.
    """
    base = os.environ.get("DSH_TPCOWORK_API_URL")
    key = os.environ.get("DSH_TPCOWORK_API_KEY")
    if not base or not key:
        raise RelayError("no-relay", "Run this inside TP Cowork: $DSH_TPCOWORK_API_URL is not set.")
    url = f"{base}/{urllib.parse.quote(api)}/{path.lstrip('/')}"
    if params:
        url += ("&" if "?" in url else "?") + urllib.parse.urlencode(params)
    body = None
    request_headers = {"X-TPCowork-Key": key, "Accept": "application/json", **(headers or {})}
    if json is not None:
        body = _json.dumps(json).encode("utf-8")
        request_headers["Content-Type"] = "application/json"
    request = urllib.request.Request(url, data=body, method=method, headers=request_headers)
    return _send(request, timeout)


def forward(method, target_url, params=None, json=None, data=None, headers=None, auth_mode="auto", timeout=75):
    """Forward an HTTP request to an enterprise-allowlisted `target_url` via Relay v2 (`/forward`).

    Placeholders (`BEARER_PLACEHOLDER` / `TOKEN_PLACEHOLDER`) may appear in `headers`, `params`,
    or JSON `json` fields. When another field substitutes a placeholder on a non-Hub target, both
    `auth_mode="placeholder-only"` (recommended) and `auth_mode="auto"` preserve a fixed upstream
    `Authorization` header; when no placeholder is present, `auth_mode="auto"` injects
    `Authorization: Bearer <user-token>` and `auth_mode="placeholder-only"` fails with 400.
    Returns `(status, parsed_data)`.
    """
    base = os.environ.get("DSH_TPCOWORK_API_URL")
    key = os.environ.get("DSH_TPCOWORK_API_KEY")
    if not base or not key:
        raise RelayError("no-relay", "Run this inside TP Cowork: $DSH_TPCOWORK_API_URL is not set.")
    if params:
        parts = urllib.parse.urlsplit(target_url)
        query_items = urllib.parse.parse_qsl(parts.query, keep_blank_values=True)
        for k, v in params.items():
            if v is not None:
                query_items.append((str(k), str(v)))
        target_url = urllib.parse.urlunsplit((parts.scheme, parts.netloc, parts.path, urllib.parse.urlencode(query_items), ""))
    body = None
    request_headers = {
        "Accept": "application/json",
        **(headers or {}),
        "X-TPCowork-Key": key,
        "X-TPCowork-Target-Url": target_url,
        "X-TPCowork-Auth-Mode": auth_mode,
    }
    if json is not None:
        body = _json.dumps(json, ensure_ascii=False).encode("utf-8")
        if not any(k.lower() == "content-type" for k in request_headers):
            request_headers["Content-Type"] = "application/json; charset=utf-8"
    elif data is not None:
        body = data.encode("utf-8") if isinstance(data, str) else bytes(data)
    request = urllib.request.Request(f"{base.rstrip('/')}/forward", data=body, method=method.upper(), headers=request_headers)
    return _send(request, timeout)


def _send(request, timeout):
    try:
        with _OPENER.open(request, timeout=timeout) as response:
            return response.status, _decode(response)
    except urllib.error.HTTPError as response:
        relay_error = response.headers.get("X-TPCowork-Relay-Error")
        data = _decode(response)
        if relay_error in ("login-required", "login-expired"):
            raise LoginRequired(data.get("message") if isinstance(data, dict) else str(data)) from None
        if relay_error:
            raise RelayError(relay_error, data.get("message") if isinstance(data, dict) else str(data)) from None
        return response.status, data


def _decode(response):
    raw = response.read().decode("utf-8", errors="replace")
    if "json" in (response.headers.get("Content-Type") or ""):
        try:
            return _json.loads(raw)
        except ValueError:
            pass
    return raw
