// "Next 24 hours" agenda card for daily notes: every event from now until the same time tomorrow.
// Use in a note:  ```dataviewjs
//                 await dv.view("Templates/views/next-24h")
//                 ```
// Optional input: await dv.view("Templates/views/next-24h", { meetingFolder: "Meetings" })
// Events come from the Full Calendar plugin; details (location, notes, people, call link)
// are read straight from the CalDAV server with Full Calendar's saved login.

// dv.view() runs this file through new Function(), where require("obsidian") isn't
// available (it throws, and Dataview swallows the error, leaving a blank block).
// So use Obsidian's globals, with small fallbacks for what isn't global.
let obs = {};
try { obs = require("obsidian"); } catch (e) { /* not available inside dv.view */ }
const requestUrl = obs.requestUrl || window.requestUrl;
const Notice = obs.Notice || window.Notice;
const normalizePath = obs.normalizePath ||
  ((p) => p.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/|\/$/g, "").normalize("NFC"));
const ICONS = {
  "alert-circle": '<circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16h.01"/>',
  "arrow-up-right": '<path d="M7 17 17 7M8 7h9v9"/>',
  "chevron-right": '<path d="m9 6 6 6-6 6"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  repeat: '<path d="M17 2l4 4-4 4"/><path d="M3 11V9a3 3 0 0 1 3-3h15"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v2a3 3 0 0 1-3 3H3"/>',
  "map-pin": '<path d="M12 21s-7-6.2-7-11a7 7 0 0 1 14 0c0 4.8-7 11-7 11z"/><circle cx="12" cy="10" r="2.5"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16 4.5a3.5 3.5 0 0 1 0 7M18 14a6 6 0 0 1 3.5 6"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
  loader: '<path d="M12 3v3M12 18v3M4.6 4.6l2.1 2.1M17.3 17.3l2.1 2.1M3 12h3M18 12h3M4.6 19.4l2.1-2.1M17.3 6.7l2.1-2.1"/>',
};
const setIcon = obs.setIcon || ((el, name) => {
  el.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONS[name] || ""}</svg>`;
});
const { DateTime } = dv.luxon;
const MEETING_FOLDER = (input && input.meetingFolder) || "Meetings";
const DETAILS_TTL_MS = 10 * 60 * 1000;

const root = dv.container.createDiv({ cls: "n24" });
const fc = app.plugins.plugins["obsidian-full-calendar"];
if (!fc?.cache || !fc.renderCalendar) {
  notice("Full Calendar isn't loaded, so upcoming events can't be shown.");
  return;
}

// ---- Time window: now -> now + 24 h (recomputed on every render) -------------
const page = dv.current();
let winStart, winEnd;
function setWindow() {
  winStart = DateTime.now().startOf("minute");
  winEnd = winStart.plus({ hours: 24 });
}
setWindow();
const timeFmt = fc.settings?.timeFormat24h === false ? "h:mm a" : "HH:mm";

// ---- Shared state (survives Dataview re-runs) -------------------------------
const store = (window.__next24hAgenda ??= { details: null, open: {} });
const noteKey = page?.file?.path ?? "";

// ---- Full Calendar events -> FullCalendar inputs -----------------------------
const pad = (t) => (t && t.length === 4 ? "0" + t : t);
const at = (d, t) => `${d}T${pad(t)}`;

function toInput(id, e) {
  const b = { id, title: e.title, allDay: !!e.allDay };
  if (e.type === "recurring") {
    return { ...b, daysOfWeek: e.daysOfWeek.map((c) => "UMTWRFS".indexOf(c)),
      startRecur: e.startRecur, endRecur: e.endRecur,
      ...(e.allDay ? {} : { startTime: pad(e.startTime), endTime: pad(e.endTime) || undefined }) };
  }
  if (e.type === "rrule") {
    // Full Calendar stores repeat start times as local wall-clock times (checked against
    // iCloud: a weekly 08:30 Asia/Singapore event is stored as startTime "08:30").
    const dtstart = e.allDay ? DateTime.fromISO(e.startDate)
      : DateTime.fromISO(at(e.startDate, e.startTime));
    if (!dtstart.isValid) return null;
    const rule = e.rrule.split("\n").filter((l) => !l.startsWith("DTSTART")).join("\n");
    let duration;
    if (!e.allDay && e.endTime) {
      let m = DateTime.fromISO(`2000-01-01T${pad(e.endTime)}`)
        .diff(DateTime.fromISO(`2000-01-01T${pad(e.startTime)}`), "minutes").minutes;
      if (m <= 0) m += 1440;
      duration = { minutes: m };
    }
    return { ...b, rrule: `DTSTART:${dtstart.toUTC().toFormat("yyyyMMdd'T'HHmmss'Z'")}\n${rule}`,
      exdate: (e.skipDates || []).map((d) => `${d}T${dtstart.toFormat("HH:mm:ss")}`), duration };
  }
  if (e.allDay) {
    const end = e.endDate ? DateTime.fromISO(e.endDate).plus({ days: 1 }).toISODate() : undefined;
    return { ...b, start: e.date, end };
  }
  return { ...b, start: at(e.date, e.startTime),
    end: e.endTime ? at(e.endDate || e.date, e.endTime) : undefined };
}

// Let FullCalendar expand repeats for each day the window touches, in a hidden calendar.
function getInstances() {
  const holder = root.createDiv();
  holder.style.display = "none";
  const colors = {};
  const sources = fc.cache.getAllEvents().map(({ events, color, id }) => {
    colors[id] = color;
    return { id, color, events: events.map((x) => toInput(x.id, x.event)).filter(Boolean) };
  });
  const cal = fc.renderCalendar(holder, sources, {});
  try {
    const s = winStart.toMillis(), e = winEnd.toMillis();
    const seen = new Map();
    for (let d = winStart.startOf("day"); d < winEnd; d = d.plus({ days: 1 })) {
      cal.changeView("listDay", d.toISODate());
      for (const ev of cal.getEvents()) {
        // A one-day all-day event has no end in FullCalendar; it lasts until midnight.
        const a = +ev.start, z = ev.end ? +ev.end : ev.allDay ? a + 864e5 : a + 1;
        if (a < e && z > s) seen.set(`${ev.id}@${a}`, ev);
      }
    }
    return [...seen.values()]
      .map((ev) => ({
        id: ev.id, title: ev.title || "(No title)", allDay: ev.allDay,
        start: DateTime.fromJSDate(ev.start), end: ev.end ? DateTime.fromJSDate(ev.end) : null,
        calId: ev.source?.id, color: colors[ev.source?.id] || "var(--interactive-accent)",
      }));
  } finally {
    cal.destroy();
    holder.remove();
  }
}

// ---- Details from CalDAV ------------------------------------------------------
function uidOf(id) {
  const parts = String(id).split("::");
  return parts[0] === "ics" ? parts[1] : null;
}

function splitLine(line) {
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') q = !q;
    else if (c === ":" && !q) {
      const [name, ...params] = line.slice(0, i).split(";");
      const p = {};
      for (const kv of params) {
        const j = kv.indexOf("=");
        if (j > 0) p[kv.slice(0, j).toUpperCase()] = kv.slice(j + 1).replace(/^"|"$/g, "");
      }
      return { name: name.toUpperCase(), params: p, value: line.slice(i + 1) };
    }
  }
  return null;
}

const unescapeText = (v) => v.replace(/\\n/gi, "\n").replace(/\\([,;\\])/g, "$1");

function parseICS(text) {
  const lines = text.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
  const out = [];
  let cur = null, depth = 0;
  for (const line of lines) {
    if (line === "BEGIN:VEVENT") { cur = []; depth = 0; continue; }
    if (line === "END:VEVENT") { if (cur) out.push(cur); cur = null; continue; }
    if (!cur) continue;
    if (line.startsWith("BEGIN:")) { depth++; continue; }
    if (line.startsWith("END:")) { depth--; continue; }
    if (depth) continue;
    const p = splitLine(line);
    if (p) cur.push(p);
  }
  return out.map((props) => {
    const one = (n) => props.find((p) => p.name === n);
    const person = (p) => p.params.CN || p.value.replace(/^mailto:/i, "");
    return {
      uid: one("UID")?.value,
      recurrenceId: one("RECURRENCE-ID")?.value,
      location: one("LOCATION") ? unescapeText(one("LOCATION").value) : "",
      notes: one("DESCRIPTION") ? unescapeText(one("DESCRIPTION").value).trim() : "",
      url: one("URL")?.value || "",
      rrule: one("RRULE")?.value || "",
      organizer: one("ORGANIZER") ? person(one("ORGANIZER")) : "",
      attendees: props.filter((p) => p.name === "ATTENDEE").map(person),
    };
  });
}

const xmlUnescape = (s) => s.replace(/&#13;/g, "\r").replace(/&#10;/g, "\n").replace(/&lt;/g, "<")
  .replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

async function fetchCalendarWindow(calId) {
  const cal = fc.cache.getCalendarById?.(calId);
  if (!cal || cal.type !== "caldav" || !cal.calendarUrl) return [];
  const utc = (d) => d.toUTC().toFormat("yyyyMMdd'T'HHmmss'Z'");
  const body = `<?xml version="1.0" encoding="utf-8"?>
<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop><C:calendar-data/></D:prop>
  <C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT">
    <C:time-range start="${utc(winStart)}" end="${utc(winEnd)}"/>
  </C:comp-filter></C:comp-filter></C:filter>
</C:calendar-query>`;
  const { username, password } = cal.credentials || {};
  const res = await requestUrl({
    url: cal.calendarUrl, method: "REPORT", body, throw: false,
    headers: {
      Depth: "1", "Content-Type": "application/xml; charset=utf-8",
      Authorization: "Basic " + btoa(unescape(encodeURIComponent(`${username}:${password}`))),
    },
  });
  if (res.status >= 300) throw new Error(`CalDAV ${res.status}`);
  const blocks = [...res.text.matchAll(/<[^>]*calendar-data[^>]*>([\s\S]*?)<\/[^>]*calendar-data>/g)];
  return blocks.flatMap((m) => parseICS(xmlUnescape(m[1])));
}

// Cached for a few minutes; the fetch covers a little past the window so it stays
// useful while the window slides forward.
function cachedDetails() {
  const hit = store.details;
  return hit && Date.now() - hit.at < DETAILS_TTL_MS ? hit.events : null;
}
async function loadDetails(calIds) {
  const hit = cachedDetails();
  if (hit) return hit;
  const lists = await Promise.all(calIds.map((id) => fetchCalendarWindow(id).catch((e) => {
    console.warn("Next 24h agenda: couldn't load details", e);
    return [];
  })));
  const events = lists.flat();
  store.details = { at: Date.now(), events };
  return events;
}

function detailsFor(ev, all) {
  const uid = uidOf(ev.id);
  if (!uid || !all) return null;
  const mine = all.filter((d) => d.uid === uid);
  const ymd = ev.start.toFormat("yyyyMMdd");
  return mine.find((d) => d.recurrenceId?.startsWith(ymd)) || mine.find((d) => !d.recurrenceId) || mine[0] || null;
}

const CALL_HOSTS = /(zoom\.us|meet\.google\.com|teams\.microsoft\.com|teams\.live\.com|facetime\.apple\.com|webex\.com|whereby\.com|meet\.jit\.si|around\.co|chime\.aws)/i;
function callLink(d) {
  if (!d) return null;
  const urls = [d.url, d.location, d.notes].join(" ").match(/https?:\/\/[^\s<>"')]+/g) || [];
  return urls.find((u) => CALL_HOSTS.test(u)) || null;
}

const DAY_NAMES = { MO: "Mon", TU: "Tue", WE: "Wed", TH: "Thu", FR: "Fri", SA: "Sat", SU: "Sun" };
function repeatText(rrule) {
  if (!rrule) return "";
  const r = Object.fromEntries(rrule.replace(/^RRULE:/, "").split(";").map((kv) => kv.split("=")));
  const n = Number(r.INTERVAL || 1);
  const days = (r.BYDAY || "").split(",").filter(Boolean).map((d) => d.replace(/^[-+\d]+/, ""));
  const every = (unit) => (n > 1 ? `Every ${n} ${unit}s` : `Every ${unit}`);
  switch (r.FREQ) {
    case "DAILY": return every("day");
    case "WEEKLY":
      if (days.join() === "MO,TU,WE,TH,FR" && n === 1) return "Every weekday";
      return days.length ? `${n > 1 ? `Every ${n} weeks` : "Weekly"} on ${days.map((d) => DAY_NAMES[d] || d).join(", ")}` : every("week");
    case "MONTHLY": return every("month");
    case "YEARLY": return every("year");
    default: return "Repeats";
  }
}

// ---- Formatting -------------------------------------------------------------
function durationText(ev) {
  if (ev.allDay || !ev.end) return "";
  const m = Math.round(ev.end.diff(ev.start, "minutes").minutes);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60), r = m % 60;
  return r ? `${h} h ${r} min` : `${h} h`;
}
const fmtTime = (d) => d.toFormat(timeFmt);
function whenText(ev) {
  if (ev.allDay) return `${ev.start.toFormat("ccc, LLL d")} · All day`;
  const sameDay = !ev.end || ev.end.hasSame(ev.start, "day");
  const end = !ev.end ? "" : sameDay ? ` – ${fmtTime(ev.end)}` : ` – ${ev.end.toFormat("ccc, LLL d")} ${fmtTime(ev.end)}`;
  const dur = durationText(ev);
  return `${ev.start.toFormat("ccc, LLL d")} · ${fmtTime(ev.start)}${end}${dur ? ` (${dur})` : ""}`;
}
// "Today" / "Tomorrow" label for the day an event is listed under.
function dayLabel(d) {
  const diff = Math.round(d.startOf("day").diff(winStart.startOf("day"), "days").days);
  const name = diff === 0 ? "Today" : diff === 1 ? "Tomorrow" : d.toFormat("cccc");
  return `${name} · ${d.toFormat("ccc, LLL d")}`;
}
function shortPlace(d) {
  if (!d?.location) return "";
  return /^https?:\/\//i.test(d.location.trim()) ? "Video call" : d.location.split("\n")[0];
}

// ---- DOM helpers --------------------------------------------------------------
function icon(parent, name, cls = "n24-icon") {
  const s = parent.createSpan({ cls });
  setIcon(s, name);
  s.setAttr("aria-hidden", "true");
  return s;
}
function notice(text) {
  root.empty();
  const box = root.createDiv({ cls: "n24-card n24-notice" });
  icon(box, "alert-circle");
  box.createSpan({ text });
}
function button(parent, text, cls, onClick) {
  const b = parent.createEl("button", { cls: `n24-btn ${cls || ""}`, text });
  b.type = "button";
  b.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); onClick(); });
  return b;
}

// ---- Actions ----------------------------------------------------------------------
async function createMeetingNote(ev, d) {
  const safe = ev.title.replace(/[\\/:*?"<>|#^[\]]/g, "").trim() || "Meeting";
  const evISO = ev.start.toISODate();
  const path = normalizePath(`${MEETING_FOLDER}/${evISO} ${safe}.md`);
  let file = app.vault.getAbstractFileByPath(path);
  if (!file) {
    if (!app.vault.getAbstractFileByPath(MEETING_FOLDER)) await app.vault.createFolder(MEETING_FOLDER);
    const people = d ? [d.organizer, ...d.attendees].filter(Boolean) : [];
    const yaml = (s) => JSON.stringify(s);
    const lines = [
      "---",
      `date: ${evISO}`,
      ev.allDay ? "time: all day" : `time: ${yaml(`${fmtTime(ev.start)}${ev.end ? `-${fmtTime(ev.end)}` : ""}`)}`,
      d?.location ? `location: ${yaml(d.location.split("\n")[0])}` : null,
      people.length ? `attendees:\n${[...new Set(people)].map((p) => `  - ${yaml(p)}`).join("\n")}` : null,
      "---",
      `# ${ev.title}`,
      "",
      `From [[${window.moment().format("YYYYMMDD dddd")}]]`,
      "",
      "## Notes",
      "",
      "",
      "## Action items",
      "- [ ] ",
      "",
    ].filter((l) => l !== null);
    file = await app.vault.create(path, lines.join("\n"));
  }
  await app.workspace.getLeaf("tab").openFile(file);
}

