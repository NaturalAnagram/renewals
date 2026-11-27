// Pure domain logic shared between the browser app (app.js, sync.js) and Node tests (test/logic.test.js).
// Classic script so index.html works with zero build step (including file://), with CommonJS export for Node.

const UPCOMING_MIN = 30;
const UPCOMING_MAX = 90;
const STATUS_RANK = { expired: 0, soon: 1, upcoming: 2, ok: 3 };

// ---------- dates (local time, day precision) ----------

function today() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

function parseDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d);
}

function toIso(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function daysUntil(iso, refToday = today()) {
  return Math.round((parseDate(iso) - refToday) / 86400000);
}

// Adds months, clamping to the end of shorter months (Jan 31 + 1 mo → Feb 28/29).
function addMonths(iso, months) {
  const d = parseDate(iso);
  const day = d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth() + months);
  const lastDay = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(day, lastDay));
  return toIso(d);
}

function relative(days) {
  if (days === 0) return 'today';
  const a = Math.abs(days);
  const text = a < 60 ? `${a} day${a === 1 ? '' : 's'}`
    : a < 730 ? `${Math.round(a / 30.4)} mo`
    : `${(a / 365).toFixed(1)} yr`;
  return days < 0 ? `${text} ago` : `in ${text}`;
}

function cycleText(months) {
  if (months % 12 === 0) return `${months / 12} year${months === 12 ? '' : 's'}`;
  return `${months} month${months === 1 ? '' : 's'}`;
}

// ---------- status ----------

function statusOf(item, refToday = today()) {
  const days = daysUntil(item.expires, refToday);
  if (days < 0) return 'expired';
  const remind = Number(item.remind) || 0;
  if (days <= remind) return 'soon';
  if (days <= remind + Math.min(Math.max(remind, UPCOMING_MIN), UPCOMING_MAX)) return 'upcoming';
  return 'ok';
}

// ---------- URLs ----------

// Normalizes user-entered links (adding https:// if omitted) and allows only http/https.
// Returns '' for empty or invalid/unsafe URLs.
function normalizeUrl(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s) ? s : `https://${s}`;
  try {
    const u = new URL(candidate);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    if (!u.hostname || !u.hostname.includes('.')) return '';
    return u.href;
  } catch {
    return '';
  }
}

function safeUrl(raw) {
  return normalizeUrl(raw);
}

// ---------- renewal history ----------

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Roll forward one cycle from the current expiry; if it's long overdue, keep rolling until it's in the future.
function nextRenewalDate(expires, cycle, refToday = today()) {
  const months = Number(cycle) || 0;
  if (months <= 0 || !ISO_DATE_RE.test(expires || '')) return expires;
  let next = addMonths(expires, months);
  while (daysUntil(next, refToday) < 0) next = addMonths(next, months);
  return next;
}

function applyRenewal(item, refToday = today()) {
  const next = nextRenewalDate(item.expires, item.cycle, refToday);
  const entry = { renewedOn: toIso(refToday), from: item.expires, to: next };
  const history = [entry, ...(Array.isArray(item.history) ? item.history : [])];
  return { ...item, expires: next, history };
}

function undoLastRenewal(item) {
  if (!Array.isArray(item.history) || !item.history.length) return null;
  const [latest, ...rest] = item.history;
  const updated = { ...item, expires: latest.from };
  if (rest.length) updated.history = rest;
  else delete updated.history;
  return { item: updated, undone: latest };
}

function sanitizeHistory(history) {
  if (!Array.isArray(history)) return undefined;
  const cleaned = history
    .filter(h => h && ISO_DATE_RE.test(h.renewedOn) && ISO_DATE_RE.test(h.from) && ISO_DATE_RE.test(h.to))
    .map(h => ({ renewedOn: h.renewedOn, from: h.from, to: h.to }));
  return cleaned.length ? cleaned : undefined;
}

// ---------- calendar export (.ics) ----------

