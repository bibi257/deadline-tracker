import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../../worker/src/index.js';
import { validateNotesWeekly, previousIsoWeek } from '../../worker/src/notes-weekly.js';
import { NOTES_WEEKLY_SCHEMA, notesWeeklySent } from '../../worker/src/notes-weekly.js';
import { notesStaleNote } from '../../worker/src/jobs.js';
import { createD1, withFailingWrites, withTransientWriteFailures } from '../support/d1Shim.js';
import { parseNow } from '../../worker/src/time.js';

const token = 'n'.repeat(32);
const summary = {
  kind: 'summary', week: '2026-W48', start: '2026-11-23', end: '2026-11-29', log_count: 14,
  projects: ['deadline-tracker', 'muse-dash'], highlights: ['要点です'], decided_count: 4, open_count: 6,
  backfilled: ['2026-W46', '2026-W47'], late_logs: [{ week: '2026-W47', count: 2 }],
};

function setup(extra = {}) {
  const clock = { now: parseNow('2026-11-24 06:47') / 1000 };
  const posts = [];
  const env = {
    DB: createD1(), APP_KEY: 'a'.repeat(32), NOTES_DIGEST_TOKEN: token, DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/123/secret',
    NOW: () => clock.now, FETCH: async (url, init) => { posts.push(JSON.parse(init.body)); return new Response(null, { status: 204 }); },
    SLEEP: async () => {}, // 再試行の待ち時間を実時間で待たない
    ...extra,
  };
  env.DB.batch(NOTES_WEEKLY_SCHEMA.map((sql) => env.DB.prepare(sql)));
  const call = async (method, path, body, key = token) => {
    const response = await worker.fetch(new Request(`https://x.test${path}`, {
      method, headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
    }), env);
    return { status: response.status, body: await response.json() };
  };
  return { env, clock, posts, call };
}

test('週次の内容を検査し、ISO週・上限・秘密文字列・未知欄を拒否する', () => {
  assert.deepEqual(validateNotesWeekly(summary), []);
  assert.deepEqual(validateNotesWeekly({ ...summary, week: '2026-W53', start: '2026-12-28', end: '2027-01-03' }), []);
  assert.ok(validateNotesWeekly({ ...summary, week: '2026-W00' }).some((x) => x.startsWith('week')));
  assert.ok(validateNotesWeekly({ ...summary, start: '2026-11-24' }).some((x) => x.startsWith('start')));
  assert.ok(validateNotesWeekly({ ...summary, projects: Array(11).fill('p'), highlights: ['a\nb'] }).length >= 2);
  assert.ok(validateNotesWeekly({ ...summary, projects: ['a\n# 偽の見出し'] }).some((x) => x.includes('制御文字')));
  assert.ok(validateNotesWeekly({ ...summary, highlights: ['a\tb'] }).some((x) => x.includes('制御文字')));
  assert.deepEqual(validateNotesWeekly({ ...summary, projects: ['task-manager'] }), []);
  assert.ok(validateNotesWeekly({ ...summary, projects: ['sk-secret'] }).some((x) => x.includes('秘密')));
  assert.ok(validateNotesWeekly({ ...summary, projects: ['ghp_secret'] }).some((x) => x.includes('秘密')));
  assert.ok(validateNotesWeekly({ ...summary, projects: ['github_pat_secret'] }).some((x) => x.includes('秘密')));
  assert.ok(validateNotesWeekly({ ...summary, backfilled: Array(9).fill('2026-W47') }).some((x) => x.includes('backfilled は8件')));
  assert.ok(validateNotesWeekly({ ...summary, late_logs: Array(9).fill({ week: '2026-W47', count: 1 }) }).some((x) => x.includes('late_logs は8件')));
  assert.ok(validateNotesWeekly({ ...summary, backfilled: ['2026-W47', '2026-W47'] }).some((x) => x.includes('重複')));
  assert.ok(validateNotesWeekly({ ...summary, late_logs: [{ week: '2026-W47', count: 1 }, { week: '2026-W47', count: 2 }] }).some((x) => x.includes('重複')));
  assert.ok(validateNotesWeekly({ ...summary, projects: ['https://example.com'] }).some((x) => x.includes('秘密')));
  assert.ok(validateNotesWeekly({ ...summary, surprise: true }).some((x) => x.includes('surprise')));
  assert.ok(validateNotesWeekly({ kind: 'failure', week: '2026-W48', stage: 'pr' }).some((x) => x.startsWith('stage')));
});