// Open Apple's Calendar app at the event's date and time.
// iPhone/iPad: the calshow: link takes seconds since 2001-01-01.
// Mac: Calendar has no such link, so ask it through AppleScript.
function openInAppleCalendar(ev) {
  const when = ev.allDay ? ev.start.set({ hour: 9 }) : ev.start;
  if (app.isMobile) {
    const secs = Math.round(when.toSeconds() - DateTime.fromISO("2001-01-01T00:00:00Z").toSeconds());
    window.open(`calshow:${secs}`);
    return;
  }
  if (typeof process === "undefined" || process.platform !== "darwin") return openCalendar();
  const script = [
    "set d to current date",
    "set day of d to 1",
    `set year of d to ${when.year}`,
    `set month of d to ${when.month}`,
    `set day of d to ${when.day}`,
    `set time of d to ${when.hour * 3600 + when.minute * 60}`,
    'tell application "Calendar"',
    "activate",
    "switch view to day view",
    "view calendar at d",
    "end tell",
  ];
  const args = script.flatMap((l) => ["-e", l]);
  window.require("child_process").execFile("osascript", args, (err) => {
    if (err) {
      console.warn("Next 24h agenda: couldn't open Calendar", err);
      new Notice("Couldn't open Calendar.");
    }
  });
}

