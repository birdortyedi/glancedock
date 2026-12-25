#!/usr/bin/env python3
"""Checks for ai_usage.py. Run: /usr/bin/python3 helpers/test_ai_usage.py

Covers the logic that has gone wrong before: grouping Antigravity's models,
showing a remembered Antigravity reading, and spotting a Claude rate limit.
"""
import json
import os
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ai_usage as u  # noqa: E402

NOW = datetime(2026, 11, 15, 12, 0, tzinfo=timezone.utc)


def test_antigravity_groups():
    def model(label, fraction=None, reset="2026-11-21T18:00:00Z"):
        quota = {"resetTime": reset}
        if fraction is not None:  # Antigravity omits the field when it's 0
            quota["remainingFraction"] = fraction
        return {"label": label, "quotaInfo": quota}
    status = {"cascadeModelConfigData": {"clientModelConfigs": [
        model("Gemini 4 Argon (High)", 0.888),
        model("Orchestrator (Argon)", 0.888),      # Gemini, though its label doesn't say so
        model("Gemini 3.8 Flash (Low)", 1),
        {"label": "Gemini 4 Carbon", "quotaInfo": {}},  # no quota at all: not "used up"
        model("Claude Opus 5.5 (High)", 1),
        model("GPT-OSS 120B (Medium)", 0.5),
    ]}}
    got = {w["name"]: w["used"] for w in u.antigravity_windows(status)}
    assert got == {"Gemini": 11.2, "AG Claude": 50.0}, got


def test_antigravity_remembered_reading():
    with tempfile.TemporaryDirectory() as tmp:
        u.AG_CACHE = Path(tmp) / "antigravity.json"
        u.AG_CACHE.write_text(json.dumps({"id": "antigravity", "label": "Antigravity", "as_of": "2026-11-15T10:00:00Z",
            "windows": [{"name": "Gemini", "used": 40, "limit": 100, "resets_at": "2026-11-15T11:00:00Z"},
                        {"name": "AG Claude", "used": 70, "limit": 100, "resets_at": "2026-11-16T00:00:00Z"}]}))
        got = {w["name"]: (w["used"], w["resets_at"]) for w in u.antigravity_cached(NOW)["windows"]}
    # A reset that has passed reads as unused; one still ahead keeps its value.
    assert got == {"Gemini": (0, None), "AG Claude": (70, "2026-11-16T00:00:00Z")}, got


def test_claude_limit():
    with tempfile.TemporaryDirectory() as tmp:
        logs = Path(tmp) / "projects" / "p"
        logs.mkdir(parents=True)
        later = int((NOW + timedelta(hours=2)).timestamp())
        earlier = int((NOW - timedelta(hours=1)).timestamp())
        (logs / "s.jsonl").write_text("\n".join([
            '"not an object"',                          # odd lines are skipped, not fatal
            '{"quotaLimits": "garbage"}',
            json.dumps({"quotaLimits": {"status": "rejected", "resetsAt": earlier, "rateLimitType": "five_hour"}}),
            json.dumps({"quotaLimits": {"status": "rejected", "resetsAt": later, "rateLimitType": "seven_day"}}),
        ]) + "\n")
        os.utime(logs / "s.jsonl", (NOW.timestamp(), NOW.timestamp()))
        resets, kind = u.claude_limit([Path(tmp) / "projects"], NOW)
    assert (resets.timestamp(), kind) == (later, "seven_day"), (resets, kind)
    assert u.short_duration(timedelta(minutes=125)) == "2h"


def test_claude_plan():
    with tempfile.TemporaryDirectory() as tmp:
        u.CLAUDE_PLAN = Path(tmp) / "plan-usage-history.json"

        def reading(ago, **used):
            t = int((NOW - ago).timestamp() * 1000)
            u.CLAUDE_PLAN.write_text(json.dumps({"version": 2, "samples": [
                {"t": 0, "u": {"fh": 99, "sd": 99}}, {"t": t, "u": used}]}))
            plan = u.claude_plan(NOW)
            return plan and plan[1]
        assert reading(timedelta(minutes=5), fh=34, sd=58) == {"fh": 34, "sd": 58}
        # Five hours on, the session limit has started over; the weekly one hasn't.
        assert reading(timedelta(hours=6), fh=34, sd=58) == {"fh": 0, "sd": 58}
        assert reading(timedelta(days=8), fh=34, sd=58) == {"fh": 0, "sd": 0}
        assert reading(timedelta(minutes=5), fh=None) is None  # a format we don't know
        for odd in ("", "[]", '{"samples": []}', '{"samples": [3]}'):
            u.CLAUDE_PLAN.write_text(odd)
            assert u.claude_plan(NOW) is None, odd


def test_claude_limit_marks_its_window():
    saved = u.claude_project_dirs, u.claude_plan, u.claude_limit
    try:
        u.claude_project_dirs = lambda: []
        u.claude_plan = lambda now: (now, {"fh": 90, "sd": 40})
        for kind, want in (("five_hour", [100, 40]), ("seven_day", [90, 100])):
            u.claude_limit = lambda dirs, now: (now + timedelta(hours=2), kind)
            windows = u.claude_provider(None, NOW)["windows"]
            assert [w["used"] for w in windows] == want, windows
            # Only the limit that was hit has a reset time (and so an alert).
            assert [bool(w["exhaust_at"]) for w in windows] == [n == 100 for n in want], windows
    finally:
        u.claude_project_dirs, u.claude_plan, u.claude_limit = saved


if __name__ == "__main__":
    for name, check in list(globals().items()):
        if name.startswith("test_"):
            check()
            print(f"ok  {name}")
