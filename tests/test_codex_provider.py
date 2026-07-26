"""The `codex` provider — the user's ChatGPT subscription reached through the OpenWorker
Companion's loopback, OpenAI-compatible endpoint.

Two things are load-bearing and both are asserted here: (1) it is PURELY ADDITIVE — every other
provider's routing, and every model id that already resolved somewhere, still resolves exactly
where it did; (2) the companion's own POST /v1/providers round-trips into a profile the router
can build a real OpenAI-SDK client from, pointed at the supplied loopback base_url. SDK-free:
`openai.OpenAI` is faked, so nothing here touches the network.
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from coworker.providers import (
    OpenAIProvider,
    ProviderRouter,
    capabilities_for,
    get_descriptor,
    provider_descriptors,
    provider_names,
)
from coworker.providers.registry import build_provider_client, verify_provider_key


@pytest.fixture
def fake_openai(monkeypatch):
    """Capture the kwargs OpenAIProvider hands the SDK constructor (no client is built)."""
    captured: dict = {}

    class FakeOpenAI:
        def __init__(self, **kwargs):
            captured.update(kwargs)

    monkeypatch.setattr("openai.OpenAI", FakeOpenAI)
    return captured


# -- descriptor registration ------------------------------------------------------
def test_codex_descriptor_registered():
    assert "codex" in provider_names()
    d = get_descriptor("codex")
    assert d is not None
    assert d.title == "Codex (ChatGPT subscription)"
    assert d.needs_key is True
    assert d.recommended_model == "gpt-5.6-sol"
    assert [f.key for f in d.fields] == ["base_url", "api_key"]
    # No env var supplies this: the companion writes the profile itself.
    assert d.env_key is None


def test_codex_descriptor_shape_matches_the_others():
    """The GUI renders `to_dict()` generically — codex must produce the same keys as every
    other descriptor, or the dynamic provider form has nothing to draw."""
    d = get_descriptor("codex").to_dict()
    reference = get_descriptor("openai").to_dict()
    assert d.keys() == reference.keys()
    assert d["fields"][0].keys() == reference["fields"][0].keys()
    assert d["blurb"] and "no openai api key" in d["blurb"].lower()


def test_codex_field_help_says_it_is_automatic_and_not_an_openai_key():
    fields = {f.key: f for f in get_descriptor("codex").fields}
    assert "automatically" in fields["base_url"].help.lower()
    assert "automatically" in fields["api_key"].help.lower()
    assert fields["api_key"].secret is True
    assert "not an openai api key" in fields["api_key"].help.lower()
    assert "loopback" in fields["api_key"].help.lower()


# -- routing ----------------------------------------------------------------------
def test_router_routes_codex_prefix_and_strips_it():
    r = ProviderRouter(secrets=None)
    assert r._provider_name("codex:gpt-5.6-sol") == "codex"
    assert r._bare("codex:gpt-5.6-sol") == "gpt-5.6-sol"


def test_codex_does_not_change_any_existing_routing():
    """Non-regression for the four providers that existed before: bare ids still fall through
    to the OpenAI default, prefixed ids still pick their own provider, and a colon that is a
    version tag (not a provider) is still left alone."""
    r = ProviderRouter(secrets=None)
    cases = {
        "gpt-5.6-sol": ("openai", "gpt-5.6-sol"),
        "gpt-5.5": ("openai", "gpt-5.5"),
        "openai:gpt-5.5": ("openai", "gpt-5.5"),
        "anthropic:claude-fable-5": ("anthropic", "claude-fable-5"),
        "gemini:gemini-3.6-flash": ("gemini", "gemini-3.6-flash"),
        "ollama:qwen3-coder:30b": ("ollama", "qwen3-coder:30b"),
        "qwen2.5-coder:32b": ("openai", "qwen2.5-coder:32b"),
        "together:zai-org/GLM-5.2": ("together", "zai-org/GLM-5.2"),
    }
    for model, (provider, bare) in cases.items():
        assert r._provider_name(model) == provider, model
        assert r._bare(model) == bare, model


def test_codex_added_without_disturbing_the_other_descriptors():
    names = provider_names()
    for name in ("openai", "anthropic", "gemini", "ollama"):
        assert name in names
    # exactly one new name, and the pre-existing order is untouched
    assert names.count("codex") == 1
    assert [n for n in names if n != "codex"] == [
        "openai",
        "anthropic",
        "gemini",
        "zai",
        "deepseek",
        "kimi",
        "minimax",
        "qwen",
        "xai",
        "mistral",
        "together",
        "fireworks",
        "ollama",
    ]
    # …and none of their builders/recommendations moved
    by_name = {d.name: d for d in provider_descriptors()}
    assert by_name["openai"].recommended_model == "gpt-5.6-sol"
    assert by_name["openai"].env_key == "OPENAI_API_KEY"
    assert by_name["anthropic"].recommended_model == "claude-fable-5"
    assert by_name["gemini"].recommended_model == "gemini-3.6-flash"
    assert by_name["ollama"].needs_key is False


def test_codex_capabilities_match_the_underlying_gpt_model():
    caps = capabilities_for("codex:gpt-5.6-sol")
    assert caps.tools and caps.vision and caps.pdf and caps.streaming
    assert caps.parallel_tool_calls is True
    # an id the matrix doesn't list still lands on the gpt-5 heuristics, not the timid default
    assert capabilities_for("codex:gpt-5.6-terra").vision is True


# -- client construction ----------------------------------------------------------
def test_build_codex_uses_the_companion_endpoint_and_token(fake_openai):
    client = build_provider_client(
        "codex",
        {"base_url": "http://127.0.0.1:8788/v1", "api_key": "companion-abc"},
        secrets=None,
    )
    assert isinstance(client, OpenAIProvider)
    client._ensure_client()
    assert fake_openai == {
        "api_key": "companion-abc",
        "base_url": "http://127.0.0.1:8788/v1",
    }


def test_build_codex_without_the_companion_fails_loudly(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "sk-real-key")

    class _Secrets:
        def get(self, name):
            return {"api_key": "sk-stored"} if name == "provider:openai" else None

    # An unconfigured codex must NOT quietly borrow the OpenAI key (env or SecretStore) and
    # aim it at a loopback port — it fails with a companion-shaped message instead.
    for profile in ({}, {"base_url": "http://127.0.0.1:8788/v1"}, {"api_key": "t"}):
        with pytest.raises(RuntimeError, match="Companion"):
            build_provider_client("codex", profile, _Secrets())


def test_codex_model_reaches_the_openai_compatible_client(fake_openai):
    """End to end through the router: profile → client at the companion's base_url → a call
    carrying the BARE model id (the prefix is ours, the companion never sees it)."""
    seen: dict = {}

    class _Secrets:
        def get(self, name):
            return (
                {"base_url": "http://127.0.0.1:9911/v1", "api_key": "companion-xyz"}
                if name == "provider:codex"
                else None
            )

    router = ProviderRouter(secrets=_Secrets())
    client = router._client_for("codex:gpt-5.6-sol")
    assert isinstance(client, OpenAIProvider)
    assert client._base_url == "http://127.0.0.1:9911/v1"

    def create(**kwargs):
        seen.update(kwargs)
        return SimpleNamespace(
            choices=[
                SimpleNamespace(
                    message=SimpleNamespace(content="hi", tool_calls=None),
                    finish_reason="stop",
                )
            ]
        )

    client._client = SimpleNamespace(
        chat=SimpleNamespace(completions=SimpleNamespace(create=create))
    )
    turn = router.complete(
        model="codex:gpt-5.6-sol", messages=[{"role": "user", "content": "yo"}]
    )
    assert turn.text == "hi"
    assert seen["model"] == "gpt-5.6-sol"


def test_verify_codex_refuses_to_test_against_openai():
    """With no endpoint there is nothing to reach; the generic OpenAI-compatible branch would
    fall back to api.openai.com and post the local token there."""
    res = verify_provider_key("codex", api_key="companion-abc", base_url="")
    assert res["ok"] is False and "Companion" in res["error"]


# -- REST round trip (what the companion actually calls) --------------------------
def _app(tmp_path):
    from coworker.server import SessionManager, create_app

    manager = SessionManager(data_dir=tmp_path)
    return manager, TestClient(create_app(manager))


def test_providers_rest_round_trip(tmp_path, monkeypatch):
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    manager, client = _app(tmp_path)

    listed = {p["name"]: p for p in client.get("/v1/providers").json()}
    assert listed["codex"]["configured"] is False
    assert listed["codex"]["title"] == "Codex (ChatGPT subscription)"
    assert [f["key"] for f in listed["codex"]["fields"]] == ["base_url", "api_key"]
    assert "gpt-5.6-sol" in listed["codex"]["suggested_models"]

    # exactly the body the companion posts
    res = client.post(
        "/v1/providers",
        json={
            "name": "codex",
            "fields": {
                "api_key": "companion-secret-token",
                "base_url": "http://127.0.0.1:8788/v1",
            },
        },
    ).json()
    assert res["ok"] is True and res["recommended_model"] == "gpt-5.6-sol"

    listed = {p["name"]: p for p in client.get("/v1/providers").json()}
    assert listed["codex"]["configured"] is True
    assert listed["codex"]["values"]["base_url"] == "http://127.0.0.1:8788/v1"
    assert "api_key" not in listed["codex"]["values"]  # secrets never leave the store
    assert listed["codex"]["key_set_at"]
    # the other providers are untouched by codex being configured
    assert listed["openai"]["configured"] is False
    assert listed["ollama"]["needs_key"] is False

    # the stored profile is what the router builds from, and the model is now selectable
    profile = manager.secrets.get("provider:codex")
    assert profile["api_key"] == "companion-secret-token"
    assert "codex:gpt-5.6-sol" in client.get("/v1/settings").json()["models"]


def test_codex_profile_survives_and_reloads(tmp_path, monkeypatch):
    """A restart (new SessionManager over the same data dir) still finds the companion's
    profile — the router rebuilds its client from the store, not from process memory."""
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    _, client = _app(tmp_path)
    client.post(
        "/v1/providers",
        json={
            "name": "codex",
            "fields": {
                "api_key": "companion-secret-token",
                "base_url": "http://127.0.0.1:8788/v1",
            },
        },
    )

    from coworker.server import SessionManager

    fresh = SessionManager(data_dir=tmp_path)
    assert fresh._provider_configured("codex") is True
    built = fresh.provider._client_for("codex:gpt-5.6-sol")
    assert built._base_url == "http://127.0.0.1:8788/v1"
    assert built._api_key == "companion-secret-token"