test('summary の dry、二重送信防止、失敗記録からの再送', async () => {
  const t = setup();
  assert.equal((await t.call('POST', '/api/notes/weekly', { ...summary, projects: ['x'.repeat(8_000)] })).status, 413);
  assert.equal((await t.call('POST', '/api/notes/weekly?dry=1', summary)).body.wouldPost.length > 0, true);
  assert.equal(t.posts.length, 0);
  assert.equal(await t.env.DB.prepare('SELECT week FROM notes_weekly').first(), null);
  assert.equal((await t.call('POST', '/api/notes/weekly', summary)).status, 200);
  assert.equal(t.posts[0].allowed_mentions.parse.length, 0);
  assert.deepEqual((await t.call('POST', '/api/notes/weekly', summary)).body, { ok: true, skipped: true });
  assert.equal(t.posts.length, 1);
  const retry = setup({ FETCH: async () => new Response(null, { status: 500 }), SLEEP: async () => {} });
  assert.equal((await retry.call('POST', '/api/notes/weekly', summary)).status, 502);
  assert.equal((await retry.call('GET', '/api/notes/weekly?week=2026-W48')).body.sent, false);
  retry.env.FETCH = async () => new Response(null, { status: 204 });
  assert.equal((await retry.call('POST', '/api/notes/weekly', summary)).status, 200);
});

test('failure は1日1回、鍵の使い回しを拒否し、status の week を検査する', async () => {
  const t = setup();
  const failure = { kind: 'failure', week: '2026-W48', stage: 'generate' };
  assert.equal((await t.call('POST', '/api/notes/weekly', failure)).status, 200);
  assert.deepEqual((await t.call('POST', '/api/notes/weekly', failure)).body, { ok: true, skipped: true });
  assert.equal((await t.call('GET', '/api/notes/weekly')).status, 400);
  assert.equal((await t.call('GET', '/api/notes/weekly?week=no')).status, 400);
  const reused = setup({ DISCORD_IMPORT_TOKEN: token });
  assert.equal((await reused.call('GET', '/api/notes/weekly?week=2026-W48')).status, 503);
});

test('notesStaleNote は火曜の未送信だけに出す', async () => {
  const t = setup();
  const tue = parseNow('2026-11-24 06:47') / 1000;
  assert.equal(previousIsoWeek(tue), '2026-W47');
  assert.match(await notesStaleNote(t.env, tue), /2026-W47/);
  assert.equal(await notesStaleNote(t.env, parseNow('2026-11-25 06:47') / 1000), null);
  assert.equal(await notesStaleNote({ ...t.env, NOTES_DIGEST_TOKEN: '' }, tue), null);
  await t.env.DB.prepare('INSERT INTO notes_weekly (week, at, ok) VALUES (?, ?, 1)').bind('2026-W47', tue).run();
  assert.equal(await notesStaleNote(t.env, tue), null);
});

test('previousIsoWeek は、火曜以外の曜日でも、1週前の ISO 週を返す', () => {
  assert.equal(previousIsoWeek(parseNow('2026-01-09 10:00') / 1000), '2026-W01'); // 金曜: 1週前の日は 1/2（W01）
  assert.equal(previousIsoWeek(parseNow('2026-01-13 10:00') / 1000), '2026-W02'); // 火曜
  assert.equal(previousIsoWeek(parseNow('2026-01-04 10:00') / 1000), '2025-W52'); // 日曜: 年をまたぐ週
});

