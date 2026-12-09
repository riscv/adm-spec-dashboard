"""public-review.py: the PDF chosen for a review, the specs coming up, and the
RSS feed and calendar written for the public review page.

Only the pure functions are tested; nothing here talks to GitHub.
"""
import importlib.util
import pathlib
import xml.dom.minidom
from datetime import datetime, timezone

ROOT = pathlib.Path(__file__).resolve().parent.parent
_spec = importlib.util.spec_from_file_location("public_review", ROOT / "public-review.py")
pr = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(pr)

BUILT = datetime(2026, 12, 10, 12, 0, tzinfo=timezone.utc)


def release(tag, published, *pdfs):
    return {"tag_name": tag, "published_at": published, "html_url": f"https://github.com/o/r/releases/tag/{tag}",
            "assets": [{"name": n, "browser_download_url": f"https://github.com/o/r/releases/download/{tag}/{n}",
                        "updated_at": published} for n in pdfs]}


def review(**over):
    base = {"key": "RVS-1", "spec": "RVS-9", "summary": "Branch with Immediate (Zibi)", "status": "Public Review Done",
            "done": True, "opened": "2026-09-28", "due": "2026-11-08", "closed": "2026-11-09",
            "github": "https://github.com/riscv/zibi"}
    return {**base, **over}


def test_repo_of_reads_any_github_link():
    assert pr.repo_of("https://github.com/riscv/zibi") == "riscv/zibi"
    assert pr.repo_of("https://github.com/riscv/riscv-isa-manual/pull/3298") == "riscv/riscv-isa-manual"
    assert pr.repo_of("https://github.com//riscv/riscv-indirect-csr-access") == "riscv/riscv-indirect-csr-access"
    assert pr.repo_of("https://github.com/riscv/riscv-isa-manual/blob/main/src/zimop.adoc") == "riscv/riscv-isa-manual"
    assert pr.repo_of("Not Set Yet") == ""


def test_the_pdf_is_the_release_current_when_the_review_opened():
    releases = [release("v0.9", "2026-09-01T00:00:00Z", "spec.pdf"),
                release("v1.0", "2026-12-01T00:00:00Z", "spec.pdf"),
                release("rc", "2026-10-01T00:00:00Z", "spec.pdf")]
    assert pr.release_pdf(releases, "2026-09-28")["tag"] == "rc"  # within the grace week
    assert pr.release_pdf(releases, "2026-09-20")["tag"] == "v0.9"
    # Nothing before the review: the first release after it.
    assert pr.release_pdf(releases, "2026-01-01")["tag"] == "v0.9"
    assert pr.release_pdf([release("x", "2026-01-01T00:00:00Z")], "2026-09-28") is None


def test_a_release_with_several_pdfs_links_the_release():
    pdf = pr.release_pdf([release("m", "2026-09-01T00:00:00Z", "priv.pdf", "unpriv.pdf")], "2026-09-28")
    assert pdf == {"url": "https://github.com/o/r/releases/tag/m", "name": "2 PDFs", "tag": "m", "multiple": True}


def test_coming_up_is_ratification_ready_first_then_freeze_by_date():
    rows = [
        {"Jira URL": "https://x/RVS-1", "Summary": "A", "Status": "Specification in Freeze", "Next Approval Date": "2027-02-01"},
        {"Jira URL": "https://x/RVS-2", "Summary": "B", "Status": "Specification in Freeze", "Next Approval Date": "2027-01-01"},
        {"Jira URL": "https://x/RVS-3", "Summary": "C", "Status": "Specification in Ratification-Ready",
         "Next Approval Date": "2027-03-01"},
        {"Jira URL": "https://x/RVS-4", "Summary": "D", "Status": "Specification in Ratification-Ready",
         "Public Review Closed": "2026-11-26"},
        {"Jira URL": "https://x/RVS-5", "Summary": "E", "Status": "Specification Under Development"},
    ]
    assert [s["spec"] for s in pr.coming_up(rows)] == ["RVS-3", "RVS-2", "RVS-1"]


def test_feed_and_calendar():
    reviews = pr.build_reviews([review()], session=None)
    feed = xml.dom.minidom.parseString(pr.rss(reviews, BUILT))
    assert [n.firstChild.data for n in feed.getElementsByTagName("guid")] == ["RVS-1"]
    ics = pr.ics(reviews, BUILT)
    assert "DTSTART;VALUE=DATE:20260928\r\n" in ics
    assert "DTEND;VALUE=DATE:20261109\r\n" in ics  # the day after it is due: DTEND is exclusive
    assert all(len(line.encode()) <= 75 for line in ics.split("\r\n"))
    assert reviews[0]["isa_dev"]["comment"].startswith("mailto:isa-dev@groups.riscv.org?subject=")
