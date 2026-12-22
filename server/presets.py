"""Compile an explicit group patch against the authoritative stored profile.
No measurements, credentials or generated proxy entries enter the template API.
"""
from copy import deepcopy
import json
from pathlib import Path
from fastapi import HTTPException
from pydantic import Field
from control import Country, Model, Name

PRESETS = json.loads(Path(__file__).with_name("presets.json").read_text())


class GroupPatch(Model):
    name: Name
    preset: Name
    create: bool = False
    include: list[Name] | None = Field(default=None, max_length=64)
    domains: list[Name] | None = Field(default=None, max_length=128)
    allowed_regions: list[Country] | None = Field(default=None, min_length=1, max_length=64)


class Template(Model):
    groups: list[GroupPatch] = Field(min_length=1, max_length=32)


def require(ok, reason):
    if not ok:
        raise HTTPException(409, reason)


def graph(groups):
    edges = {g["name"]: g.get("include", []) for g in groups}
    require(len({n.casefold() for n in edges}) == len(groups) <= 256, "duplicate_or_excess_groups")
    visited = {"DIRECT", "REJECT"}
    def check(name, path):
        if name in visited:
            return
        require(name in edges, "unknown_group_reference")
        require(name not in path, "group_cycle")
        for child in edges[name]:
            check(child, path | {name})
        visited.add(name)
    for group in groups:
        check(group["name"], set())
        require(group["source"] != "none" or group.get("include"), "empty_group")
        require(group["source"] != "selected" or group.get("members"), "empty_group")


def compile_groups(old, values, catalog):
    spec = Template.model_validate(values)
    # Never substitute today's basic preset for implicit legacy groups.
    require(old.get("groups"), "explicit_groups_required")
    groups = deepcopy(old["groups"])
    by_name = {g["name"]: g for g in groups}
    scenes = {s["id"]: s for s in catalog["scenes"]}
    capabilities = {c["id"]: c["origins"] for c in catalog["capabilities"]}
    seen, bindings, warnings = set(), [], set()
    regions = None
    for change in spec.groups:
        items = [change.name, *(change.include or []), *(change.domains or [])]
        require(all("://" not in x and "," not in x for x in items), "invalid_group_item")
        require(change.name.casefold() not in seen, "duplicate_group")
        seen.add(change.name.casefold())
        require(change.preset in PRESETS, "unknown_preset")
        scene = scenes.get(PRESETS[change.preset]["scene"])
        require(scene and scene.get("source") and scene["execution"] in ("client","server"), "unsupported_scene")
        def supported(metric):
            return scene["execution"] in capabilities.get(metric, [])
        require(all(supported(k) for k in scene["requires"]), "missing_capability")
        missing = [k for k in scene["optional"] if not supported(k)]
        if missing:
            warnings.add("optional_capability_missing")
        group = by_name.get(change.name)
        if change.create:
            require(group is None, "group_exists")
            group = {"name":change.name}
            groups.append(group)
            by_name[change.name] = group
        else:
            require(group, "unknown_group")
            require(not group.get("strategy") and group["source"] not in ("keyword", "selected", "none"),
                    "custom_group_conflict")
        group.update(type=scene["group_type"], source=scene["source"])
        if group["type"] == "url-test" and not group.get("check"):
            group["check"] = {"tolerance":50}
        if group["type"] != "url-test" and "tolerance" in group.get("check", {}):
            group["check"].pop("tolerance")
            warnings.add("removed_url_test_tolerance")
        if change.allowed_regions:
            require(group["source"] == "ai", "regions_require_ai")
            require(len(set(change.allowed_regions)) == len(change.allowed_regions), "duplicate_region")
            require(regions is None or set(regions) == set(change.allowed_regions), "conflicting_ai_regions")
            regions = regions or change.allowed_regions
            warnings.add("shared_ai_regions")
        for field in ("include", "domains"):
            items = getattr(change, field)
            if items is not None:
                require(len(set(items)) == len(items), "duplicate_group_item")
                group[field] = items
        bindings.append(dict(name=change.name, preset=change.preset, scene=scene["id"],
                             execution=scene["execution"], requires=scene["requires"], unavailable_optional=missing))
    graph(groups)
    fields = {"groups":groups}
    if regions:
        fields["ranking"] = {"countries":regions}
    return fields, dict(bindings=bindings, warnings=sorted(warnings),
                        ai_groups=[g["name"] for g in groups if g["source"]=="ai"] if regions else [],
                        validation="offline_mihomo_groups", live_nodes_checked=False)
