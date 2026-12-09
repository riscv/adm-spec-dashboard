"""
This script fetches data from a JIRA project and writes it to a CSV file.
The JIRA issues are retrieved using a JIRA Query Language (JQL) query,
and the data is written to a CSV file named with the current date and time.

Author: Rafael Sene, rafael@riscv.org - Initial implementation
"""

import csv
import io
import json
import os
import re
from datetime import datetime
from urllib.parse import urlparse

import requests
from atlassian import Jira


GITHUB_API = "https://api.github.com"


def make_github_session():
    """Return an authenticated requests session for the GitHub API, or None.

    Uses GITHUB_TOKEN when available (raises the rate limit from 60 to 5000
    requests/hour). Works unauthenticated too, just more slowly.
    """
    session = requests.Session()
    session.headers.update({
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "riscv-adm-spec-dashboard",
    })
    token = os.getenv("GHTOKEN") or os.getenv("GITHUB_TOKEN")
    if token:
        session.headers["Authorization"] = f"Bearer {token}"
    return session


def _gh_get(session, path, params=None):
    try:
        resp = session.get(f"{GITHUB_API}{path}", params=params, timeout=20)
    except requests.RequestException:
        return None
    if resp.status_code == 200:
        try:
            return resp.json()
        except ValueError:
            return None
    return None


def _commit_date(commit):
    """Pull the committer (fallback author) date out of a GitHub commit object."""
    if not isinstance(commit, dict):
        return ""
    inner = commit.get("commit") or {}
    committer = inner.get("committer") or {}
    if committer.get("date"):
        return committer["date"]
    author = inner.get("author") or {}
    return author.get("date") or ""


def parse_github_url(url):
    """Classify a GitHub URL into the shape we know how to resolve.

    Handles repo roots, pull requests, blob/tree (a path on a branch), and
    commit URLs. Returns None for anything that isn't a GitHub URL.
    """
    if not url:
        return None
    try:
        parsed = urlparse(str(url).strip())
    except ValueError:
        return None
    if "github.com" not in (parsed.netloc or "").lower():
        return None

    parts = [segment for segment in parsed.path.split("/") if segment]
    if len(parts) < 2:
        return None

    owner = parts[0]
    repo = parts[1][:-4] if parts[1].endswith(".git") else parts[1]
    rest = parts[2:]
    if not rest:
        return {"owner": owner, "repo": repo, "kind": "repo"}

    head = rest[0]
    if head == "pull" and len(rest) >= 2:
        return {"owner": owner, "repo": repo, "kind": "pr", "number": rest[1]}
    if head in ("tree", "blob") and len(rest) >= 2:
        return {
            "owner": owner,
            "repo": repo,
            "kind": "path",
            "branch": rest[1],
            "path": "/".join(rest[2:]),
        }
    if head == "commit" and len(rest) >= 2:
        return {"owner": owner, "repo": repo, "kind": "commit", "sha": rest[1]}
    return {"owner": owner, "repo": repo, "kind": "repo"}


def get_last_contribution(github_url, session):
    """Resolve the most recent code contribution for a spec's GitHub link.

    Returns a (iso_timestamp, source_label) tuple. Covers every way new code
    reaches a repo: pushes to any branch, open/merged pull requests, and
    commits touching a specific path on a branch. Returns ("", "") when there
    is no resolvable GitHub activity.
    """
    info = parse_github_url(github_url)
    if not info:
        return "", ""

    owner, repo, kind = info["owner"], info["repo"], info["kind"]

    if kind == "repo":
        data = _gh_get(session, f"/repos/{owner}/{repo}")
        if not data:
            return "", ""
        best = data.get("pushed_at") or ""
        source = "push" if best else ""
        # Catch fork-based PRs, whose commits don't move the base repo's
        # pushed_at, by checking the most recently updated open PR head.
        prs = _gh_get(
            session,
            f"/repos/{owner}/{repo}/pulls",
            {"state": "open", "sort": "updated", "direction": "desc", "per_page": 1},
        )
        if prs:
            pr = prs[0]
            sha = (pr.get("head") or {}).get("sha")
            commit = _gh_get(session, f"/repos/{owner}/{repo}/commits/{sha}") if sha else None
            cdate = _commit_date(commit)
            if cdate and cdate > best:
                best = cdate
                source = f"PR #{pr.get('number')}"
        return best, source

    if kind == "pr":
        number = info["number"]
        pr = _gh_get(session, f"/repos/{owner}/{repo}/pulls/{number}")
        if not pr:
            return "", ""
        if pr.get("merged_at"):
            return pr["merged_at"], f"PR #{number} merged"
        commits = _gh_get(
            session,
            f"/repos/{owner}/{repo}/pulls/{number}/commits",
            {"per_page": 100},
        )
        if commits:
            cdate = _commit_date(commits[-1])
            if cdate:
                return cdate, f"PR #{number} {pr.get('state', 'open')}"
        return pr.get("updated_at", ""), f"PR #{number}"

    if kind == "path":
        commits = _gh_get(
            session,
            f"/repos/{owner}/{repo}/commits",
            {"sha": info["branch"], "path": info["path"], "per_page": 1},
        )
        if commits:
            cdate = _commit_date(commits[0])
            if cdate:
                return cdate, f"branch:{info['branch']}"
        return "", ""

    if kind == "commit":
        commit = _gh_get(session, f"/repos/{owner}/{repo}/commits/{info['sha']}")
        cdate = _commit_date(commit)
        if cdate:
            return cdate, f"commit {info['sha'][:7]}"
        data = _gh_get(session, f"/repos/{owner}/{repo}")
        if data and data.get("pushed_at"):
            return data["pushed_at"], "push"
        return "", ""

    return "", ""