test('failure の送信が届かなかったら、その日のうちにもう一度送れる', async () => {
  const retry = setup({ FETCH: async () => new Response(null, { status: 500 }), SLEEP: async () => {} });
  const failure = { kind: 'failure', week: '2026-W48', stage: 'auth' };
  assert.equal((await retry.call('POST', '/api/notes/weekly', failure)).status, 502);
  retry.env.FETCH = async () => new Response(null, { status: 204 });
  assert.equal((await retry.call('POST', '/api/notes/weekly', failure)).status, 200);
  assert.deepEqual((await retry.call('POST', '/api/notes/weekly', failure)).body, { ok: true, skipped: true });
});

test('送信済みの記録の書き込みが失敗しても、投稿は済んでいるので 200 を返す（500 にしない）', async () => {
  const t = setup();
  t.env.DB = withFailingWrites(t.env.DB, /^UPDATE notes_weekly SET ok = \?, at = \? WHERE week = \?$/);
  const r = await t.call('POST', '/api/notes/weekly', summary);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.ok, true);
  assert.equal(t.posts.length, 1);
});

test('送信済みの記録が一時的に1回失敗しても、再試行で成功し、印は送信済み（NOTE_SENT）になる', async () => {
  const t = setup();
  const real = t.env.DB;
  t.env.DB = withTransientWriteFailures(real, /^UPDATE notes_weekly SET ok = \?, at = \? WHERE week = \?$/, 1);
  const r = await t.call('POST', '/api/notes/weekly', summary);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(t.posts.length, 1);
  assert.equal(await real.prepare('SELECT ok FROM notes_weekly WHERE week = ?').bind('2026-W48').first('ok'), 1);
  assert.equal(await notesWeeklySent(t.env, '2026-W48'), true);
});

test('送信済みの記録が恒常的に失敗したら、印は「送信中」のまま残り、古くなった後の再送でもう一度投稿される（現在の限界）', async () => {
  const t = setup();
  const real = t.env.DB;
  t.env.DB = withFailingWrites(real, /^UPDATE notes_weekly SET ok = \?, at = \? WHERE week = \?$/);
  // 投稿は済んでいるので、成功で返す
  assert.equal((await t.call('POST', '/api/notes/weekly', summary)).status, 200);
  assert.equal(t.posts.length, 1);
  assert.equal(await real.prepare('SELECT ok FROM notes_weekly WHERE week = ?').bind('2026-W48').first('ok'), 2, '印は送信中のまま');
  // 送信中の印が新しいうちは送らない
  assert.equal((await t.call('POST', '/api/notes/weekly', summary)).status, 409);
  assert.equal(t.posts.length, 1);
  // 10分を過ぎると、送信は止まったとみなして取り直す。記録が失敗し続けるので、同じ週がもう一度投稿される（限界の固定）
  t.clock.now += 601;
  assert.equal((await t.call('POST', '/api/notes/weekly', summary)).status, 200);
  assert.equal(t.posts.length, 2, '古くなった後は二重に投稿される');
});

test('送信中の要約（印が新しい）には、2つ目を送らず 409 を返す。印が古く止まったものは取り直せる', async () => {
  const t = setup();
  const now = parseNow('2026-11-24 06:47') / 1000;
  await t.env.DB.prepare('INSERT INTO notes_weekly (week, at, ok) VALUES (?, ?, 2)').bind('2026-W48', now - 60).run();
  assert.equal((await t.call('POST', '/api/notes/weekly', summary)).status, 409, '送信中は、送れていないと返す');
  assert.equal(t.posts.length, 0);
  await t.env.DB.prepare('UPDATE notes_weekly SET at = ? WHERE week = ?').bind(now - 3600, '2026-W48').run();
  assert.equal((await t.call('POST', '/api/notes/weekly', summary)).status, 200);
  assert.equal(t.posts.length, 1);
});