function openCalendar() {
  if (typeof fc.activateView === "function") fc.activateView();
  else new Notice("Couldn't open Full Calendar.");
}

// ---- Render ---------------------------------------------------------------------------
let details = cachedDetails();
let loading = false;

function render() {
  root.empty();
  setWindow();

  let events;
  try {
    events = getInstances();
  } catch (e) {
    console.error("Next 24h agenda:", e);
    notice("Couldn't read Full Calendar events.");
    return;
  }
  // Each event is listed under the day it is on within the window (ongoing ones under today).
  const shownOn = (ev) => (ev.start < winStart ? winStart : ev.start).startOf("day");
  events.sort((a, b) => (shownOn(a) - shownOn(b)) || (b.allDay - a.allDay) ||
    (a.start.toMillis() - b.start.toMillis()) || a.title.localeCompare(b.title));
  const timed = events.filter((e) => !e.allDay);
  const accent = events[0]?.color || fc.cache.getAllEvents()[0]?.color || "var(--interactive-accent)";
  root.style.setProperty("--n24-accent", accent);

  const card = root.createEl("section", { cls: "n24-card", attr: { "aria-label": "Events in the next 24 hours" } });

  // Header
  const head = card.createDiv({ cls: events.length ? "n24-head" : "n24-head n24-head-empty" });
  const left = head.createDiv({ cls: "n24-head-left" });
  const tile = left.createDiv({ cls: "n24-tile" });
  tile.createSpan({ cls: "n24-tile-num", text: "24" });
  tile.createSpan({ cls: "n24-tile-unit", text: "HRS" });
  const titles = left.createDiv({ cls: "n24-head-text" });
  const until = `until ${winEnd.toFormat("ccc")} ${fmtTime(winEnd)}`;
  if (events.length) {
    titles.createSpan({ cls: "n24-head-title", text: "Next 24 hours" });
    const n = events.length;
    const next = timed.find((e) => e.start >= winStart);
    const nextTxt = next ? ` · next at ${fmtTime(next.start)}` : "";
    titles.createSpan({ cls: "n24-head-sub", text: `${n} event${n === 1 ? "" : "s"} ${until}${nextTxt}` });
  } else {
    titles.createSpan({ cls: "n24-head-title", text: "Nothing in the next 24 hours" });
    titles.createSpan({ cls: "n24-head-sub", text: `Clear ${until}.` });
  }
  const openBtn = head.createEl("button", { cls: "n24-link", attr: { "aria-label": "Open calendar" } });
  openBtn.type = "button";
  openBtn.createSpan({ text: "Open calendar" });
  icon(openBtn, "arrow-up-right");
  openBtn.addEventListener("click", openCalendar);

  if (!events.length) return;

  // One section per day the window touches.
  const days = [...new Set(events.map((e) => shownOn(e).toMillis()))].map((ms) => DateTime.fromMillis(ms));
  for (const d of days) {
    const dEnd = d.plus({ days: 1 });
    const mine = events.filter((e) => +shownOn(e) === +d);
    const allDay = mine.filter((e) => e.allDay);
    const dayTimed = mine.filter((e) => !e.allDay);

    const sec = card.createDiv({ cls: "n24-day" });
    sec.createDiv({ cls: "n24-day-label", text: dayLabel(d).toUpperCase() });

    if (allDay.length) {
      const row = sec.createDiv({ cls: "n24-allday" });
      row.createSpan({ cls: "n24-label", text: "ALL DAY" });
      for (const ev of allDay) {
        const chip = row.createEl("button", { cls: "n24-chip", text: ev.title });
        chip.type = "button";
        chip.style.setProperty("--n24-ev", ev.color);
        const isOpen = store.open[noteKey] === ev.id;
        chip.setAttr("aria-expanded", String(isOpen));
        chip.toggleClass("is-open", isOpen);
        chip.addEventListener("click", () => toggle(ev.id));
      }
      const openAllDay = allDay.find((ev) => store.open[noteKey] === ev.id);
      if (openAllDay) renderDetails(sec.createDiv({ cls: "n24-allday-details" }), openAllDay);
    }

    if (dayTimed.length) {
      const list = sec.createDiv({ cls: "n24-list" });
      for (const ev of dayTimed) {
        const isOpen = store.open[noteKey] === ev.id;
        const item = list.createDiv({ cls: isOpen ? "n24-item is-open" : "n24-item" });
        item.style.setProperty("--n24-ev", ev.color);
        if (ev.start < winStart) item.addClass("is-now");
        const row = item.createEl("button", { cls: "n24-row", attr: { "aria-expanded": String(isOpen) } });
        row.type = "button";
        const t = row.createSpan({ cls: "n24-time" });
        t.createSpan({ cls: "n24-start", text: ev.start < d ? "…" : fmtTime(ev.start) });
        if (ev.end) t.createSpan({ cls: "n24-end", text: ev.end > dEnd ? "…" : fmtTime(ev.end) });
        row.createSpan({ cls: "n24-bar" });
        const body = row.createSpan({ cls: "n24-body" });
        body.createSpan({ cls: "n24-title", text: ev.title });
        const meta = [ev.start < winStart ? "Now" : "", durationText(ev), shortPlace(detailsFor(ev, details))]
          .filter(Boolean).join(" · ");
        if (meta) body.createSpan({ cls: "n24-meta", text: meta });
        icon(row, "chevron-right", "n24-chevron");
        row.addEventListener("click", () => toggle(ev.id));
        if (isOpen) renderDetails(item.createDiv({ cls: "n24-details-wrap" }), ev);
      }
    }
  }

  // Footer
  const foot = card.createDiv({ cls: "n24-foot" });
  foot.createSpan({ cls: "n24-dot" });
  const names = [...new Set(events.map((e) => fc.cache.getCalendarById?.(e.calId)?.name).filter(Boolean))];
  const last = fc.cache.lastRevalidation;
  const synced = last ? ` · synced ${window.moment(last).fromNow()}` : "";
  foot.createSpan({ text: `${names.join(", ") || "Full Calendar"}${synced}` });

  // Fetch details for the window once, then redraw with locations filled in.
  if (!details && !loading) {
    const calIds = [...new Set(events.map((e) => e.calId).filter(Boolean))];
    loading = true;
    loadDetails(calIds).then((d) => { details = d; loading = false; if (root.isConnected) render(); });
  }
}

