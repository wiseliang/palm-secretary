"""Catalog values advertised by Antigravity ACP."""
from threading import Lock
import time

_cache = None
_catalog_lock = Lock()
_usage_lock = Lock()
_usage_cache = None
EFFORTS = {"low", "medium", "high", "xhigh", "max", "minimal"}


def catalog_from_session(session):
    models = session.get("models", {})
    options = next((item for item in session.get("configOptions", []) if item.get("id") == "model"), {})
    bases = {entry["value"]: entry["name"] for entry in options.get("options", [])
             if isinstance(entry.get("value"), str) and isinstance(entry.get("name"), str)}
    entries = []
    for option in models.get("availableModels", []):
        model_id, name = option.get("modelId"), option.get("name")
        if not isinstance(model_id, str) or not isinstance(name, str):
            continue
        root, _, suffix = model_id.rpartition("-")
        effort = suffix if root in bases and suffix in EFFORTS else None
        group = root if effort else model_id
        entries.append({"id": model_id, "name": name, "group": group,
                        "groupName": bases.get(group, name), "effort": effort})
    return {"models": entries, "default": models.get("currentModelId")}


def apply_model(wire, session_id, session, item):
    """Reapply a project selection because an ACP resume may use the CLI default."""
    configs = {option.get("id"): option.get("currentValue") for option in session.get("configOptions", [])}
    expected = {"model": item["group"]}
    if item["effort"]:
        expected["thought_level"] = item["effort"]
    if not all(key in configs for key in expected):
        raise ValueError("ACP model selection capabilities are incomplete")
    for config_id, value in expected.items():
        if configs.get(config_id) == value:
            continue
        reply = wire.call("session/set_config_option", {
            "sessionId": session_id, "configId": config_id, "value": value,
        })
        configs = {option.get("id"): option.get("currentValue") for option in reply.get("configOptions", [])}
    if any(configs.get(key) != value for key, value in expected.items()):
        raise ValueError("ACP did not confirm the selected model")


def model_catalog(wire_type, force=False):
    global _cache
    with _catalog_lock:
        if _cache and time.monotonic() - _cache[0] < (15 if force else 300):
            return _cache[1]
        with wire_type("acp") as wire:
            info = wire.acp()
            result = wire.call("session/new", {"cwd": "/home/antigravity/workspaces", "mcpServers": []})
            options = catalog_from_session(result)
            if "close" in info.get("agentCapabilities", {}).get("sessionCapabilities", {}):
                try:
                    wire.call("session/close", {"sessionId": result["sessionId"]}, timeout=4)
                except (OSError, RuntimeError):
                    pass
        _cache = time.monotonic(), options
        return options


def usage_snapshot(wire_type, force=False):
    global _usage_cache
    with _usage_lock:
        now = int(time.time())
        if _usage_cache and now - _usage_cache["checkedAt"] < (15 if force else 120):
            return _usage_cache
        try:
            with wire_type("usage") as wire:
                result = wire.receive(43)
        except (OSError, ValueError):
            result = {"unavailable": "暂时无法读取 Google 余额与配额。"}
        data = {"credits": result.get("credits"), "creditMessage": result.get("creditMessage"),
                "quota": result.get("quota", []), "checkedAt": 0, "stale": False}
        if data["quota"] or data["credits"] is not None or data["creditMessage"]:
            data["checkedAt"] = int(time.time())
            if result.get("unavailable"):
                data["unavailable"] = result["unavailable"]
            _usage_cache = data
            return data
        reason = result.get("unavailable", "暂时无法读取 Google 余额与配额。")
        if _usage_cache:
            return {**_usage_cache, "stale": True, "unavailable": reason}
        return {**data, "unavailable": reason}


def invalidate():
    global _cache, _usage_cache
    with _catalog_lock:
        _cache = None
    with _usage_lock:
        _usage_cache = None
