const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseDate, toIso, daysUntil, addMonths, relative, cycleText,
  statusOf, normalizeUrl, safeUrl,
  nextRenewalDate, applyRenewal, undoLastRenewal, sanitizeHistory,
  icsText, icsTrigger, foldIcsLine, buildIcs,
  mergeSyncItems,
} = require('../logic.js');

const refDate = iso => parseDate(iso);

test('addMonths clamps month-end dates including leap years', () => {
  assert.equal(addMonths('2026-01-31', 1), '2026-02-28');
  assert.equal(addMonths('2028-01-31', 1), '2028-02-29');
  assert.equal(addMonths('2026-03-31', 1), '2026-04-30');
  assert.equal(addMonths('2026-06-15', 12), '2027-06-15');
  assert.equal(addMonths('2024-02-29', 12), '2025-02-28');
});

test('daysUntil, relative, and cycleText format values accurately', () => {
  const ref = refDate('2026-11-27');
  assert.equal(daysUntil('2026-11-27', ref), 0);
  assert.equal(daysUntil('2026-11-28', ref), 1);
  assert.equal(daysUntil('2026-11-20', ref), -7);

  assert.equal(relative(0), 'today');
  assert.equal(relative(1), 'in 1 day');
  assert.equal(relative(-5), '5 days ago');
  assert.equal(relative(90), 'in 3 mo');
  assert.equal(relative(730), 'in 2.0 yr');

  assert.equal(cycleText(1), '1 month');
  assert.equal(cycleText(6), '6 months');
  assert.equal(cycleText(12), '1 year');
  assert.equal(cycleText(96), '8 years');
});

test('statusOf scales upcoming window with reminder window clamped to 30..90 days', () => {
  const ref = refDate('2026-06-01');
  // Expired
  assert.equal(statusOf({ expires: '2026-05-31', remind: 30 }, ref), 'expired');
  // Soon (inside remind window, including day 0)
  assert.equal(statusOf({ expires: '2026-06-01', remind: 30 }, ref), 'soon');
  assert.equal(statusOf({ expires: '2026-07-01', remind: 30 }, ref), 'soon');
  // Upcoming: remind=10 => extra lead clamped to 30 => upcoming through day 40
  assert.equal(statusOf({ expires: '2026-07-11', remind: 10 }, ref), 'upcoming');
  assert.equal(statusOf({ expires: '2026-07-12', remind: 10 }, ref), 'ok');
  // Upcoming: remind=270 (passport) => extra lead clamped to 90 => upcoming through day 360
  const plus360 = toIso(new Date(2026, 5, 1 + 360));
  const plus361 = toIso(new Date(2026, 5, 1 + 361));
  assert.equal(statusOf({ expires: plus360, remind: 270 }, ref), 'upcoming');
  assert.equal(statusOf({ expires: plus361, remind: 270 }, ref), 'ok');
});

test('normalizeUrl and safeUrl accept http(s), normalize bare domains, and block unsafe schemes', () => {
  assert.equal(normalizeUrl(''), '');
  assert.equal(normalizeUrl('   '), '');
  assert.equal(normalizeUrl('progressive.com'), 'https://progressive.com/');
  assert.equal(normalizeUrl('www.dmv.ca.gov/portal/renew'), 'https://www.dmv.ca.gov/portal/renew');
  assert.equal(normalizeUrl('http://example.com/test?a=1'), 'http://example.com/test?a=1');
  assert.equal(normalizeUrl('https://travel.state.gov/passports'), 'https://travel.state.gov/passports');

  // Disallowed or invalid URLs
  assert.equal(normalizeUrl('javascript:alert(1)'), '');
  assert.equal(normalizeUrl('data:text/html,<script>alert(1)</script>'), '');
  assert.equal(normalizeUrl('file:///etc/passwd'), '');
  assert.equal(normalizeUrl('not a url'), '');
  assert.equal(normalizeUrl('localhost'), '');
  assert.equal(safeUrl('javascript:void(0)'), '');
});

test('applyRenewal and undoLastRenewal manage renewal history and overdue roll-forward', () => {
  const ref = refDate('2026-11-27');
  // Overdue item rolls forward multiple cycles until >= today
  assert.equal(nextRenewalDate('2025-01-15', 12, ref), '2027-01-15');

  const item = { id: 'a1', name: 'Auto insurance', expires: '2026-12-09', cycle: 6 };
  const once = applyRenewal(item, ref);
  assert.equal(once.expires, '2027-06-09');
  assert.deepEqual(once.history, [
    { renewedOn: '2026-11-27', from: '2026-12-09', to: '2027-06-09' },
  ]);

  const twice = applyRenewal(once, refDate('2027-06-01'));
  assert.equal(twice.expires, '2027-12-09');
  assert.equal(twice.history.length, 2);
  assert.equal(twice.history[0].renewedOn, '2027-06-01');

  const undone1 = undoLastRenewal(twice);
  assert.equal(undone1.item.expires, '2027-06-09');
  assert.equal(undone1.item.history.length, 1);

  const undone2 = undoLastRenewal(undone1.item);
  assert.equal(undone2.item.expires, '2026-12-09');
  assert.equal('history' in undone2.item, false);

  assert.equal(undoLastRenewal(undone2.item), null);
});

