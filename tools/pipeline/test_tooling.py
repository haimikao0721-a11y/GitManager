#!/usr/bin/env python3
"""Fast tooling tests that do not require a built C++ core or a browser.

Run directly: python tools/pipeline/test_tooling.py
The full integration suite remains in test_core.py.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
MOCK = HERE / "mock_acp.py"

passed = 0


def check(condition: bool, label: str) -> None:
    global passed
    if not condition:
        raise AssertionError(label)
    passed += 1
    print(f"PASS  {label}")


def run_tool(name: str, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(HERE / name), *args],
        cwd=str(ROOT),
        text=True,
        encoding="utf-8",
        capture_output=True,
        timeout=30,
    )


def test_pipeline_scripts_compile() -> None:
    scripts = sorted(HERE.glob("*.py"))
    failures: list[str] = []
    for script in scripts:
        try:
            compile(script.read_text(encoding="utf-8"), str(script), "exec")
        except SyntaxError as error:
            failures.append(f"{script.name}: {error}")
    check(bool(scripts) and not failures, f"pipeline scripts compile ({len(scripts)} files, failures={failures})")


def test_rpc_schema_contract() -> None:
    sys.path.insert(0, str(HERE))
    import rpc_schema  # type: ignore

    methods = rpc_schema.collect_methods()
    method_set = set(methods)
    required_methods = {
        "agent.index.diagnostics",
        "agent.usage.report",
        "agent.usage.export",
        "agent.task.history",
        "agent.checkpoint.capture",
        "agent.checkpoint.compare",
        "agent.checkpoint.rollback",
        "agent.task.permission",
        "agent.hosts.list",
        "app.state.get",
        "app.state.set",
    }
    check(
        len(methods) >= 160 and required_methods <= method_set,
        f"rpc_schema extracts generated RPC method contract ({len(methods)} methods)",
    )
    required = rpc_schema.collect_required()
    check(
        "repoPath" in required.get("agent.checkpoint.capture", [])
        and "checkpointId" in required.get("agent.checkpoint.validate", [])
        and "patch" in required.get("app.state.set", []),
        "rpc_schema collects required parameters for new RPC methods",
    )
    # Verify checked-in generated outputs are exactly in sync with the source.
    generated_ok = (
        rpc_schema.CPP_OUT.read_text(encoding="utf-8") == rpc_schema.render_cpp(methods)
        and rpc_schema.PARAMS_OUT.read_text(encoding="utf-8") == rpc_schema.render_params(methods)
        and rpc_schema.TS_OUT.read_text(encoding="utf-8") == rpc_schema.render_ts(methods)
        and rpc_schema.DOC_OUT.read_text(encoding="utf-8") == rpc_schema.render_docs(methods)
    )
    check(generated_ok, "generated C++/TS/RPC reference files are in sync with dispatch source")
    check_cli = run_tool("rpc_schema.py", "--check")
    check(
        check_cli.returncode == 0 and f"RPC methods: {len(methods)}" in check_cli.stdout,
        "rpc_schema.py --check passes as enforced by build.py/CI",
    )


class MockAgent:
    def __init__(self, log_path: Path, mode: str = "") -> None:
        args = [sys.executable, str(MOCK), str(log_path)]
        if mode:
            args.append(mode)
        self.process = subprocess.Popen(
            args,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            bufsize=1,
        )
        self.next_id = 0

    def send(self, payload: dict) -> None:
        assert self.process.stdin is not None
        self.process.stdin.write(json.dumps(payload) + "\n")
        self.process.stdin.flush()

    def request(self, method: str, params: dict | None = None) -> dict:
        self.next_id += 1
        request_id = self.next_id
        self.send({"jsonrpc": "2.0", "id": request_id, "method": method, "params": params or {}})
        return {"id": request_id}

    def read(self) -> dict:
        assert self.process.stdout is not None
        line = self.process.stdout.readline()
        if not line:
            raise RuntimeError(
                "mock ACP closed unexpectedly: "
                + (self.process.stderr.read() if self.process.stderr else "")
            )
        return json.loads(line)

    def close(self) -> None:
        try:
            if self.process.stdin:
                self.process.stdin.close()
        except Exception:
            pass
        try:
            self.process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.process.kill()


def test_mock_acp_permission_flow(tmp: Path) -> None:
    agent = MockAgent(tmp / "permission.log", "permission")
    try:
        init = agent.request(
            "initialize",
            {"protocolVersion": 1, "clientInfo": {"name": "tooling-test", "version": "1"}},
        )
        init_res = agent.read()
        session = agent.request("session/new", {"cwd": str(ROOT), "mcpServers": []})
        session_res = agent.read()
        prompt = agent.request("session/prompt", {"sessionId": "mock-session", "prompt": []})
        permission = agent.read()
        check(
            init_res.get("id") == init["id"]
            and session_res.get("id") == session["id"]
            and (session_res.get("result") or {}).get("sessionId") == "mock-session"
            and permission.get("method") == "session/request_permission",
            "mock ACP permission mode requests permission after session/prompt",
        )
        options = ((permission.get("params") or {}).get("options") or [])
        check(
            {option.get("optionId") for option in options} >= {"allow-once", "allow-always", "reject-once"},
            "mock ACP permission request exposes deterministic options",
        )
        agent.send(
            {
                "jsonrpc": "2.0",
                "id": permission["id"],
                "result": {"outcome": {"outcome": "selected", "optionId": "allow-once"}},
            }
        )
        notification = agent.read()
        final = agent.read()
        check(
            notification.get("method") == "session/update"
            and "PERMISSION_ALLOWED:allow-once"
            in json.dumps(notification.get("params") or {}, ensure_ascii=False)
            and final.get("id") == prompt["id"]
            and (final.get("result") or {}).get("stopReason") == "end_turn",
            "mock ACP permission mode resolves selected option, streams output and completes prompt",
        )
    finally:
        agent.close()


def test_mock_acp_steps_flow(tmp: Path) -> None:
    agent = MockAgent(tmp / "steps.log", "steps")
    try:
        agent.request("initialize", {"protocolVersion": 1})
        agent.read()
        agent.request("session/new", {"cwd": str(ROOT), "mcpServers": []})
        agent.read()
        prompt = agent.request("session/prompt", {"sessionId": "mock-session", "prompt": []})
        messages = []
        while True:
            message = agent.read()
            messages.append(message)
            if message.get("id") == prompt["id"]:
                break
        serialized = json.dumps(messages, ensure_ascii=False)
        check(
            "call-seq-1" in serialized
            and "agent_thought_chunk" in serialized
            and "Tool " in serialized
            and (messages[-1].get("result") or {}).get("stopReason") == "end_turn",
            "mock ACP steps mode emits tool updates, thought chunks and final output",
        )
    finally:
        agent.close()


def test_mock_acp_auth_fallback(tmp: Path) -> None:
    agent = MockAgent(tmp / "fallback.log", "fallback")
    try:
        agent.request("initialize", {"protocolVersion": 1})
        init_res = agent.read()
        methods = {
            item.get("id")
            for item in ((init_res.get("result") or {}).get("authMethods") or [])
        }
        cached = agent.request("authenticate", {"methodId": "cached_token"})
        cached_res = agent.read()
        agent_login = agent.request("authenticate", {"methodId": "agent-login"})
        login_res = agent.read()
        check(
            methods == {"cached_token", "agent-login"}
            and "error" in cached_res
            and cached_res.get("id") == cached["id"]
            and "result" in login_res
            and login_res.get("id") == agent_login["id"],
            "mock ACP fallback auth rejects cached token and accepts agent-login",
        )
    finally:
        agent.close()


def test_build_cli() -> None:
    help_result = run_tool("build.py", "--help")
    check(
        help_result.returncode == 0
        and "--skip-install" in help_result.stdout
        and "--skip-tests" in help_result.stdout,
        "build.py exposes documented build flags",
    )


def main() -> int:
    work = Path(tempfile.mkdtemp(prefix="gitmgr-tooling-"))
    try:
        test_pipeline_scripts_compile()
        test_rpc_schema_contract()
        test_mock_acp_permission_flow(work)
        test_mock_acp_steps_flow(work)
        test_mock_acp_auth_fallback(work)
        test_build_cli()
        print(f"\nALL TOOLING TESTS PASSED ({passed})")
        return 0
    finally:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except AssertionError as error:
        print(f"FAIL  {error}")
        raise SystemExit(1)