def extract_field_value(value):
    if value is None:
        return ""
    if isinstance(value, dict):
        return value.get('value') or value.get('name') or value.get('label') or ""
    if isinstance(value, list):
        parts = [extract_field_value(item) for item in value]
        return ", ".join([part for part in parts if part])
    return str(value)


ARC_REVIEW_APPROVED_STATES = {
    "approved",
    "ar approved",
    "ar review not required",
    "approval not required",
    "not required",
    "done",
}

ARC_REVIEW_IN_PROGRESS_STATES = {
    "in progress",
    "in review",
    "under review",
    "ar review in progress",
}


FREEZE_ARC_REVIEW_PATTERN = re.compile(
    r"^\s*\[freeze\]\s*-\s*arc\s*review\b",
    re.IGNORECASE,
)

PUBLIC_REVIEW_DONE_STATES = {
    "public review done",
    "public review not required",
    "approved",
    "not required",
    "done",
}

PUBLIC_REVIEW_IN_PROGRESS_STATES = {
    "public review in progress",
    "in progress",
    "in review",
    "under review",
}

# Matches both `[Ratification-Ready] - Public Review (required)` and the older
# `[Ratification-Ready] - Public Review`; both spellings exist in RVS.
PUBLIC_REVIEW_PATTERN = re.compile(
    r"^\s*\[ratification-ready\]\s*-\s*public\s*review\b",
    re.IGNORECASE,
)

TSC_APPROVAL_APPROVED_STATES = {
    "approved",
    "approval not required",
    "not required",
    "done",
}

TSC_APPROVAL_IN_PROGRESS_STATES = {
    "approval in progress",
    "in progress",
    "in review",
    "under review",
}

# Only the Ratification-Ready TSC Approval subtask counts; the similarly named
# `[Fast-Track] - Notify TSC of Fast-Track Approval` subtask does not match.
TSC_APPROVAL_PATTERN = re.compile(
    r"^\s*\[ratification-ready\]\s*-\s*tsc\s*approval\b",
    re.IGNORECASE,
)

BOD_APPROVAL_APPROVED_STATES = {
    "approved",
    "approval not required",
    "not required",
    "done",
}

BOD_APPROVAL_IN_PROGRESS_STATES = {
    "approval in progress",
    "in progress",
    "in review",
    "under review",
}

# Only the Publication-phase BoD Approval subtask counts. Older ratified specs
# carry a `[Ratification-Ready] - BoD Approval` subtask from a previous workflow
# naming; those specs are no longer on the dashboard.
BOD_APPROVAL_PATTERN = re.compile(
    r"^\s*\[publication\]\s*-\s*bod\s*approval\b",
    re.IGNORECASE,
)

FAST_TRACK_PATTERN = re.compile(r"^\s*\[fast-?track\]", re.IGNORECASE)


def is_fast_track(subtasks):
    """Return True if any subtask is tagged with a `[Fast-Track]` prefix."""
    if not subtasks:
        return False
    for sub in subtasks:
        if not isinstance(sub, dict):
            continue
        sub_fields = sub.get('fields', {}) or {}
        summary = (sub_fields.get('summary') or "").strip()
        if FAST_TRACK_PATTERN.match(summary):
            return True
    return False


def extract_arc_review_status(subtasks):
    """Return the status of the `[Freeze] - ARC Review (required)` subtask.

    Only Freeze-phase ARC Review subtasks are considered — Plan/Development
    ARC Review subtasks are ignored. If a spec has more than one matching
    subtask (e.g. issuetype `ARC Review` plus a duplicate `Approval`),
    prefer an approved status; otherwise return the first match.
    """
    if not subtasks:
        return ""

    found_status = ""
    for sub in subtasks:
        if not isinstance(sub, dict):
            continue
        sub_fields = sub.get('fields', {}) or {}
        summary = (sub_fields.get('summary') or "").strip()
        if not FREEZE_ARC_REVIEW_PATTERN.match(summary):
            continue
        status_name = ((sub_fields.get('status') or {}).get('name') or "").strip()
        if status_name.lower() in ARC_REVIEW_APPROVED_STATES:
            return status_name
        if not found_status:
            found_status = status_name
    return found_status


