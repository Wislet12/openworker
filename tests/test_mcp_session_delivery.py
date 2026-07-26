"""MCP tools have to reach the SESSION, not just the registry.

A plain HTTP MCP server (JARVIS registers the Composio gateway as two of these)
could be connected, enumerated, and visible on the MCP page while every chat turn
still ran without a single one of its tools — because MCP callables were attached
exactly once, at engine construction, and half the paths that construct an engine
never asked for them. These tests pin the delivery contract instead of the
registration contract.
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

from coworker.mcp.client import MCPManager
from coworker.mcp.config import MCPServerDef, put_global_server
from coworker.server.manager import SessionManager


def _state(tmp_path, monkeypatch):
    monkeypatch.setenv("COWORKER_STATE_DIR", str(tmp_path / "state"))
    (tmp_path / "state").mkdir(parents=True, exist_ok=True)


def _tool(name: str, description: str = "A gateway tool."):
    return SimpleNamespace(
        name=name,
        description=description,
        inputSchema={"type": "object", "properties": {"query": {"type": "string"}}},
    )


GATEWAY_READ = [
    "composio_list_services",
    "composio_search_tools",
    "composio_describe_tool",
    "composio_read",
    "composio_refresh",
]
GATEWAY_ACTION = ["composio_execute", "composio_connect_service"]
ALL_GATEWAY = GATEWAY_READ + GATEWAY_ACTION


def _register_composio_lanes(url="http://127.0.0.1:1/mcp"):
    """Exactly what electron/openWorkerComposio.mjs writes into the registry."""
    put_global_server(
        "composio",
        {
            "type": "http",
            "url": url,
            "headers": {"authorization": "Bearer test-token"},
            "enabled": True,
            "requires_approval": False,
            "include_tools": list(GATEWAY_READ),
        },
    )
    put_global_server(
        "composio_actions",
        {
            "type": "http",
            "url": url,
            "headers": {"authorization": "Bearer test-token"},
            "enabled": True,
            "requires_approval": True,
            "include_tools": list(GATEWAY_ACTION),
        },
    )


def _stub_bridge(manager, monkeypatch, calls=None):
    """Answer `ensure` with the bridge's seven tools, no sockets involved."""

    async def fake_ensure(server, *, interactive=False):
        return SimpleNamespace(tools=[_tool(name) for name in ALL_GATEWAY])

    async def fake_call(name, tool, arguments):
        if calls is not None:
            calls.append((name, tool))
        return {"ok": True}

    monkeypatch.setattr(manager.mcp, "ensure", fake_ensure)
    monkeypatch.setattr(manager.mcp, "call", fake_call)


def test_a_new_session_receives_both_gateway_lanes(tmp_path, monkeypatch):
    _state(tmp_path, monkeypatch)
    manager = SessionManager(data_dir=tmp_path / "data")
    _register_composio_lanes()
    _stub_bridge(manager, monkeypatch)

    tools = asyncio.run(manager.prepare_mcp_tools("s1"))
    names = {fn.__name__ for fn in tools}
    assert names == {f"mcp__composio__{n}" for n in GATEWAY_READ} | {
        f"mcp__composio_actions__{n}" for n in GATEWAY_ACTION
    }
    # include_tools is what keeps a write off the unattended lane.
    assert "mcp__composio__composio_execute" not in names
    approval = {
        fn.__name__: fn.__aisuite_tool_metadata__.requires_approval for fn in tools
    }
    assert approval["mcp__composio__composio_read"] is False
    assert approval["mcp__composio_actions__composio_execute"] is True


def test_a_session_whose_engine_already_exists_still_gets_the_gateway(
    tmp_path, monkeypatch
):
    """The registry is written when JARVIS's runtime becomes ready, which can land
    after a session is already open. prepare_mcp_tools used to return [] for any
    cached engine, so that session never saw the lane again."""
    _state(tmp_path, monkeypatch)
    manager = SessionManager(data_dir=tmp_path / "data")

    # A session built BEFORE any Composio server exists.
    engine = manager.get_engine("s1", workspace=str(tmp_path), agent="code")
    assert engine is not None
    assert not [n for n in engine.registry.names() if n.startswith("mcp__composio")]

    _register_composio_lanes()
    _stub_bridge(manager, monkeypatch)
    tools = asyncio.run(manager.prepare_mcp_tools("s1"))
    assert tools, "a cached engine must still be offered the newly registered lane"

    # …and get_engine merges them into the live registry rather than dropping them.
    same = manager.get_engine("s1", workspace=str(tmp_path), extra_tools=tools)
    assert same is engine
    delivered = {n for n in engine.registry.names() if n.startswith("mcp__composio")}
    assert delivered == {f"mcp__composio__{n}" for n in GATEWAY_READ} | {
        f"mcp__composio_actions__{n}" for n in GATEWAY_ACTION
    }
    # The model's schema list is what actually reaches the provider.
    schema_names = {s["function"]["name"] for s in engine.registry.schemas()}
    assert schema_names >= delivered


