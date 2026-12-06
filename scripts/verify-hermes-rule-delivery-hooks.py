"""Probe the installed Hermes runtime with an isolated config and loopback-only provider."""
import argparse
import contextlib
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import socket
import sys
import tempfile
import threading

ACK_WITNESS = "HERMES_NATIVE_TOOL_WITNESS_71E0"


def verify(install):
    sys.path.insert(0, str(install))
    import hermes_bootstrap  # installed runtime's managed dependencies
    with tempfile.TemporaryDirectory(prefix="tr-hermes-hooks-") as temporary:
        root = Path(temporary)
        home = root / "hermes"
        home.mkdir()
        os.environ["HERMES_HOME"] = str(home)
        os.environ["HF_HUB_OFFLINE"] = "1"
        os.chdir(root)
        wire = []
        stage = "tool"

        class Provider(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                self.reply({"object": "list", "data": [
                    {"id": "fixture", "object": "model", "owned_by": "loopback"}
                ]})

            def reply(self, payload):
                data = json.dumps(payload).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_POST(self):
                request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                messages = request.get("messages", [])
                wire.append((stage, messages))
                message = {"role": "assistant", "content": "Earlier fixture work was summarized."}
                finish = "stop"
                if stage == "tool" and sum(phase == "tool" for phase, _ in wire) == 1:
                    message = {"role": "assistant", "content": None, "tool_calls": [{
                        "id": "fixture-terminal", "type": "function", "function": {
                            "name": "terminal", "arguments": json.dumps(
                                {"command": "printf '%s\\n' " + ACK_WITNESS})
                        }
                    }]}
                    finish = "tool_calls"
                if request.get("stream"):
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.end_headers()
                    delta = dict(message)
                    if "tool_calls" in delta:
                        delta["tool_calls"] = [
                            dict(call, index=index) for index, call in enumerate(delta["tool_calls"])
                        ]
                    for part, stop in [(delta, None), ({}, finish)]:
                        chunk = {"id": "chatcmpl-fixture", "object": "chat.completion.chunk", "created": 1,
                                 "model": "fixture", "choices": [{"index": 0, "delta": part, "finish_reason": stop}]}
                        self.wfile.write(("data: " + json.dumps(chunk) + "\n\n").encode())
                    self.wfile.write(b"data: [DONE]\n\n")
                    return
                self.reply({"id": "chatcmpl-fixture", "object": "chat.completion", "created": 1,
                            "model": "fixture", "choices": [{"index": 0, "message": message,
                            "finish_reason": finish}], "usage": {"prompt_tokens": 100,
                            "completion_tokens": 10, "total_tokens": 110}})

        with ThreadingHTTPServer(("127.0.0.1", 0), Provider) as server:
            worker = threading.Thread(target=server.serve_forever, daemon=True)
            worker.start()
            try:
                endpoint = f"http://127.0.0.1:{server.server_port}/v1"
                (home / "config.yaml").write_text(json.dumps({
                    "model": {"default": "fixture", "provider": "custom", "base_url": endpoint,
                              "context_length": 128000},
                    "auxiliary": {"compression": {"provider": "custom", "model": "fixture",
                                                  "base_url": endpoint, "api_key": "local-fixture"}},
                    "compression": {"enabled": True, "threshold": 0.95, "protect_first_n": 0, "protect_last_n": 2},
                    "plugins": {"enabled": ["total-recall-hook-probe"], "isolation": "in_process"},
                    "check_for_updates": False,
                }))
                plugin = home / "plugins" / "total-recall-hook-probe"
                plugin.mkdir(parents=True)
                (plugin / "plugin.yaml").write_text("name: total-recall-hook-probe\nversion: '1.0'\n")
                (plugin / "__init__.py").write_text(
                    "import json\nfrom pathlib import Path\n"
                    f"evidence = Path({str(root / 'hooks.jsonl')!r})\n"
                    f"witness = {ACK_WITNESS!r}\n"
                    "def record(event, **fields):\n"
                    "    with evidence.open('a') as stream:\n"
                    "        stream.write(json.dumps(dict(event=event, **fields)) + '\\n')\n"
                    "def register(ctx):\n"
                    "    def request(session_id='', request_messages=None, **kw):\n"
                    "        ids = [m.get('tool_call_id') for m in (request_messages or [])\n"
                    "               if m.get('role') == 'tool' and witness in str(m.get('content'))]\n"
                    "        record('request', session=session_id, matched_tool_ids=ids)\n"
                    "    def compact(session_id='', old_session_id='', kind='', **kw):\n"
                    "        record('compact', session=session_id, previous=old_session_id, kind=kind)\n"
                    "    ctx.register_hook('pre_api_request', request)\n"
                    "    ctx.register_hook('post_compaction', compact)\n"
                )
                connect = socket.socket.connect

                def loopback_only(sock, address):
                    if isinstance(address, tuple) and address[0] not in {"127.0.0.1", "::1"}:
                        raise OSError("External connections are disabled in the Hermes fixture")
                    return connect(sock, address)

                socket.socket.connect = loopback_only
                try:
                    from agent.conversation_compression_manual import compress_now, parse_compress_args
                    from agent.conversation_compression import finalize_context_engine_compression_notification
                    from hermes_cli.plugins import discover_plugins
                    from run_agent import AIAgent

                    discover_plugins()
                    agent = AIAgent(base_url=endpoint, api_key="local-fixture", provider="custom",
                                    api_mode="chat_completions", model="fixture", platform="cli",
                                    enabled_toolsets=["terminal"], quiet_mode=True, max_iterations=4,
                                    max_tokens=512, cwd=str(root), skip_context_files=True, skip_memory=True,
                                    skip_background_review=True)
                    first = agent.run_conversation("Exercise the native terminal in the loopback fixture.")
                    history = first["messages"]
                    stage = "filler"
                    for index in range(6):
                        turn = agent.run_conversation(
                            f"Filler turn {index}. " + "Earlier material was reviewed. " * 120, conversation_history=history)
                        history = turn["messages"]
                    stage = "compact"
                    result = compress_now(agent, history, parse_compress_args(""))
                    finalize_context_engine_compression_notification(agent, committed=result.committed)
                    assert result.committed, result.summary
                    stage = "after"
                    agent.run_conversation("Finish the loopback fixture.", conversation_history=result.after_messages)
                finally:
                    socket.socket.connect = connect

                rows = [json.loads(line) for line in (root / "hooks.jsonl").read_text().splitlines()]
                assert any(row["event"] == "request" and row["matched_tool_ids"] == ["fixture-terminal"] for row in rows)
                assert any(row["event"] == "compact" for row in rows)
                assert rows[-1]["event"] == "request" and not rows[-1]["matched_tool_ids"]
                assert any(phase == "tool" and ACK_WITNESS in json.dumps(messages) for phase, messages in wire)
                assert all(ACK_WITNESS not in json.dumps(messages) for phase, messages in wire if phase == "after")
                print(json.dumps({
                    "platform": "installed Hermes CLI agent",
                    "provider": "loopback",
                    "modelRequestHasExactToolCallId": True,
                    "postCompaction": [row for row in rows if row["event"] == "compact"],
                    "modelRequestLostOldWitnessAfterCompaction": True,
                    "requests": len(wire),
                }))
            finally:
                with contextlib.suppress(Exception):
                    server.shutdown()
                worker.join()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("install", type=Path)
    verify(parser.parse_args().install)