def extract_public_review_status(subtasks):
    """Return the status of the `[Ratification-Ready] - Public Review` subtask.

    Only Ratification-Ready Public Review subtasks are considered. If a spec has
    more than one matching subtask, prefer a completed status; otherwise return
    the first match.
    """
    if not subtasks:
        return ""

    found_status = ""
    for sub in subtasks:
        if not isinstance(sub, dict):
            continue
        sub_fields = sub.get('fields', {}) or {}
        summary = (sub_fields.get('summary') or "").strip()
        if not PUBLIC_REVIEW_PATTERN.match(summary):
            continue
        status_name = ((sub_fields.get('status') or {}).get('name') or "").strip()
        if status_name.lower() in PUBLIC_REVIEW_DONE_STATES:
            return status_name
        if not found_status:
            found_status = status_name
    return found_status


def extract_tsc_approval_status(subtasks):
    """Return the status of the `[Ratification-Ready] - TSC Approval` subtask.

    If a spec has more than one matching subtask, prefer an approved status;
    otherwise return the first match.
    """
    if not subtasks:
        return ""

    found_status = ""
    for sub in subtasks:
        if not isinstance(sub, dict):
            continue
        sub_fields = sub.get('fields', {}) or {}
        summary = (sub_fields.get('summary') or "").strip()
        if not TSC_APPROVAL_PATTERN.match(summary):
            continue
        status_name = ((sub_fields.get('status') or {}).get('name') or "").strip()
        if status_name.lower() in TSC_APPROVAL_APPROVED_STATES:
            return status_name
        if not found_status:
            found_status = status_name
    return found_status


def extract_bod_approval_status(subtasks):
    """Return the status of the `[Publication] - BoD Approval` subtask.

    If a spec has more than one matching subtask, prefer an approved status;
    otherwise return the first match.
    """
    if not subtasks:
        return ""

    found_status = ""
    for sub in subtasks:
        if not isinstance(sub, dict):
            continue
        sub_fields = sub.get('fields', {}) or {}
        summary = (sub_fields.get('summary') or "").strip()
        if not BOD_APPROVAL_PATTERN.match(summary):
            continue
        status_name = ((sub_fields.get('status') or {}).get('name') or "").strip()
        if status_name.lower() in BOD_APPROVAL_APPROVED_STATES:
            return status_name
        if not found_status:
            found_status = status_name
    return found_status


# Phases whose dashboard group shows its gate(s) apart from a Tasks column. The
# Tasks column is done when every other subtask of that phase is done.
PHASE_TASK_GROUPS = [
    # (status substring, subtask summary prefix, gate patterns)
    ("ratification-ready", "[ratification-ready]", (PUBLIC_REVIEW_PATTERN, TSC_APPROVAL_PATTERN)),
    ("publication", "[publication]", (BOD_APPROVAL_PATTERN,)),
    ("freeze", "[freeze]", (FREEZE_ARC_REVIEW_PATTERN,)),
]

SUBTASK_DONE_STATES = {
    "done",
    "closed",
    "approved",
    "resolved",
    "ar review not required",
    "not required",
}


def is_subtask_done(sub_fields):
    """Return True when a subtask's status is in Jira's done category."""
    status = sub_fields.get('status') or {}
    category = (status.get('statusCategory') or {}).get('key')
    if category:
        return category == 'done'
    return (status.get('name') or "").strip().lower() in SUBTASK_DONE_STATES


def extract_phase_tasks_status(status, subtasks):
    """Return "Done" or "Open" for the non-gate subtasks of the current phase.

    Only Freeze, Ratification-Ready and Publication have a separate Tasks
    column; for other phases, or a phase with no matching subtasks, return "".
    """
    lowered = (status or "").lower()
    for status_key, prefix, gates in PHASE_TASK_GROUPS:
        if status_key in lowered:
            break
    else:
        return ""

    found = False
    for sub in subtasks or []:
        if not isinstance(sub, dict):
            continue
        sub_fields = sub.get('fields', {}) or {}
        summary = (sub_fields.get('summary') or "").strip()
        if not summary.lower().startswith(prefix):
            continue
        if any(gate.match(summary) for gate in gates):
            continue
        found = True
        if not is_subtask_done(sub_fields):
            return "Open"
    return "Done" if found else ""


def normalize_bod_report_value(value):
    text = extract_field_value(value).strip()
    if not text:
        return "No"
    lowered = text.lower()
    if lowered in ["yes", "true", "y", "1"]:
        return "Yes"
    if lowered in ["no", "false", "n", "0"]:
        return "No"
    return text


REQUIRED_FIELDS = [
    "summary",
    "status",
    "updated",
    "created",
    "subtasks",
    "customfield_10037",
    "customfield_10038",
    "customfield_10039",
    "customfield_10040",
    "customfield_10042",
    "customfield_10043",
    "customfield_10136",
    "customfield_11060",
    "customfield_10048",  # Latest Replanning: when the projected dates were last set
    "customfield_10676",  # Category (cascading select)
    "customfield_10244",  # Ratification Plan (Confluence page URL)
    "issuelinks",  # the Develops link to the group that develops the spec
]