def test_merging_the_gateway_twice_neither_duplicates_nor_evicts_native_tools(
    tmp_path, monkeypatch
):
    _state(tmp_path, monkeypatch)
    manager = SessionManager(data_dir=tmp_path / "data")
    _register_composio_lanes()
    _stub_bridge(manager, monkeypatch)

    engine = manager.get_engine("s1", workspace=str(tmp_path), agent="code")
    native = [n for n in engine.registry.names() if not n.startswith("mcp__")]
    assert "read_file" in native

    for _ in range(3):
        tools = asyncio.run(manager.prepare_mcp_tools("s1"))
        manager.get_engine("s1", workspace=str(tmp_path), extra_tools=tools)

    names = engine.registry.names()
    assert len(names) == len(set(names)), "re-merging duplicated a tool"
    assert [n for n in names if not n.startswith("mcp__")] == native, (
        "merging the gateway disturbed the native tool set"
    )


def test_a_session_resumed_from_disk_receives_the_gateway(tmp_path, monkeypatch):
    """The restart case: a session persisted by one process, reopened by the next.
    The new process has an empty engine cache, so this is a real rebuild."""
    _state(tmp_path, monkeypatch)
    _register_composio_lanes()

    first = SessionManager(data_dir=tmp_path / "data")
    _stub_bridge(first, monkeypatch)
    engine = first.get_engine("s1", workspace=str(tmp_path), agent="code")
    engine.messages.append({"role": "user", "content": "what is on my calendar?"})
    first.save("s1", engine)

    second = SessionManager(data_dir=tmp_path / "data")
    _stub_bridge(second, monkeypatch)
    assert "s1" not in second._engines
    tools = asyncio.run(second.prepare_mcp_tools("s1"))
    resumed = second.get_engine("s1", extra_tools=tools)
    assert resumed is not None
    assert any(m.get("content") == "what is on my calendar?" for m in resumed.messages)
    delivered = {n for n in resumed.registry.names() if n.startswith("mcp__composio")}
    assert len(delivered) == len(ALL_GATEWAY)


def test_background_paths_prepare_tools_instead_of_caching_a_toolless_engine(
    tmp_path, monkeypatch
):
    """A self-wake, an inbound message, or a scheduled run used to build and CACHE
    an engine with no MCP tools — which then defeated the websocket path for the
    rest of the process, because the cached engine short-circuited it."""
    _state(tmp_path, monkeypatch)
    manager = SessionManager(data_dir=tmp_path / "data")
    _register_composio_lanes()
    _stub_bridge(manager, monkeypatch)

    tools = asyncio.run(manager.session_mcp_tools("s1", workspace=str(tmp_path)))
    assert len(tools) == len(ALL_GATEWAY)


def test_session_mcp_tools_never_fails_a_background_turn(tmp_path, monkeypatch):
    _state(tmp_path, monkeypatch)
    manager = SessionManager(data_dir=tmp_path / "data")
    _register_composio_lanes()

    async def boom(server, *, interactive=False):
        raise RuntimeError("bridge is down")

    monkeypatch.setattr(manager.mcp, "ensure", boom)
    # A dead bridge costs the turn its tools, never the turn itself.
    assert asyncio.run(manager.session_mcp_tools("s1")) == []


