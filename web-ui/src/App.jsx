import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toPng } from "html-to-image";
import Papa from "papaparse";
import {
  IconCamera,
  IconMessage,
  IconChevronDown,
  IconDownload,
  IconExternal,
  IconFilter,
  IconMenu,
  IconPrinter,
} from "./Icons.jsx";

const LOCAL_CSV_URL =
  typeof __LOCAL_CSV_URL__ === "string" ? __LOCAL_CSV_URL__ : "";

const WORKFLOW_PHASES = [
  "Inception",
  "Planning",
  "Development",
  "Stabilization",
  "Freeze",
  "Ratification-Ready",
  "Specification in Publication",
];

const DISPLAY_PHASES = [
  "Planning",
  "Development",
  "Stabilization",
  "Freeze",
  "Ratification-Ready",
  "Specification in Publication",
];

// CSS class carrying a phase colour (--ph), shared by the table and the summary
// dialog: "Specification in Publication" -> "ph-publication".
function phaseClass(phase) {
  const name = phase === "Specification in Publication" ? "Publication" : String(phase || "");
  return name ? `ph-${name.toLowerCase().replace(/[^a-z]+/g, "-")}` : "";
}

function normalizeStatus(value) {
  if (!value) return "";
  const v = String(value);
  const lower = v.toLowerCase();

  if (lower.includes("ratification-ready") || lower.includes("rat-ready")) {
    return "Ratification-Ready";
  }
  if (lower.includes("specification in publication") || lower.includes("publication")) {
    return "Specification in Publication";
  }
  if (lower.includes("freeze")) return "Freeze";
  if (lower.includes("stabilization")) return "Stabilization";
  if (lower.includes("under development") || lower.includes("development")) {
    return "Development";
  }
  if (lower.includes("planning")) return "Planning";
  if (lower.includes("inception")) return "Inception";
  if (lower.includes("cancelled")) return "Cancelled";

  return v;
}

function calculateProgress(status) {
  if (!status) {
    return { currentPhase: "", nextPhase: "" };
  }

  const normalized = normalizeStatus(status);
  const idx = WORKFLOW_PHASES.indexOf(normalized);
  if (idx === -1) {
    return { currentPhase: normalized, nextPhase: "" };
  }

  const nextPhase = idx + 1 < WORKFLOW_PHASES.length ? WORKFLOW_PHASES[idx + 1] : "Ratified";
  return { currentPhase: normalized, nextPhase };
}

const ARC_REVIEW_APPROVED_STATES = new Set([
  "approved",
  "ar approved",
  "ar review not required",
  "approval not required",
  "not required",
  "done",
]);

const ARC_REVIEW_IN_PROGRESS_STATES = new Set([
  "approval in progress",
  "in progress",
  "in review",
  "under review",
  "ar review in progress",
]);

const PUBLIC_REVIEW_DONE_STATES = new Set([
  "public review done",
  "public review not required",
  "approved",
  "not required",
  "done",
]);

const PUBLIC_REVIEW_IN_PROGRESS_STATES = new Set([
  "public review in progress",
  "in progress",
  "in review",
  "under review",
]);

const TSC_APPROVAL_APPROVED_STATES = new Set([
  "approved",
  "approval not required",
  "not required",
  "done",
]);

const TSC_APPROVAL_IN_PROGRESS_STATES = new Set([
  "approval in progress",
  "in progress",
  "in review",
  "under review",
]);

const BOD_APPROVAL_APPROVED_STATES = new Set([
  "approved",
  "approval not required",
  "not required",
  "done",
]);

const BOD_APPROVAL_IN_PROGRESS_STATES = new Set([
  "approval in progress",
  "in progress",
  "in review",
  "under review",
]);

function getBodApprovalState(row) {
  const raw = String(row.bodApprovalStatus || "").trim();
  const lowered = raw.toLowerCase();

  if (BOD_APPROVAL_APPROVED_STATES.has(lowered)) {
    return { kind: "completed", label: raw };
  }
  if (BOD_APPROVAL_IN_PROGRESS_STATES.has(lowered)) {
    return { kind: "in-progress", label: raw };
  }
  return { kind: "upcoming", label: raw || "Not Started" };
}

function getTscApprovalState(row) {
  const raw = String(row.tscApprovalStatus || "").trim();
  const lowered = raw.toLowerCase();

  if (TSC_APPROVAL_APPROVED_STATES.has(lowered)) {
    return { kind: "completed", label: raw };
  }
  if (TSC_APPROVAL_IN_PROGRESS_STATES.has(lowered)) {
    return { kind: "in-progress", label: raw };
  }
  return { kind: "upcoming", label: raw || "Not Started" };
}

function getPublicReviewState(row) {
  const raw = String(row.publicReviewStatus || "").trim();
  const lowered = raw.toLowerCase();

  if (PUBLIC_REVIEW_DONE_STATES.has(lowered)) {
    return { kind: "completed", label: raw };
  }
  if (PUBLIC_REVIEW_IN_PROGRESS_STATES.has(lowered)) {
    return { kind: "in-progress", label: raw };
  }
  return { kind: "upcoming", label: raw || "Not Started" };
}

function getArcReviewState(row) {
  const raw = String(row.arcReviewStatus || "").trim();
  const lowered = raw.toLowerCase();

  if (ARC_REVIEW_APPROVED_STATES.has(lowered)) {
    return { kind: "completed", label: raw };
  }
  if (ARC_REVIEW_IN_PROGRESS_STATES.has(lowered)) {
    return { kind: "in-progress", label: raw };
  }
  return { kind: "upcoming", label: raw || "Not Started" };
}

// Ordering requested for the dashboard: specs furthest along the lifecycle
// float to the top. Within Ratification-Ready, a completed TSC Approval comes
// first, then a TSC vote in progress, then the same ordering for Public Review
// (completed, in progress, "not started"); within Freeze, the same ordering
// applies to the ARC review. Lower rank sorts first.
function getPhaseSortRank(row) {
  const phase = row.currentPhase;
  if (phase === "Specification in Publication") {
    const bod = getBodApprovalState(row).kind;
    if (bod === "completed") return 0; // Publication with BoD approval
    if (bod === "in-progress") return 1; // Publication with BoD approval running
    return 2; // Publication with pending tasks and BoD approval
  }
  if (phase === "Ratification-Ready") {
    const tsc = getTscApprovalState(row).kind;
    if (tsc === "completed") return 3; // Rat-Ready with TSC approval
    if (tsc === "in-progress") return 4; // Rat-Ready with TSC vote running
    const pr = getPublicReviewState(row).kind;
    if (pr === "completed") return 5; // Rat-Ready with Public Review done
    if (pr === "in-progress") return 6; // Rat-Ready with Public Review running
    return 7; // Rat-Ready with pending tasks and Public Review
  }
  if (phase === "Freeze") {
    const arc = getArcReviewState(row).kind;
    if (arc === "completed") return 8; // Freeze with ARC approval
    if (arc === "in-progress") return 9; // Freeze with pending ARC review
    return 10; // Freeze with pending tasks and ARC review
  }
  if (phase === "Stabilization") return 11;
  if (phase === "Development") return 12;
  if (phase === "Planning") return 13;
  return 14;
}

function isBodReport(value) {
  if (value === null || value === undefined) return false;
  const normalized = String(value).trim().toLowerCase();
  if (!normalized) return false;
  if (["yes", "true", "y", "1"].includes(normalized)) return true;
  if (["no", "false", "n", "0"].includes(normalized)) return false;
  return normalized.includes("yes");
}

function normalizeProgressClass(value) {
  const normalized = String(value || "").trim().toLowerCase().replace(/\s+/g, "-");
  if (!normalized) return "";
  return normalized;
}

function parseQuarter(value) {
  if (!value) return { year: 9999, qtr: 9 };
  const text = String(value).trim();
  const match = text.match(/(\d{2,4})\D*([1-4])/);
  if (!match) return { year: 9999, qtr: 9 };
  let year = parseInt(match[1], 10);
  if (year < 100) year += 2000;
  const qtr = parseInt(match[2], 10);
  return { year, qtr };
}

function isSetQuarter(value) {
  const text = String(value || "").trim().toLowerCase();
  return text !== "" && !text.startsWith("not set");
}

// Quarters between the phase plan and the target (positive = behind plan).
function quarterSlip(plan, target) {
  if (!isSetQuarter(plan) || !isSetQuarter(target)) return null;
  const p = parseQuarter(plan);
  const t = parseQuarter(target);
  if (p.year === 9999 || t.year === 9999) return null;
  return (t.year * 4 + t.qtr) - (p.year * 4 + p.qtr);
}

function slipText(slip, reference) {
  if (slip <= 0) return `Projected is on or ahead of ${reference}`;
  return `Projected is ${slip} quarter${slip === 1 ? "" : "s"} behind ${reference}`;
}

// Same rule as Ratification Progress, measured from the original commitment.
function baselineStatus(row) {
  const slip = quarterSlip(row.plannedQuarter, row.trendingQuarter);
  if (slip === null) return { label: "Not Set", className: "status-cell not-set", rowClass: "" };
  const title = slipText(slip, "Baseline");
  if (slip <= 0) return { label: "On Track", className: "status-cell on-track", rowClass: "on-track", title };
  const label = `${slip === 1 ? "Exposed" : "Late"} (${slip}Q)`;
  const rowClass = slip === 1 ? "exposed" : "late";
  return { label, className: `status-cell ${rowClass}`, rowClass, title };
}

const TREND_WINDOW_DAYS = 90;

function AboutLink({ onOpen, label, light = false }) {
  return (
    <button
      type="button"
      className={`about-trend-link${light ? " light" : ""}`}
      aria-label={label}
      title={label}
      onClick={onOpen}
    >
      ⓘ
    </button>
  );
}

// Direction of the last Projected change, if it happened in the last 90 days.
function projectedTrend(row, now = new Date()) {
  const slip = quarterSlip(row.previousTrendingQuarter, row.trendingQuarter);
  const changed = row.targetChanged ? new Date(row.targetChanged) : null;
  const recent = changed && !Number.isNaN(changed.getTime()) &&
    (now - changed) / 86400000 <= TREND_WINDOW_DAYS;
  if (slip === null || slip === 0 || !recent) {
    return { label: "→", name: "Steady", className: "trend-steady", title: "Steady: no change to Projected in the last 90 days" };
  }
  const title = `Projected moved from ${row.previousTrendingQuarter} to ${row.trendingQuarter} on ${row.targetChanged}`;
  if (slip > 0) return { label: "↓", name: "Slipping", className: "trend-slipping", title: `Slipping: ${title}` };
  return { label: "↑", name: "Improving", className: "trend-improving", title: `Improving: ${title}` };
}

const BASELINE_QUARTER_TITLE =
  "Original commitment, set when the Ratification Plan was approved. It never changes.";
const PROJECTED_QUARTER_TITLE =
  "Today's forecast. It moves every time the specification is replanned.";

// The ratification quarters as a small timeline: Baseline, then a dashed line
// to Projected (the forecast). Under Baseline is how far Projected has moved
// from it; under Projected, the direction it last moved (Trend).
const QUARTER_POINTS = [
  ["baseline", "Baseline", "planned", BASELINE_QUARTER_TITLE],
  ["projected", "Projected", "current forecast", PROJECTED_QUARTER_TITLE],
];

// What a point tells: the Baseline status colours the quarter and a small note
// under it says it ("late 2Q"); under Projected the note is the Trend.
function quarterReading(row, id) {
  if (id === "baseline") {
    const vs = baselineStatus(row);
    // "Late (2Q)" -> "late 2Q"
    const note = vs.label.toLowerCase().replace(/(\d+)q/, "$1Q").replace(/[()]/g, "");
    return { tone: vs.rowClass, note, title: vs.title && `vs Baseline: ${vs.title}` };
  }
  return { trend: projectedTrend(row) };
}

