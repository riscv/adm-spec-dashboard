"""
Build the data, RSS feed and calendar for the dashboard's public review page
(web-ui/public/public-review/), from the public-reviews.json and latest.csv
that get-specs-data.py writes.

  python public-review.py [--reviews web-ui/public/public-reviews.json]
                          [--specs web-ui/public/latest.csv]
                          [--out web-ui/public/public-review]

Writes data.json (what the page shows), feed.xml (RSS 2.0, one item per
review) and reviews.ics (one all-day event per review window). Each review's
PDF is the newest .pdf asset of the spec repository's GitHub release that was
current when the review opened (GHTOKEN, or GITHUB_TOKEN, raises the rate
limit); without one the review links the repository's releases instead.
"""

import argparse
import csv
import json
import os
import re
from datetime import date, datetime, timedelta, timezone
from email.utils import format_datetime
from urllib.parse import quote
from xml.sax.saxutils import escape

import requests

SITE = "https://tech.riscv.org/development/public-review/"
ISA_DEV = "isa-dev@groups.riscv.org"
ISA_DEV_ARCHIVE = "https://groups.google.com/a/groups.riscv.org/g/isa-dev"
# A release published this long after the review opened is still its draft.
RELEASE_GRACE = timedelta(days=7)


def repo_of(url):
    """owner/repo of a GitHub link (a repo, a file, a pull request), or ""."""
    match = re.search(r"github\.com/+([^/\s]+)/([^/\s#?]+)", url or "")
    if not match:
        return ""
    return f"{match.group(1)}/{match.group(2).removesuffix('.git')}"


def release_pdf(releases, opened):
    """The PDF a review was about: the newest .pdf of the newest release
    published by `opened` (plus a grace week), else of the first one after.
    Returns {"url", "name", "tag"} or None."""
    def pdfs(release):
        return [a for a in release.get("assets", []) if a.get("name", "").lower().endswith(".pdf")]
    dated = sorted((r for r in releases if r.get("published_at") and pdfs(r) and not r.get("draft")),
                   key=lambda r: r["published_at"])
    if not dated:
        return None
    limit = (datetime.fromisoformat(opened) + RELEASE_GRACE).date().isoformat() if opened else "9999"
    before = [r for r in dated if r["published_at"][:10] <= limit]
    release = before[-1] if before else dated[0]
    assets = pdfs(release)
    if len(assets) > 1:
        # A manual release carries several (privileged, unprivileged): link the
        # release rather than guess which one the review was about.
        return {"url": release.get("html_url", ""), "name": f"{len(assets)} PDFs", "tag": release.get("tag_name", ""),
                "multiple": True}
    return {"url": assets[0]["browser_download_url"], "name": assets[0]["name"], "tag": release.get("tag_name", ""),
            "multiple": False}


def fetch_releases(repo, session, cache):
    """Every release of a repository (riscv-isa-manual has over a thousand)."""
    if repo not in cache:
        releases = []
        for page in range(1, 31):
            try:
                resp = session.get(f"https://api.github.com/repos/{repo}/releases",
                                   params={"per_page": 100, "page": page}, timeout=60)
            except requests.RequestException:
                break
            batch = resp.json() if resp.ok else []
            releases += batch
            if len(batch) < 100:
                break
        cache[repo] = releases
    return cache[repo]


def isa_dev_links(name):
    subject = f"Public review comment: {name}"
    return {
        "comment": f"mailto:{ISA_DEV}?subject={quote(subject)}",
        "discussion": f"{ISA_DEV_ARCHIVE}/search?q={quote(chr(34) + name + chr(34))}",
    }


def build_reviews(reviews, session=None, cache=None):
    cache = {} if cache is None else cache
    out = []
    for review in reviews:
        repo = repo_of(review.get("github"))
        pdf = release_pdf(fetch_releases(repo, session, cache), review.get("opened")) if repo and session else None
        review = {**review, "summary": (review.get("summary") or "").strip()}
        out.append({
            **review,
            "repo": repo,
            "issues": f"https://github.com/{repo}/issues" if repo else "",
            "releases": f"https://github.com/{repo}/releases" if repo else "",
            "pdf": pdf,
            "isa_dev": isa_dev_links(review.get("summary") or review.get("spec")),
        })
    return out


def coming_up(rows):
    """Specs whose review is next: in Ratification-Ready with no review done
    yet, or in Freeze, by the date of their next approval."""
    upcoming = []
    for row in rows:
        status = row.get("Status", "")
        ready = status == "Specification in Ratification-Ready" and not row.get("Public Review Closed")
        if not ready and status != "Specification in Freeze":
            continue
        upcoming.append({
            "spec": row.get("Jira URL", "").rsplit("/", 1)[-1],
            "summary": row.get("Summary", ""),
            "status": status,
            "next": row.get("Next Approval", ""),
            "date": row.get("Next Approval Date", ""),
            "github": row.get("GitHub", "") if row.get("GitHub", "") != "Not Set Yet" else "",
            "group": row.get("Group", ""),
        })
    return sorted(upcoming, key=lambda s: (s["status"] != "Specification in Ratification-Ready", s["date"] or "9999"))