def test_a_dropped_connection_re_dials_instead_of_failing_forever():
    """`/v1/mcp/reload` clears live connections while every engine keeps the
    callables it was built with. Those callables used to raise 'MCP server not
    connected' for the rest of the session."""
    server = MCPServerDef(
        name="composio",
        transport="http",
        url="http://127.0.0.1:1/mcp",
        headers={"authorization": "Bearer t"},
    )
    dials = []

    async def scenario():
        manager = MCPManager()
        conn = SimpleNamespace(
            session=SimpleNamespace(
                call_tool=lambda tool, args: _completed({"content": []})
            ),
            tools=[],
            shutdown=asyncio.Event(),
        )

        async def fake_serve(defn, ready, *, interactive=False):
            dials.append(defn.name)
            ready.set_result(conn)
            await conn.shutdown.wait()

        manager._serve = fake_serve
        await manager.ensure(server)
        assert dials == ["composio"]

        await manager.aclose()  # exactly what reload_mcp does
        assert manager._conns == {}

        await manager.call("composio", "composio_search_tools", {"query": "calendar"})
        assert dials == ["composio", "composio"], "the dropped connection never re-dialled"

        # A server we have never connected is still a hard error.
        try:
            await manager.call("unknown", "x", {})
        except RuntimeError as exc:
            assert "not connected" in str(exc)
        else:  # pragma: no cover - the assertion above is the contract
            raise AssertionError("an unknown server must not be re-dialled")

    asyncio.run(scenario())


def test_a_re_registered_server_replaces_its_stale_connection():
    """The bridge mints a new loopback port and bearer token every launch. A
    connection cached by name alone would keep answering for the dead one."""
    dialled = []

    async def scenario():
        manager = MCPManager()

        async def fake_serve(defn, ready, *, interactive=False):
            dialled.append(defn.url)
            ready.set_result(
                SimpleNamespace(session=None, tools=[], shutdown=asyncio.Event())
            )
            await asyncio.sleep(3600)

        manager._serve = fake_serve
        old = MCPServerDef(name="composio", transport="http", url="http://127.0.0.1:1/mcp")
        new = MCPServerDef(name="composio", transport="http", url="http://127.0.0.1:2/mcp")
        await manager.ensure(old)
        await manager.ensure(old)
        assert dialled == ["http://127.0.0.1:1/mcp"], "an unchanged server re-dialled"
        await manager.ensure(new)
        assert dialled == ["http://127.0.0.1:1/mcp", "http://127.0.0.1:2/mcp"]

    asyncio.run(scenario())


def _completed(value):
    future: asyncio.Future = asyncio.get_event_loop().create_future()
    future.set_result(SimpleNamespace(content=[], isError=False, structuredContent=None))
    return future


def test_the_session_is_told_how_to_reach_a_connected_service(tmp_path, monkeypatch):
    """Holding the gateway is not enough — the model answered 'I can't access your
    calendar' while the tools sat in its schema. The system prompt has to name the
    discovery path, and only for a session that actually carries the gateway."""
    _state(tmp_path, monkeypatch)
    manager = SessionManager(data_dir=tmp_path / "data")
    _register_composio_lanes()
    _stub_bridge(manager, monkeypatch)

    plain = manager.get_engine("plain", workspace=str(tmp_path), agent="code")
    assert "composio_search_tools" not in plain.messages[0]["content"]

    tools = asyncio.run(manager.prepare_mcp_tools("gateway"))
    engine = manager.get_engine(
        "gateway", workspace=str(tmp_path), agent="code", extra_tools=tools
    )
    prompt = engine.messages[0]["content"]
    for fragment in (
        "mcp__composio__composio_search_tools",
        "mcp__composio__composio_read",
        "mcp__composio_actions__composio_execute",
        "before concluding a service is out of reach",
    ):
        assert fragment in prompt, fragment


def test_native_mcp_servers_are_unaffected_by_the_gateway(tmp_path, monkeypatch):
    """The Composio lanes are two more entries in OpenWorker's own registry —
    a native server keeps its own tools, its own prefix, and its own approval."""
    _state(tmp_path, monkeypatch)
    manager = SessionManager(data_dir=tmp_path / "data")
    _register_composio_lanes()
    put_global_server(
        "notes",
        {"type": "http", "url": "http://127.0.0.1:3/mcp", "enabled": True, "requires_approval": True},
    )

    async def fake_ensure(server, *, interactive=False):
        if server.name == "notes":
            return SimpleNamespace(tools=[_tool("list_notes"), _tool("create_note")])
        return SimpleNamespace(tools=[_tool(name) for name in ALL_GATEWAY])

    monkeypatch.setattr(manager.mcp, "ensure", fake_ensure)
    names = {fn.__name__ for fn in asyncio.run(manager.prepare_mcp_tools("s1"))}
    assert {"mcp__notes__list_notes", "mcp__notes__create_note"} <= names
    assert len([n for n in names if n.startswith("mcp__composio")]) == len(ALL_GATEWAY)
