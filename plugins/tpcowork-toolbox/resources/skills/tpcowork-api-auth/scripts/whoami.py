"""Demo: ask the TP Cowork Hub who the signed-in user is, through the relay.

Default mode uses the built-in `hub` alias (`/hub/tpcoworkapi/convex/query`), compatible with all
deployments. Pass `--forward <url>` to verify the Relay v2 `/forward` path against an allowlisted
URL (for example `https://isp.tpasset.com/tpcoworkapi/convex/query`).

Run:
    "$DSH_TPCOWORK_PYTHON" scripts/whoami.py
    "$DSH_TPCOWORK_PYTHON" scripts/whoami.py --forward https://isp.tpasset.com/tpcoworkapi/convex/query
"""
import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from tpcowork_api import LoginRequired, RelayError, call, forward  # noqa: E402


def main():
    parser = argparse.ArgumentParser(description="Check the signed-in TP Cowork user through the Host relay.")
    parser.add_argument("--forward", dest="forward_url", help="Verify Relay v2 /forward against a full allowlisted URL.")
    args = parser.parse_args()
    try:
        if args.forward_url:
            status, data = forward("POST", args.forward_url, json={"path": "users:me", "args": {}})
        else:
            status, data = call("hub", "/tpcoworkapi/convex/query", method="POST", json={"path": "users:me", "args": {}})
    except LoginRequired as error:
        print(json.dumps({"signedIn": False, "message": str(error)}, ensure_ascii=False))
        return 2
    except RelayError as error:
        print(json.dumps({"error": error.code, "message": str(error)}, ensure_ascii=False))
        return 1
    if status != 200:
        print(json.dumps({"error": f"hub-{status}", "detail": data}, ensure_ascii=False))
        return 1
    # Deployments answer with the user itself, or wrap it in "value" / "data".
    user = data.get("value") or data.get("data") or data if isinstance(data, dict) else {}
    print(json.dumps({
        "signedIn": True,
        "id": user.get("_id") or user.get("id"),
        "username": user.get("username"),
        "name": user.get("name"),
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