# The approval that ends each phase, with its Projection date field. Achieved
# dates are not kept reliably, so the next approval follows the current phase.
NEXT_APPROVAL = [
    ("under development", "Development complete", "customfield_10982"),
    ("under stabilization", "Stabilization approval", "customfield_10984"),
    ("in freeze", "Freeze approval", "customfield_10986"),
    ("in ratification-ready", "TSC ratification", "customfield_10988"),
    ("in publication", "Board ratification", "customfield_10989"),
]
REQUIRED_FIELDS += [field for _, _, field in NEXT_APPROVAL]


# Phase short names for the dashboard's milestone line, by Jira status.
PHASE_STATUSES = [
    ("Planning", "Specification in Planning"),
    ("Development", "Specification Under Development"),
    ("Stabilization", "Specification Under Stabilization"),
    ("Freeze", "Specification in Freeze"),
    ("Ratification-Ready", "Specification in Ratification-Ready"),
    ("Publication", "Specification in Publication"),
]


def encode_dates(pairs):
    """'Planning=2023-07-07;Development=2024-08-28', skipping empty dates."""
    return ";".join(f"{name}={date}" for name, date in pairs if date)


def get_phase_history(first_entered):
    return encode_dates((name, first_entered.get(status, "")) for name, status in PHASE_STATUSES)


def get_projected_phase_ends(fields):
    """Projected date of the approval that ends each phase, from Development on."""
    names = ["Development", "Stabilization", "Freeze", "Ratification-Ready", "Publication"]
    return encode_dates((name, (fields.get(field) or "")[:10])
                        for name, (_, _, field) in zip(names, NEXT_APPROVAL))


# The group that develops a spec, and its Activity Level. The level is set on
# the RVG issue twice a day by riscv-admin/riscv-tech-committee-report, from
# the dates of the group's last Confluence update, mailing list message and
# repository change; those dates are read from the same report's output.csv.
GROUP_ACTIVITY_FIELD = "customfield_10145"  # Activity Level, e.g. "🔵 Active"
GROUP_TYPE_FIELD = "customfield_10085"  # Group Type, e.g. "Task Group (TG)"
ACTIVITY_REPORT_REPO = "riscv-admin/riscv-tech-committee-report"


def get_developing_group_key(fields):
    """The RVG key on the spec's Develops link, or ''."""
    for link in fields.get("issuelinks") or []:
        if (link.get("type") or {}).get("name") != "Develops":
            continue
        other = link.get("inwardIssue") or link.get("outwardIssue") or {}
        if str(other.get("key", "")).startswith("RVG-"):
            return other["key"]
    return ""


def get_groups(jira, keys):
    """{RVG key: {"name", "type", "level"}} for the groups that develop specs."""
    if not keys:
        return {}
    groups = {}
    jql = f"key in ({','.join(sorted(keys))})"
    fields = ",".join(["summary", "status", GROUP_ACTIVITY_FIELD, GROUP_TYPE_FIELD])
    next_page_token = None
    while True:
        response = jira.enhanced_jql(jql=jql, limit=100, nextPageToken=next_page_token, fields=fields)
        for issue in (response or {}).get("issues", []):
            f = issue.get("fields", {})
            status = (f.get("status") or {}).get("name") or ""
            # Drop the emoji: "🔵 Active" -> "Active".
            level = re.sub(r"^\W+", "", (f.get(GROUP_ACTIVITY_FIELD) or {}).get("value") or "")
            groups[issue["key"]] = {
                "name": (f.get("summary") or "").strip(),
                "type": (f.get(GROUP_TYPE_FIELD) or {}).get("value") or "",
                # The report only rates Active groups; an archived group keeps
                # its last level, so show its status instead.
                "level": level if status == "Active" else status,
            }
        next_page_token = (response or {}).get("nextPageToken")
        if not next_page_token:
            return groups


def get_activity_signals(session):
    """{(RVG key, RVS key): "Confluence=...;Mailing list=...;Repository=..."}.

    Read from the latest output.csv release of the activity report. The key
    with an empty RVS is the group's first row, for specs the report does not
    list. A failure returns {} and the dashboard shows the level alone.
    """
    release = _gh_get(session, f"/repos/{ACTIVITY_REPORT_REPO}/releases/latest") or {}
    asset = next((a for a in release.get("assets", []) if a.get("name") == "output.csv"), None)
    if not asset:
        print(f"Warning: no output.csv release in {ACTIVITY_REPORT_REPO}; group activity dates skipped")
        return {}
    try:
        resp = session.get(asset["url"], headers={"Accept": "application/octet-stream"}, timeout=30)
    except requests.RequestException as e:
        print(f"Warning: could not download the activity report: {e}")
        return {}
    if resp.status_code != 200:
        print(f"Warning: activity report download returned HTTP {resp.status_code}")
        return {}
    signals = {}
    for row in csv.DictReader(io.StringIO(resp.text)):
        dates = encode_dates([
            ("Confluence", (row.get("confluence_last_updated") or "")[:10]),
            ("Mailing list", (row.get("groupsio_last_message") or "")[:10]),
            ("Repository", (row.get("develops_github_last_updated") or "")[:10]),
        ])
        group = row.get("issue_key", "")
        spec = (row.get("develops_url") or "").rsplit("/", 1)[-1]
        signals.setdefault((group, spec), dates)
        signals.setdefault((group, ""), dates)
    print(f"Activity report {release.get('tag_name', '')}: dates for "
          f"{len({g for g, _ in signals})} groups")
    return signals


