"""Bindings for the packaged scene definitions. No executable paths in the manifest."""
import json
from pathlib import Path
from typing import Literal

CATALOG = json.loads((Path(__file__).resolve().parents[1] / "router/catalog.json").read_text())
if CATALOG["version"] != 1:
    raise ValueError("unsupported extension catalog")

SCENES = {s["id"]: s for s in CATALOG["scenes"]}
BUSINESS = {k: s for k, s in SCENES.items() if s["execution"] == "router"}
BusinessKind = Literal[tuple(BUSINESS)]


def bind(**handlers):
    """Bind only explicit implementations. Never route an unknown scene as a game."""
    if len(SCENES) != len(CATALOG["scenes"]) or {s["adapter"] for s in BUSINESS.values()} != handlers.keys():
        raise ValueError("scene adapter mismatch")
    return {kind: handlers[s["adapter"]] for kind, s in BUSINESS.items()}