function QuarterTimeline({ row, onTrend }) {
  const values = [row.plannedQuarter, row.trendingQuarter];
  return (
    <div className="quarter-timeline">
      {QUARTER_POINTS.map(([id, name, note, title], i) => {
        const quarter = String(values[i] || "").trim();
        const set = /^\d\dQ[1-4]$/.test(quarter);
        const reading = quarterReading(row, id);
        const tips = [`${name} (${note}): ${set ? quarter : "not set"}. ${title}`];
        if (reading.title) tips.push(reading.title);
        if (reading.trend) tips.push(`Trend: ${reading.trend.title}`);
        return (
          <span
            key={id}
            className={`qt-point qt-${id}${set ? "" : " qt-unset"}`}
            title={tips.join("\n")}
          >
            <span className={`qt-quarter${set && reading.tone ? ` qt-tone-${reading.tone}` : ""}`}>
              {set ? quarter : "—"}
            </span>
            {reading.trend ? (
              <span className={`qt-note ${reading.trend.className}`} aria-label={`Trend: ${reading.trend.name}`}>
                {reading.trend.label} {reading.trend.name.toLowerCase()}
              </span>
            ) : (
              <span className={`qt-note${reading.tone ? ` qt-tone-${reading.tone}` : ""}`}>
                {set ? reading.note : ""}
              </span>
            )}
            {id === "baseline" && row.ratificationPlan ? (
              <a
                className="qt-dot qt-dot-action"
                href={row.ratificationPlan}
                target="_blank"
                rel="noreferrer"
                aria-label="Open the Ratification Plan"
                title="Open the Ratification Plan"
              />
            ) : id === "projected" && onTrend ? (
              <button
                type="button"
                className="qt-dot qt-dot-action"
                onClick={onTrend}
                aria-label={`Why ${reading.trend.name.toLowerCase()}?`}
                title={`Why ${reading.trend.name.toLowerCase()}?`}
              />
            ) : (
              <span className="qt-dot" />
            )}
          </span>
        );
      })}
    </div>
  );
}

const DAY_MS = 86400000;

// What makes a spec steady, slipping or improving, in words.
function trendReasons(row, now = new Date()) {
  const trend = projectedTrend(row, now);
  const from = row.previousTrendingQuarter;
  const to = row.trendingQuarter;
  const slip = quarterSlip(from, to);
  const changed = row.targetChanged ? new Date(row.targetChanged) : null;
  const days = changed && !Number.isNaN(changed.getTime()) ? Math.floor((now - changed) / DAY_MS) : null;
  const ago = days === null ? "" : ` (${days} day${days === 1 ? "" : "s"} ago)`;
  const quarters = (n) => `${Math.abs(n)} quarter${Math.abs(n) === 1 ? "" : "s"}`;
  const reasons = [];
  if (!isSetQuarter(to)) {
    reasons.push("Projected is not set, so there is nothing to follow yet.");
  } else if (trend.name === "Slipping") {
    reasons.push(`Projected moved later, from ${from} to ${to} (${quarters(slip)}), on ${row.targetChanged}${ago}.`);
    reasons.push(`That change is inside the last ${TREND_WINDOW_DAYS} days.`);
  } else if (trend.name === "Improving") {
    reasons.push(`Projected moved earlier, from ${from} to ${to} (${quarters(slip)}), on ${row.targetChanged}${ago}.`);
    reasons.push(`That change is inside the last ${TREND_WINDOW_DAYS} days.`);
  } else if (slip === null || !changed) {
    reasons.push(`Projected has been ${to} since it was set; no earlier value is recorded.`);
  } else if (slip === 0) {
    reasons.push(`The last change${row.targetChanged ? `, on ${row.targetChanged}${ago},` : ""} kept Projected in ${to}.`);
  } else {
    reasons.push(
      `Projected last moved ${slip > 0 ? "later" : "earlier"}, from ${from} to ${to}, on ${row.targetChanged}${ago}. ` +
      `That is more than ${TREND_WINDOW_DAYS} days ago, so it no longer counts.`
    );
  }
  if (row.latestReplanning) {
    reasons.push(`The plan was last replanned on ${row.latestReplanning}.`);
  }
  const vs = baselineStatus(row);
  if (vs.title) reasons.push(`${vs.title} (${row.plannedQuarter}).`);
  return { trend, reasons };
}