function renderDetails(wrap, ev) {
  const d = detailsFor(ev, details);
  const box = wrap.createDiv({ cls: "n24-details" });
  const facts = box.createDiv({ cls: "n24-facts" });
  const fact = (name, text) => {
    const r = facts.createDiv({ cls: "n24-fact" });
    icon(r, name);
    r.createSpan({ text });
  };
  fact("clock", whenText(ev));
  if (d?.rrule) fact("repeat", repeatText(d.rrule));
  if (d?.location) fact("map-pin", d.location);
  const people = d ? [...new Set([d.organizer, ...d.attendees].filter(Boolean))] : [];
  if (people.length) fact("users", people.length > 4 ? `${people.slice(0, 3).join(", ")} and ${people.length - 3} others` : people.join(", "));
  const calName = fc.cache.getCalendarById?.(ev.calId)?.name;
  if (calName) fact("calendar", calName);
  if (!details && loading) fact("loader", "Loading details…");

  if (d?.notes) box.createEl("p", { cls: "n24-notes", text: d.notes });

  const actions = box.createDiv({ cls: "n24-actions" });
  const join = callLink(d);
  if (join) button(actions, "Join call", "mod-cta", () => window.open(join));
  button(actions, "Create meeting note", "", () => createMeetingNote(ev, d).catch((e) => new Notice(`Couldn't create note: ${e.message}`)));
  button(actions, "Open in Calendar", "", () => openInAppleCalendar(ev));
}

function toggle(id) {
  store.open[noteKey] = store.open[noteKey] === id ? null : id;
  render();
}

// Remote events arrive after the cache loads, so redraw when it updates.
// Updates come in bursts during a sync, so wait for a quiet moment.
let pending = null;
const onUpdate = () => {
  if (!root.isConnected) return fc.cache.off("update", onUpdate);
  clearTimeout(pending);
  pending = setTimeout(render, 300);
};
fc.cache.on("update", onUpdate);
// The window slides with the clock, so redraw every minute.
const tick = setInterval(() => {
  if (!root.isConnected) return clearInterval(tick);
  render();
}, 60 * 1000);
if (!fc.cache.initialized) await fc.cache.populate();
fc.cache.revalidateRemoteCalendars();
render();