def get_next_approval(status, fields):
    """Return (approval name, projected date) for the approval ending the current phase."""
    lowered = (status or "").lower()
    for status_key, name, field in NEXT_APPROVAL:
        if lowered.endswith(status_key):
            return name, (fields.get(field) or "")[:10]
    return "", ""


def fetch_all_issues(jira, jql, page_size=100):
    issues = []
    fields_param = ",".join(REQUIRED_FIELDS)

    if jira.cloud:
        next_page_token = None
        while True:
            response = jira.enhanced_jql(
                jql=jql,
                limit=page_size,
                nextPageToken=next_page_token,
                fields=fields_param,
            )
            batch = response.get('issues', []) if response else []
            if not batch:
                break

            issues.extend(batch)
            next_page_token = response.get('nextPageToken')
            if not next_page_token:
                break

        return issues

    start = 0
    while True:
        response = jira.jql(jql=jql, start=start, limit=page_size, fields=fields_param)
        batch = response.get('issues', []) if response else []
        if not batch:
            break

        issues.extend(batch)
        start += len(batch)
        total = response.get('total')
        if total is not None and start >= total:
            break

    return issues


def get_changelog_dates(jira, issue_key, status):
    """Read the issue changelog once and return the dates the dashboard needs.

    previous_target / target_changed: the last Target Ratification Quarter change.
    phase_started: the last move into the current status.
    first_entered: status name -> date of the first move into it.
    development_started: the first move into Specification Under Development.
    """
    out = {"previous_target": "", "target_changed": "", "phase_started": "", "development_started": "",
           "first_entered": {}}
    start = 0
    try:
        while True:
            page = jira.get(f"rest/api/3/issue/{issue_key}/changelog",
                            params={"startAt": start, "maxResults": 100}) or {}
            for entry in page.get('values', []):
                created = (entry.get('created') or "")[:10]
                for item in entry.get('items', []):
                    if item.get('fieldId') == 'customfield_10040':
                        out["previous_target"], out["target_changed"] = item.get('fromString') or "", created
                    elif item.get('fieldId') == 'status':
                        if item.get('toString') == status:
                            out["phase_started"] = created
                        out["first_entered"].setdefault(item.get('toString') or "", created)
                        if item.get('toString') == "Specification Under Development" and not out["development_started"]:
                            out["development_started"] = created
            start += len(page.get('values', []))
            if page.get('isLast', True) or not page.get('values'):
                break
    except Exception as exc:
        print(f"Could not read changelog for {issue_key}: {exc}")
    return out


