#!/usr/bin/env python3
"""Minimal ACP agent used by the integration tests.

It exercises session/new modes, session/set_mode, streaming updates and the
client's bounded auto-continue: the first turn ends with a question, and the
second turn reports completion.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

log_path = Path(sys.argv[1]) if len(sys.argv) > 1 else None
prompt_count = 0
session_id = "mock-session"


def log(entry: dict) -> None:
    if log_path is None:
        return
    with log_path.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(entry, ensure_ascii=False) + "\n")


def send(message: dict) -> None:
    sys.stdout.write(json.dumps(message, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def reply(request_id, result: dict) -> None:
    send({"jsonrpc": "2.0", "id": request_id, "result": result})


def notify(text: str) -> None:
    send(
        {
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": session_id,
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": {"type": "text", "text": text},
                },
            },
        }
    )


def main() -> int:
    global prompt_count, session_id
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            message = json.loads(line)
        except json.JSONDecodeError:
            continue
        method = message.get("method", "")
        request_id = message.get("id")
        params = message.get("params") or {}
        log({"method": method, "params": params})

        if method == "initialize":
            reply(
                request_id,
                {
                    "protocolVersion": 1,
                    "agentInfo": {"name": "mock-acp", "version": "0.0.1"},
                    "agentCapabilities": {
                        "loadSession": True,
                        "promptCapabilities": {
                            "image": True,
                            "audio": True,
                            "embeddedContext": True,
                        },
                    },
                    "authMethods": [],
                },
            )
        elif method == "session/new":
            reply(
                request_id,
                {
                    "sessionId": session_id,
                    "modes": {
                        "currentModeId": "ask",
                        "availableModes": [
                            {"id": "ask", "name": "Ask"},
                            {"id": "build", "name": "Build"},
                        ],
                    },
                },
            )
        elif method == "session/set_mode":
            reply(request_id, {})
        elif method == "session/load":
            session_id = params.get("sessionId") or session_id
            reply(request_id, {"sessionId": session_id})
        elif method == "session/prompt":
            prompt_count += 1
            if prompt_count == 1:
                notify("I finished the first part. Should I continue?\n")
                reply(request_id, {"stopReason": "end_turn"})
            else:
                notify("Completed the remaining work.\n")
                reply(request_id, {"stopReason": "end_turn"})
        elif method == "session/cancel":
            reply(request_id, {})
        else:
            # Unknown methods must still get a response so the client never
            # hangs waiting for a request it does not implement.
            reply(request_id, {})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