test('sanitizeHistory keeps only valid history entries', () => {
  assert.equal(sanitizeHistory(null), undefined);
  assert.equal(sanitizeHistory([{ renewedOn: 'bad', from: '2026-01-01', to: '2027-01-01' }]), undefined);
  assert.deepEqual(
    sanitizeHistory([
      { renewedOn: '2026-11-27', from: '2026-12-01', to: '2027-12-01', extra: 'ignored' },
      { renewedOn: 'invalid', from: '2026-01-01', to: '2027-01-01' },
    ]),
    [{ renewedOn: '2026-11-27', from: '2026-12-01', to: '2027-12-01' }],
  );
});

test('ICS helpers escape text, compute 9 AM triggers, fold UTF-8 lines, and skip expired/unsafe URLs', () => {
  assert.equal(icsText('A, B; C\\D\nLine 2'), 'A\\, B\\; C\\\\D\\nLine 2');
  assert.equal(icsTrigger(0), 'PT9H');
  assert.equal(icsTrigger(1), '-P0DT15H');
  assert.equal(icsTrigger(30), '-P29DT15H');

  const longLine = 'DESCRIPTION:' + '🚗 — '.repeat(25);
  const folded = foldIcsLine(longLine);
  const encoder = new TextEncoder();
  for (const part of folded.split('\r\n')) {
    assert.ok(encoder.encode(part).length <= 75, `Line exceeded 75 octets: ${encoder.encode(part).length}`);
  }
  assert.equal(folded.replace(/\r\n /g, ''), longLine);

  const ref = refDate('2026-11-27');
  const ics = buildIcs([
    { id: 'past', name: 'Expired item', expires: '2026-11-01', remind: 7 },
    { id: 'future', name: 'Passport', expires: '2027-03-14', remind: 30, url: 'javascript:alert(1)', provider: 'State' },
  ], ref, '20261127T120000Z');
  assert.ok(ics.includes('UID:future@renewals'));
  assert.ok(!ics.includes('UID:past@renewals'));
  assert.ok(!ics.includes('javascript:'));
  assert.ok(ics.includes('TRIGGER:-P29DT15H'));
});

test('mergeSyncItems resolves local/remote edits and deletes by newest timestamp', () => {
  const localItems = [
    { id: 'localNewer', name: 'Local v2', expires: '2027-01-01', updatedAt: '2026-11-27T12:00:00.000Z' },
    { id: 'remoteNewer', name: 'Local v1', expires: '2027-01-01', updatedAt: '2026-11-26T12:00:00.000Z' },
    { id: 'deletedRemotely', name: 'Old local', expires: '2027-01-01', updatedAt: '2026-11-25T12:00:00.000Z' },
  ];
  const localDeleted = {
    deletedLocally: '2026-11-27T13:00:00.000Z',
    staleLocalDelete: '2026-11-20T12:00:00.000Z',
  };
  const remoteRows = [
    { id: 'localNewer', data: { name: 'Remote v1' }, updated_at: '2026-11-26T12:00:00.000Z', deleted: false },
    { id: 'remoteNewer', data: { name: 'Remote v2', expires: '2027-02-01' }, updated_at: '2026-11-27T12:00:00.000Z', deleted: false },
    { id: 'deletedRemotely', data: {}, updated_at: '2026-11-27T10:00:00.000Z', deleted: true },
    { id: 'deletedLocally', data: { name: 'To delete' }, updated_at: '2026-11-26T12:00:00.000Z', deleted: false },
    { id: 'staleLocalDelete', data: { name: 'Revived remotely' }, updated_at: '2026-11-27T12:00:00.000Z', deleted: false },
  ];

  const { merged, push } = mergeSyncItems(localItems, localDeleted, remoteRows, 'user-1');
  const byId = Object.fromEntries(merged.map(x => [x.id, x]));

  assert.equal(byId.localNewer.name, 'Local v2');
  assert.equal(byId.remoteNewer.name, 'Remote v2');
  assert.equal(byId.staleLocalDelete.name, 'Revived remotely');
  assert.equal(byId.deletedRemotely, undefined);
  assert.equal(byId.deletedLocally, undefined);

  assert.equal(push.length, 2);
  const pushById = Object.fromEntries(push.map(p => [p.id, p]));
  assert.equal(pushById.localNewer.deleted, false);
  assert.equal(pushById.deletedLocally.deleted, true);
});