function icsText(s) {
  return String(s || '').replace(/[\\;,]/g, m => '\\' + m).replace(/\r?\n/g, '\\n');
}

// Alert at 9 AM, `days` before the (all-day) expiry. Relative to the event's midnight start.
function icsTrigger(days) {
  return days > 0 ? `-P${days - 1}DT15H` : 'PT9H';
}

// RFC 5545: lines over 75 octets are folded with CRLF + space, without splitting a UTF-8 character.
function foldIcsLine(line) {
  const utf8Len = s => new TextEncoder().encode(s).length;
  const out = [];
  let cur = '', limit = 75;
  for (const ch of line) {
    if (utf8Len(cur + ch) > limit) { out.push(cur); cur = ''; limit = 74; }
    cur += ch;
  }
  out.push(cur);
  return out.join('\r\n ');
}

function buildIcs(items, refToday = today(), stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '')) {
  const upcoming = items.filter(it => daysUntil(it.expires, refToday) >= 0);
  if (!upcoming.length) return '';

  const events = upcoming.map(it => {
    const start = it.expires.replace(/-/g, '');
    const nextDay = new Date(parseDate(it.expires));
    nextDay.setDate(nextDay.getDate() + 1);
    const url = safeUrl(it.url);
    const description = [
      it.provider && `Provider: ${it.provider}`,
      it.phone && `Phone: ${it.phone}`,
      url && `Renew: ${url}`,
      it.notes,
    ].filter(Boolean).join('\n');

    return [
      'BEGIN:VEVENT',
      `UID:${it.id}@renewals`,
      `DTSTAMP:${stamp}`,
      `DTSTART;VALUE=DATE:${start}`,
      `DTEND;VALUE=DATE:${toIso(nextDay).replace(/-/g, '')}`,
      `SUMMARY:${icsText('Expires: ' + it.name)}`,
      description && `DESCRIPTION:${icsText(description)}`,
      url && `URL:${url}`,
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      `DESCRIPTION:${icsText(`Renew ${it.name}`)}`,
      `TRIGGER:${icsTrigger(Number(it.remind) || 0)}`,
      'END:VALARM',
      'END:VEVENT',
    ].filter(Boolean).map(foldIcsLine).join('\r\n');
  });

  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Renewals//EN', 'CALSCALE:GREGORIAN', ...events, 'END:VCALENDAR'].join('\r\n');
}

// ---------- sync merge ----------

function mergeSyncItems(localItems, localDeleted, remoteRows, userId) {
  const time = s => Date.parse(s) || 0;
  const remote = new Map(remoteRows.map(r => [r.id, r]));
  const local = new Map(localItems.map(it => [it.id, it]));
  const ids = new Set([...remote.keys(), ...local.keys(), ...Object.keys(localDeleted)]);
  const merged = [];
  const push = [];

  for (const id of ids) {
    const l = local.get(id);
    const r = remote.get(id);
    const localTime = l ? time(l.updatedAt) : id in localDeleted ? time(localDeleted[id]) : -1;
    const remoteTime = r ? time(r.updated_at) : -1;

    if (localTime > remoteTime) {
      if (l) {
        merged.push(l);
        push.push({ user_id: userId, id, data: l, updated_at: l.updatedAt, deleted: false });
      } else {
        push.push({ user_id: userId, id, data: {}, updated_at: localDeleted[id], deleted: true });
      }
    } else if (r && !r.deleted) {
      merged.push({ ...r.data, id, updatedAt: r.updated_at });
    }
  }

  return { merged, push };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    UPCOMING_MIN, UPCOMING_MAX, STATUS_RANK, ISO_DATE_RE,
    today, parseDate, toIso, daysUntil, addMonths, relative, cycleText,
    statusOf, normalizeUrl, safeUrl,
    nextRenewalDate, applyRenewal, undoLastRenewal, sanitizeHistory,
    icsText, icsTrigger, foldIcsLine, buildIcs,
    mergeSyncItems,
  };
}