# Function to parse and extract issue details
def parse_issues(issues, github_session=None, jira=None, groups=None, signals=None):
    if github_session is None:
        github_session = make_github_session()
    groups = groups or {}
    signals = signals or {}

    parsed_issues = []
    contribution_cache = {}
    for issue in issues:
        issue_id = issue.get('id')
        issue_key = issue.get('key')
        fields = issue.get('fields', {})

        # Extracting various fields from the issue
        url = "https://riscv.atlassian.net/browse/" + issue_key
        summary = fields.get('summary')
        status = fields.get('status', {}).get('name')
        isa_or_non_isa = (
            fields.get('customfield_10042', {}).get('value') if fields.get('customfield_10042') else "Not Set Yet"
        )
        updated = fields.get('updated')

        # Safely accessing custom fields with a fallback to "Not Planned Yet" if None
        baseline_ratification_quarter = (
            fields.get('customfield_10039', {}).get('value') if fields.get('customfield_10039') else "Not Set Yet"
        )
        plan_ratification_quarter = (
            fields.get('customfield_11060', {}).get('value') if fields.get('customfield_11060') else "Not Set Yet"
        )
        target_ratification_quarter = (
            fields.get('customfield_10040', {}).get('value') if fields.get('customfield_10040') else "Not Set Yet"
        )
        ratification_progress = (
            "Not Set Yet" if fields.get('customfield_10038') is None or fields.get('customfield_10038', {}).get('value') in [None, "Not Set"]
            else fields.get('customfield_10038', {}).get('value')
        )
        previous_ratification_progress = (
            "Not Set Yet" if fields.get('customfield_10136') is None or fields.get('customfield_10136', {}).get('value') in [None, "Not Set"]
            else fields.get('customfield_10136', {}).get('value')
        )
        github = (
            fields.get('customfield_10043', {}) if fields.get('customfield_10043') else "Not Set Yet"
        )
        bod_report = normalize_bod_report_value(fields.get('customfield_10037'))
        arc_review_status = extract_arc_review_status(fields.get('subtasks'))
        public_review_status = extract_public_review_status(fields.get('subtasks'))
        tsc_approval_status = extract_tsc_approval_status(fields.get('subtasks'))
        bod_approval_status = extract_bod_approval_status(fields.get('subtasks'))
        phase_tasks_status = extract_phase_tasks_status(status, fields.get('subtasks'))
        fast_track = "Yes" if is_fast_track(fields.get('subtasks')) else "No"
        dates = get_changelog_dates(jira, issue_key, status) if jira else {}
        next_approval, next_approval_date = get_next_approval(status, fields)
        phase_started = dates.get('phase_started', "")
        # A spec still in Inception has never changed status, so its phase
        # started when the issue was created.
        if not phase_started and status == "Specification Inception":
            phase_started = (fields.get('created') or "")[:10]

        # Resolve the last real code contribution from the spec's GitHub link.
        github_url = str(github).strip() if github and github != "Not Set Yet" else ""
        if github_url in contribution_cache:
            last_contribution, last_contribution_source = contribution_cache[github_url]
        elif github_url:
            last_contribution, last_contribution_source = get_last_contribution(
                github_url, github_session
            )
            contribution_cache[github_url] = (last_contribution, last_contribution_source)
        else:
            last_contribution, last_contribution_source = "", ""

        group_key = get_developing_group_key(fields)
        group = groups.get(group_key, {})
        group_signals = signals.get((group_key, issue_key)) or signals.get((group_key, ""), "")

        # Collect issue information
        parsed_issues.append({
            'URL': url,
            'ID': issue_id,
            'Key': issue_key,
            'Summary': summary,
            'Status': status,
            'BoD Report': bod_report,
            'ARC Review Status': arc_review_status,
            'Public Review Status': public_review_status,
            'TSC Approval Status': tsc_approval_status,
            'BoD Approval Status': bod_approval_status,
            'Phase Tasks Status': phase_tasks_status,
            'Fast Track': fast_track,
            'Updated': updated,
            'GitHub': github,
            'ISA or NON-ISA': isa_or_non_isa,
            'Baseline Ratification Quarter': baseline_ratification_quarter,
            'Plan Ratification Quarter': plan_ratification_quarter,
            'Target Ratification Quarter': target_ratification_quarter,
            'Previous Target Ratification Quarter': dates.get('previous_target', ""),
            'Target Changed': dates.get('target_changed', ""),
            'Phase Started': phase_started,
            'Development Started': dates.get('development_started', ""),
            'Next Approval': next_approval,
            'Next Approval Date': next_approval_date,
            'Latest Replanning': (fields.get('customfield_10048') or "")[:10],
            'Phase History': get_phase_history(dates.get('first_entered', {})),
            'Projected Phase Ends': get_projected_phase_ends(fields),
            'Ratification Progress': ratification_progress,
            'Previous Ratification Progress': previous_ratification_progress,
            'Last Contribution': last_contribution,
            'Last Contribution Source': last_contribution_source,
            'Group Key': group_key,
            'Group': group.get('name', ''),
            'Group Type': group.get('type', ''),
            'Group Activity Level': group.get('level', ''),
            'Group Activity Signals': group_signals if group_key else '',
            'Category': (fields.get('customfield_10676') or {}).get('value') or '',
            'Ratification Plan': (fields.get('customfield_10244') or '').strip(),
        })
    return parsed_issues

COMPLETION_DATE_FIELD = "customfield_10057"


def get_bod_approval_dates(jira, keys):
    """Return {spec key: date} the Board approved each spec: the Completion Date
    of its `[Publication] - BoD Approval` subtask, else the day it was resolved.
    Specs without such a subtask are left out.
    """
    dates = {}
    if not keys:
        return dates
    jql = (f'parent in ({",".join(keys)}) AND summary ~ "\\"BoD Approval\\"" ORDER BY key')
    next_page_token = None
    while True:
        response = jira.enhanced_jql(jql=jql, limit=100, nextPageToken=next_page_token,
                                     fields=f"summary,parent,resolutiondate,{COMPLETION_DATE_FIELD}") or {}
        for sub in response.get('issues', []):
            fields = sub.get('fields', {}) or {}
            if not BOD_APPROVAL_PATTERN.match(fields.get('summary') or ""):
                continue
            parent = (fields.get('parent') or {}).get('key')
            date = (fields.get(COMPLETION_DATE_FIELD) or fields.get('resolutiondate') or "")[:10]
            if parent and date:
                dates[parent] = max(dates.get(parent, ""), date)
        next_page_token = response.get('nextPageToken')
        if not next_page_token:
            break
    return dates