def rss(reviews, built):
    items = []
    for r in sorted(reviews, key=lambda r: r["opened"], reverse=True):
        when = datetime.fromisoformat(r["opened"]).replace(hour=12, tzinfo=timezone.utc)
        text = (f"Public review of {r['summary']}, open {r['opened']} to {r['due']}."
                f" Comment on {ISA_DEV} or on GitHub ({r['repo'] or 'no repository'}).")
        link = r["pdf"]["url"] if r.get("pdf") else (r.get("github") or SITE)
        items.append(f"""    <item>
      <title>{escape('Public review: ' + r['summary'])}</title>
      <link>{escape(link)}</link>
      <guid isPermaLink="false">{escape(r['key'])}</guid>
      <pubDate>{format_datetime(when)}</pubDate>
      <description>{escape(text)}</description>
    </item>""")
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>RISC-V Public Reviews</title>
    <link>{SITE}</link>
    <atom:link href="{SITE}feed.xml" rel="self" type="application/rss+xml"/>
    <description>RISC-V specifications opened for public review before ratification.</description>
    <language>en</language>
    <lastBuildDate>{format_datetime(built)}</lastBuildDate>
{chr(10).join(items)}
  </channel>
</rss>
"""


def ics_text(text):
    return text.replace("\\", "\\\\").replace(";", "\\;").replace(",", "\\,").replace("\n", "\\n")


def ics_fold(line):
    """RFC 5545: lines over 75 octets continue on the next line after a space."""
    out, raw = [], line.encode()
    while len(raw) > 75:
        cut = 75 if not out else 74
        while (raw[cut] & 0xC0) == 0x80:  # do not split a UTF-8 character
            cut -= 1
        out.append(raw[:cut].decode())
        raw = raw[cut:]
    out.append(raw.decode())
    return "\r\n ".join(out)


def ics(reviews, built):
    stamp = built.strftime("%Y%m%dT%H%M%SZ")
    lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//RISC-V International//Public Reviews//EN",
             "CALSCALE:GREGORIAN", "METHOD:PUBLISH", "X-WR-CALNAME:RISC-V Public Reviews",
             "X-WR-CALDESC:Public review windows of RISC-V specifications"]
    for r in reviews:
        if not (r.get("opened") and r.get("due")):
            continue
        end = date.fromisoformat(r["due"]) + timedelta(days=1)  # DTEND is exclusive
        url = r["pdf"]["url"] if r.get("pdf") else (r.get("github") or SITE)
        description = (f"Comment on {ISA_DEV} or on GitHub: {r['issues'] or r.get('github') or ''}\n"
                       f"Specification: {url}")
        lines += ["BEGIN:VEVENT", f"UID:{r['key']}@tech.riscv.org", f"DTSTAMP:{stamp}",
                  f"DTSTART;VALUE=DATE:{r['opened'].replace('-', '')}",
                  f"DTEND;VALUE=DATE:{end.strftime('%Y%m%d')}",
                  f"SUMMARY:{ics_text('Public review: ' + r['summary'])}",
                  f"DESCRIPTION:{ics_text(description)}", f"URL:{url}", "TRANSP:TRANSPARENT", "END:VEVENT"]
    lines.append("END:VCALENDAR")
    return "\r\n".join(ics_fold(line) for line in lines) + "\r\n"


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--reviews", default="web-ui/public/public-reviews.json")
    parser.add_argument("--specs", default="web-ui/public/latest.csv")
    parser.add_argument("--meta", default="web-ui/public/latest.csv.meta")
    parser.add_argument("--out", default="web-ui/public/public-review")
    args = parser.parse_args()

    session = requests.Session()
    token = os.getenv("GHTOKEN") or os.getenv("GITHUB_TOKEN")
    if token:
        session.headers["Authorization"] = f"Bearer {token}"
    session.headers["Accept"] = "application/vnd.github+json"

    reviews = build_reviews(json.load(open(args.reviews))["reviews"], session)
    with open(args.specs, newline="") as fh:
        upcoming = coming_up(csv.DictReader(fh, quotechar="'"))
    updated = ""
    if os.path.exists(args.meta):
        updated = dict(line.split("=", 1) for line in open(args.meta).read().split() if "=" in line).get("updated_at", "")
    built = datetime.now(timezone.utc).replace(microsecond=0)

    os.makedirs(args.out, exist_ok=True)
    with open(os.path.join(args.out, "data.json"), "w") as fh:
        json.dump({"updated": updated or built.isoformat(), "reviews": reviews, "upcoming": upcoming}, fh, indent=1)
    with open(os.path.join(args.out, "feed.xml"), "w") as fh:
        fh.write(rss(reviews, built))
    with open(os.path.join(args.out, "reviews.ics"), "w", newline="") as fh:
        fh.write(ics(reviews, built))
    found = sum(1 for r in reviews if r["pdf"])
    print(f"{len(reviews)} reviews ({found} with a PDF), {len(upcoming)} coming up -> {args.out}")


if __name__ == "__main__":
    main()
