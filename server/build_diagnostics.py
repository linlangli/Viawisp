"""Bounded, non-secret failure metadata shared by jobs and receipts."""
import json
from pathlib import Path

CATALOG = json.loads(Path(__file__).with_name("build_diagnostics.json").read_text())


STATS = ("received", "malformed", "candidates", "excluded", "duplicates", "unique", "isolated",
         "tested", "unreachable", "filtered", "passed")
ISOLATION_CODES = ("kernel_protocol", "kernel_parameter", "kernel_config")


def count(value):
    return type(value) is int and 0 <= value <= 10000000


def source_stats(row):
    """No names, identifiers, exception text or guesses for missing counters."""
    result = {k: row[k] for k in STATS if count(row.get(k))}
    if row.get("state") in ("online", "cache", "missing"):
        result["state"] = row["state"]
    reason = row.get("fetch_error")
    if isinstance(reason, str) and reason in CATALOG and CATALOG[reason][0] == "source":
        result["fetch_error"] = reason
    issues = row.get("isolation_reasons")
    if isinstance(issues, dict):
        result["isolation_reasons"] = {k: issues[k] for k in ISOLATION_CODES if count(issues.get(k))}
    return result


def source_report(rows):
    if not isinstance(rows, list):
        return []
    return [source_stats(row) if isinstance(row, dict) else {} for row in rows[:10000]]


def engine_report(state, source_count):
    try:
        with (state / "source-report.json").open("rb") as stream:
            rows = json.loads(stream.read(4 * 1024**2))
        return source_report(rows)[:source_count]
    except (ValueError, OSError):
        return []


class BuildFailure(ValueError):
    def __init__(self, diagnostic, sources=None):
        super().__init__("engine_failed")
        self.diagnostic = diagnostic
        self.sources = source_report(sources)


def diagnostic(code, index=None):
    if not isinstance(code, str) or code not in CATALOG:
        code = "build_failed"
    stage = CATALOG[code][0]
    result = dict(stage=stage, code=code)
    if (stage in ("source", "candidates") or code.startswith("source_")) and type(index) is int and 1 <= index <= 10000:
        result["source_index"] = index
    return result


def engine_failure(state, source_count):
    # Project from a tiny marker, never stderr or the measurement/config files.
    try:
        with (state / "build-error.json").open("rb") as stream:
            data = json.loads(stream.read(512))
        if isinstance(data, dict):
            index = data.get("source_index")
            info = diagnostic(data.get("code"), index if type(index) is int and index <= source_count else None)
            if info["stage"] not in ("unknown", "publish"):
                return info
    except (OSError, ValueError):
        pass
    return diagnostic("engine_failed")


def failure_result(result):
    # Older builds only recorded the top-level error. Never infer a more
    # specific cause from an unrelated job or an arbitrary remote string.
    error = result.get("error")
    if not isinstance(error, str) or error not in CATALOG:
        error = "build_failed"
    detail = result.get("diagnostic")
    if error == "build_failed" and isinstance(detail, dict):
        info = diagnostic(detail.get("code"), detail.get("source_index"))
    else:
        info = diagnostic(error)
    rows = source_report(result.get("source_report"))
    return dict(error=error, diagnostic=info, **({"source_report": rows} if rows else {}))