def write_ratified_this_year(jira, path="ratified.json"):
    """Write the specs ratified this calendar year to ratified.json.

    The CSV leaves ratified specs out, so the dashboard reads this count from a
    separate file. A spec counts when its status moved to Specification Ratified
    this year (status history), not by the Actual BoD Ratification field, which
    is also filled on some Cancelled specs. Its date is the day the Board
    ratified it, from the `[Publication] - BoD Approval` subtask; the move to
    Specification Ratified is used only when that subtask has no date.
    """
    year = datetime.now().year
    jql = ('project = RVS AND issuetype = Specification AND '
           'status changed to "Specification Ratified" during (startOfYear(), now()) ORDER BY key')
    specs = []
    issues = fetch_all_issues(jira, jql)
    bod_dates = get_bod_approval_dates(jira, [issue.get('key') for issue in issues if issue.get('key')])
    for issue in issues:
        key = issue.get('key')
        fields = issue.get('fields', {})
        status = (fields.get('status') or {}).get('name') or ""
        dates = get_changelog_dates(jira, key, status)
        specs.append({
            'key': key,
            'summary': fields.get('summary') or "",
            'date': bod_dates.get(key) or dates.get('first_entered', {}).get("Specification Ratified", ""),
        })
    specs.sort(key=lambda spec: spec['date'])
    with open(path, 'w') as fh:
        json.dump({'year': year, 'count': len(specs), 'specs': specs}, fh, indent=1)
    print(f"{len(specs)} specs ratified in {year} -> {path}")


PUBLIC_REVIEW_FIELDS = f"summary,status,created,duedate,resolutiondate,parent,{COMPLETION_DATE_FIELD}"


def parse_public_review(sub):
    """One `[Ratification-Ready] - Public Review` subtask as a review record,
    or None for any other subtask.

    The review opens when the subtask is created, is due on its Due date, and
    closed on its Completion Date (else the day it was resolved) once done.
    """
    fields = sub.get('fields', {}) or {}
    if not PUBLIC_REVIEW_PATTERN.match(fields.get('summary') or ""):
        return None
    parent = fields.get('parent') or {}
    parent_fields = parent.get('fields', {}) or {}
    status = ((fields.get('status') or {}).get('name') or "").strip()
    done = status.lower() in PUBLIC_REVIEW_DONE_STATES
    closed = (fields.get(COMPLETION_DATE_FIELD) or fields.get('resolutiondate') or "")[:10] if done else ""
    return {
        'key': sub.get('key') or "",
        'spec': parent.get('key') or "",
        'summary': (parent_fields.get('summary') or "").strip(),
        'spec_status': ((parent_fields.get('status') or {}).get('name') or ""),
        'status': status,
        'done': done,
        'opened': (fields.get('created') or "")[:10],
        'due': (fields.get('duedate') or "")[:10],
        'closed': closed,
    }


def latest_review_by_spec(reviews):
    """{spec key: its most recently opened public review}."""
    latest = {}
    for review in reviews:
        current = latest.get(review['spec'])
        if current is None or review['opened'] > current['opened']:
            latest[review['spec']] = review
    return latest


def get_public_reviews(jira):
    """Every public review in RVS, ratified specs included, oldest first.

    The CSV leaves ratified specs out, so the reviews are read from their
    subtasks directly, and each spec's GitHub link is looked up separately.
    """
    jql = ('project = RVS AND issuetype in subTaskIssueTypes() AND '
           'summary ~ "\\"Public Review\\"" ORDER BY created ASC')
    reviews = []
    next_page_token = None
    while True:
        response = jira.enhanced_jql(jql=jql, limit=100, nextPageToken=next_page_token,
                                     fields=PUBLIC_REVIEW_FIELDS) or {}
        for sub in response.get('issues', []):
            review = parse_public_review(sub)
            if review:
                reviews.append(review)
        next_page_token = response.get('nextPageToken')
        if not next_page_token:
            break

    links = {}
    keys = sorted({review['spec'] for review in reviews if review['spec']})
    for start in range(0, len(keys), 50):
        for issue in fetch_all_issues(jira, f'key in ({",".join(keys[start:start + 50])})'):
            github = (issue.get('fields', {}) or {}).get('customfield_10043')
            links[issue.get('key')] = str(github).strip() if github else ""
    for review in reviews:
        review['github'] = links.get(review['spec'], "")
    return reviews


def write_public_reviews(reviews, path="public-reviews.json"):
    """Write every public review to public-reviews.json for the review hub."""
    with open(path, 'w') as fh:
        json.dump({'count': len(reviews), 'reviews': reviews}, fh, indent=1)
    print(f"{len(reviews)} public reviews -> {path}")


