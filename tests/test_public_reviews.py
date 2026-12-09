"""get-specs-data.py: the public review records written to public-reviews.json
and the review dates on each CSV row.

Only the pure functions are tested; nothing here talks to Jira or GitHub.
"""
import importlib.util
import pathlib
import sys
import types

ROOT = pathlib.Path(__file__).resolve().parent.parent

# The script imports the Jira client at the top; the functions under test never use it.
sys.modules.setdefault("atlassian", types.SimpleNamespace(Jira=object))
_spec = importlib.util.spec_from_file_location("get_specs_data", ROOT / "get-specs-data.py")
gsd = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(gsd)


def subtask(summary="[Ratification-Ready] - Public Review (required)", status="Public Review Done",
            created="2026-09-28T10:00:00.000-0700", due="2026-11-08", resolved="2026-11-09T08:00:00.000-0800",
            completed=None, key="RVS-5121", spec="RVS-3828"):
    return {
        "key": key,
        "fields": {
            "summary": summary,
            "status": {"name": status},
            "created": created,
            "duedate": due,
            "resolutiondate": resolved,
            gsd.COMPLETION_DATE_FIELD: completed,
            "parent": {"key": spec, "fields": {"summary": "Branch with Immediate (Zibi)",
                                               "status": {"name": "Specification Ratified"}}},
        },
    }


def test_a_done_review_has_its_window_and_close_date():
    assert gsd.parse_public_review(subtask()) == {
        "key": "RVS-5121",
        "spec": "RVS-3828",
        "summary": "Branch with Immediate (Zibi)",
        "spec_status": "Specification Ratified",
        "status": "Public Review Done",
        "done": True,
        "opened": "2026-09-28",
        "due": "2026-11-08",
        "closed": "2026-11-09",
    }


def test_the_completion_date_wins_over_the_resolution_date():
    assert gsd.parse_public_review(subtask(completed="2026-11-08"))["closed"] == "2026-11-08"


def test_an_open_review_has_no_close_date():
    review = gsd.parse_public_review(subtask(status="Public Review In Progress"))
    assert review["done"] is False and review["closed"] == ""


def test_the_older_spelling_counts_and_other_subtasks_do_not():
    assert gsd.parse_public_review(subtask(summary="[Ratification-Ready] - Public Review", status="Done"))["done"]
    assert gsd.parse_public_review(subtask(summary="[Publication] - Schedule BoD Review")) is None
    assert gsd.parse_public_review(subtask(summary="[Freeze] - ARC Review (required)")) is None


def test_each_spec_gets_its_most_recent_review():
    first = gsd.parse_public_review(subtask(created="2025-01-10T00:00:00.000-0800", key="RVS-1"))
    second = gsd.parse_public_review(subtask(created="2026-03-02T00:00:00.000-0800", key="RVS-2"))
    other = gsd.parse_public_review(subtask(spec="RVS-9", key="RVS-3"))
    latest = gsd.latest_review_by_spec([second, first, other])
    assert latest["RVS-3828"]["key"] == "RVS-2"
    assert latest["RVS-9"]["key"] == "RVS-3"
