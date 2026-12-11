// Run with the team's Node runtime from the release app directory.
// node - <db-path> <ISO window start> <ISO window end>, with this file on stdin.
const Database = require('better-sqlite3');

function verifyWindow(db, since, until) {
  const device = db.prepare(
    'SELECT userId FROM team_devices WHERE id = ?'
  ).get('7089a4b7-27f0-411c-abf3-32403a91b702');
  if (!device) throw new Error('pilot_device_registration_unavailable');
  const rows = db.prepare(
    "SELECT code, createdAt, serverReleaseId FROM team_error_records " +
    "WHERE actorUserId = ? AND createdAt >= ? AND createdAt < ? " +
    "AND origin = 'client' AND stage = 'client_ui' AND phase = 'vperf' ORDER BY createdAt"
  ).all(device.userId, since, until);

  const pattern = /^vperf_(layout|preview|script|image|project|route|longtask|styleframe|titleframe|zoom)_(\d{1,4})_(\d{1,6})_(\d{1,6})$/;
  const byRelease = new Map();
  let invalid = 0;
  for (const row of rows) {
    const parts = pattern.exec(row.code);
    if (!parts) { invalid++; continue; }
    const [, metric, countText, maxText, firstText] = parts;
    const count = Number(countText), max = Number(maxText), first = Number(firstText);
    if (!count || max < (metric === 'longtask' ? 250 : 1000) || max > 600000 || first > max) {
      invalid++;
      continue;
    }
    const release = row.serverReleaseId || 'unknown';
    if (!byRelease.has(release)) byRelease.set(release, new Map());
    const group = byRelease.get(release);
    const item = group.get(metric) ?? { reports: 0, maxMs: 0, firstByteAtMaxMs: null, lastReceivedAt: null };
    item.reports++;
    item.lastReceivedAt = row.createdAt;
    if (max >= item.maxMs) {
      item.maxMs = max;
      item.firstByteAtMaxMs = first || null;
    }
    group.set(metric, item);
  }
  const valid = rows.length - invalid;
  return { since, until, status: invalid ? 'invalid_samples' : valid ? 'samples_verified' : 'awaiting_samples',
    valid, invalid, metrics: Object.fromEntries([...byRelease].map(([release, group]) => [release, Object.fromEntries(group)])) };
}

function main([databasePath, start, end]) {
  const since = Date.parse(start), until = Date.parse(end);
  if (!databasePath || !Number.isFinite(since) || !Number.isFinite(until) || since >= until || until - since > 7 * 86400000) {
    throw new Error('expected_database_and_window_of_at_most_seven_days');
  }
  const db = new Database(databasePath, { readonly: true, fileMustExist: true, timeout: 2000 });
  try {
    db.pragma('query_only=ON');
    console.log(JSON.stringify(verifyWindow(db, new Date(since).toISOString(), new Date(until).toISOString())));
  } finally { db.close(); }
}
if (require.main === module || process.argv[1] === '-') main(process.argv.slice(2));
module.exports = { verifyWindow };