def get_data_from_jira(jira_token, jira_email):
    """
    Fetch data from JIRA with the given JIRA_TOKEN and JQL (JIRA Query Language)
    and write the data to a CSV file.

    Parameters:
    jira_token (str): The JIRA token used for authentication.
    """
    print("Fetching data from JIRA...")
    jira = Jira(
        url="https://riscv.atlassian.net",
        username=jira_email,
        password=jira_token,
        cloud=True
    )

    # JQL query to fetch required issues
    jql = ('project = RVS AND '
           'issuetype not in subTaskIssueTypes() AND '
           'status NOT IN ("Specification Ratified", "Specification Not Ratified") '
           'ORDER BY priority DESC, updated DESC')

    # Extract issues from the JSON data
    issues = fetch_all_issues(jira, jql)
    github_session = make_github_session()
    group_keys = {get_developing_group_key(issue.get('fields', {})) for issue in issues} - {""}
    groups = get_groups(jira, group_keys)
    signals = get_activity_signals(github_session)
    parsed_issues = parse_issues(issues, github_session=github_session, jira=jira,
                                 groups=groups, signals=signals)
    write_ratified_this_year(jira)
    public_reviews = get_public_reviews(jira)
    write_public_reviews(public_reviews)
    review_for = latest_review_by_spec(public_reviews)

    # Generating the CSV filename with current date and time
    print("Generating csv file...")
    csv_filename = f"specs_{datetime.now().strftime('%Y%m%d_%H%M%S')}.csv"

    # Open (or create) a CSV file and write data to it
    with open(csv_filename, 'w', newline='') as file:
        writer = csv.writer(file, quotechar="'", quoting=csv.QUOTE_MINIMAL)
        # Writing the header row
        writer.writerow([
            'Jira URL',
            'Summary',
            'Status',
            'BoD Report',
            'ARC Review Status',
            'Public Review Status',
            'TSC Approval Status',
            'BoD Approval Status',
            'Phase Tasks Status',
            'Fast Track',
            'Updated',
            'ISA or NON-ISA?',
            'GitHub',
            'Baseline Ratification Quarter',
            'Target Ratification Quarter',
            'Ratification Progress',
            'Previous Ratification Progress',
            'Last Contribution',
            'Last Contribution Source',
            'Plan Ratification Quarter',
            'Previous Target Ratification Quarter',
            'Target Changed',
            'Phase Started',
            'Development Started',
            'Next Approval',
            'Next Approval Date',
            'Latest Replanning',
            'Phase History',
            'Projected Phase Ends',
            'Group Key',
            'Group',
            'Group Type',
            'Group Activity Level',
            'Group Activity Signals',
            'Category',
            'Ratification Plan',
            'Public Review Opened',
            'Public Review Due',
            'Public Review Closed'
        ])

        # Writing each issue to the CSV file
        for issue in parsed_issues:
            review = review_for.get(issue['URL'].rsplit('/', 1)[-1], {})
            writer.writerow([
                issue['URL'],
                issue['Summary'],
                issue['Status'],
                issue['BoD Report'],
                issue['ARC Review Status'],
                issue['Public Review Status'],
                issue['TSC Approval Status'],
                issue['BoD Approval Status'],
                issue['Phase Tasks Status'],
                issue['Fast Track'],
                issue['Updated'],
                issue['ISA or NON-ISA'],
                issue['GitHub'],
                issue['Baseline Ratification Quarter'],
                issue['Target Ratification Quarter'],
                issue['Ratification Progress'],
                issue['Previous Ratification Progress'],
                issue['Last Contribution'],
                issue['Last Contribution Source'],
                issue['Plan Ratification Quarter'],
                issue['Previous Target Ratification Quarter'],
                issue['Target Changed'],
                issue['Phase Started'],
                issue['Development Started'],
                issue['Next Approval'],
                issue['Next Approval Date'],
                issue['Latest Replanning'],
                issue['Phase History'],
                issue['Projected Phase Ends'],
                issue['Group Key'],
                issue['Group'],
                issue['Group Type'],
                issue['Group Activity Level'],
                issue['Group Activity Signals'],
                issue['Category'],
                issue['Ratification Plan'],
                review.get('opened', ""),
                review.get('due', ""),
                review.get('closed', "")
            ])

    print(f"Data successfully written to {csv_filename}")


def get_csv_content(csv_filepath):
    """
    Read a CSV file and return its content as a list of rows.

    Parameters:
    csv_filepath (str): The path to the CSV file.

    Returns:
    list: List of rows from the CSV file.
    """
    with open(csv_filepath, 'r') as csv_file:
        csv_reader = csv.reader(csv_file, quotechar="'")
        return list(csv_reader)


def read_csv_file(file_path):
    """
    Function to read a CSV file and return its content as a list of rows.

    Parameters:
    file_path (str): The path to the CSV file.

    Returns:
    list: List of rows from the CSV file.
    """
    with open(file_path, 'r') as csv_file:
        csv_reader = csv.reader(csv_file)
        return list(csv_reader)


def main():
    """
    The main function to run the whole script.
    """
    # Check for both JIRA_TOKEN and JIRA_EMAIL environment variables
    if not os.getenv('JIRA_EMAIL'):
        raise EnvironmentError("""
            Error: Required environment variable is not set.
            Please check that you have set the following environment variable:
            - JIRA_EMAIL
        """)

    if not os.getenv('JIRA_TOKEN'):
        raise EnvironmentError("""
            Error: Required environment variable is not set.
            Please check that you have set the following environment variable:
            - JIRA_TOKEN
        """)

    # Fetch data from JIRA and write to CSV
    get_data_from_jira(os.getenv('JIRA_TOKEN'), os.getenv('JIRA_EMAIL'))


if __name__ == '__main__':
    main()