function TrendDialog({ row, onClose }) {
  const dialogRef = useRef(null);

  useEffect(() => {
    const onKey = (event) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    dialogRef.current?.focus();
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const { trend, reasons } = trendReasons(row);
  const facts = [
    ["Baseline", row.plannedQuarter, BASELINE_QUARTER_TITLE],
    ["Projected", row.trendingQuarter, PROJECTED_QUARTER_TITLE],
    ["Previous Projected", row.previousTrendingQuarter, "The Projected quarter before the last change."],
    ["Projected changed", row.targetChanged, "When Projected last changed."],
    ["Latest replanning", row.latestReplanning, "When the projected dates were last set."],
  ];

  return (
    <div className="summary-overlay" onClick={onClose}>
      <div
        className="summary-dialog trend-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="trend-dialog-title"
        tabIndex={-1}
        ref={dialogRef}
        onClick={(event) => event.stopPropagation()}
      >
        <button type="button" className="summary-close" onClick={onClose} aria-label="Close">
          ×
        </button>
        <h2 id="trend-dialog-title">
          {row.summary} <span className="summary-key">{specKeyOf(row)}</span>
        </h2>
        <p className="trend-verdict">
          <span className={`qt-note ${trend.className}`}>{trend.label} {trend.name.toLowerCase()}</span>
        </p>
        <ul className="trend-reasons">
          {reasons.map((text) => <li key={text}>{text}</li>)}
        </ul>
        <table className="activity-sources">
          <tbody>
            {facts.map(([label, value, about]) => (
              <tr key={label}>
                <th scope="row" title={about}>{label}</th>
                <td>{String(value || "").trim() || "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="summary-meta">
          Trend follows the last change to Projected. A move to a later quarter in the last {TREND_WINDOW_DAYS} days
          is slipping, a move to an earlier quarter is improving, and anything else is steady.
          {row.ratificationPlan ? (
            <>
              {" "}
              <a href={row.ratificationPlan} target="_blank" rel="noreferrer">Ratification Plan</a>
            </>
          ) : null}
          {row.jiraUrl ? (
            <>
              {" · "}
              <a href={row.jiraUrl} target="_blank" rel="noreferrer">Jira</a>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function getCurrentQuarter(date = new Date()) {
  const month = date.getMonth() + 1;
  return Math.ceil(month / 3);
}

function getDaysLeftInQuarter(date = new Date()) {
  const currentQuarter = getCurrentQuarter(date);
  let endOfQuarter;
  switch (currentQuarter) {
    case 1:
      endOfQuarter = new Date(date.getFullYear(), 2, 31);
      break;
    case 2:
      endOfQuarter = new Date(date.getFullYear(), 5, 30);
      break;
    case 3:
      endOfQuarter = new Date(date.getFullYear(), 8, 30);
      break;
    case 4:
    default:
      endOfQuarter = new Date(date.getFullYear(), 11, 31);
      break;
  }
  const timeDiff = endOfQuarter - date;
  return Math.ceil(timeDiff / (1000 * 60 * 60 * 24));
}

function getYearProgressFraction(date = new Date()) {
  const startOfYear = new Date(date.getFullYear(), 0, 1);
  const startOfNextYear = new Date(date.getFullYear() + 1, 0, 1);
  const elapsed = date - startOfYear;
  const total = startOfNextYear - startOfYear;
  return Math.min(Math.max(elapsed / total, 0), 1);
}

function getQuarterEndFractionOfYear(quarter, year = new Date().getFullYear()) {
  const startOfYear = new Date(year, 0, 1);
  const startOfNextYear = new Date(year + 1, 0, 1);
  const quarterEndMonths = { 1: 2, 2: 5, 3: 8, 4: 11 };
  const quarterEndDays = { 1: 31, 2: 30, 3: 30, 4: 31 };
  const endOfQuarter = new Date(
    year,
    quarterEndMonths[quarter],
    quarterEndDays[quarter],
    23,
    59,
    59,
    999,
  );
  return (endOfQuarter - startOfYear) / (startOfNextYear - startOfYear);
}

function getDaysLeftInYear(date = new Date()) {
  const endOfYear = new Date(date.getFullYear(), 11, 31);
  const timeDiff = endOfYear - date;
  return Math.max(Math.ceil(timeDiff / (1000 * 60 * 60 * 24)), 0);
}

function getDaysLeftInMonth(date = new Date()) {
  const lastDay = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
  return Math.max(lastDay - date.getDate(), 0);
}

function formatMonthDay(date = new Date()) {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
  }).format(date);
}

function formatFilenameTimestamp(date) {
  const pad = (value) => String(value).padStart(2, "0");
  return (
    date.getFullYear() +
    "-" +
    pad(date.getMonth() + 1) +
    "-" +
    pad(date.getDate()) +
    "_" +
    pad(date.getHours()) +
    "-" +
    pad(date.getMinutes()) +
    "-" +
    pad(date.getSeconds())
  );
}

function addResizers(table) {
  if (!table) return;
  const cols = table.querySelectorAll("th");
  cols.forEach((col) => {
    if (col.querySelector(".resizer")) return;
    const resizer = document.createElement("div");
    resizer.className = "resizer";
    col.appendChild(resizer);
    resizer.addEventListener("mousedown", initResize);
  });
}

let startX = 0;
let startWidth = 0;
let activeColumn = null;

function initResize(e) {
  activeColumn = e.target.parentElement;
  startX = e.clientX;
  startWidth = parseInt(window.getComputedStyle(activeColumn).width, 10);
  document.documentElement.addEventListener("mousemove", doResize);
  document.documentElement.addEventListener("mouseup", stopResize);
}

function doResize(e) {
  if (!activeColumn) return;
  activeColumn.style.width = startWidth + e.clientX - startX + "px";
}

function stopResize() {
  document.documentElement.removeEventListener("mousemove", doResize);
  document.documentElement.removeEventListener("mouseup", stopResize);
  activeColumn = null;
}

function normalizeRow(raw) {
  const status = raw["Status"] || "";
  const planned = raw["Baseline Ratification Quarter"] || raw["Planned Ratification Quarter"] || "";
  const trending = raw["Target Ratification Quarter"] || raw["Trending Ratification Quarter"] || "";
  const bodReport = raw["BoD Report"] || "";
  const { currentPhase, nextPhase } = calculateProgress(status);

  return {
    jiraUrl: raw["Jira URL"] || "",
    summary: raw["Summary"] || "",
    status,
    updated: raw["Updated"] || "",
    isaOrNonIsa: raw["ISA or NON-ISA?"] || "",
    plannedQuarter: planned,
    trendingQuarter: trending,
    previousTrendingQuarter: raw["Previous Target Ratification Quarter"] || "",
    targetChanged: raw["Target Changed"] || "",
    previousRatificationProgress: raw["Previous Ratification Progress"] || "",
    github: raw["GitHub"] || "",
    bodReport,
    bodFlag: isBodReport(bodReport),
    arcReviewStatus: raw["ARC Review Status"] || "",
    publicReviewStatus: raw["Public Review Status"] || "",
    tscApprovalStatus: raw["TSC Approval Status"] || "",
    bodApprovalStatus: raw["BoD Approval Status"] || "",
    phaseTasksStatus: raw["Phase Tasks Status"] || "",
    fastTrack: /^(yes|true|y|1)$/i.test(String(raw["Fast Track"] || "").trim()),
    lastContribution: raw["Last Contribution"] || "",
    lastContributionSource: raw["Last Contribution Source"] || "",
    phaseStarted: raw["Phase Started"] || "",
    developmentStarted: raw["Development Started"] || "",
    nextApproval: raw["Next Approval"] || "",
    nextApprovalDate: raw["Next Approval Date"] || "",
    latestReplanning: raw["Latest Replanning"] || "",
    phaseHistory: parseDatePairs(raw["Phase History"]),
    projectedPhaseEnds: parseDatePairs(raw["Projected Phase Ends"]),
    groupKey: raw["Group Key"] || "",
    category: raw["Category"] || "",
    ratificationPlan: /^https:\/\//.test(raw["Ratification Plan"] || "") ? raw["Ratification Plan"] : "",
    group: raw["Group"] || "",
    currentPhase,
    nextPhase,
  };
}

// "Planning=2023-07-07;Development=2024-08-28" -> { Planning: "2023-07-07", ... }
function parseDatePairs(value) {
  const out = {};
  String(value || "")
    .split(";")
    .forEach((pair) => {
      const [name, date] = pair.split("=");
      if (name && date) out[name.trim()] = date.trim();
    });
  return out;
}

// The six phases of the milestone line; each is one sixth of the way.
const TIMELINE_PHASES = [
  { name: "Planning", short: "Plan" },
  { name: "Development", short: "Dev" },
  { name: "Stabilization", short: "Stab." },
  { name: "Freeze", short: "Freeze" },
  { name: "Ratification-Ready", short: "Rat-Ready" },
  { name: "Publication", short: "Publication" },
];

function timelineIndex(row) {
  const phase = row.currentPhase === "Specification in Publication" ? "Publication" : row.currentPhase;
  return TIMELINE_PHASES.findIndex((p) => p.name === phase);
}

// Completion by phase: the phases already passed, out of six.
function phaseCompletion(row) {
  const index = timelineIndex(row);
  if (index < 0) return { percent: 0, label: "Not started (Inception)" };
  return {
    percent: Math.round((index / TIMELINE_PHASES.length) * 100),
    label: `Phase ${index + 1} of ${TIMELINE_PHASES.length}, ${TIMELINE_PHASES[index].name}`,
  };
}

function timelineSteps(row) {
  const current = timelineIndex(row);
  const steps = TIMELINE_PHASES.map((phase, i) => {
    const state = current < 0 || i > current ? "upcoming" : i < current ? "done" : "current";
    if (state !== "upcoming") {
      // A passed phase with no history was skipped (some fast tracks) or predates Jira.
      const date = row.phaseHistory[phase.name] || "";
      return { ...phase, state, date, title: date ? `${phase.name}: started ${date}` : `${phase.name}: no start date in Jira` };
    }
    const previous = TIMELINE_PHASES[i - 1];
    const date = previous ? row.projectedPhaseEnds[previous.name] || "" : "";
    return { ...phase, state, date, projected: true, title: date ? `${phase.name}: projected to start ${date}` : `${phase.name}: no projected date` };
  });
  // A passed phase first entered after a later one was skipped at the time and
  // only visited afterwards (e.g. Development -> Freeze -> back to Stabilization).
  let earliestLater = "";
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i];
    if (step.projected || !step.date) continue;
    if (earliestLater && step.date > earliestLater) {
      steps[i] = { ...step, date: "", skipped: true, title: `${step.name}: skipped (first entered ${step.date})` };
    } else {
      earliestLater = step.date;
    }
  }
  const ratified = row.projectedPhaseEnds.Publication || "";
  steps.push({
    name: "Ratified",
    short: "Ratified",
    state: "upcoming",
    date: ratified,
    projected: true,
    title: ratified ? `Board ratification projected ${ratified}` : "Board ratification: no projected date",
  });
  return steps;
}

function PhaseTimeline({ row }) {
  const steps = timelineSteps(row);
  const completion = phaseCompletion(row);
  return (
    <div className="phase-timeline">
      <div className="phase-timeline-head">
        <span className="phase-timeline-percent">{completion.percent}%</span>
        <span className="phase-timeline-label">complete · {completion.label}</span>
      </div>
      <ol className="phase-timeline-steps">
        {steps.map((step) => (
          <li key={step.name} className={`phase-step phase-${step.state} ${phaseClass(step.name)}`} title={step.title}>
            <span className="phase-dot" aria-hidden="true">
              {step.state === "done" ? "✓" : ""}
            </span>
            <span className="phase-name">{step.short}</span>
            <span className={`phase-date${step.projected ? " projected" : ""}`}>
              {step.date ? `${step.projected ? "~" : ""}${step.date}` : step.skipped ? "skipped" : "–"}
            </span>
            <span className="visually-hidden">{step.title}</span>
          </li>
        ))}
      </ol>
      <div className="phase-timeline-note">Dates are when a phase started; ~ marks a projected date.</div>
    </div>
  );
}

function specKeyOf(row) {
  return String(row.jiraUrl || "").split("/").pop();
}

// "2y 01m", "4m", "12d": the age of a date, for the summary's key dates.
function formatAge(value) {
  const days = daysSince(value);
  if (days === null) return "";
  if (days < 31) return `${days}d`;
  const years = Math.floor(days / 365);
  const months = Math.floor((days % 365) / 30.44);
  return years ? `${years}y ${String(months).padStart(2, "0")}m` : `${months}m`;
}

function formatAgo(value) {
  return daysSince(value) === 0 ? "today" : `${formatAge(value)} ago`;
}

function summaryKeyDates(row) {
  const items = [];
  if (row.phaseStarted) {
    items.push(["Current phase started", `${row.phaseStarted} · ${formatAgo(row.phaseStarted)}`]);
  }
  if (row.developmentStarted) {
    items.push([
      "Development started",
      `${row.developmentStarted} · ${daysSince(row.developmentStarted)} days (${formatAge(row.developmentStarted)})`,
    ]);
  }
  if (row.nextApproval) {
    items.push(["Next approval", `${row.nextApproval}${row.nextApprovalDate ? `, projected ${row.nextApprovalDate}` : ""}`]);
  }
  if (row.latestReplanning) {
    items.push(["Projected dates last set", `${row.latestReplanning} · ${formatAgo(row.latestReplanning)}`]);
  }
  if (row.lastContribution) {
    const date = String(row.lastContribution).slice(0, 10);
    items.push(["Last GitHub contribution", `${date} · ${formatAgo(row.lastContribution)}`]);
  }
  return items;
}

function summaryShareUrl(key) {
  const url = new URL(window.location.href);
  url.search = "";
  url.hash = "";
  url.searchParams.set("spec", key);
  return url.toString();
}

function summaryShareText(row, entry) {
  const dates = summaryKeyDates(row).map(([label, value]) => `- ${label}: ${value}`);
  const completion = phaseCompletion(row);
  return [
    `${row.summary} (${specKeyOf(row)})`,
    `Progress: ${completion.percent}% complete (${completion.label})`,
    "",
    entry.summary,
    ...(dates.length ? ["", ...dates] : []),
    "",
    `Dashboard: ${summaryShareUrl(specKeyOf(row))}`,
    `Jira: ${row.jiraUrl}`,
  ].join("\n");
}

const TC_DASHBOARD_URL = "https://riscv.github.io/adm-tc-dashboard/";
const EXPLORER_URL = "https://riscv.github.io/adm-riscv-sde/";

// The spec's card in the Development Explorer: its phase and subtasks open.
function explorerUrl(key) {
  return key ? `${EXPLORER_URL}?spec=${encodeURIComponent(key)}` : EXPLORER_URL;
}

// Phases stacked in a list, for the Development Explorer link.
function ExplorerIcon() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="#1f2328" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="icon-img">
      <rect x="3" y="4" width="18" height="4.5" rx="1.2" />
      <rect x="3" y="10.5" width="18" height="4.5" rx="1.2" />
      <path d="M6 18.5h12" />
      <path d="M6 6.25h5M6 12.75h8" />
    </svg>
  );
}

// An in-progress hourglass, linked to the spec's card in the Development Explorer.
function ExplorerHourglass({ specKey }) {
  return (
    <a
      className="explorer-hourglass"
      href={explorerUrl(specKey)}
      target="_blank"
      rel="noreferrer"
      aria-label="Open in the Development Explorer"
    >
      {/* The same frame and sand as the CSS-masked hourglass, drawn inline so
          hovering can flip the glass and run the sand down. */}
      <svg className="hg-glass" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor"
        strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M5 2h14M5 22h14" />
        <path d="M7 2v4.2a2 2 0 0 0 .6 1.4L12 12l4.4-4.4a2 2 0 0 0 .6-1.4V2" />
        <path d="M17 22v-4.2a2 2 0 0 0-.6-1.4L12 12l-4.4 4.4a2 2 0 0 0-.6 1.4V22" />
        <path className="hg-sand-top" d="M9 4h6l-3 3z" fill="currentColor" strokeWidth="1" />
        <path className="hg-stream" d="M12 8v11" strokeWidth="1.2" />
        <path className="hg-sand-bottom" d="M9 20l3-3 3 3z" fill="currentColor" strokeWidth="1" />
      </svg>
    </a>
  );
}

// Three people: the task group developing the spec.
function GroupIcon() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="#1f2328" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="icon-img">
      <circle cx="12" cy="7.5" r="3" />
      <path d="M6.5 19.5v-1a5.5 5.5 0 0 1 11 0v1" />
      <circle cx="5" cy="9.5" r="2" />
      <path d="M1.5 18.5v-.5a3.5 3.5 0 0 1 3.9-3.5" />
      <circle cx="19" cy="9.5" r="2" />
      <path d="M22.5 18.5v-.5a3.5 3.5 0 0 0-3.9-3.5" />
    </svg>
  );
}

// The group's row in the Technical Committee Dashboard.
function tcDashboardUrl(groupKey) {
  return `${TC_DASHBOARD_URL}?committees#${encodeURIComponent(groupKey)}`;
}

function RadarIcon() {
  return (
    // A small radar chart: two rings, three spokes and a filled shape.
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" strokeLinejoin="round">
      <path d="M12 3l8.5 6.2-3.2 10H6.7L3.5 9.2z" stroke="currentColor" strokeWidth="1.4" />
      <path d="M12 3v9m0 0l8.5-2.8M12 12l-5.3 7.2" stroke="currentColor" strokeWidth="1" opacity="0.5" />
      <path d="M12 6.5l5.6 3.3-2.9 6.4-4.6-1.2-3.4-5.1z" fill="currentColor" fillOpacity="0.35" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}

function SummaryIcon() {
  return (
    // AI sparkle: a large and a small four-point star.
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
      <path className="summary-icon-star" d="M10 2.5l2.1 5.6 5.6 2.1-5.6 2.1L10 17.9l-2.1-5.6-5.6-2.1 5.6-2.1z" />
      <path className="summary-icon-star-small" d="M18 13.5l1 2.6 2.6 1-2.6 1-1 2.6-1-2.6-2.6-1 2.6-1z" />
    </svg>
  );
}

// A small menu button: click to open, closes on a choice, an outside click or Esc.
function Dropdown({ label, icon, badge, children, align = "right" }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (event) => {
      if (ref.current && !ref.current.contains(event.target)) setOpen(false);
    };
    const onKey = (event) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className={`menu-wrap${open ? " open" : ""}`} ref={ref}>
      <button
        type="button"
        className={`btn sm menu-toggle${badge ? " has-badge" : ""}`}
        aria-haspopup="true"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        {icon}
        {label}
        {badge ? <span className="menu-badge">{badge}</span> : null}
        <IconChevronDown />
      </button>
      {open ? (
        <div className={`menu-panel align-${align}`} role="menu">
          {children(() => setOpen(false))}
        </div>
      ) : null}
    </div>
  );
}

function SummaryDialog({ row, entry, onClose }) {
  const [copied, setCopied] = useState("");
  const dialogRef = useRef(null);
  const key = specKeyOf(row);

  useEffect(() => {
    const onKey = (event) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    dialogRef.current?.focus();
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const copy = async (text, label) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(label);
    } catch {
      setCopied("Copy failed");
    }
    setTimeout(() => setCopied(""), 2000);
  };

  const text = summaryShareText(row, entry);
  const share = async () => {
    try {
      await navigator.share({ title: row.summary, text, url: summaryShareUrl(key) });
    } catch {
      // Dismissed by the viewer; nothing to do.
    }
  };
  const mailto = `mailto:?subject=${encodeURIComponent(`Specification summary: ${row.summary}`)}&body=${encodeURIComponent(text)}`;
  const keyDates = summaryKeyDates(row);

  return (
    <div className="summary-overlay" onClick={onClose}>
      <div
        className="summary-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="summary-dialog-title"
        tabIndex={-1}
        ref={dialogRef}
        onClick={(event) => event.stopPropagation()}
      >
        <button type="button" className="summary-close" onClick={onClose} aria-label="Close">
          ×
        </button>
        <h2 id="summary-dialog-title">
          <a href={row.jiraUrl} target="_blank" rel="noreferrer">
            {row.summary}
          </a>{" "}
          <span className="summary-key">{key}</span>
        </h2>
        <PhaseTimeline row={row} />
        <p className="summary-text">{entry.summary}</p>
        {keyDates.length ? (
          <dl className="summary-dates">
            {keyDates.map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
        ) : null}
        <div className="summary-meta">
          {entry.source === "ai"
            ? `AI generated from Jira data on ${entry.generated}. The text only restates Jira facts.`
            : `Built from Jira data on ${entry.generated}.`}
        </div>
        <div className="summary-actions">
          <button type="button" onClick={() => copy(summaryShareUrl(key), "Link copied")}>
            Copy link
          </button>
          <button type="button" onClick={() => copy(text, "Text copied")}>
            Copy text
          </button>
          <a className="summary-action-link" href={mailto}>
            Email
          </a>
          {typeof navigator.share === "function" ? (
            <button type="button" onClick={share}>
              Share…
            </button>
          ) : null}
          <span className="summary-copied" aria-live="polite">
            {copied}
          </span>
        </div>
      </div>
    </div>
  );
}

// Activity of the spec itself over the last 90 days, from activity.json
// (spec-activity.py). A fast track is measured on its own work, never on its
// governing committee's.
const ACTIVITY_TITLE =
  "How active the specification was over the last 90 days, from Jira, GitHub, the mailing lists, " +
  "Confluence and the test repos. RVI staff and bots are left out. Click a dot for the breakdown.";

// How the level is computed, shown on hover in the Quick filters menu and on
// the Activity column header. Keep in step with the dialog's summary-meta text.
const ACTIVITY_HOW =
  "Measured over the last 90 days; RVI staff and bots are left out. " +
  "Each source scores 0, 1 or 2: Jira, GitHub, Discussion (mailing lists), Confluence and Tests " +
  "(test repos, expected from Freeze on). GitHub and Discussion count double, and a source the spec " +
  "does not have is left out. The level is the share of the possible points: " +
  "Very Active 80% or more, Active 50% or more, Low above 0, Stalled 0.";

const ACTIVITY_LEVEL_HINTS = {
  "Very Active": "80% or more of the possible points",
  Active: "50% to 79% of the possible points",
  Low: "Some activity, below 50% of the possible points",
  Stalled: "No activity from any source in the last 90 days",
};

// The number of listed specs in a phase, shown small after the group label.
function PhaseCount({ rows, phase }) {
  const count = rows.filter((row) => row.currentPhase === phase).length;
  return (
    <span className="phase-count" title={`${count} listed specification${count === 1 ? "" : "s"} in this phase`}>
      ({count})
    </span>
  );
}

function activityClass(level) {
  const known = { "very active": "ga-very-active", active: "ga-active", low: "ga-low", stalled: "ga-stalled" };
  return known[String(level || "").toLowerCase()] || "ga-other";
}

const ACTIVITY_SOURCES = [
  ["jira", "Jira", "Approval steps closed, phase changes and member comments"],
  ["github", "GitHub", "Commits, PRs and PR comments on the spec's GitHub link (a fork's own commits only)"],
  ["discussion", "Discussion", "Messages naming the extensions on the ISA lists and the governing committee's list, and the group's own list"],
  ["confluence", "Confluence", "Edits to the Ratification Plan page and its children, and the group's space"],
  ["tests", "Tests", "PRs naming the extensions in riscv-arch-test, sail-riscv and riscv-unified-db (expected from Freeze on)"],
  ["meetings", "Meetings", "LFX meetings; not included yet"],
];

function ActivityPoints({ points }) {
  if (points === null || points === undefined) return <span className="activity-points none">n/a</span>;
  return (
    <span className="activity-points" aria-label={`${points} of 2 points`} title={`${points} of 2 points`}>
      {[0, 1].map((i) => (
        <span key={i} className={i < points ? "on" : ""} />
      ))}
    </span>
  );
}

function ActivityDialog({ row, entry, meta, onClose }) {
  const dialogRef = useRef(null);

  useEffect(() => {
    const onKey = (event) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    dialogRef.current?.focus();
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const key = specKeyOf(row);
  const context = row.groupKey
    ? `Developed by ${row.group || row.groupKey}`
    : entry.governing
      ? `Fast track governed by the ${entry.governing}`
      : row.fastTrack
        ? "Fast track"
        : "";

  return (
    <div className="summary-overlay" onClick={onClose}>
      <div
        className="summary-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="activity-dialog-title"
        tabIndex={-1}
        ref={dialogRef}
        onClick={(event) => event.stopPropagation()}
      >
        <button type="button" className="summary-close" onClick={onClose} aria-label="Close">
          ×
        </button>
        <h2 id="activity-dialog-title">
          {row.summary} <span className="summary-key">{key}</span>
        </h2>
        <p className="activity-spec">
          <span className={`activity-chip ${activityClass(entry.level)}`}>{entry.level}</span>
          {entry.share !== null && entry.share !== undefined ? ` ${entry.share}% of the possible points` : ""}
          {context ? ` · ${context}` : ""}
        </p>
        <table className="activity-sources">
          <tbody>
            {ACTIVITY_SOURCES.map(([id, label, about]) => {
              const points = entry.points?.[id];
              if ((points === null || points === undefined) && id !== "meetings") return null;
              return (
                <tr key={id}>
                  <th scope="row" title={about}>{label}</th>
                  <td><ActivityPoints points={points} /></td>
                  <td>{entry.text?.[id] || (id === "meetings" ? "Not included yet" : "")}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <div className="summary-meta">
          {`Last ${meta.window_days || 90} days (since ${meta.since}), measured on ${meta.generated}. `}
          RVI staff and bots are left out. Each source scores 0, 1 or 2, and GitHub and Discussion count double;
          a source the spec does not have is left out. The level is the share of the possible points: 80% Very Active, 50% Active, above 0 Low,
          0 Stalled.
        </div>
      </div>
    </div>
  );
}

// Jira's Category values, ordered so related areas sit next to each other on the radar.
const CATEGORIES = [
  "ISA & Architecture",
  "Vector & SIMD",
  "Performance & Profiling",
  "Debug & Trace",
  "Platform & System Management",
  "Memory & Protection",
  "Security & Cryptography",
  "Profiles",
];

// Where the specifications in progress concentrate, by Category, as a radar chart.
function CategoryRadarDialog({ rows, onClose }) {
  const dialogRef = useRef(null);

  useEffect(() => {
    const onKey = (event) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    dialogRef.current?.focus();
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const active = rows.filter((row) => !/cancel/i.test(row.status));
  const counts = CATEGORIES.map((name) => active.filter((row) => row.category === name).length);
  const uncategorized = active.filter((row) => !CATEGORIES.includes(row.category)).length;
  const max = Math.max(4, Math.ceil(Math.max(...counts) / 4) * 4);
  // Wider than tall, so the labels on the left and right fit.
  const width = 680;
  const height = 380;
  const cx = width / 2;
  const cy = height / 2;
  const radius = 125;
  const point = (i, value) => {
    const angle = (Math.PI * 2 * i) / CATEGORIES.length - Math.PI / 2;
    const r = (radius * value) / max;
    return [cx + r * Math.cos(angle), cy + r * Math.sin(angle)];
  };
  const ring = (value) => CATEGORIES.map((_, i) => point(i, value).join(",")).join(" ");
  const shape = counts.map((count, i) => point(i, count).join(",")).join(" ");

  return (
    <div className="summary-overlay" onClick={onClose}>
      <div
        className="summary-dialog radar-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="radar-dialog-title"
        tabIndex={-1}
        ref={dialogRef}
        onClick={(event) => event.stopPropagation()}
      >
        <button type="button" className="summary-close" onClick={onClose} aria-label="Close">
          ×
        </button>
        <h2 id="radar-dialog-title">
          Specifications in progress by category <span className="summary-key">{active.length}</span>
        </h2>
        <svg className="radar-chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-label="Radar chart of specifications in progress by category">
          {[1, 2, 3, 4].map((step) => (
            <polygon key={step} className="radar-ring" points={ring((max * step) / 4)} />
          ))}
          {CATEGORIES.map((_, i) => {
            const [x, y] = point(i, max);
            return <line key={i} className="radar-spoke" x1={cx} y1={cy} x2={x} y2={y} />;
          })}
          {[1, 2, 3, 4].map((step) => {
            const [x, y] = point(0, (max * step) / 4);
            return (
              <text key={step} className="radar-scale" x={x + 4} y={y + 3}>
                {(max * step) / 4}
              </text>
            );
          })}
          <polygon className="radar-shape" points={shape} />
          {counts.map((count, i) => {
            const [x, y] = point(i, count);
            return (
              <circle key={i} className="radar-point" cx={x} cy={y} r="3.5">
                <title>{`${CATEGORIES[i]}: ${count}`}</title>
              </circle>
            );
          })}
          {CATEGORIES.map((name, i) => {
            const [x, y] = point(i, max * 1.13);
            const anchor = Math.abs(x - cx) < 1 ? "middle" : x > cx ? "start" : "end";
            return (
              <text key={name} className="radar-label" x={x} y={y + 4} textAnchor={anchor}>
                {name} <tspan className="radar-count">{counts[i]}</tspan>
              </text>
            );
          })}
        </svg>
        <div className="summary-meta">
          {`Every specification on this page except the cancelled ones, by its Category in Jira.`}
          {uncategorized ? ` ${uncategorized} with no Category are not shown.` : ""}
        </div>
      </div>
    </div>
  );
}

function daysSince(value) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return Math.floor((Date.now() - date.getTime()) / (1000 * 60 * 60 * 24));
}

function formatRelativeAge(value) {
  const days = daysSince(value);
  if (days === null) return "";
  if (days <= 0) return "today";
  if (days < 31) return `${days}d ago`;
  if (days < 365) {
    const months = Math.round(days / 30);
    return `${months} mo ago`;
  }
  const years = Math.floor(days / 365);
  const months = Math.round((days % 365) / 30);
  return months ? `${years}y ${months}mo ago` : `${years}y ago`;
}

function getLatestReleaseUrl(rawUrl) {
  if (!rawUrl) return "";
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return "";
  }

  if (!["github.com", "www.github.com"].includes(parsed.hostname)) {
    return "";
  }

  const parts = parsed.pathname.split("/").filter(Boolean);
  if (parts.length < 2) return "";

  const owner = parts[0];
  const repo = parts[1].replace(/\.git$/, "");
  return `https://github.com/${owner}/${repo}/releases/latest`;
}

function getPhaseDisplay(row) {
  const currentIndex = WORKFLOW_PHASES.indexOf(row.currentPhase);
  const phaseStates = {};
  DISPLAY_PHASES.forEach((phase) => {
    const phaseIndex = WORKFLOW_PHASES.indexOf(phase);
    if (phase === row.currentPhase) {
      phaseStates[phase] = "In Progress";
    } else if (currentIndex >= 0 && phaseIndex < currentIndex) {
      phaseStates[phase] = "\u2713";
    } else {
      phaseStates[phase] = "...";
    }
  });
  return phaseStates;
}

function buildEmailBody(row, phases) {
  const lines = [
    "Specification Details:",
    "",
    `- Specification: ${row.summary || "N/A"}`,
    `- Jira Link: ${row.jiraUrl || "N/A"}`,
    `- ISA or NON-ISA?: ${row.isaOrNonIsa || "N/A"}`,
    `- Planning: ${phases["Planning"] || "N/A"}`,
    `- Development: ${phases["Development"] || "N/A"}`,
    `- Stabilization: ${phases["Stabilization"] || "N/A"}`,
    `- Freeze - ARC Approval: ${phases["ARC Review"] || "N/A"}`,
    `- Freeze - Tasks: ${phases["Freeze"] || "N/A"}`,
    `- Ratification-Ready - Public Review: ${phases["Public Review"] || "N/A"}`,
    `- Ratification-Ready - TSC Approval: ${phases["TSC Approval"] || "N/A"}`,
    `- Ratification-Ready - Tasks: ${phases["Ratification-Ready"] || "N/A"}`,
    `- Publication - BoD Approval: ${phases["BoD Approval"] || "N/A"}`,
    `- Publication - Tasks: ${phases["Specification in Publication"] || "N/A"}`,
    `- Baseline Quarter: ${row.plannedQuarter || "N/A"}`,
    `- Projected Quarter: ${row.trendingQuarter || "N/A"}`,
    `- Status vs Baseline: ${baselineStatus(row).label.replace(/ /g, " ")}`,
    `- Trend: ${projectedTrend(row).name}`,
    `- Previous Ratification Status: ${row.previousRatificationProgress || "N/A"}`,
    `- GitHub Link: ${row.github || "N/A"}`,
    "",
    "This email was generated using the RISC-V Specification Dashboard. For more information, visit the dashboard at: https://tech.riscv.org/bod.",
    "",
    "---",
  ];

  return lines.join("\n");
}

function formatUpdateDate(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (part) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// Title case with a non-breaking hyphen keeps "Non-ISA" on one line.
function formatIsaLabel(value) {
  return String(value || "").replace(/non-isa/gi, "Non\u2011ISA");
}

// ISA / Non-ISA and Fast-Track tags, at the end of the contribution line.
// Teal for ISA, burnt orange for Non-ISA; a spec that is both gets a pill
// split in the two colours.
function isaKinds(value) {
  const text = String(value || "");
  return {
    isIsa: /(^|[^-])\bisa\b/i.test(text.replace(/non-isa/gi, "")),
    isNonIsa: /non-isa/i.test(text),
  };
}

function IsaTag({ value }) {
  const title = `ISA or Non-ISA: ${formatIsaLabel(value)}`;
  const { isIsa, isNonIsa } = isaKinds(value);
  if (isIsa && isNonIsa) {
    return (
      <span className="spec-tag isa-tag isa-both" title={title}>
        <span className="isa-part">ISA</span>
        <span className="isa-plus" aria-hidden="true">+</span>
        <span className="non-isa-part">{formatIsaLabel("Non-ISA")}</span>
      </span>
    );
  }
  return (
    <span className={`spec-tag isa-tag ${isNonIsa ? "non-isa" : "isa"}`} title={title}>
      {formatIsaLabel(value)}
    </span>
  );
}

function SpecTags({ row }) {
  const isa = String(row.isaOrNonIsa || "").trim();
  const showIsa = isa && !/^(n\/a|not set( yet)?)$/i.test(isa);
  if (!showIsa && !row.fastTrack) return null;
  return (
    <span className="spec-tags">
      {showIsa ? <IsaTag value={isa} /> : null}
      {row.fastTrack ? (
        <span className="spec-tag fast-track-badge" title="Fast-Track Specification" aria-label="Fast-Track">
          FT
        </span>
      ) : null}
    </span>
  );
}

function getInitialBodOnly() {
  const params = new URLSearchParams(window.location.search);
  const filter = params.get("filter");
  return filter === "bod";
}

// Days from today to a YYYY-MM-DD date, in local time (negative = past).
function daysUntil(value) {
  const match = String(value || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;
  const target = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return Math.round((target - today) / 86400000);
}

const STALE_DAYS = 90;

// Quick filters; they combine with AND, and with the search and BoD toggle.
// Quick filters in groups. Within a group a spec matches any ticked filter;
// across groups it must match every group that has one ticked.
const QUICK_FILTERS = [
  {
    id: "late",
    group: "Schedule",
    label: "Late vs baseline",
    title: "Projected is 2 or more quarters behind Baseline",
    test: (row) => baselineStatus(row).label.startsWith("Late"),
  },
  {
    id: "approval30",
    group: "Schedule",
    label: "Next approval \u2264 30 days",
    title: "Next approval projected within 30 days, or already overdue",
    test: (row) => {
      const days = daysUntil(row.nextApprovalDate);
      return days !== null && days <= 30;
    },
  },
  {
    id: "stale",
    group: "Schedule",
    label: `No activity ${STALE_DAYS}+ days`,
    title: `No contribution found in the last ${STALE_DAYS} days`,
    test: (row) => {
      const days = daysSince(row.lastContribution);
      return days === null || days > STALE_DAYS;
    },
  },
  { id: "isa", group: "Type", label: "ISA", title: "ISA specifications", test: (row) => isaKinds(row.isaOrNonIsa).isIsa },
  { id: "non-isa", group: "Type", label: "Non-ISA", title: "Non-ISA specifications", test: (row) => isaKinds(row.isaOrNonIsa).isNonIsa },
  { id: "ft", group: "Track", label: "Fast track", title: "Specifications on the fast track", test: (row) => row.fastTrack },
  ...["Very Active", "Active", "Low", "Stalled"].map((level) => ({
    id: `activity-${level.toLowerCase().replace(" ", "-")}`,
    group: "Activity",
    label: level,
    title: `${level}: ${ACTIVITY_LEVEL_HINTS[level]}.\n\n${ACTIVITY_HOW}`,
    dot: activityClass(level),
    test: (row, { activity }) => String(activity.specs[specKeyOf(row)]?.level || "").toLowerCase() === level.toLowerCase(),
  })),
];

const QUICK_FILTER_GROUPS = [...new Set(QUICK_FILTERS.map((filter) => filter.group))];

function getInitialQuickFilters() {
  const ids = (new URLSearchParams(window.location.search).get("f") || "").split(",");
  return QUICK_FILTERS.map((filter) => filter.id).filter((id) => ids.includes(id));
}

const APPROVAL_WINDOW_DAYS = 90;
const APPROVAL_GROUPS = [
  { id: "overdue", label: "Overdue", test: (days) => days < 0 },
  { id: "30", label: "0-30 days", test: (days) => days >= 0 && days <= 30 },
  { id: "60", label: "31-60 days", test: (days) => days > 30 && days <= 60 },
  { id: "90", label: "61-90 days", test: (days) => days > 60 && days <= APPROVAL_WINDOW_DAYS },
];

function groupUpcomingApprovals(rows) {
  const items = rows
    .map((row) => ({ row, days: daysUntil(row.nextApprovalDate) }))
    .filter((item) => item.days !== null && item.days <= APPROVAL_WINDOW_DAYS)
    .sort((a, b) => a.days - b.days || a.row.summary.localeCompare(b.row.summary));
  return APPROVAL_GROUPS.map((group) => ({
    ...group,
    items: items.filter((item) => group.test(item.days)),
  })).filter((group) => group.items.length);
}

const EXPORT_COLUMNS = [
  ["Key", (row) => specKeyOf(row)],
  ["Specification", (row) => row.summary],
  ["Jira URL", (row) => row.jiraUrl],
  ["ISA or NON-ISA", (row) => row.isaOrNonIsa],
  ["Status", (row) => row.status],
  ["Phase Tasks Status", (row) => row.phaseTasksStatus],
  ["ARC Review Status", (row) => row.arcReviewStatus],
  ["Public Review Status", (row) => row.publicReviewStatus],
  ["TSC Approval Status", (row) => row.tscApprovalStatus],
  ["BoD Approval Status", (row) => row.bodApprovalStatus],
  ["Baseline Quarter", (row) => row.plannedQuarter],
  ["Projected Quarter", (row) => row.trendingQuarter],
  ["Status vs Baseline", (row) => baselineStatus(row).label],
  ["Trend", (row) => projectedTrend(row).name],
  ["Next Approval", (row) => row.nextApproval],
  ["Next Approval Date", (row) => row.nextApprovalDate],
  ["Phase Started", (row) => row.phaseStarted],
  ["Development Started", (row) => row.developmentStarted],
  ["Latest Replanning", (row) => row.latestReplanning],
  ["Last Contribution", (row) => formatUpdateDate(row.lastContribution)],
  ["Group", (row) => row.group],
  ["Activity", (row, activity) => activity[specKeyOf(row)]?.level],
  ["Fast Track", (row) => (row.fastTrack ? "Yes" : "No")],
  ["BoD Report", (row) => (row.bodFlag ? "Yes" : "No")],
  ["GitHub", (row) => row.github],
];

function downloadCsv(rows, activity = {}) {
  const csv = Papa.unparse({
    fields: EXPORT_COLUMNS.map(([name]) => name),
    data: rows.map((row) => EXPORT_COLUMNS.map(([, value]) => value(row, activity) ?? "")),
  }, { escapeFormulae: true }); // a Summary starting with = + - @ must not run as a formula
  // The BOM makes Excel read the file as UTF-8.
  const blob = new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `RISC-V_Specification_Dashboard_${formatFilenameTimestamp(new Date())}.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function App() {
  const [rows, setRows] = useState([]);
  // A spec named in the URL (?row=RVS-123 or #RVS-123, as the Development
  // Explorer links back): its line is highlighted and scrolled into view.
  const [focusRowKey, setFocusRowKey] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    const key = (params.get("row") || window.location.hash.replace(/^#/, "")).trim().toUpperCase();
    return /^RVS-\d+$/.test(key) ? key : "";
  });
  const focusRowDone = useRef(false);
  useEffect(() => {
    if (!focusRowKey || focusRowDone.current || !rows.length) return;
    focusRowDone.current = true;
    requestAnimationFrame(() => {
      document.getElementById(`spec-${focusRowKey}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
  }, [rows, focusRowKey]);
  // Highlight a spec's line and put it in the URL (?row=), as a link to it
  // would; a timeline dot also scrolls to it, a click on the line does not.
  const focusRow = useCallback((key, { scroll = true } = {}) => {
    setFocusRowKey(key);
    const url = new URL(window.location.href);
    url.searchParams.set("row", key);
    url.hash = "";
    window.history.replaceState(null, "", url);
    if (scroll) document.getElementById(`spec-${key}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, []);
  const clearFocusRow = useCallback(() => {
    setFocusRowKey("");
    const url = new URL(window.location.href);
    if (!url.searchParams.has("row") && !/^#RVS-\d+$/i.test(url.hash)) return;
    url.searchParams.delete("row");
    if (/^#RVS-\d+$/i.test(url.hash)) url.hash = "";
    window.history.replaceState(null, "", url);
  }, []);
  const [loading, setLoading] = useState(true);
  const [aboutTrendOpen, setAboutTrendOpen] = useState(false);
  // The About section sits below the table: open it, then scroll to it and
  // move the keyboard focus there once it has rendered open.
  const openAbout = () => {
    setAboutTrendOpen(true);
    requestAnimationFrame(() => {
      const about = document.getElementById("about-ratification");
      about?.scrollIntoView({ behavior: "smooth", block: "start" });
      about?.querySelector("summary")?.focus({ preventScroll: true });
    });
  };
  const [error, setError] = useState("");
  const [searchTerm, setSearchTerm] = useState("");
  const [bodOnly, setBodOnly] = useState(getInitialBodOnly);
  const [quickFilters, setQuickFilters] = useState(getInitialQuickFilters);
  const toggleQuickFilter = (id) =>
    setQuickFilters((current) =>
      current.includes(id) ? current.filter((value) => value !== id) : [...current, id]
    );
  const [showBackToTop, setShowBackToTop] = useState(false);
  const [summaries, setSummaries] = useState({});
  // Key of the spec whose summary dialog is open; ?spec=RVS-123 opens it on load.
  const [summaryKey, setSummaryKey] = useState(
    () => new URLSearchParams(window.location.search).get("spec") || ""
  );
  // Key of the spec whose activity dialog is open.
  const [activityKey, setActivityKey] = useState("");
  const closeActivity = useCallback(() => setActivityKey(""), []);
  const [trendKey, setTrendKey] = useState("");
  const closeTrend = useCallback(() => setTrendKey(""), []);
  const [showRadar, setShowRadar] = useState(false);
  const closeRadar = useCallback(() => setShowRadar(false), []);
  // Optional: written by spec-activity.py in the Daily Data Fetch.
  const [activity, setActivity] = useState({ specs: {} });
  const closeSummary = useCallback(() => {
    setSummaryKey("");
    const url = new URL(window.location.href);
    if (url.searchParams.has("spec")) {
      url.searchParams.delete("spec");
      window.history.replaceState(null, "", url);
    }
  }, []);

  const tableRef = useRef(null);
  const tableContainerRef = useRef(null);
  const assetBase = import.meta.env.BASE_URL || "/";
  const latestCsvUrl = `${assetBase}latest.csv`;

  // Optional: written by ai-summaries.py in the Daily Data Fetch. The table
  // works without it, so a missing or bad file is ignored.
  useEffect(() => {
    let isMounted = true;
    fetch(`${assetBase}summaries.json`, { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : {}))
      .then((data) => {
        if (isMounted && data && typeof data === "object") setSummaries(data);
      })
      .catch(() => {});
    return () => {
      isMounted = false;
    };
  }, [assetBase]);

  useEffect(() => {
    let isMounted = true;
    fetch(`${assetBase}activity.json`, { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        if (isMounted && data && typeof data.specs === "object") setActivity(data);
      })
      .catch(() => {});
    return () => {
      isMounted = false;
    };
  }, [assetBase]);

  // Optional: specs ratified this year, written by get-specs-data.py (the CSV
  // only holds specs still in progress). Hidden when missing.
  const [ratified, setRatified] = useState(null);
  // The ratified spec a golden timeline dot points at, highlighted in the
  // "Ratified in YYYY" table below the specifications.
  const [ratifiedFocusKey, setRatifiedFocusKey] = useState("");
  // A click anywhere but on a spec's line (or a timeline dot) clears the highlight.
  useEffect(() => {
    const onPointerDown = (event) => {
      if (event.target.closest?.('tr[id^="spec-"], tr[id^="ratified-"], .timeline-dot')) return;
      clearFocusRow();
      setRatifiedFocusKey("");
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [clearFocusRow]);
  const showRatified = useCallback((key = "") => {
    setRatifiedFocusKey(key);
    const target = key ? document.getElementById(`ratified-${key}`) : document.getElementById("ratified");
    target?.scrollIntoView({ behavior: "smooth", block: key ? "center" : "start" });
  }, []);
  useEffect(() => {
    let isMounted = true;
    fetch(`${assetBase}ratified.json`, { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        if (isMounted && data && Array.isArray(data.specs) && data.year === new Date().getFullYear()) {
          setRatified(data);
        }
      })
      .catch(() => {});
    return () => {
      isMounted = false;
    };
  }, [assetBase]);

  useEffect(() => {
    let isMounted = true;

    async function fetchData() {
      try {
        setLoading(true);
        setError("");

        async function tryFetchCsv(url, label) {
          if (!url) return "";
          try {
            const response = await fetch(url, { cache: "no-store" });
            if (response.ok) {
              return await response.text();
            }
            console.warn(`${label} not found (${response.status})`);
          } catch (err) {
            console.warn(`${label} fetch failed`, err);
          }
          return "";
        }

        let csvText = "";
        if (import.meta.env.DEV && LOCAL_CSV_URL) {
          csvText = await tryFetchCsv(LOCAL_CSV_URL, "Local CSV");
        }
        if (!csvText) {
          csvText = await tryFetchCsv(latestCsvUrl, "Deployed CSV");
        }
        if (!csvText) {
          throw new Error("Could not load the specification data (latest.csv).");
        }
        const parsed = Papa.parse(csvText, {
          header: true,
          skipEmptyLines: true,
          quoteChar: "'",
        });

        if (parsed.errors && parsed.errors.length) {
          console.warn("CSV parse warnings:", parsed.errors);
        }

        const normalized = (parsed.data || []).map(normalizeRow);
        const withoutCancelled = normalized.filter(
          (row) => !String(row.status || "").toLowerCase().includes("cancelled")
        );

        // Within a phase: slipping first, then steady, then improving.
        const progressOrder = { slipping: 0, steady: 1, improving: 2 };

        const sorted = withoutCancelled.sort((a, b) => {
          const phaseRankA = getPhaseSortRank(a);
          const phaseRankB = getPhaseSortRank(b);
          if (phaseRankA !== phaseRankB) return phaseRankA - phaseRankB;

          const progressAKey = projectedTrend(a).name.toLowerCase();
          const progressBKey = projectedTrend(b).name.toLowerCase();
          const progressA = progressOrder[progressAKey] ?? 99;
          const progressB = progressOrder[progressBKey] ?? 99;

          if (progressA !== progressB) return progressA - progressB;

          const quarterA = parseQuarter(a.trendingQuarter);
          const quarterB = parseQuarter(b.trendingQuarter);

          if (quarterA.year !== quarterB.year) return quarterA.year - quarterB.year;
          return quarterA.qtr - quarterB.qtr;
        });

        if (isMounted) {
          setRows(sorted);
        }
      } catch (err) {
        if (isMounted) {
          setError(err.message || "Failed to load data.");
        }
      } finally {
        if (isMounted) {
          setLoading(false);
        }
      }
    }

    fetchData();

    return () => {
      isMounted = false;
    };
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => window.location.reload(), 3600 * 1000);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    function handleScroll() {
      const scrollPosition = window.scrollY + window.innerHeight;
      const pageHeight = document.documentElement.scrollHeight;
      setShowBackToTop(scrollPosition >= pageHeight - 240);
    }

    handleScroll();
    window.addEventListener("scroll", handleScroll, { passive: true });
    return () => window.removeEventListener("scroll", handleScroll);
  }, []);

  useEffect(() => {
    if (tableRef.current) {
      addResizers(tableRef.current);
    }
  }, [rows]);

  useEffect(() => {
    const url = new URL(window.location.href);
    if (bodOnly) {
      url.searchParams.set("filter", "bod");
    } else {
      url.searchParams.delete("filter");
    }
    if (quickFilters.length) {
      // Keep the commas readable in a shared link.
      url.searchParams.set("f", "__F__");
      url.search = url.search.replace("__F__", quickFilters.join(","));
    } else {
      url.searchParams.delete("f");
    }
    window.history.replaceState({}, "", url);
  }, [bodOnly, quickFilters]);

  const displayRows = useMemo(() => {
    const term = searchTerm.trim().toLowerCase();
    return rows.filter((row) => {
      const summary = String(row.summary || "").toLowerCase();
      const matchesSearch = !term || summary.includes(term);
      const matchesBod = !bodOnly || row.bodFlag;
      const matchesQuick = QUICK_FILTER_GROUPS.every((group) => {
        const ticked = QUICK_FILTERS.filter((filter) => filter.group === group && quickFilters.includes(filter.id));
        return !ticked.length || ticked.some((filter) => filter.test(row, { activity }));
      });
      return matchesSearch && matchesBod && matchesQuick;
    });
  }, [rows, searchTerm, bodOnly, quickFilters, activity]);

  const upcomingApprovals = useMemo(() => groupUpcomingApprovals(rows), [rows]);
  const upcomingCount = upcomingApprovals.reduce((total, group) => total + group.items.length, 0);

  const currentQuarter = getCurrentQuarter();
  const daysLeft = getDaysLeftInQuarter();
  const now = new Date();
  const monthLabel = formatMonthDay(now);
  const daysLeftInMonth = getDaysLeftInMonth(now);
  const daysLeftInYear = getDaysLeftInYear(now);
  const yearProgress = getYearProgressFraction() * 100;

  // The year card's timeline runs from Q1 of this year through the furthest
  // Projected quarter. Each spec with a Projected quarter is a dot on it,
  // coloured by its Trend, and each spec ratified this year a golden dot at
  // the quarter it was ratified.
  const timeline = useMemo(() => {
    const year = now.getFullYear();
    const indexOf = (q) => {
      const m = /^(\d\d)Q([1-4])$/.exec(String(q || "").trim());
      return m ? (2000 + Number(m[1])) * 4 + Number(m[2]) - 1 : null;
    };
    const first = year * 4;
    let last = first + 3;
    const dots = {};
    const trendOrder = { slipping: 0, steady: 1, improving: 2 };
    displayRows.forEach((row) => {
      const index = indexOf(row.trendingQuarter);
      if (index === null || index < first) return;
      last = Math.max(last, index);
      const trend = projectedTrend(row);
      (dots[index] = dots[index] || []).push({ key: specKeyOf(row), summary: row.summary, trend });
    });
    Object.values(dots).forEach((list) =>
      list.sort((a, b) => trendOrder[a.trend.name.toLowerCase()] - trendOrder[b.trend.name.toLowerCase()])
    );
    (ratified?.year === year ? ratified.specs || [] : []).forEach((spec) => {
      const month = Number(String(spec.date || "").slice(5, 7));
      if (!month) return;
      const index = year * 4 + Math.floor((month - 1) / 3);
      (dots[index] = dots[index] || []).unshift({ key: spec.key, summary: spec.summary, ratified: spec.date });
    });
    const quarters = [];
    for (let i = first; i <= last; i += 1) quarters.push(i);
    const spanStart = new Date(year, 0, 1);
    const spanEnd = new Date(Math.floor((last + 1) / 4), ((last + 1) % 4) * 3, 1);
    const elapsed = Math.min(1, Math.max(0, (now - spanStart) / (spanEnd - spanStart)));
    return { quarters, dots, current: year * 4 + currentQuarter - 1, multiYear: last >= first + 4, elapsed };
  }, [displayRows, currentQuarter, ratified]);

  const handleSaveImage = () => {
    if (!tableContainerRef.current) return;
    const now = new Date();
    const fileName = `RISC-V_Specification_Dashboard_${formatFilenameTimestamp(
      now
    )}.png`;

    toPng(tableContainerRef.current, {
      quality: 1,
      pixelRatio: 4,
      backgroundColor: "#f3f5fa",
    })
      .then((dataUrl) => {
        const link = document.createElement("a");
        link.href = dataUrl;
        link.download = fileName;
        link.click();
      })
      .catch((err) => {
        console.error("Error generating image:", err);
      });
  };

  const handleShare = (row) => {
    const phases = getPhaseDisplay(row);
    const subject = `Specification Details: ${row.summary || "N/A"}`;
    const gateLabel = (state) =>
      state.kind === "completed"
        ? `\u2713${state.label ? ` (${state.label})` : ""}`
        : state.kind === "in-progress"
          ? `In Progress${state.label ? ` (${state.label})` : ""}`
          : "...";
    const arcLabel = gateLabel(getArcReviewState(row));
    const publicReviewLabel = gateLabel(getPublicReviewState(row));
    const tscApprovalLabel = gateLabel(getTscApprovalState(row));
    const bodApprovalLabel = gateLabel(getBodApprovalState(row));
    const body = buildEmailBody(row, {
      "Planning": phases["Planning"],
      "Development": phases["Development"],
      "Stabilization": phases["Stabilization"],
      "ARC Review": arcLabel,
      "Freeze": phases["Freeze"],
      "Public Review": publicReviewLabel,
      "TSC Approval": tscApprovalLabel,
      "Ratification-Ready": phases["Ratification-Ready"],
      "BoD Approval": bodApprovalLabel,
      "Specification in Publication": phases["Specification in Publication"],
    });

    const mailtoLink = `mailto:?subject=${encodeURIComponent(
      subject
    )}&body=${encodeURIComponent(body)}`;
    window.location.href = mailtoLink;
  };

  return (
    <div className="container">
      <header className="app-header">
        <div className="brand">
          <img src={`${assetBase}riscv.png`} alt="RISC-V logo" className="title-logo" />
          <span className="brand-divider" aria-hidden="true" />
          <div className="brand-text">
            <h1 className="page-title">RISC-V Specification Dashboard</h1>
            <p className="app-subtitle">
              Status of every RISC-V specification, from planning to ratification.
            </p>
          </div>
        </div>
        <div id="header" className="header-actions">
          <a
            className="btn"
            href={`${assetBase}public-review/`}
            title="Specifications open for public review, and the ones coming up"
          >
            <IconMessage />
            Public Review
          </a>
          <button id="save-button" type="button" className="btn" onClick={handleSaveImage}>
            <IconCamera />
            Save as Image
          </button>
        </div>
      </header>

      <section className="card year-card">
        <div className="card-header">
          <h2 className="card-title">
            Ratification timeline{" "}
            <span className="card-hint">
              {(() => {
                const name = (i) => `${String(Math.floor(i / 4)).slice(2)}Q${(i % 4) + 1}`;
                const q = timeline.quarters;
                return `${name(q[0])} \u2013 ${name(q[q.length - 1])}`;
              })()}
            </span>
          </h2>
          <div className="card-actions">
            {ratified ? (
              <button
                type="button"
                className="count-chip strong count-chip-button"
                onClick={() => showRatified()}
                title="Go to the specifications ratified this year"
              >
                {ratified.count} ratified in {ratified.year}
              </button>
            ) : null}
            <span className="count-chip">
              Q{currentQuarter} · {daysLeft} days left
            </span>
            <span className="count-chip">
              {monthLabel} · {daysLeftInMonth} days left
            </span>
            <span className="count-chip">{daysLeftInYear} days left in year</span>
          </div>
        </div>
        <div className="card-body">
          <div className={`timeline${timeline.multiYear ? " multi-year" : ""}`}>
            <div className="timeline-fill">
              <div className="timeline-fill-past" style={{ width: `${timeline.elapsed * 100}%` }}></div>
            </div>
            {timeline.quarters.map((index, i) => {
              const year = Math.floor(index / 4);
              const quarter = (index % 4) + 1;
              const label = timeline.multiYear ? `${String(year).slice(2)}Q${quarter}` : `Q${quarter}`;
              let pointState = "";
              if (index < timeline.current) pointState = " completed";
              else if (index === timeline.current) pointState = " current";
              else if (year > now.getFullYear()) pointState = " next-year";
              const dots = timeline.dots[index] || [];
              return (
                <div
                  key={index}
                  className={`timeline-point${pointState}`}
                  style={{ left: `${((i + 1) / timeline.quarters.length) * 100}%` }}
                  title={index === timeline.current ? `${label}: ${daysLeft} days left` : label}
                >
                  <div className="timeline-label">{label}</div>
                  {dots.length ? (
                    <div className="timeline-dots">
                      <span className="timeline-dots-count">{dots.length}</span>
                      <div className="timeline-dots-grid">
                        {dots.map((dot) =>
                          dot.ratified ? (
                            <button
                              key={dot.key}
                              type="button"
                              className="timeline-dot ratified"
                              title={`${dot.key} · ${dot.summary} (ratified ${dot.ratified})`}
                              aria-label={`${dot.summary}, ratified ${dot.ratified}`}
                              onClick={() => showRatified(dot.key)}
                            />
                          ) : (
                            <button
                              key={dot.key}
                              type="button"
                              className={`timeline-dot ${dot.trend.className}`}
                              title={`${dot.key} · ${dot.summary} (${dot.trend.name.toLowerCase()})`}
                              aria-label={`${dot.summary}, projected ${label}, ${dot.trend.name.toLowerCase()}`}
                              onClick={() => focusRow(dot.key)}
                            />
                          )
                        )}
                      </div>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
          <div className="timeline-legend">
            <span><i className="timeline-dot ratified" />ratified this year</span>
            <span><i className="timeline-dot trend-slipping" />projected, slipping</span>
            <span><i className="timeline-dot trend-steady" />projected, steady</span>
            <span><i className="timeline-dot trend-improving" />projected, improving</span>
            <button
              type="button"
              className="radar-button"
              onClick={() => setShowRadar(true)}
              title="Specifications in progress by category"
              aria-label="Show specifications in progress by category"
            >
              <RadarIcon />
            </button>
          </div>
        </div>
      </section>


      {error ? <div className="error-banner">{error}</div> : null}
      {loading ? <div className="loading">Loading data...</div> : null}

      <div className="table-container" ref={tableContainerRef}>

        <section className="card table-card">
          <div className="card-header">
            <h2 className="card-title">
              Specifications{" "}
              <span className="card-hint filter-count" aria-live="polite">
                {quickFilters.length || searchTerm.trim() || bodOnly
                  ? `${displayRows.length} of ${rows.length}`
                  : `${rows.length}`}
              </span>
            </h2>
            <div className="field-search table-search-inline" id="searchContainer">
              <input
                type="text"
                id="searchInput"
                value={searchTerm}
                onChange={(event) => setSearchTerm(event.target.value)}
                placeholder="Search for specifications..."
                aria-label="Search for specifications"
              />
            </div>
            <div className="card-actions">
              <span className="card-hint phase-key ph-key" aria-hidden="true">
                <span className="bg-completed">{"\u2713"}</span> Done
                <span className="in-progress" /> In progress
                <span className="bg-upcoming" /> Upcoming
              </span>
              <label className="bod-toggle">
                <input
                  type="checkbox"
                  checked={bodOnly}
                  onChange={(event) => setBodOnly(event.target.checked)}
                />
                <span className="bod-text">BoD Report</span>
              </label>
              <Dropdown label="Actions" icon={<IconMenu />}>
                {(close) => (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      className="menu-item"
                      disabled={!displayRows.length}
                      onClick={() => {
                        close();
                        downloadCsv(displayRows, activity.specs);
                      }}
                      title="Download the rows shown below as CSV"
                    >
                      <IconDownload />
                      Export CSV
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="menu-item"
                      onClick={() => {
                        close();
                        // Let the menu close before the print dialog takes the page.
                        setTimeout(() => window.print(), 0);
                      }}
                      title="Print the table, or save it as PDF"
                    >
                      <IconPrinter />
                      Print / PDF
                    </button>
                  </>
                )}
              </Dropdown>
              <Dropdown
                label="Quick filters"
                icon={<IconFilter />}
                badge={quickFilters.length || null}
              >
                {() =>
                  QUICK_FILTER_GROUPS.map((group) => (
                    <div key={group} className="menu-group">
                      <div
                        className="menu-heading"
                        title={group === "Activity" ? ACTIVITY_HOW : undefined}
                      >
                        {group}
                        {group === "Activity" && (
                          <span className="menu-heading-info" aria-label={ACTIVITY_HOW}>
                            {"\u24d8"}
                          </span>
                        )}
                      </div>
                      {QUICK_FILTERS.filter((filter) => filter.group === group).map((filter) => (
                        <label key={filter.id} className="menu-item menu-check" title={filter.title}>
                          <input
                            type="checkbox"
                            checked={quickFilters.includes(filter.id)}
                            onChange={() => toggleQuickFilter(filter.id)}
                          />
                          {filter.dot && (
                            <span className={`activity-dot activity-dot-legend ${filter.dot}`} aria-hidden="true" />
                          )}
                          {filter.label}
                        </label>
                      ))}
                    </div>
                  ))
                }
              </Dropdown>
              <a
                href={EXPLORER_URL}
                target="_blank"
                rel="noreferrer"
                className="btn sm toolbar-link"
                title="Specification Development Explorer"
              >
                <IconExternal />
                <span className="toolbar-text">Development Explorer</span>
              </a>
              <a
                href="https://tech.riscv.org/isa-explorer/"
                target="_blank"
                rel="noreferrer"
                className="btn sm toolbar-link"
                title="RISC-V ISA Explorer"
              >
                <IconExternal />
                <span className="toolbar-text">ISA Explorer</span>
              </a>
              <a
                href="https://riscv.github.io/adm-tc-dashboard/?committees"
                target="_blank"
                rel="noreferrer"
                className="btn sm toolbar-link"
                title="RISC-V Technical Committee Dashboard"
              >
                <IconExternal />
                <span className="toolbar-text">Technical Committees</span>
              </a>
            </div>
          </div>

        <div className="table-scroll">
        <table className={`spec-table${bodOnly ? " bod-view" : ""}`} ref={tableRef}>
          <thead>
            <tr>
              <th className="specification-column" rowSpan={2}>Specification</th>
              <th className="narrow-column phase-header ph-planning" rowSpan={2}>Planning</th>
              <th className="narrow-column phase-header ph-development" rowSpan={2}>Dev</th>
              <th className="narrow-column phase-header ph-stabilization" rowSpan={2}>Stabilization</th>
              <th className="narrow-column freeze-group-header ph-freeze" colSpan={2}>
                Freeze <PhaseCount rows={displayRows} phase="Freeze" />
              </th>
              <th
                className="narrow-column ratready-group-header ratification-divider ph-ratification-ready"
                colSpan={3}
              >
                Ratification-Ready <PhaseCount rows={displayRows} phase="Ratification-Ready" />
              </th>
              <th
                className="narrow-column publication-group-header publication-header ph-publication publication-divider"
                colSpan={2}
              >
                Publication <PhaseCount rows={displayRows} phase="Specification in Publication" />
              </th>
              <th className="narrow-column status-group-header progress-divider" colSpan={2}>
                Ratification Progress{" "}
                <AboutLink onOpen={openAbout} label="About Ratification Progress" />
              </th>
              <th className="links-column progress-divider" rowSpan={2}>Resources</th>
            </tr>
            <tr>
              <th className="narrow-column freeze-subheader">ARC Approval</th>
              <th className="narrow-column freeze-subheader">Tasks</th>
              <th className="narrow-column ratready-subheader ratification-divider">
                Public Review
              </th>
              <th className="narrow-column ratready-subheader">TSC Approval</th>
              <th className="narrow-column ratready-subheader">Tasks</th>
              <th className="narrow-column publication-subheader publication-divider">BoD Approval</th>
              <th className="narrow-column publication-subheader">Tasks</th>
              <th className="quarter-timeline-column status-subheader progress-divider">
                <div className="quarter-timeline qt-legend">
                  {QUARTER_POINTS.map(([id, name, note, title]) => (
                    <span key={id} className={`qt-point qt-${id}`} title={title}>
                      {name}
                    </span>
                  ))}
                </div>
              </th>
              <th className="activity-column status-subheader" title={`${ACTIVITY_TITLE}\n\n${ACTIVITY_HOW}`}>
                Activity
              </th>
            </tr>
          </thead>
          <tbody>
            {displayRows.map((row, index) => {
              // The row colour follows the Trend: red when slipping, green when improving.
              const progressClass = `row-${projectedTrend(row).name.toLowerCase()}`;
              const currentPhaseIndex = WORKFLOW_PHASES.indexOf(row.currentPhase);
              const githubValue = String(row.github || "").trim();
              const hasGithub =
                githubValue &&
                githubValue.toLowerCase() !== "not set yet" &&
                githubValue.toLowerCase() !== "n/a";
              const latestReleaseUrl = hasGithub ? getLatestReleaseUrl(githubValue) : "";
              const specKey = specKeyOf(row);
              const specSummary = summaries[specKey];
              const specTags = <SpecTags row={row} />;

              return (
                <tr
                  key={`${row.jiraUrl || row.summary}-${index}`}
                  id={specKey ? `spec-${specKey}` : undefined}
                  onClick={() => specKey && focusRow(specKey, { scroll: false })}
                  className={`${progressClass} ${phaseClass(row.currentPhase)}${
                    specKey && specKey === focusRowKey ? " row-focused" : ""
                  }`.trim()}
                >
                  <td className="specification-column">
                    <a href={row.jiraUrl} target="_blank" rel="noreferrer">
                      {row.summary}
                    </a>
                    {!bodOnly ? (
                      row.lastContribution ? (
                        <div
                          className="spec-updated"
                          title={`Last contribution${
                            row.lastContributionSource
                              ? ` (source: ${row.lastContributionSource})`
                              : ""
                          }`}
                        >
                          <span className="spec-updated-text">
                            {formatUpdateDate(row.lastContribution)} · {formatRelativeAge(row.lastContribution)}
                          </span>
                          {specTags}
                        </div>
                      ) : (
                        <div className="spec-updated no-activity">
                          <span className="spec-updated-text">No recent contribution found</span>
                          {specTags}
                        </div>
                      )
                    ) : (
                      <div className="spec-updated">{specTags}</div>
                    )}
                    <div className="tooltip-text">
                      {row.summary}
                      <br />
                      <a href={row.jiraUrl} target="_blank" rel="noreferrer">
                        View in Jira
                      </a>
                    </div>
                  </td>
                  {DISPLAY_PHASES.map((phase) => {
                    const phaseIndex = WORKFLOW_PHASES.indexOf(phase);
                    let content = "...";
                    let className = "bg-upcoming";
                    let title = `Upcoming Phase: ${phase}`;

                    if (phase === row.currentPhase && row.phaseTasksStatus === "Done") {
                      // Every task of the phase is done; only its gate is pending.
                      content = "\u2713";
                      className = "bg-completed";
                      title = `Tasks Complete: ${phase}`;
                    } else if (phase === row.currentPhase) {
                      content = <ExplorerHourglass specKey={specKey} />;
                      className = "in-progress";
                      title = `In Progress: ${phase}`;
                    } else if (currentPhaseIndex >= 0 && phaseIndex < currentPhaseIndex) {
                      content = "\u2713";
                      className = "bg-completed";
                      title = `Completed Phase: ${phase}`;
                    }

                    // The Ratification-Ready divider now sits on the Public
                    // Review cell, which is the first column of that group.
                    const cell = (
                      <td className={`text-center phase-cell ${phaseClass(phase)}`} key={`${row.summary}-${phase}`}>
                        <span className={className} title={title} style={{ whiteSpace: "nowrap" }}>
                          {content}
                        </span>
                      </td>
                    );

                    if (phase === "Specification in Publication") {
                      const bod = getBodApprovalState(row);
                      let bodContent = "...";
                      let bodClass = "bg-upcoming";
                      let bodTitle = `Upcoming: BoD Approval${
                        bod.label ? ` (${bod.label})` : ""
                      }`;
                      if (bod.kind === "completed") {
                        bodContent = "\u2713";
                        bodClass = "bg-completed";
                        bodTitle = `BoD Approval Complete${
                          bod.label ? `: ${bod.label}` : ""
                        }`;
                      } else if (bod.kind === "in-progress") {
                        bodContent = <ExplorerHourglass specKey={specKey} />;
                        bodClass = "in-progress";
                        bodTitle = `BoD Approval In Progress${
                          bod.label ? `: ${bod.label}` : ""
                        }`;
                      }

                      const bodCell = (
                        <td className="text-center phase-cell ph-publication publication-divider" key={`${row.summary}-bod-approval`}>
                          <span
                            className={bodClass}
                            title={bodTitle}
                            style={{ whiteSpace: "nowrap" }}
                          >
                            {bodContent}
                          </span>
                        </td>
                      );

                      return [bodCell, cell];
                    }

                    if (phase === "Ratification-Ready") {
                      const publicReview = getPublicReviewState(row);
                      let prContent = "...";
                      let prClass = "bg-upcoming";
                      let prTitle = `Upcoming: Public Review${
                        publicReview.label ? ` (${publicReview.label})` : ""
                      }`;
                      if (publicReview.kind === "completed") {
                        prContent = "\u2713";
                        prClass = "bg-completed";
                        prTitle = `Public Review Complete${
                          publicReview.label ? `: ${publicReview.label}` : ""
                        }`;
                      } else if (publicReview.kind === "in-progress") {
                        prContent = <ExplorerHourglass specKey={specKey} />;
                        prClass = "in-progress";
                        prTitle = `Public Review In Progress${
                          publicReview.label ? `: ${publicReview.label}` : ""
                        }`;
                      }

                      const publicReviewCell = (
                        <td
                          className="text-center phase-cell ph-ratification-ready ratification-divider"
                          key={`${row.summary}-public-review`}
                        >
                          <span
                            className={prClass}
                            title={prTitle}
                            style={{ whiteSpace: "nowrap" }}
                          >
                            {prContent}
                          </span>
                        </td>
                      );

                      const tscApproval = getTscApprovalState(row);
                      let tscContent = "...";
                      let tscClass = "bg-upcoming";
                      let tscTitle = `Upcoming: TSC Approval${
                        tscApproval.label ? ` (${tscApproval.label})` : ""
                      }`;
                      if (tscApproval.kind === "completed") {
                        tscContent = "\u2713";
                        tscClass = "bg-completed";
                        tscTitle = `TSC Approval Complete${
                          tscApproval.label ? `: ${tscApproval.label}` : ""
                        }`;
                      } else if (tscApproval.kind === "in-progress") {
                        tscContent = <ExplorerHourglass specKey={specKey} />;
                        tscClass = "in-progress";
                        tscTitle = `TSC Approval In Progress${
                          tscApproval.label ? `: ${tscApproval.label}` : ""
                        }`;
                      }

                      const tscApprovalCell = (
                        <td className="text-center phase-cell ph-ratification-ready" key={`${row.summary}-tsc-approval`}>
                          <span
                            className={tscClass}
                            title={tscTitle}
                            style={{ whiteSpace: "nowrap" }}
                          >
                            {tscContent}
                          </span>
                        </td>
                      );

                      return [publicReviewCell, tscApprovalCell, cell];
                    }

                    if (phase !== "Stabilization") {
                      return cell;
                    }

                    const arc = getArcReviewState(row);
                    let arcContent = "...";
                    let arcClass = "bg-upcoming";
                    let arcTitle = `Upcoming: ARC Approval${arc.label ? ` (${arc.label})` : ""}`;
                    if (arc.kind === "completed") {
                      arcContent = "\u2713";
                      arcClass = "bg-completed";
                      arcTitle = `ARC Approval Complete${arc.label ? `: ${arc.label}` : ""}`;
                    } else if (arc.kind === "in-progress") {
                      arcContent = <ExplorerHourglass specKey={specKey} />;
                      arcClass = "in-progress";
                      arcTitle = `ARC Approval In Progress${arc.label ? `: ${arc.label}` : ""}`;
                    }

                    const arcCell = (
                      <td className="text-center phase-cell ph-freeze" key={`${row.summary}-arc-review`}>
                        <span className={arcClass} title={arcTitle} style={{ whiteSpace: "nowrap" }}>
                          {arcContent}
                        </span>
                      </td>
                    );

                    return [cell, arcCell];
                  })}
                  <td className="quarter-timeline-column progress-divider">
                    <QuarterTimeline row={row} onTrend={() => setTrendKey(specKey)} />
                  </td>
                  <td className="narrow-column activity-column">
                    {(() => {
                      const entry = activity.specs[specKey];
                      return entry ? (
                        <button
                          type="button"
                          className={`activity-dot ${activityClass(entry.level)}`}
                          onClick={() => setActivityKey(specKey)}
                          title={`${entry.level}. Click for the breakdown.`}
                          aria-label={`Activity: ${entry.level}`}
                        />
                      ) : (
                        <span className="activity-none" title="Not measured yet">—</span>
                      );
                    })()}
                  </td>
                  <td className="links-column progress-divider">
                    <div className="icon-group">
                      {specSummary?.summary ? (
                        <button
                          type="button"
                          className="icon-button summary-button"
                          onClick={() => setSummaryKey(specKey)}
                          title="AI summary"
                          aria-label={`AI summary of ${row.summary}`}
                        >
                          <SummaryIcon />
                        </button>
                      ) : (
                        <span className="icon-disabled" title="No AI summary yet">
                          <SummaryIcon />
                        </span>
                      )}
                      {hasGithub ? (
                        <a
                          href={githubValue}
                          target="_blank"
                          rel="noreferrer"
                          className="icon-link"
                          title="GitHub Repository"
                        >
                          <img
                            src={`${assetBase}github-mark.svg`}
                            alt="GitHub Logo"
                            width="20"
                            height="20"
                            className="icon-img"
                          />
                        </a>
                      ) : (
                        <span className="icon-disabled" title="No GitHub repository set">
                          <img
                            src={`${assetBase}github-mark.svg`}
                            alt="No GitHub repository set"
                            width="20"
                            height="20"
                            className="icon-img"
                          />
                        </span>
                      )}
                      {latestReleaseUrl ? (
                        <a
                          href={latestReleaseUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="icon-link"
                          title="Latest Release"
                        >
                          <img
                            src={`${assetBase}release-tag.svg`}
                            alt="Latest release"
                            width="18"
                            height="18"
                            className="icon-img"
                          />
                        </a>
                      ) : (
                        <span className="icon-disabled" title="No releases available">
                          <img
                            src={`${assetBase}release-tag.svg`}
                            alt="No releases available"
                            width="18"
                            height="18"
                            className="icon-img"
                          />
                        </span>
                      )}
                      {specKey ? (
                        <a
                          href={explorerUrl(specKey)}
                          target="_blank"
                          rel="noreferrer"
                          className="icon-link"
                          title="Open in the Development Explorer"
                          aria-label={`${row.summary} in the Development Explorer`}
                        >
                          <ExplorerIcon />
                        </a>
                      ) : null}
                      {/^RVG-\d+$/.test(row.groupKey) ? (
                        <a
                          href={tcDashboardUrl(row.groupKey)}
                          target="_blank"
                          rel="noreferrer"
                          className="icon-link"
                          title={`${row.group || row.groupKey} in the Technical Committee Dashboard`}
                          aria-label={`${row.group || row.groupKey} in the Technical Committee Dashboard`}
                        >
                          <GroupIcon />
                        </a>
                      ) : (
                        <span className="icon-disabled" title="No task group linked">
                          <GroupIcon />
                        </span>
                      )}
                      {!bodOnly && (
                        <button
                          type="button"
                          className="icon-button"
                          onClick={() => handleShare(row)}
                          title="Share"
                        >
                          <img
                            src={`${assetBase}paper-plane-2563.svg`}
                            alt="Share"
                            width="16"
                            height="16"
                            className="icon-img"
                          />
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        </div>
        </section>

        {ratified?.specs?.length ? (
          <section className="card ratified-card" id="ratified">
            <div className="card-header">
              <h2 className="card-title">
                Ratified in {ratified.year} <span className="card-hint">{ratified.count}</span>
              </h2>
            </div>
            <div className="card-body">
              <table className="ratified-table">
                <thead>
                  <tr>
                    <th>Specification</th>
                    <th>Key</th>
                    <th>Quarter</th>
                    <th>Ratified</th>
                  </tr>
                </thead>
                <tbody>
                  {[...ratified.specs]
                    .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")))
                    .map((spec) => {
                      const month = Number(String(spec.date || "").slice(5, 7));
                      const quarter = month ? `${String(ratified.year).slice(2)}Q${Math.floor((month - 1) / 3) + 1}` : "\u2013";
                      return (
                        <tr
                          key={spec.key}
                          id={`ratified-${spec.key}`}
                          className={spec.key === ratifiedFocusKey ? "row-focused" : undefined}
                          onClick={() => setRatifiedFocusKey(spec.key)}
                        >
                          <td>
                            <a href={`https://riscv.atlassian.net/browse/${spec.key}`} target="_blank" rel="noreferrer">
                              {spec.summary}
                            </a>
                          </td>
                          <td className="ratified-key">{spec.key}</td>
                          <td className="ratified-key">{quarter}</td>
                          <td className="ratified-date">{spec.date || "\u2013"}</td>
                        </tr>
                      );
                    })}
                </tbody>
              </table>
              <div className="summary-meta">
                Ratified = the date the Board of Directors ratified the specification.
              </div>
            </div>
          </section>
        ) : null}

        {/* Upcoming approvals is hidden for now (to be reworked); its data is still computed. */}
        <details
          id="about-ratification"
          className="card about-trend"
          open={aboutTrendOpen}
          onToggle={(event) => setAboutTrendOpen(event.currentTarget.open)}
        >
          <summary>About Ratification Quarter and Progress</summary>
          <div className="about-trend-body">
            <h4>Ratification Quarter</h4>
            <ul>
              <li><strong>Baseline</strong>: the original commitment, set when the Ratification Plan
                was approved. It never changes.</li>
              <li><strong>Projected</strong>: today's forecast, from the latest replan. It moves every
                time the specification is replanned.</li>
            </ul>
            <h4>Ratification Progress</h4>
            <ul>
              <li><strong>vs Baseline</strong>: Projected compared with Baseline. On Track if it is the
                same quarter or earlier, Exposed if 1 quarter later, Late if 2 or more quarters
                later; the number of quarters is shown, e.g. late 3Q. It colours the Baseline
                quarter: are we late against what we committed?</li>
              <li><strong>Trend</strong>: the direction of the <strong>last change to Projected</strong>,
                read from the Jira history each time the dashboard data is refreshed.
                <ul>
                  <li><span className="trend-slipping">↓</span> <strong>Slipping</strong>: moved to a later quarter.</li>
                  <li><span className="trend-improving">↑</span> <strong>Improving</strong>: moved to an earlier quarter.</li>
                  <li><span className="trend-steady">→</span> <strong>Steady</strong>: no change in the last {TREND_WINDOW_DAYS} days, or no history yet.</li>
                </ul>
                Only changes from the last {TREND_WINDOW_DAYS} days count, so an old slip fades to
                Steady. Trend does not show how far a specification moved: hover the arrow to see
                the old and new quarter and the date of the change.</li>
            </ul>
            <p>Hover any header or cell in these columns for details.</p>
          </div>
        </details>
      </div>
      {(() => {
        const summaryRow = summaryKey ? rows.find((row) => specKeyOf(row) === summaryKey) : null;
        const entry = summaryKey ? summaries[summaryKey] : null;
        return summaryRow && entry?.summary ? (
          <SummaryDialog row={summaryRow} entry={entry} onClose={closeSummary} />
        ) : null;
      })()}
      {(() => {
        const activityRow = activityKey ? rows.find((row) => specKeyOf(row) === activityKey) : null;
        const entry = activityKey ? activity.specs[activityKey] : null;
        return activityRow && entry ? (
          <ActivityDialog row={activityRow} entry={entry} meta={activity} onClose={closeActivity} />
        ) : null;
      })()}
      {(() => {
        const trendRow = trendKey ? rows.find((row) => specKeyOf(row) === trendKey) : null;
        return trendRow ? <TrendDialog row={trendRow} onClose={closeTrend} /> : null;
      })()}
      {showRadar ? <CategoryRadarDialog rows={rows} onClose={closeRadar} /> : null}

      {showBackToTop ? (
        <button
          className="back-to-top"
          type="button"
          onClick={() => window.scrollTo({ top: 0, behavior: "smooth" })}
        >
          Back to top
        </button>
      ) : null}
    </div>
  );
}

export default App;
