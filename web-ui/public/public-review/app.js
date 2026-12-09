// The public review page: reads data.json (written by public-review.py) and
// renders the open reviews and the ones coming up.
// ?preview=open shows the most recent review as if it were open, to check
// the layout while no review is.
(function () {
  "use strict";

  const DAY = 24 * 3600 * 1000;
  const ICONS = {
    pdf: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6M9 14h6M9 17h4"/></svg>',
    github: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 19c-4.3 1.4-4.3-2.5-6-3m12 5v-3.5c0-1 .1-1.4-.5-2 2.8-.3 5.5-1.4 5.5-6a4.6 4.6 0 0 0-1.3-3.2 4.2 4.2 0 0 0-.1-3.2s-1.1-.3-3.5 1.3a12.3 12.3 0 0 0-6.2 0C6.5 2.8 5.4 3.1 5.4 3.1a4.2 4.2 0 0 0-.1 3.2A4.6 4.6 0 0 0 4 9.5c0 4.6 2.7 5.7 5.5 6-.6.6-.6 1.2-.5 2V21"/></svg>',
    mail: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/></svg>',
    thread: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1.1-4.4A8 8 0 1 1 21 12z"/></svg>',
    calendar: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/></svg>',
    issue: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16h.01"/></svg>',
  };

  const esc = (s) =>
    String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const today = () => new Date(new Date().toISOString().slice(0, 10) + "T00:00:00Z");
  const parse = (d) => new Date(d + "T00:00:00Z");
  const iso = (d) => d.toISOString().slice(0, 10);
  const days = (a, b) => Math.round((parse(b) - parse(a)) / DAY);

  function link(href, icon, text, title, primary) {
    if (!href) return `<span class="icon-link disabled" title="${esc(title)} not available">${ICONS[icon]}${esc(text)}</span>`;
    const cls = primary ? "btn sm primary" : "icon-link";
    const external = href.startsWith("http") ? ' target="_blank" rel="noopener"' : "";
    return `<a class="${cls}" href="${esc(href)}" title="${esc(title)}"${external}>${ICONS[icon]}${esc(text)}</a>`;
  }

  const pdfLink = (r, text) =>
    link(r.pdf && r.pdf.url, "pdf", text || (r.pdf && r.pdf.multiple ? "PDFs" : "PDF"),
      r.pdf ? `${r.pdf.multiple ? "Release with the PDFs" : r.pdf.name} (${r.pdf.tag})` : "PDF");

  function newIssue(r) {
    if (!r.repo) return "";
    const title = encodeURIComponent(`Public review comment: ${r.summary}`);
    return `https://github.com/${r.repo}/issues/new?title=${title}`;
  }

  // One review as a single-event calendar file, generated in the browser.
  function addToCalendar(r) {
    const end = iso(new Date(parse(r.due).getTime() + DAY)).replaceAll("-", "");
    const text = (s) => s.replace(/[\\;,]/g, (c) => "\\" + c);
    const ics = [
      "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//RISC-V International//Public Reviews//EN",
      "BEGIN:VEVENT", `UID:${r.key}@tech.riscv.org`,
      `DTSTAMP:${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}Z`,
      `DTSTART;VALUE=DATE:${r.opened.replaceAll("-", "")}`, `DTEND;VALUE=DATE:${end}`,
      `SUMMARY:${text("Public review: " + r.summary)}`,
      `DESCRIPTION:${text("Comment on isa-dev@groups.riscv.org or on GitHub")}`,
      `URL:${(r.pdf && r.pdf.url) || r.github || location.href}`,
      "END:VEVENT", "END:VCALENDAR",
    ].join("\r\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([ics + "\r\n"], { type: "text/calendar" }));
    a.download = `public-review-${r.key}.ics`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  function renderOpen(open, all) {
    const box = document.getElementById("open");
    document.getElementById("open-count").textContent = open.length;
    if (!open.length) {
      box.innerHTML = `<div class="card empty">
        <div><strong>No specification is in public review right now.</strong>
        <p>Subscribe to hear when the next one opens.</p></div>
        <div class="actions">
          <a class="btn sm" href="reviews.ics">${ICONS.calendar}Calendar</a>
          <a class="btn sm" href="feed.xml">RSS</a>
        </div></div>`;
      return;
    }
    box.innerHTML = open
      .map((r) => {
        const total = Math.max(1, days(r.opened, r.due));
        const left = days(iso(today()), r.due);
        const done = Math.min(100, Math.max(0, ((total - left) / total) * 100));
        return `<article class="card review" aria-label="${esc(r.summary)}">
          <div>
            <h3>${esc(r.summary)}</h3>
            <p class="meta">${r.repo ? `github.com/${esc(r.repo)}` : ""}${r.pdf ? ` · ${esc(r.pdf.tag)}` : ""}</p>
          </div>
          <div class="countdown${left <= 7 ? " soon" : ""}">
            <div class="days">${left < 0 ? "Closed" : left === 0 ? "Today" : left}</div>
            <div class="label">${left > 0 ? `${left === 1 ? "day" : "days"} left to comment` : left === 0 ? "last day to comment" : ""}</div>
          </div>
          <div class="window">
            <div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(done)}"
              aria-label="Review window elapsed"><span style="width:${done}%"></span></div>
            <div class="window-dates"><span>Opened ${esc(r.opened)}</span><span>Closes ${esc(r.due)}</span></div>
          </div>
          <div class="actions">
            ${pdfLink(r, r.pdf && r.pdf.multiple ? "Read the PDFs" : "Read the PDF").replace('class="icon-link"', 'class="btn sm primary"')}
            <a class="btn sm" href="${esc(r.isa_dev.comment)}">${ICONS.mail}Comment on isa-dev</a>
            ${r.repo ? `<a class="btn sm" href="${esc(newIssue(r))}" target="_blank" rel="noopener">${ICONS.issue}Open a GitHub issue</a>` : ""}
            ${r.github ? `<a class="btn sm" href="${esc(r.github)}" target="_blank" rel="noopener">${ICONS.github}GitHub</a>` : ""}
            <a class="btn sm" href="${esc(r.isa_dev.discussion)}" target="_blank" rel="noopener">${ICONS.thread}Read the discussion</a>
            <button class="btn sm" type="button" data-ics="${esc(r.key)}">${ICONS.calendar}Add to calendar</button>
          </div>
        </article>`;
      })
      .join("");
    box.querySelectorAll("[data-ics]").forEach((b) =>
      b.addEventListener("click", () => addToCalendar(all.find((r) => r.key === b.dataset.ics))),
    );
  }

  function renderUpcoming(upcoming) {
    document.getElementById("upcoming-count").textContent = upcoming.length;
    const body = document.querySelector("#upcoming tbody");
    if (!upcoming.length) {
      body.innerHTML = `<tr><td colspan="3" class="empty-row">Nothing is in Freeze or Ratification-Ready.</td></tr>`;
      return;
    }
    body.innerHTML = upcoming
      .map((s) => {
        const ready = s.status === "Specification in Ratification-Ready";
        return `<tr>
          <td><div class="name">${esc(s.summary)}</div></td>
          <td><span class="phase ${ready ? "ph-ratification-ready" : "ph-freeze"}">${ready ? "Ratification-Ready" : "Freeze"}</span></td>
          <td><div class="links">${link(s.github, "github", "GitHub", "GitHub")}</div></td>
        </tr>`;
      })
      .join("");
  }

  fetch("data.json", { cache: "no-store" })
    .then((r) => r.json())
    .then((data) => {
      let reviews = data.reviews.slice();
      if (new URLSearchParams(location.search).get("preview") === "open") {
        // Layout check only: the most recent review, shifted to be open today.
        const last = { ...reviews.at(-1), done: false, closed: "" };
        last.opened = iso(new Date(today().getTime() - 30 * DAY));
        last.due = iso(new Date(today().getTime() + 12 * DAY));
        reviews = [...reviews.slice(0, -1), last];
        const banner = document.createElement("div");
        banner.className = "preview-banner";
        banner.textContent = "Preview: the most recent review is shown as if it were open, with made-up dates.";
        document.querySelector(".app-header").after(banner);
      }
      const open = reviews.filter((r) => !r.done).sort((a, b) => a.due.localeCompare(b.due));
      document.getElementById("updated").textContent = (data.updated || "").slice(0, 10);
      renderOpen(open, reviews);
      renderUpcoming(data.upcoming || []);
    })
    .catch(() => {
      document.getElementById("open").innerHTML =
        '<div class="card empty"><div><strong>The review data could not be loaded.</strong></div></div>';
    });
})();
