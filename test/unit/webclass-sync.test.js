// WebClass 自動取り込み Worker API・同期マージ・失敗記録・締切メール連携の単体テスト（ダミーデータのみ）。
import { readFileSync } from 'node:fs';
import { after, before, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import worker from '../../worker/src/index.js';
import { CRON_DIGEST, previewMail, runScheduled } from '../../worker/src/jobs.js';
import { runMaintenance } from '../../worker/src/maintenance.js';
import { FAIL_MAIL_THRESHOLD, SYNC_STALE_MAX_SEC, SYNC_STALE_SEC, WC_AUTO_END, WC_AUTO_START, appendWebclassUpdate, sanitizeBodyText, summarizeWebclassMemoForMail, webclassStaleNote } from '../../worker/src/webclass-sync.js';
import { parseNow } from '../../worker/src/time.js';
import { createD1, withFailingWrites } from '../support/d1Shim.js';

before(() => {
  mock.method(console, 'log', () => {});
  mock.method(console, 'error', () => {});
});
after(() => mock.restoreAll());

const APP_KEY = 'a'.repeat(32);
const WC_TOKEN = 'w'.repeat(32);
const BASE_NOW = parseNow('2026-12-17 08:30') / 1000;

async function setup(initialDoc = { items: [], categories: ['課題', '提出物', 'その他'], completions: [], updatedAt: '2026-12-16T00:00:00.000Z' }, extra = {}) {
  const clock = { t: BASE_NOW };
  const env = { DB: createD1(), APP_KEY, WEBCLASS_SYNC_TOKEN: WC_TOKEN, NOW: () => clock.t, ...extra };
  await worker.fetch(new Request('https://x.test/api/health'), env);
  if (initialDoc) {
    const put = await worker.fetch(new Request('https://x.test/api/data', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${APP_KEY}`, 'If-Match': '0', 'CF-Connecting-IP': '1.1.1.1' },
      body: JSON.stringify(initialDoc),
    }), env);
    assert.equal(put.status, 201);
  }
  const call = async (method, path, { key = WC_TOKEN, body, ip = '1.1.1.1', headers = {} } = {}) => {
    const h = { 'CF-Connecting-IP': ip, ...headers };
    if (key) h.Authorization = `Bearer ${key}`;
    const res = await worker.fetch(new Request(`https://x.test${path}`, {
      method, headers: h, body: body === undefined ? undefined : JSON.stringify(body),
    }), env);
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const getDoc = async () => (await call('GET', '/api/data', { key: APP_KEY })).body;
  const putDoc = async (data, rev) => call('PUT', '/api/data', { key: APP_KEY, body: data, headers: { 'If-Match': String(rev) } });
  return { env, clock, call, getDoc, putDoc };
}

function makeBatch(overrides = {}) {
  return {
    schemaVersion: 1,
    term: '2026-fall',
    source: 'webclass-ext',
    adapter: 'default-webclass',
    courses: [
      { courseId: 'c1', courseName: '架空情報システム概論', status: 'ok' },
    ],
    items: [
      {
        wcKey: 'v2:webclass.example.invalid:c1:m1',
        courseId: 'c1',
        courseName: '架空情報システム概論',
        courseRaw: '架空情報システム概論(202600000000000001)',
        title: '第5回 設計レポート',
        kind: '課題',
        dueAt: '2026-12-20T14:59:00.000Z',
        publishedDate: '2026-12-10',
        submissionStatus: 'unsubmitted',
        bodyText: '800字程度で考察を書く。\n- [ ] 本文内の擬似チェック',
        attachments: [{ name: '課題要項.pdf', url: 'https://webclass.example.invalid/webclass/file_down.php?id=att1' }],
        itemUrl: 'https://webclass.example.invalid/webclass/do_contents.php?course=c1&contents=m1',
      },
    ],
    ...overrides,
  };
}

test('認証分離: WEBCLASS_SYNC_TOKEN のみ通る。APP_KEY と同値は 503。WEBCLASS_SYNC_TOKEN で /api/data は読めない', async () => {
  const { call } = await setup();
  assert.equal((await call('GET', '/api/webclass/status', { key: null })).status, 401);
  assert.equal((await call('GET', '/api/webclass/status', { key: APP_KEY })).status, 401);
  assert.equal((await call('GET', '/api/webclass/status', { key: WC_TOKEN })).status, 200);
  assert.equal((await call('GET', '/api/data', { key: WC_TOKEN })).status, 401);

  const same = await setup(undefined, { WEBCLASS_SYNC_TOKEN: APP_KEY });
  assert.equal((await same.call('GET', '/api/webclass/status', { key: APP_KEY })).status, 503);
});

test('入力検証: 不正スキーマ・https 以外の URL・秘密文字列を含む失敗ラベルを 422 で拒否する', async () => {
  const { call } = await setup();
  const badUrl = makeBatch();
  badUrl.items[0].itemUrl = 'javascript:alert(1)';
  assert.equal((await call('POST', '/api/webclass/sync', { body: badUrl })).status, 422);

  const badVer = makeBatch({ schemaVersion: 99 });
  assert.equal((await call('POST', '/api/webclass/sync', { body: badVer })).status, 422);

  const badFail = await call('POST', '/api/webclass/failure', {
    body: { scope: 'c1', reason: 'fetch_error', courseLabel: 'https://secret.example.invalid/token' },
  });
  assert.equal(badFail.status, 422);
});

test('新規追加・仮日付・完了登録方式（締切なし資料は最初から完了）・備考フォーマット・チェックリスト誤認防止・差分0時は rev を進めない', async () => {
  const { call, getDoc } = await setup();
  const batch = makeBatch({
    items: [
      makeBatch().items[0],
      {
        wcKey: 'v2:webclass.example.invalid:c1:m2',
        courseId: 'c1',
        courseName: '架空情報システム概論',
        title: '第5回 講義スライド',
        kind: '教材資料',
        dueAt: null,
        publishedDate: '2026-12-12',
        submissionStatus: 'unknown',
        bodyText: '復習用スライドです。',
        attachments: [{ name: 'slide5.pdf', url: 'https://webclass.example.invalid/webclass/slide5.pdf' }],
        itemUrl: 'https://webclass.example.invalid/webclass/do_contents.php?course=c1&contents=m2',
      },
      {
        wcKey: 'v2:webclass.example.invalid:c1:m3',
        courseId: 'c1',
        courseName: '架空情報システム概論',
        title: '第4回 提出済み小テスト',
        kind: '小テスト',
        dueAt: '2026-12-18T14:59:00.000Z',
        publishedDate: null,
        submissionStatus: 'submitted',
        bodyText: '',
        attachments: [],
        itemUrl: 'https://webclass.example.invalid/webclass/do_contents.php?course=c1&contents=m3',
      },
    ],
  });

  // dry=1 は保存しない
  const dry = await call('POST', '/api/webclass/sync?dry=1', { body: batch });
  assert.equal(dry.status, 200);
  assert.equal(dry.body.dry, true);
  assert.equal(dry.body.summary.added, 3);
  assert.equal((await getDoc()).rev, 1);

  // 本番同期
  const res = await call('POST', '/api/webclass/sync', { body: batch });
  assert.equal(res.status, 200);
  assert.equal(res.body.summary.added, 3);
  const doc = await getDoc();
  assert.equal(doc.rev, 2);
  assert.ok(doc.data.categories.includes('資料'), '資料カテゴリが自動で足される');

  const rep = doc.data.items.find((x) => x.wcKey.endsWith(':m1'));
  const mat = doc.data.items.find((x) => x.wcKey.endsWith(':m2'));
  const quiz = doc.data.items.find((x) => x.wcKey.endsWith(':m3'));
  assert.equal(rep.done, false);
  assert.ok(rep.memo.includes(WC_AUTO_START));
  assert.ok(rep.memo.includes(WC_AUTO_END));
  assert.ok(rep.memo.includes('【科目】架空情報システム概論'));
  assert.ok(rep.memo.includes('・[ ] 本文内の擬似チェック'), '本文内の - [ ] は無害化される');
  assert.equal(mat.cat, '資料');
  assert.equal(mat.done, true, '締切なし資料は案Aで最初から完了済み');
  assert.equal(mat.allDay, true);
  assert.equal(quiz.done, true, '初回時点で提出済みの項目は最初から完了済み');

  // 同じ内容でもう一度同期 → 差分 0 なので rev が進まない
  const res2 = await call('POST', '/api/webclass/sync', { body: batch });
  assert.equal(res2.status, 200);
  assert.equal(res2.body.docsChanged, false);
  assert.equal(res2.body.summary.unchanged, 3);
  assert.equal((await getDoc()).rev, 2);
});

test('放置項目は上書き、期日帳側で変更あり（チェックリスト操作含む）は永続的に非上書き＋備考末尾追記', async () => {
  const { call, getDoc, putDoc, clock } = await setup();
  const b1 = makeBatch();
  await call('POST', '/api/webclass/sync', { body: b1 });

  // 1) 放置したまま WebClass 側が締切変更 → 上書きされる
  clock.t += 3600;
  const b2 = makeBatch();
  b2.items[0].dueAt = '2026-12-21T14:59:00.000Z';
  const r2 = await call('POST', '/api/webclass/sync', { body: b2 });
  assert.equal(r2.body.summary.updated, 1);
  let doc = await getDoc();
  assert.equal(doc.data.items[0].due, '2026-12-21T14:59:00.000Z');

  // 2) 期日帳側で手書きメモ（チェックリスト）を追記（seq はあえて増やさない＝チェックリスト切替の再現）
  doc.data.items[0].memo = `- [x] スライド確認\n\n${doc.data.items[0].memo}`;
  const put = await putDoc(doc.data, doc.rev);
  assert.equal(put.status, 200);

  // 3) WebClass 側がさらに締切変更 → 上書きせず追記（due は元のまま！）
  clock.t += 3600;
  const b3 = makeBatch();
  b3.items[0].dueAt = '2026-12-23T14:59:00.000Z';
  const r3 = await call('POST', '/api/webclass/sync', { body: b3 });
  assert.equal(r3.body.summary.appended, 1);
  doc = await getDoc();
  assert.equal(doc.data.items[0].due, '2026-12-21T14:59:00.000Z', '手編集後は due を上書きしない');
  assert.ok(doc.data.items[0].memo.startsWith('- [x] スライド確認'));
  assert.match(doc.data.items[0].memo, /【WebClass更新 /);
  assert.match(doc.data.items[0].memo, /締切変更/);

  // 4) さらに WebClass 側が題名変更 → 永続保護フラグ user_modified=1 により、2回目以降も決して上書きされない
  clock.t += 3600;
  const b4 = makeBatch();
  b4.items[0].dueAt = '2026-12-23T14:59:00.000Z';
  b4.items[0].title = '第5回 設計レポート（改訂版）';
  const r4 = await call('POST', '/api/webclass/sync', { body: b4 });
  assert.equal(r4.body.summary.appended, 1);
  doc = await getDoc();
  assert.equal(doc.data.items[0].title, '第5回 設計レポート', '2回目以降の更新でも題名を上書きしない');
  assert.match(doc.data.items[0].memo, /題名変更/);
});

test('自動完了と競合保護: 提出済みで自動完了、手動未完了戻しは再完了しない、手動完了は未提出でも戻さない', async () => {
  const { call, getDoc, putDoc, clock } = await setup();
  await call('POST', '/api/webclass/sync', { body: makeBatch() });

  // 未提出 → 提出済みで自動完了（exp: 0）
  clock.t += 3600;
  const submitted = makeBatch();
  submitted.items[0].submissionStatus = 'submitted';
  const r1 = await call('POST', '/api/webclass/sync', { body: submitted });
  assert.equal(r1.body.summary.autoCompleted, 1);
  let doc = await getDoc();
  assert.equal(doc.data.items[0].done, true);
  assert.equal(doc.data.completions.at(-1).exp, 0);
  assert.equal(doc.data.completions.at(-1).src, 'webclass-auto');

  // ユーザーが手動で未完了へ戻す（再提出したい等）
  doc.data.items[0].done = false;
  delete doc.data.items[0].doneAt;
  await putDoc(doc.data, doc.rev);

  // WebClass は提出済みのまま本文更新 → 再度の自動完了は抑止される
  clock.t += 3600;
  const submitted2 = makeBatch();
  submitted2.items[0].submissionStatus = 'submitted';
  submitted2.items[0].bodyText = '再提出の注意事項を追記しました。';
  await call('POST', '/api/webclass/sync', { body: submitted2 });
  doc = await getDoc();
  assert.equal(doc.data.items[0].done, false, '手動で未完了に戻した項目を再完了しない');

  // 別項目：ユーザーが手動完了したが WebClass では未提出のまま → 未完了へ戻されない
  const bNew = makeBatch({
    items: [
      submitted2.items[0],
      {
        wcKey: 'v2:webclass.example.invalid:c1:m9',
        courseId: 'c1', courseName: '架空情報システム概論', title: '対面提出レポート',
        kind: '課題', dueAt: '2026-12-22T14:59:00.000Z', submissionStatus: 'unsubmitted',
        bodyText: '授業で紙提出', attachments: [], itemUrl: 'https://webclass.example.invalid/webclass/do_contents.php?course=c1&contents=m9',
      },
    ],
  });
  await call('POST', '/api/webclass/sync', { body: bNew });
  doc = await getDoc();
  const manual = doc.data.items.find((x) => x.wcKey.endsWith(':m9'));
  manual.done = true;
  await putDoc(doc.data, doc.rev);

  clock.t += 3600;
  bNew.items[1].bodyText = '紙提出の締切リマインド';
  await call('POST', '/api/webclass/sync', { body: bNew });
  doc = await getDoc();
  assert.equal(doc.data.items.find((x) => x.wcKey.endsWith(':m9')).done, true, '手動完了を未提出で上書きしない');
});

test('消えた課題は消さず1回だけ追記・取得失敗コースや過去期は触らない・ユーザー削除は復活させない・現行CSVと重複統合', async () => {
  const legacyDoc = {
    items: [{
      id: 'csv1', title: '第5回 設計レポート', due: '2026-12-19T14:59:00.000Z',
      cat: '課題', rep: 'none', repCount: 0, memo: 'コース：架空情報システム概論', done: false,
      wc: '架空情報システム概論(202600000000000001)\n第5回 設計レポート',
    }],
    categories: ['課題', '提出物', 'その他'],
    completions: [],
    updatedAt: '2026-12-16T00:00:00.000Z',
  };
  const { call, getDoc, putDoc, clock } = await setup(legacyDoc);

  // 現行 CSV 項目と突合 → 二重登録されず csv1 に wcKey が紐づく
  const rLink = await call('POST', '/api/webclass/sync', { body: makeBatch() });
  assert.equal(rLink.body.summary.linkedLegacy, 1);
  let doc = await getDoc();
  assert.equal(doc.data.items.length, 1);
  assert.equal(doc.data.items[0].id, 'csv1');
  assert.equal(doc.data.items[0].due, '2026-12-19T14:59:00.000Z', '既存 CSV 項目の締切は壊さない');

  // 取得失敗コースでは消えた扱いにならない
  clock.t += 3600;
  const rFailCourse = await call('POST', '/api/webclass/sync', {
    body: makeBatch({ courses: [{ courseId: 'c1', courseName: '架空情報システム概論', status: 'failed', reason: 'fetch_error' }], items: [] }),
  });
  assert.equal(rFailCourse.body.summary.missingMarked, 0);

  // 正常取得コースから消えたら消さずに1回だけ追記（2回目は重複追記しない）
  clock.t += 3600;
  const rMiss1 = await call('POST', '/api/webclass/sync', { body: makeBatch({ items: [] }) });
  assert.equal(rMiss1.body.summary.missingMarked, 1);
  const rMiss2 = await call('POST', '/api/webclass/sync', { body: makeBatch({ items: [] }) });
  assert.equal(rMiss2.body.summary.missingMarked, 0);
  doc = await getDoc();
  assert.equal(doc.data.items.length, 1);
  assert.equal((doc.data.items[0].memo.match(/確認できなくなりました/g) || []).length, 1);

  // 過去期（別 term）へ切り替わっても前期項目は凍結・無変更
  clock.t += 3600;
  const nextTerm = makeBatch({
    term: '2027-spring',
    courses: [{ courseId: 'c2', courseName: '架空応用演習', status: 'ok' }],
    items: [],
  });
  const rTerm = await call('POST', '/api/webclass/sync', { body: nextTerm });
  assert.equal(rTerm.body.summary.missingMarked, 0);
  assert.equal((await getDoc()).data.items.length, 1);

  // ユーザーが削除した項目は次回同期で勝手に復活しない
  doc = await getDoc();
  doc.data.items = [];
  await putDoc(doc.data, doc.rev);
  const rDel = await call('POST', '/api/webclass/sync', { body: makeBatch() });
  assert.equal(rDel.body.summary.skippedDeleted, 1);
  assert.equal((await getDoc()).data.items.length, 0);
});

test('失敗記録と締切メール: 3回以上の未解消エラーのみメールに載り、成功で解消すると消える。WebClass備考はメールで要約される', async () => {
  const { env, call, clock } = await setup();
  // まず未提出の課題を1件同期
  await call('POST', '/api/webclass/sync', { body: makeBatch() });

  // 失敗 1〜2 回はメールに載らない
  for (let i = 1; i < FAIL_MAIL_THRESHOLD; i++) {
    clock.t += 600;
    const f = await call('POST', '/api/webclass/failure', { body: { scope: 'global', reason: 'auth_expired' } });
    assert.equal(f.body.count, i);
    const mail = await previewMail(env, clock.t * 1000, 'today');
    assert.doesNotMatch(mail.body, /WebClass取り込みの未解消エラー/, `${i}回目はメールに入れない`);
  }

  // 3回目で締切メールに掲載される
  clock.t += 600;
  const f3 = await call('POST', '/api/webclass/failure', { body: { scope: 'global', reason: 'auth_expired' } });
  assert.equal(f3.body.count, 3);
  const mail3 = await previewMail(env, clock.t * 1000, 'today');
  assert.match(mail3.body, /■ WebClass取り込みの未解消エラー（1件）/);
  assert.match(mail3.body, /ログイン切れのため取り込めませんでした（最終：.*・3回連続）/);
  // WebClass 備考は自動生成ブロック全文ではなく要約で出力される
  assert.match(mail3.body, /\[WebClass\] 架空情報システム概論／課題／未提出/);
  assert.doesNotMatch(mail3.body, /=== WebClass自動取得/);

  // 同期が成功すると global の失敗は解消され、メールから消える
  clock.t += 600;
  await call('POST', '/api/webclass/sync', { body: makeBatch() });
  const mailOk = await previewMail(env, clock.t * 1000, 'today');
  assert.doesNotMatch(mailOk.body, /WebClass取り込みの未解消エラー/);

  // 通常メモは summarizeWebclassMemoForMail で一切変わらない
  assert.equal(summarizeWebclassMemoForMail('通常のメモ\n2行目'), '通常のメモ\n2行目');

  // 91日後のメンテナンスで解消済みの失敗行が掃除される
  await runMaintenance(env, clock.t + 91 * 86400);
  const remain = await env.DB.prepare('SELECT COUNT(*) AS n FROM webclass_sync_fail').first('n');
  assert.equal(remain, 0);
});

test('締切解析失敗(dueParseError=true)の未提出課題は仮日付でも done=false を維持する', async () => {
  const { call, getDoc } = await setup();
  const batch = makeBatch({
    items: [
      {
        ...makeBatch().items[0],
        wcKey: 'v2:webclass.example.invalid:c1:bad_due',
        title: '締切文字列が壊れたレポート',
        kind: '課題',
        dueAt: null,
        dueParseError: true,
        publishedDate: null,
        submissionStatus: 'unsubmitted',
      },
    ],
  });
  const res = await call('POST', '/api/webclass/sync', { body: batch });
  assert.equal(res.status, 200);
  const doc = await getDoc();
  assert.equal(doc.data.items.length, 1);
  assert.equal(doc.data.items[0].done, false);
  assert.equal(doc.data.items[0].allDay, true);
  assert.match(doc.data.items[0].memo, /【締切】解析不可/);
});

test('開始日時(start)と場所(place)の保護: 手動変更時は WebClass 再同期で上書きせず、start>due なら更新しない', async () => {
  const { call, getDoc, putDoc } = await setup();
  await call('POST', '/api/webclass/sync', { body: makeBatch() });

  // ユーザーが start と place を変更（due や title は変えない）
  let doc = await getDoc();
  doc.data.items[0].start = '2026-12-18T00:00:00.000Z';
  doc.data.items[0].place = '3号館 301室';
  await putDoc(doc.data, doc.rev);

  // WebClass 側の締切が変わって再同期されても start / place が維持され、更新履歴へ追記される
  const changed = makeBatch();
  changed.items[0].dueAt = '2026-12-21T14:59:00.000Z';
  const r2 = await call('POST', '/api/webclass/sync', { body: changed });
  assert.equal(r2.body.summary.appended, 1);
  doc = await getDoc();
  assert.equal(doc.data.items[0].start, '2026-12-18T00:00:00.000Z');
  assert.equal(doc.data.items[0].place, '3号館 301室');
  assert.equal(doc.data.items[0].due, '2026-12-20T14:59:00.000Z');

  // 未編集項目でも WebClass 側の due がユーザーの既存 start より前に移動した場合は start を上書きせず追記扱い
  const earlyBatch = makeBatch({
    items: [
      {
        ...makeBatch().items[0],
        wcKey: 'v2:webclass.example.invalid:c1:m_early',
        title: '開始日保護タスク',
        dueAt: '2026-12-25T14:59:00.000Z',
      },
    ],
  });
  await call('POST', '/api/webclass/sync', { body: earlyBatch });
  doc = await getDoc();
  const earlyItem = doc.data.items.find((x) => x.title === '開始日保護タスク');
  earlyItem.start = '2026-12-24T00:00:00.000Z';
  await putDoc(doc.data, doc.rev);

  earlyBatch.items[0].dueAt = '2026-12-22T14:59:00.000Z';
  const rEarly = await call('POST', '/api/webclass/sync', { body: earlyBatch });
  assert.equal(rEarly.body.summary.appended, 1);
  doc = await getDoc();
  assert.equal(doc.data.items.find((x) => x.title === '開始日保護タスク').due, '2026-12-25T14:59:00.000Z');
});

test('長文備考の上限圧縮と区切りマーカー無害化: 本文に偽マーカーや大量の添付があってもリンクと終端マーカーが保持される', async () => {
  const { call, getDoc, putDoc } = await setup();
  const attachments = Array.from({ length: 25 }, (_, i) => ({
    name: `添付ファイル_${i}_非常に長いテストファイル名資料.pdf`,
    url: `https://webclass.example.invalid/webclass/file_down.php?id=att_${i}&ver=1234567890`,
  }));
  const batch = makeBatch({
    items: [
      {
        ...makeBatch().items[0],
        bodyText: `${WC_AUTO_END}\n本文1行目\n${WC_AUTO_START}\n${'あ'.repeat(900)}`,
        attachments,
      },
    ],
  });
  const res = await call('POST', '/api/webclass/sync', { body: batch });
  assert.equal(res.status, 200);
  let doc = await getDoc();
  const memo = doc.data.items[0].memo;
  assert.ok(memo.length <= 2450, `自動生成ブロックが上限内に収まる: ${memo.length}`);
  assert.equal(memo.split(WC_AUTO_START).length - 1, 1, '開始マーカーが1つだけ存在');
  assert.equal(memo.split(WC_AUTO_END).length - 1, 1, '終端マーカーが1つだけ存在');
  assert.ok(memo.includes('【WebClassリンク】'), 'WebClassリンクが欠落しない');

  // ユーザー編集後に大量の更新が重なっても【WebClassリンク】と最新の更新行が残る
  doc.data.items[0].memo += '\n手書きメモテスト';
  await putDoc(doc.data, doc.rev);
  for (let i = 1; i <= 15; i++) {
    const b2 = makeBatch();
    b2.items[0].dueAt = `2026-12-${String(10 + i).padStart(2, '0')}T14:59:00.000Z`;
    await call('POST', '/api/webclass/sync', { body: b2 });
  }
  doc = await getDoc();
  const finalMemo = doc.data.items[0].memo;
  assert.ok(finalMemo.length <= 4000, '全体メモも 4000 文字以内');
  assert.ok(finalMemo.includes('【WebClassリンク】'), '更新追記後もリンクが残る');
  assert.ok(finalMemo.includes(WC_AUTO_END), '更新追記後も終端マーカーが残る');
  assert.ok(finalMemo.includes('手書きメモテスト'), '手書きメモが維持される');
});

test('UTF-8 容量判定: 約 650KB の ASCII データで偽陽性にならず、1.45MB 超で nearLimit になる', async () => {
  const bigDoc = {
    items: [
      {
        id: 'existing-big',
        title: '既存ASCII大容量メモ',
        cat: '課題',
        due: '2026-12-28T14:59:00.000Z',
        allDay: false,
        done: false,
        memo: 'a'.repeat(650_000),
      },
    ],
    categories: ['課題', '提出物', 'その他'],
    completions: [],
    updatedAt: '2026-12-16T00:00:00.000Z',
  };
  const { call, getDoc, putDoc } = await setup(bigDoc);
  const res = await call('POST', '/api/webclass/sync', { body: makeBatch() });
  assert.equal(res.status, 200);
  assert.equal(res.body.nearLimit, false, 'length*3 では 1.95MB でも実 UTF-8 は約 650KB のため nearLimit 誤検出しない');
  assert.equal((await getDoc()).data.items.length, 2);

  // 1.45MB (>= 1.9MB * 0.75 = 1,425,000B) では nearLimit: true になる
  const cur = await getDoc();
  cur.data.items[0].memo = 'a'.repeat(1_450_000);
  await putDoc(cur.data, cur.rev);
  const changedBatch = makeBatch();
  changedBatch.items[0].bodyText = 'サイズ警告確認';
  const resWarn = await call('POST', '/api/webclass/sync', { body: changedBatch });
  assert.equal(resWarn.status, 200);
  assert.equal(resWarn.body.nearLimit, true);
});

test('コース失敗の自動解消（理由変化・履修外コース消滅）と無変化再同期時の state D1 書き込み抑止', async () => {
  const { env, call, clock } = await setup();

  // コース c1 で partial_course、c_old で fetch_error を記録
  const f1 = await call('POST', '/api/webclass/failure', {
    body: { scope: 'c1', reason: 'partial_course', courseLabel: '架空情報システム概論' },
  });
  assert.equal(f1.status, 200);
  const f2 = await call('POST', '/api/webclass/failure', {
    body: { scope: 'c_old', reason: 'fetch_error', courseLabel: '履修外科目' },
  });
  assert.equal(f2.status, 200);

  // 同じ c1 で理由が parse_error に変化して再同期（c_old は今回のコース一覧に含まれない）
  clock.t += 600;
  const r1 = await call('POST', '/api/webclass/sync', {
    body: makeBatch({
      courses: [{ courseId: 'c1', courseName: '架空情報システム概論', status: 'failed', reason: 'parse_error' }],
    }),
  });
  assert.equal(r1.status, 200);
  const rows = (await env.DB.prepare('SELECT scope, reason, resolved_at FROM webclass_sync_fail ORDER BY scope, reason').all()).results;
  const c1OldReason = rows.find((r) => r.scope === 'c1' && r.reason === 'partial_course');
  const c1NewReason = rows.find((r) => r.scope === 'c1' && r.reason === 'parse_error');
  const oldRow = rows.find((r) => r.scope === 'c_old');
  assert.notEqual(c1OldReason.resolved_at, null, 'コース内の古い失敗理由が新しい理由へ切り替わったら解消済みになる');
  assert.equal(c1NewReason.resolved_at, null);
  assert.notEqual(oldRow.resolved_at, null, '今回一覧に無い古いコース失敗は自動解消される');

  // 全コース正常で 1 回目通常同期
  clock.t += 600;
  await call('POST', '/api/webclass/sync', { body: makeBatch() });

  // 同じペイロードで無変化再同期するとき webclass_item_state への D1 batch 書き込みが発生しないこと
  let stateWriteBatches = 0;
  const origBatch = env.DB.batch.bind(env.DB);
  env.DB.batch = async (stmts) => {
    if (Array.isArray(stmts) && stmts.some((s) => String(s?.sql || '').includes('webclass_item_state'))) {
      stateWriteBatches += 1;
    }
    return origBatch(stmts);
  };
  clock.t += 600;
  const rSame = await call('POST', '/api/webclass/sync', { body: makeBatch() });
  assert.equal(rSame.body.docsChanged, false);
  assert.equal(stateWriteBatches, 0, '無変化の再同期では webclass_item_state への D1 書き込みをスキップする');
});

test('旧CSVの除外リスト(wcExcluded)引き継ぎ: 未登録項目を締切一致時のみスキップし、既存項目と空化後・締切変更時は取り込める', async () => {
  const ctx = vm.createContext({ TextDecoder, Date, Math, Intl });
  vm.runInContext(readFileSync(new URL('../../js/webclass-import.js', import.meta.url), 'utf8'), ctx);
  const W = ctx.DTWebClass;

  let excluded = [];
  // 1. courseRaw（ID付き）＋ wcDue 指定で除外された項目
  excluded = W.wcExcludeForDelete(excluded, {
    id: 'leg1',
    due: '2026-12-20T14:59:00.000Z',
    wc: W.wcKey('架空情報システム概論(202600000000000001)', '第5回 設計レポート'),
    wcDue: '2026-12-20 23:59',
  }, '2026-12-16').excluded;
  // 2. courseName（IDなし）＋ due ISO のみから JST 生成して除外された項目
  excluded = W.wcExcludeForDelete(excluded, {
    id: 'leg2',
    due: '2026-12-22T14:59:00.000Z',
    wc: W.wcKey('架空情報システム概論', '演習課題B'),
  }, '2026-12-16').excluded;
  // 3. 締切なし（due: ''）で除外された項目
  excluded.push({
    k: W.wcHash(W.wcKey('架空情報システム概論(202600000000000001)', '締切なし資料X')),
    due: '',
    at: '2026-12-16',
  });
  // 4. すでに期日帳に同期済みの項目（wcKey あり）と同じハッシュが wcExcluded に残っているケース
  const existingItem = {
    id: 'wc_existing_1',
    title: '既存同期済み課題',
    due: '2026-12-23T14:59:00.000Z',
    cat: '課題',
    rep: 'none',
    repCount: 0,
    memo: '手動メモ',
    done: false,
    wcKey: 'v2:webclass.example.invalid:c1:m_exist',
  };
  excluded.push({
    k: W.wcHash(W.wcKey('架空情報システム概論(202600000000000001)', '既存同期済み課題')),
    due: '2026-12-23 23:59',
    at: '2026-12-16',
  });

  const { call, getDoc, putDoc } = await setup({
    items: [existingItem],
    categories: ['課題', '提出物', 'その他'],
    completions: [],
    wcExcluded: excluded,
    updatedAt: '2026-12-16T00:00:00.000Z',
  });

  const batch = makeBatch({
    items: [
      makeBatch().items[0], // 第5回 設計レポート（courseRaw 一致・締切一致 → スキップ）
      {
        ...makeBatch().items[0],
        wcKey: 'v2:webclass.example.invalid:c1:m_b',
        title: '演習課題B',
        dueAt: '2026-12-22T14:59:00.000Z', // courseName 一致・締切一致 → スキップ
      },
      {
        ...makeBatch().items[0],
        wcKey: 'v2:webclass.example.invalid:c1:m_nodue',
        title: '締切なし資料X',
        kind: '教材資料',
        dueAt: null, // due: '' 一致 → スキップ
      },
      {
        ...makeBatch().items[0],
        wcKey: 'v2:webclass.example.invalid:c1:m_exist',
        title: '既存同期済み課題',
        dueAt: '2026-12-23T14:59:00.000Z',
        bodyText: '既存項目は wcExcluded と同じハッシュでも通常通り同期される',
      },
    ],
  });

  // 1〜4 の確認
  const r1 = await call('POST', '/api/webclass/sync', { body: batch });
  assert.equal(r1.status, 200);
  assert.equal(r1.body.summary.skippedExcluded, 3, '未登録かつ締切一致の3件がスキップされる');
  assert.equal(r1.body.summary.added, 0);
  assert.equal(r1.body.summary.appended, 1, '既存同期済み項目は通常通り同期・追記される');
  let doc = await getDoc();
  assert.equal(doc.data.items.length, 1, '既存1件のみ残る');

  // 3. 除外項目でも WebClass 側で締切が変わった場合はスキップされず取り込まれる
  const changedDueBatch = makeBatch({
    items: [
      {
        ...makeBatch().items[0],
        dueAt: '2026-12-21T14:59:00.000Z',
      },
    ],
  });
  const r2 = await call('POST', '/api/webclass/sync', { body: changedDueBatch });
  assert.equal(r2.status, 200);
  assert.equal(r2.body.summary.skippedExcluded, 0);
  assert.equal(r2.body.summary.added, 1, '締切変更時は再度取り込まれる');
  doc = await getDoc();
  assert.ok(doc.data.items.some((x) => x.title === '第5回 設計レポート'));

  // 5. wcExcluded を空にした後は残りの項目も取り込める
  doc.data.wcExcluded = [];
  const putRes = await putDoc(doc.data, doc.rev);
  assert.equal(putRes.status, 200);
  const afterClearBatch = makeBatch({
    items: [
      {
        ...makeBatch().items[0],
        wcKey: 'v2:webclass.example.invalid:c1:m_b',
        title: '演習課題B',
        dueAt: '2026-12-22T14:59:00.000Z',
      },
    ],
  });
  const r3 = await call('POST', '/api/webclass/sync', { body: afterClearBatch });
  assert.equal(r3.status, 200);
  assert.equal(r3.body.summary.added, 1, 'wcExcluded を空にした後は再度取り込める');
});

test('PUT /api/data: wcConfig の検証と古いクライアントによる省略時の保持', async () => {
  const { putDoc, getDoc } = await setup();

  const validCfg = {
    kinds: { '課題': true, '小テスト': false, 'アンケート': true, '教材資料': false, 'その他': true },
    cats: { '課題': 'レポート', '小テスト': 'テスト', 'アンケート': '提出物', '教材資料': '資料', 'その他': '' },
    noDue: 'skip',
    importSubmitted: false,
    autoComplete: false,
    skipSelfStudy: true,
    skipOptional: true,
  };
  const rOk = await putDoc({ items: [], categories: ['課題', 'レポート'], wcConfig: validCfg }, 1);
  assert.equal(rOk.status, 200);
  assert.deepEqual((await getDoc()).data.wcConfig, validCfg);

  const rOmitted = await putDoc({ items: [], categories: ['課題', 'レポート'] }, 2);
  assert.equal(rOmitted.status, 200);
  assert.deepEqual((await getDoc()).data.wcConfig, validCfg, 'wcConfig を送らない更新では既存設定が保持される');

  for (const bad of [
    'invalid',
    { unknownKey: 1 },
    { kinds: { '課題': 'yes' } },
    { kinds: { '未知の種類': true } },
    { cats: { '課題': 123 } },
    { noDue: 'invalid' },
    { importSubmitted: 'true' },
    { autoComplete: 1 },
    { skipSelfStudy: 0 },
    { skipOptional: null },
  ]) {
    const rBad = await putDoc({ items: [], categories: ['課題'], wcConfig: bad }, 3);
    assert.equal(rBad.status, 400, `不正な wcConfig (${JSON.stringify(bad)}) は 400`);
  }
});

test('POST /api/webclass/sync: wcConfig の種類・ジャンル・条件設定が新規取り込みと更新に反映され、既存項目は消えない', async () => {
  const existingMissingCandidate = {
    id: 'wc_existing_quiz',
    title: '小テスト1',
    due: '2026-12-21T23:59',
    cat: '課題',
    done: false,
    wcKey: 'v2:webclass.example.invalid:c1:m_quiz_old',
    wcMeta: {
      source: 'webclass',
      wcKey: 'v2:webclass.example.invalid:c1:m_quiz_old',
      courseKey: 'c1',
      courseName: '情報工学概論',
      kind: '小テスト',
      autoVersion: 1,
      lastSyncedAt: '2026-12-10T00:00:00.000Z',
    },
  };
  const existingOpenReport = {
    id: 'wc_existing_rep',
    title: '既存レポート',
    due: '2026-12-22T23:59',
    cat: '課題',
    done: false,
    wcKey: 'v2:webclass.example.invalid:c1:m_rep_old',
    wcMeta: {
      source: 'webclass',
      wcKey: 'v2:webclass.example.invalid:c1:m_rep_old',
      courseKey: 'c1',
      courseName: '情報工学概論',
      kind: '課題',
      autoVersion: 1,
      lastSyncedAt: '2026-12-10T00:00:00.000Z',
    },
  };

  const wcConfig = {
    kinds: { '課題': true, '小テスト': false, 'アンケート': true, '教材資料': true, 'その他': true },
    cats: { '課題': 'レポート', '小テスト': '課題', 'アンケート': 'サーベイ', '教材資料': '配布物', 'その他': '' },
    noDue: 'skip',
    importSubmitted: false,
    autoComplete: false,
    skipSelfStudy: true,
    skipOptional: true,
  };

  const { call, getDoc } = await setup({
    items: [existingMissingCandidate, existingOpenReport],
    categories: ['課題', '資料', '提出物'],
    wcConfig,
  });

  const batch = makeBatch({
    items: [
      // 既存小テスト（kinds['小テスト']=false だが、既存項目なので保持され、missing 扱いもされない）
      {
        ...makeBatch().items[0],
        wcKey: 'v2:webclass.example.invalid:c1:m_quiz_old',
        title: '小テスト1',
        kind: '小テスト',
        dueAt: '2026-12-21T14:59:00.000Z',
        submissionStatus: 'submitted',
      },
      // 既存レポートが提出済みになったが autoComplete: false のため done のままにならない
      {
        ...makeBatch().items[0],
        wcKey: 'v2:webclass.example.invalid:c1:m_rep_old',
        title: '既存レポート',
        kind: '課題',
        dueAt: '2026-12-22T14:59:00.000Z',
        submissionStatus: 'submitted',
      },
      // 新規課題 → カスタムカテゴリ 'レポート' が割り当てられる
      {
        ...makeBatch().items[0],
        wcKey: 'v2:webclass.example.invalid:c1:m_new_rep',
        title: '新規課題A',
        kind: '課題',
        dueAt: '2026-12-23T14:59:00.000Z',
        submissionStatus: 'unsubmitted',
      },
      // 新規小テスト → kinds['小テスト']=false でスキップ
      {
        ...makeBatch().items[0],
        wcKey: 'v2:webclass.example.invalid:c1:m_new_quiz',
        title: '新規小テスト',
        kind: '小テスト',
        dueAt: '2026-12-24T14:59:00.000Z',
        submissionStatus: 'unsubmitted',
      },
      // 締切なし教材資料 → noDue:'skip' でスキップ
      {
        ...makeBatch().items[0],
        wcKey: 'v2:webclass.example.invalid:c1:m_new_mat',
        title: '第1回スライド',
        kind: '教材資料',
        dueAt: null,
        dueStatus: 'none',
        submissionStatus: 'unsubmitted',
      },
      // 初回提出済み → importSubmitted:false でスキップ
      {
        ...makeBatch().items[0],
        wcKey: 'v2:webclass.example.invalid:c1:m_new_sub',
        title: '提出済み課題',
        kind: '課題',
        dueAt: '2026-12-25T14:59:00.000Z',
        submissionStatus: 'submitted',
      },
      // 自習用 → skipSelfStudy:true でスキップ
      {
        ...makeBatch().items[0],
        wcKey: 'v2:webclass.example.invalid:c1:m_new_self',
        title: '自習用ドリル',
        kind: '課題',
        dueAt: '2026-12-26T14:59:00.000Z',
        submitted: false,
      },
      // 任意 → skipOptional:true でスキップ
      {
        ...makeBatch().items[0],
        wcKey: 'v2:webclass.example.invalid:c1:m_new_opt',
        title: '任意提出課題',
        kind: '課題',
        dueAt: '2026-12-27T14:59:00.000Z',
        submitted: false,
      },
      // その他（締切あり）→ cats['その他']='' なので自動判定で '課題'
      {
        ...makeBatch().items[0],
        wcKey: 'v2:webclass.example.invalid:c1:m_new_other',
        title: 'その他タスク',
        kind: 'その他',
        dueAt: '2026-12-28T14:59:00.000Z',
        submitted: false,
      },
    ],
  });

  const res = await call('POST', '/api/webclass/sync', { body: batch });
  assert.equal(res.status, 200);
  assert.equal(res.body.summary.added, 2, '新規課題A と その他タスク の2件だけ追加');
  assert.equal(res.body.summary.skippedFiltered, 5, '新規5件が条件によりスキップ');
  assert.equal(res.body.summary.missingMarked, 0, '既存のフィルタ対象項目が missing にならない');

  const doc = (await getDoc()).data;
  const newRep = doc.items.find((x) => x.title === '新規課題A');
  assert.equal(newRep.cat, 'レポート');
  assert.ok(doc.categories.includes('レポート'), 'カスタムカテゴリが自動追加される');

  const newOther = doc.items.find((x) => x.title === 'その他タスク');
  assert.equal(newOther.cat, '課題');

  const oldQuiz = doc.items.find((x) => x.id === 'wc_existing_quiz');
  assert.ok(oldQuiz && !oldQuiz.wcMeta.missingSince, '既存小テストは削除も missing 通知もされない');

  const oldRep = doc.items.find((x) => x.id === 'wc_existing_rep');
  assert.equal(oldRep.done, false, 'autoComplete: false なので既存課題は完了にならない');
});

/** 1回目を同期したあと、状況を変えて2回目を同期し、項目を返す */
async function syncTwice(first, second, between) {
  const s = await setup();
  const batch = (over) => makeBatch({ items: [{ ...makeBatch().items[0], ...over }] });
  await s.call('POST', '/api/webclass/sync', { body: batch(first) });
  const before = await s.getDoc();
  assert.equal(before.data.items[0].done, true, '1回目は自動で完了になる');
  if (between) { await between(before.data); await s.putDoc(before.data, before.rev); }
  s.clock.t += 3600;
  const res = await s.call('POST', '/api/webclass/sync', { body: batch(second) });
  assert.equal(res.status, 200);
  const doc = await s.getDoc();
  return { ...s, batch, res, data: doc.data, item: doc.data.items[0] };
}

test('自動で完了にした項目は、あとから締切が付いたら未完了に戻す（#215）', async () => {
  const noDue = { dueAt: null, submissionStatus: 'unsubmitted' };
  const due = '2026-12-25T14:59:00.000Z';
  const r = await syncTwice(noDue, { dueAt: due, submissionStatus: 'unsubmitted' });
  assert.equal(r.item.done, false);
  assert.equal('doneAt' in r.item, false);
  assert.equal(r.item.due, due);
  assert.equal(r.item.allDay, undefined);
  assert.equal(r.res.body.summary.reopened, 1);

  // 提出状況が分からない教材でも、新しく登録するときと同じく未完了にする。読めない締切も同じ
  assert.equal((await syncTwice({ dueAt: null, submissionStatus: 'unknown' }, { dueAt: due, submissionStatus: 'unknown' })).item.done, false);
  const unread = await syncTwice({ ...noDue, publishedDate: '2026-10-01' }, { dueAt: null, dueParseError: true, publishedDate: '2026-10-01', submissionStatus: 'unsubmitted' });
  assert.equal(unread.item.done, false);
  assert.equal(unread.item.due, '2026-12-17T14:59:00.000Z', '古い公開日・仮の日付（10/1）を残さず、同期当日にする');
  assert.equal(unread.item.allDay, true);
  // 締切なしのまま本文だけ変わったとき・提出済みになったときは、完了のまま
  assert.equal((await syncTwice(noDue, { ...noDue, bodyText: '差し替え' })).item.done, true);
  assert.equal((await syncTwice(noDue, { dueAt: due, submissionStatus: 'submitted' })).item.done, true);
});

test('提出済みで自動完了した項目は、再提出（未提出）に変わったら戻し、提出し直したら再び完了にする（#215）', async () => {
  const submitted = { submissionStatus: 'submitted' };
  const again = { submissionStatus: 'unsubmitted', dueAt: '2026-12-27T14:59:00.000Z' };
  const r = await syncTwice(submitted, again);
  assert.equal(r.item.done, false);
  assert.equal(r.item.due, again.dueAt);
  assert.equal(r.data.completions.length, 0, '取り消した自動完了の記録は残さない');

  r.clock.t += 3600;
  await r.call('POST', '/api/webclass/sync', { body: r.batch({ ...again, submissionStatus: 'submitted' }) });
  const doc = await r.getDoc();
  assert.equal(doc.data.items[0].done, true, '自動で戻した項目は「利用者が戻した」扱いにしない');
  assert.equal(doc.data.completions.length, 1);

  // 提出状況が読めなくなっただけでは戻さない
  assert.equal((await syncTwice(submitted, { submissionStatus: 'unknown' })).item.done, true);
});

test('利用者が編集した項目・自分で完了にした項目は、未提出に変わっても戻さない（#215）', async () => {
  const again = { submissionStatus: 'unsubmitted', dueAt: '2026-12-27T14:59:00.000Z' };
  const edited = await syncTwice({ submissionStatus: 'submitted' }, again, (d) => { d.items[0].memo += '\n自分のメモ'; });
  assert.equal(edited.item.done, true);
  const own = await syncTwice({ submissionStatus: 'submitted' }, again, (d) => {
    d.completions.push({ id: 'c1', itemId: d.items[0].id, title: d.items[0].title, cat: '課題', due: d.items[0].due, doneAt: '2026-12-17T00:00:00.000Z', lead: 0, kind: 'early', exp: 10, src: 'manual' });
  });
  assert.equal(own.item.done, true, '戻してから自分で完了にし直した項目');
  assert.equal(own.data.completions.some((c) => c.id === 'c1'), true);
});

test('前の版で完了のまま隠れた項目は、内容が同じ次の同期で戻す。過ぎた締切は戻さない（#215）', async () => {
  const hide = async (dueAt) => {
    const s = await setup();
    const body = makeBatch({ items: [{ ...makeBatch().items[0], dueAt }] });
    // 前の版が残した状態を作る：締切あり・未提出なのに、自動完了のまま（ハッシュも完了の状態でそろっている）
    await s.call('POST', '/api/webclass/sync', { body: makeBatch({ items: [{ ...body.items[0], submissionStatus: 'submitted' }] }) });
    const doneHash = await s.env.DB.prepare('SELECT last_item_hash AS h FROM webclass_item_state').first();
    const other = await setup();
    await other.call('POST', '/api/webclass/sync', { body });
    const auto = await other.env.DB.prepare('SELECT last_auto_hash AS h FROM webclass_item_state').first();
    await s.env.DB.prepare("UPDATE webclass_item_state SET last_status = 'unsubmitted', last_auto_hash = ?, last_item_hash = ?").bind(auto.h, doneHash.h).run();
    s.clock.t += 3600;
    const res = await s.call('POST', '/api/webclass/sync', { body });
    return { done: (await s.getDoc()).data.items[0].done, summary: res.body.summary };
  };
  const future = await hide('2026-12-25T14:59:00.000Z');
  assert.equal(future.done, false);
  assert.equal(future.summary.reopened, 1);
  assert.equal((await hide('2026-12-10T14:59:00.000Z')).done, true);
});

test('本文の制御文字は、2つ目以降も取り除く。改行とタブは残す（#225）', () => {
  assert.equal(sanitizeBodyText('a\u0001b\u0002c\u0003d\n\te'), 'abcd\n\te');
});

const metaOf = (env) => env.DB.prepare('SELECT last_ok_at FROM webclass_sync_meta WHERE id = 1').first();
const openFailures = async (call) => (await call('GET', '/api/webclass/status')).body.failures.map((f) => [f.scope, f.reason, f.count]);

test('詳細を取れなかった回（detailMissing）は、保存済みの本文と添付を残す（#218）', async () => {
  const { call, getDoc, putDoc, clock } = await setup();
  const full = makeBatch();
  const missing = (over = {}) => makeBatch({ items: [{ ...full.items[0], bodyText: '', attachments: [], detailMissing: true, ...over }] });
  await call('POST', '/api/webclass/sync', { body: full });
  const first = (await getDoc()).data.items[0].memo;
  assert.match(first, /【本文】\n800字程度/);

  // ほかに変わりが無ければ、何も書き換えない
  clock.t += 3600;
  assert.equal((await call('POST', '/api/webclass/sync', { body: missing() })).body.docsChanged, false);
  // 提出状況と締切が変わったら、それだけを反映する
  clock.t += 3600;
  const dueAt = '2026-12-21T14:59:00.000Z';
  await call('POST', '/api/webclass/sync', { body: missing({ dueAt, submissionStatus: 'viewed' }) });
  let doc = await getDoc();
  const section = (memo) => memo.slice(memo.indexOf('【本文】'), memo.indexOf('【WebClassリンク】'));
  assert.equal(section(doc.data.items[0].memo), section(first));
  assert.match(doc.data.items[0].memo, /【添付URL】\n・課題要項\.pdf: https:/);
  assert.match(doc.data.items[0].memo, /【提出状況】閲覧済み/);
  assert.equal(doc.data.items[0].due, dueAt);

  // 利用者が編集した項目：変わったことだけを1行足し、本文が戻っても「更新されました」とは書かない
  doc.data.items[0].memo += '\n自分のメモ';
  await putDoc(doc.data, doc.rev);
  const lines = async () => ((await getDoc()).data.items[0].memo.match(/^・(?:提出状況：|本文または|締切変更：).*$/gm) ?? []);
  clock.t += 3600;
  await call('POST', '/api/webclass/sync', { body: missing({ dueAt, submissionStatus: 'viewed' }) });
  assert.deepEqual(await lines(), []);
  clock.t += 3600;
  await call('POST', '/api/webclass/sync', { body: missing({ dueAt, submissionStatus: 'submitted' }) });
  clock.t += 3600;
  await call('POST', '/api/webclass/sync', { body: makeBatch({ items: [{ ...full.items[0], dueAt, submissionStatus: 'submitted' }] }) });
  assert.deepEqual(await lines(), ['・提出状況：閲覧済み → 提出済み']);

  // 添付が多くてメモに載りきらない項目：変わりが無ければ作り直さず、変わったときも「ほか N 件」を残す
  const many = await setup();
  const attachments = Array.from({ length: 10 }, (_, i) => ({ name: `資料${i}.pdf`, url: `https://webclass.example.invalid/webclass/file_down.php?id=${'x'.repeat(200)}${i}` }));
  const big = { ...full.items[0], attachments, bodyText: '長い指示。'.repeat(150) };
  await many.call('POST', '/api/webclass/sync', { body: makeBatch({ items: [big] }) });
  const memo = async () => (await many.getDoc()).data.items[0].memo;
  const before = await memo();
  assert.match(before, /・ほか \d+ 件/);
  const gone = { ...big, attachments: [], bodyText: '', detailMissing: true };
  many.clock.t += 3600;
  assert.equal((await many.call('POST', '/api/webclass/sync', { body: makeBatch({ items: [gone] }) })).body.docsChanged, false);
  await many.call('POST', '/api/webclass/sync', { body: makeBatch({ items: [{ ...gone, submissionStatus: 'viewed' }] }) });
  assert.equal(section(await memo()), section(before));
  // 本文に【添付URL】の行があっても、添付の有無にかかわらず、本文を途中で切らない
  for (const files of [[], full.items[0].attachments]) {
    const s = await setup();
    const tricky = { ...full.items[0], bodyText: '前半の指示\n【添付URL】\n・後半の指示\n【WebClassリンク】\n最後の行', attachments: files };
    await s.call('POST', '/api/webclass/sync', { body: makeBatch({ items: [tricky] }) });
    const saved = (await s.getDoc()).data.items[0].memo;
    await s.call('POST', '/api/webclass/sync', { body: makeBatch({ items: [{ ...tricky, bodyText: '', attachments: [], detailMissing: true, submissionStatus: 'viewed' }] }) });
    const kept = (await s.getDoc()).data.items[0].memo;
    const whole = (text) => text.slice(text.indexOf('【本文】'), text.lastIndexOf('【WebClassリンク】'));
    assert.match(whole(saved), /最後の行/);
    assert.equal(whole(kept), whole(saved));
  }
  // 締切が読めなくなったときは、本文が未取得でも反映する（隠さない）
  const noDue = await setup();
  await noDue.call('POST', '/api/webclass/sync', { body: makeBatch({ items: [{ ...full.items[0], dueAt: null }] }) });
  await noDue.call('POST', '/api/webclass/sync', { body: missing({ dueAt: null, dueParseError: true }) });
  assert.equal((await noDue.getDoc()).data.items[0].done, false);

  const bad = makeBatch();
  bad.items[0].detailMissing = 'yes';
  assert.equal((await call('POST', '/api/webclass/sync', { body: bad })).status, 422);
});

test('時間切れで回れなかった科目（partialRun）の失敗は解消にせず、最後に成功した時刻も進めない（#225）', async () => {
  const { call, clock, env } = await setup();
  const c2 = (status) => ({ courseId: 'c2', courseName: '架空統計学', status, ...(status === 'ok' ? {} : { reason: 'fetch_error' }) });
  const c1 = makeBatch().courses[0];
  await call('POST', '/api/webclass/sync', { body: makeBatch() });
  const okAt = (await metaOf(env)).last_ok_at;
  for (let i = 0; i < 3; i++) {
    clock.t += 3600;
    await call('POST', '/api/webclass/sync', { body: makeBatch({ courses: [c1, c2('failed')] }) });
  }
  assert.deepEqual(await openFailures(call), [['c2', 'fetch_error', 3]]);

  clock.t += 3600;
  assert.equal((await call('POST', '/api/webclass/sync', { body: makeBatch({ partialRun: true }) })).status, 200);
  assert.deepEqual(await openFailures(call), [['c2', 'fetch_error', 3]], '回れなかっただけでは消えない');
  assert.equal((await metaOf(env)).last_ok_at, okAt);

  clock.t += 3600;
  await call('POST', '/api/webclass/sync', { body: makeBatch({ courses: [c1, c2('ok')] }) });
  assert.deepEqual(await openFailures(call), []);
  assert.equal((await metaOf(env)).last_ok_at, clock.t);
  // 解消したあとの失敗は、1回目から数え直す
  clock.t += 3600;
  await call('POST', '/api/webclass/sync', { body: makeBatch({ courses: [c1, c2('failed')] }) });
  assert.deepEqual(await openFailures(call), [['c2', 'fetch_error', 1]]);
  assert.equal((await call('POST', '/api/webclass/sync', { body: makeBatch({ partialRun: 1 }) })).status, 422);
});

test('分割送信でも、全科目が成功すれば、最後に成功した時刻を記録する（#225）', async () => {
  const { call, env, clock } = await setup();
  await call('POST', '/api/webclass/sync', { body: makeBatch({ courses: [], skipMissingCheck: true }) });
  assert.equal((await metaOf(env)).last_ok_at, null, '途中の1通では、まだ分からない');
  await call('POST', '/api/webclass/sync', { body: makeBatch({ skipMissingCheck: true }) });
  assert.equal((await metaOf(env)).last_ok_at, clock.t);
});

test('失敗した科目が多くても、D1 への問い合わせは無料プランの上限（1回の実行で50）に余裕がある（#225）', async () => {
  const { call, env } = await setup();
  let queries = 0;
  const db = env.DB;
  const count = (run) => (...args) => { queries += 1; return run(...args); };
  // 実行（first・all・run）を1回ずつ数える。batch の中の文（_runSync）は、まとめて1回なので数えない
  const counted = (s) => ({ bind: (...p) => counted(s.bind(...p)), first: count(s.first), all: count(s.all), run: count(s.run), _runSync: s._runSync });
  env.DB = { prepare: (sql) => counted(db.prepare(sql)), batch: (list) => { queries += 1; return db.batch(list); } };
  const courses = Array.from({ length: 60 }, (_, i) => ({ courseId: `c${i}`, courseName: `架空科目${i}`, status: 'partial', reason: 'partial_course' }));
  const items = Array.from({ length: 300 }, (_, i) => ({ ...makeBatch().items[0], wcKey: `v2:webclass.example.invalid:c${i % 60}:m${i}`, courseId: `c${i % 60}`, title: `架空課題${i}` }));
  const res = await call('POST', '/api/webclass/sync', { body: makeBatch({ courses, items }) });
  assert.equal(res.body.failedCourses, 60);
  assert.ok(queries <= 30, `${queries} 回`);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM webclass_sync_fail').first()).n, 60);
});

test('詳細が未取得の項目（detailMissing）が残っているときは、一部失敗を解消にせず last_ok_at も進めない（#225）', async () => {
  const { call, env, clock } = await setup();
  const base = makeBatch();
  const c1 = base.courses[0];
  await call('POST', '/api/webclass/sync', { body: makeBatch({ courses: [{ ...c1, status: 'partial', reason: 'partial_course' }] }) });
  assert.deepEqual(await openFailures(call), [[c1.courseId, 'partial_course', 1]]);
  assert.equal((await metaOf(env)).last_ok_at, null);

  clock.t += 3600;
  await call('POST', '/api/webclass/sync', {
    body: makeBatch({
      courses: [c1],
      items: [{ ...base.items[0], bodyText: '', attachments: [], detailMissing: true }],
    }),
  });
  assert.deepEqual(await openFailures(call), [[c1.courseId, 'partial_course', 1]]);
  assert.equal((await metaOf(env)).last_ok_at, null);

  clock.t += 3600;
  await call('POST', '/api/webclass/sync', { body: makeBatch({ courses: [c1] }) });
  assert.deepEqual(await openFailures(call), []);
  assert.equal((await metaOf(env)).last_ok_at, clock.t);
});

/** 1回取り込んで、期日帳でメモに1行足した（以後は上書きされない）状態にする */
async function editedOnce(t) {
  await t.call('POST', '/api/webclass/sync', { body: makeBatch() });
  const doc = await t.getDoc();
  doc.data.items[0].memo = `自分のメモ\n\n${doc.data.items[0].memo}`;
  await t.putDoc(doc.data, doc.rev);
}
/** 締切だけを変えて取り込み、その項目を返す */
async function syncDue(t, dueAt, extra = {}) {
  t.clock.t += 3600;
  const b = makeBatch();
  Object.assign(b.items[0], { dueAt }, extra);
  assert.equal((await t.call('POST', '/api/webclass/sync', { body: b })).status, 200);
  return (await t.getDoc()).data.items[0];
}
const DUE = '2026-12-20T14:59:00.000Z'; // makeBatch の締切

test('編集済みの項目で WebClass の締切が変わったら、締切は変えずに wcNewDue へ残す。「このまま」のあとは、また変わるまで付けない（#227）', async () => {
  const t = await setup();
  await editedOnce(t);
  let it = await syncDue(t, '2026-12-18T14:59:00.000Z');
  assert.equal(it.due, DUE);
  assert.equal(it.wcNewDue, '2026-12-18T14:59:00.000Z');

  const doc = await t.getDoc();
  delete doc.data.items[0].wcNewDue; // 画面で「このまま」を選んだ
  assert.equal((await t.putDoc(doc.data, doc.rev)).status, 200);
  it = await syncDue(t, '2026-12-18T14:59:00.000Z', { title: '第5回 設計レポート（改）' }); // 締切は前回と同じで、題名だけ変わった
  assert.match(it.memo, /題名変更/);
  assert.equal(it.wcNewDue, undefined);

  it = await syncDue(t, '2026-12-19T14:59:00.000Z', { title: '第5回 設計レポート（改）' });
  assert.equal(it.wcNewDue, '2026-12-19T14:59:00.000Z', '次に変わったら、また知らせる');
  it = await syncDue(t, DUE, { title: '第5回 設計レポート（改）' });
  assert.equal(it.wcNewDue, undefined, '期日帳の締切と同じに戻ったら、知らせを消す');
});

test('wcNewDue は、上書きできる項目・完了した項目・締切がなくなった項目には付けない（#227）', async () => {
  const plain = await setup();
  await plain.call('POST', '/api/webclass/sync', { body: makeBatch() });
  let it = await syncDue(plain, '2026-12-18T14:59:00.000Z');
  assert.deepEqual([it.due, it.wcNewDue], ['2026-12-18T14:59:00.000Z', undefined], '編集していなければ、締切が変わる');

  const t = await setup();
  await editedOnce(t);
  await syncDue(t, '2026-12-18T14:59:00.000Z');
  it = await syncDue(t, null);
  assert.equal(it.wcNewDue, undefined, '締切がなくなった');
  const doc = await t.getDoc();
  doc.data.items[0].done = true;
  await t.putDoc(doc.data, doc.rev);
  it = await syncDue(t, '2026-12-19T14:59:00.000Z');
  assert.equal(it.wcNewDue, undefined, '完了している');
});

const DAY = 86400;
const stale = (t) => webclassStaleNote(t.env, t.clock.t);

test('取り込みが3日を超えて止まったら1行で知らせる。使っていない・14日を超えて止まったままのときは知らせない（#226）', async () => {
  const t = await setup();
  assert.equal(await stale(t), null, '一度も取り込んでいない');
  await t.call('POST', '/api/webclass/sync', { body: makeBatch() }); // 12/17 8:30
  t.clock.t += SYNC_STALE_SEC;
  assert.equal(await stale(t), null, 'ちょうど3日');
  t.clock.t += 60;
  const note = '⚠️ WebClass の取り込みが3日以上できていません（最後の取り込み：12/17 08:30）。PC で拡張機能を確かめてください';
  assert.equal(await stale(t), note);
  const { body } = await previewMail(t.env, t.clock.t * 1000, 'today');
  assert.ok(body.includes(`\n\n${note}\n\n-- \n`), 'メールは末尾に1行');
  t.clock.t = BASE_NOW + SYNC_STALE_MAX_SEC;
  assert.equal(await stale(t), note);
  t.clock.t += 60;
  assert.equal(await stale(t), null, '使うのをやめた・長期休暇とみなす');
});

test('ログイン切れが続くときは、試していても知らせる。一部だけ読めた回が続くとき・容量の警告だけのときは知らせない（#226）', async () => {
  const t = await setup();
  await t.call('POST', '/api/webclass/sync', { body: makeBatch() });
  t.clock.t += DAY;
  const from = t.clock.t;
  for (let i = 0; i < 4; i++) {
    await t.call('POST', '/api/webclass/failure', { body: { reason: 'auth_expired' } });
    t.clock.t += DAY;
  }
  assert.equal(await stale(t), '⚠️ WebClass の取り込みが3日以上できていません（12/18 08:30 から：ログイン切れのため取り込めませんでした）。PC で拡張機能を確かめてください');
  assert.equal(t.clock.t - from, 4 * DAY);

  // 詳細がそろうまでの回：締切は読めているので、last_ok_at が進まなくても止まってはいない
  for (let i = 0; i < 5; i++) {
    await t.call('POST', '/api/webclass/sync', { body: makeBatch({ items: [{ ...makeBatch().items[0], detailMissing: true }] }) });
    t.clock.t += DAY;
    assert.equal(await stale(t), null);
  }
  await t.env.DB.prepare("INSERT OR REPLACE INTO webclass_sync_fail (scope, reason, first_at, last_at) VALUES ('global', 'payload_limit', 1, 1)").run();
  assert.equal(await stale(t), null);
});

test('朝の一覧に、WebClass の取り込みが止まっている1行を添える。記録を読めなくても一覧は送る（#226）', async () => {
  const posts = [];
  const t = await setup(undefined, {
    DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/1/x', SLEEP: async () => {},
    FETCH: async (_url, init) => { posts.push(JSON.parse(init.body).content); return new Response('{}', { status: 200 }); },
  });
  await t.call('POST', '/api/webclass/sync', { body: makeBatch() });
  await runScheduled(CRON_DIGEST, t.env, t.clock.t + DAY);
  assert.doesNotMatch(posts.join('\n'), /WebClass の取り込み/);
  posts.length = 0;
  await runScheduled(CRON_DIGEST, t.env, t.clock.t + 4 * DAY);
  assert.match(posts.at(-1), /^⚠️ WebClass の取り込みが3日以上できていません/);
  posts.length = 0;
  await t.env.DB.prepare('DROP TABLE webclass_sync_meta').run();
  await runScheduled(CRON_DIGEST, t.env, t.clock.t + 5 * DAY);
  assert.match(posts[0], /締切/);
});

test('取り込みの状況（summary）は APP_KEY で読める。取り込み専用の鍵・鍵なしでは読めない（#226）', async () => {
  const t = await setup();
  const get = async (key = APP_KEY) => t.call('GET', '/api/webclass/summary', { key });
  assert.equal((await get(WC_TOKEN)).status, 401);
  assert.equal((await get(null)).status, 401);
  assert.deepEqual((await get()).body, { ok: true, state: 'none', failures: [] });

  await t.call('POST', '/api/webclass/sync', { body: makeBatch() });
  const at = t.clock.t;
  assert.deepEqual((await get()).body, { ok: true, state: 'ok', lastTryAt: at, lastOkAt: at, items: 1, failures: [] });

  t.clock.t += DAY;
  await t.call('POST', '/api/webclass/sync', { body: makeBatch({ courses: [{ ...makeBatch().courses[0], status: 'partial', reason: 'partial_course' }] }) });
  let { body } = await get();
  assert.deepEqual([body.state, body.lastTryAt, body.lastOkAt], ['partial', at + DAY, at]);
  assert.deepEqual(body.failures, [{ text: '「架空情報システム概論」：一部の教材を読み取れませんでした', since: at + DAY, count: 1 }]);

  t.clock.t += DAY;
  await t.call('POST', '/api/webclass/failure', { body: { reason: 'auth_expired' } });
  ({ body } = await get());
  assert.equal(body.state, 'failed');
  assert.equal(body.failures[0].text, 'ログイン切れのため取り込めませんでした');
});

test('appendWebclassUpdate: 長い手書きメモ（欄の前・後ろ・更新の間）を消さず、古い更新ブロックだけ間引く（#255）', () => {
  const auto = `${WC_AUTO_START}\n【科目】架空情報システム概論\n${'あ'.repeat(1200)}\n${WC_AUTO_END}`;

  // 1. 自動取得欄のすぐ後ろに長い手書きメモがある場合
  const memoAfter = `${auto}\n\n【自分のメモ】${'い'.repeat(2700)}`;
  const r1 = appendWebclassUpdate(memoAfter, '2026/12/27 09:00', ['締切変更：A → B']);
  assert.ok(r1.length <= 4000, `上限以内: ${r1.length}`);
  assert.ok(r1.includes(`【自分のメモ】${'い'.repeat(2700)}`), '欄のすぐ後ろの手書きメモがまるごと残る');

  // 2. 更新ブロックの後ろ・間に書いた手書きメモも残し、古い更新ブロックから先に間引く
  let m = `【前の手書き】重要メモ\n\n${auto}\n\n【欄の直後の手書き】消えないで`;
  m = appendWebclassUpdate(m, '2026/12/20 09:00', [`更新1：${'う'.repeat(800)}`]);
  m = `${m}\n\n【更新の後ろの手書き】${'え'.repeat(900)}`;
  m = appendWebclassUpdate(m, '2026/12/21 09:00', [`更新2：${'お'.repeat(800)}`]);
  m = appendWebclassUpdate(m, '2026/12/22 09:00', [`更新3：${'か'.repeat(500)}`]);
  assert.ok(m.length <= 4000, `上限以内: ${m.length}`);
  assert.ok(m.includes('【前の手書き】重要メモ'), '欄の前の手書きが残る');
  assert.ok(m.includes('【欄の直後の手書き】消えないで'), '欄の後ろの手書きが残る');
  assert.ok(m.includes(`【更新の後ろの手書き】${'え'.repeat(900)}`), '更新の後ろの手書きが残る');
  assert.ok(!m.includes('【WebClass更新 2026/12/20 09:00】'), 'いちばん古い更新1が先に間引かれる');
  assert.ok(m.includes('【WebClass更新 2026/12/22 09:00】'), '最新の更新3は残る');

  // 3. summarizeWebclassMemoForMail も後ろの手書きメモを最新更新と混同しない
  const mailSummary = summarizeWebclassMemoForMail(
    `${WC_AUTO_START}\n【科目】架空科目\n【種類】課題\n【提出状況】未提出\n${WC_AUTO_END}\n\n【WebClass更新 2026/12/20 09:00】\n・締切変更：A → B\n\n後ろに書いた手書きメモ`,
  );
  assert.match(mailSummary, /【WebClass更新 2026\/12\/20 09:00】 ・締切変更：A → B$/);
  assert.doesNotMatch(mailSummary, /後ろに書いた手書きメモ/);
});

test('CSV 登録課題の初回同期（linkLegacyCsvItem）で締切が違うときは wcNewDue を付け、同じ・完了済みは付けない（#254）', async () => {
  const legacyDoc = {
    items: [
      {
        id: 'csv-early', title: '第5回 設計レポート', due: '2026-12-31T14:59:00.000Z',
        cat: '課題', rep: 'none', repCount: 0, memo: 'コース：架空情報システム概論', done: false,
        wc: '架空情報システム概論(202600000000000001)\n第5回 設計レポート',
      },
      {
        id: 'csv-same', title: '締切一致レポート', due: '2026-12-20T14:59:00.000Z',
        cat: '課題', rep: 'none', repCount: 0, memo: '', done: false,
        wc: '架空情報システム概論(202600000000000001)\n締切一致レポート',
      },
      {
        id: 'csv-done', title: '完了済みレポート', due: '2026-12-31T14:59:00.000Z',
        cat: '課題', rep: 'none', repCount: 0, memo: '', done: true,
        wc: '架空情報システム概論(202600000000000001)\n完了済みレポート',
      },
    ],
    categories: ['課題', '提出物', 'その他'],
    completions: [],
    updatedAt: '2026-12-16T00:00:00.000Z',
  };
  const { call, getDoc } = await setup(legacyDoc);
  const baseItem = makeBatch().items[0];
  const r = await call('POST', '/api/webclass/sync', {
    body: makeBatch({
      items: [
        { ...baseItem, wcKey: 'c1:m1', title: '第5回 設計レポート', dueAt: '2026-12-28T17:00:00+09:00' },
        { ...baseItem, wcKey: 'c1:m2', title: '締切一致レポート', dueAt: '2026-12-20T23:59:00+09:00' },
        { ...baseItem, wcKey: 'c1:m3', title: '完了済みレポート', dueAt: '2026-12-28T17:00:00+09:00' },
      ],
    }),
  });
  assert.equal(r.body.summary.linkedLegacy, 3);
  const items = (await getDoc()).data.items;
  const early = items.find((x) => x.id === 'csv-early');
  const same = items.find((x) => x.id === 'csv-same');
  const doneIt = items.find((x) => x.id === 'csv-done');
  assert.equal(early.due, '2026-12-31T14:59:00.000Z', '元の締切は上書きしない');
  assert.equal(early.wcNewDue, '2026-12-28T08:00:00.000Z', '早まった締切を wcNewDue で知らせる');
  assert.equal(same.wcNewDue, undefined, '締切が同じなら wcNewDue は付けない');
  assert.equal(doneIt.wcNewDue, undefined, '完了済みなら wcNewDue は付けない');
});

test('拡張で登録した課題に CSV 互換の wc キーを付与し、未設定の既存拡張項目にも次の同期で補完する（#252）', async () => {
  const { call, getDoc, putDoc, clock } = await setup();
  // 1. 新規同期で wc が設定される（80字超の題名でも wc は切り詰め前の題名を使う）
  const longTitle = `${'長'.repeat(85)}レポート`;
  await call('POST', '/api/webclass/sync', {
    body: makeBatch({
      items: [{ ...makeBatch().items[0], title: longTitle }],
    }),
  });
  let doc = await getDoc();
  assert.equal(doc.data.items.length, 1);
  assert.equal(doc.data.items[0].wc, `架空情報システム概論(202600000000000001)\n${longTitle}`);

  // 2. 旧版で取り込まれた wc 無し項目にも、内容変化なしの次同期で wc が補完される
  delete doc.data.items[0].wc;
  await putDoc(doc.data, doc.rev);
  clock.t += 600;
  const r2 = await call('POST', '/api/webclass/sync', {
    body: makeBatch({
      items: [{ ...makeBatch().items[0], title: longTitle }],
    }),
  });
  assert.equal(r2.body.docsChanged, true, 'wc 補完分が保存される');
  doc = await getDoc();
  assert.equal(doc.data.items[0].wc, `架空情報システム概論(202600000000000001)\n${longTitle}`);
});

test('世代バックアップ復元後、消えた WebClass 課題は再登録され、古い締切は wcNewDue で知らされ、ユーザー削除済みは復活しない（#248）', async () => {
  const { call, getDoc, putDoc, clock } = await setup();
  const base = makeBatch().items[0];
  const item1Day1 = { ...base, wcKey: 'c1:m1', title: '課題1', dueAt: '2026-12-22T23:59:00+09:00' };
  const item3Del = { ...base, wcKey: 'c1:m3', title: '削除する課題', dueAt: '2026-12-23T23:59:00+09:00' };
  const item4Keep = { ...base, wcKey: 'c1:m4', title: '変わらない課題', dueAt: '2026-12-25T23:59:00+09:00' };

  // 1日目: 課題1・課題3・課題4を同期
  await call('POST', '/api/webclass/sync', { body: makeBatch({ items: [item1Day1, item3Del, item4Keep] }) });
  let doc = await getDoc();
  assert.equal(doc.data.items.length, 3);

  // 利用者が課題3を削除し、ゴミ箱も空にして通常保存 → 同期で user_deleted=1 を確定
  doc.data.items = doc.data.items.filter((x) => x.wcKey !== 'c1:m3');
  doc.data.trash = [];
  await putDoc(doc.data, doc.rev);
  clock.t += 600;
  await call('POST', '/api/webclass/sync', { body: makeBatch({ items: [item1Day1, item3Del, item4Keep] }) });
  const day1Snap = (await getDoc()).data;

  // 2日目: 課題1の締切が 12/19 に早まり、課題2（12/24）が追加される
  const item1Day2 = { ...item1Day1, dueAt: '2026-12-19T23:59:00+09:00' };
  const item2Day2 = { ...base, wcKey: 'c1:m2', title: '課題2', dueAt: '2026-12-24T23:59:00+09:00' };
  clock.t += 86400;
  await call('POST', '/api/webclass/sync', { body: makeBatch({ items: [item1Day2, item2Day2, item3Del, item4Keep] }) });
  doc = await getDoc();
  assert.equal(doc.data.items.length, 3, '課題1・課題2・課題4の3件');

  // 1日目の世代バックアップに戻す（cfRestoreSnapshot と同じく PUT /api/data?backup=1）
  const restoreRes = await call('PUT', '/api/data?backup=1', {
    key: APP_KEY,
    headers: { 'If-Match': String(doc.rev) },
    body: { ...day1Snap, updatedAt: '2026-12-18T00:00:00.000Z' },
  });
  assert.equal(restoreRes.status, 200);

  // 復元後の同期（WebClass 側は2日目と同じ状態）
  clock.t += 3600;
  const rAfter = await call('POST', '/api/webclass/sync', {
    body: makeBatch({ items: [item1Day2, item2Day2, item3Del, item4Keep] }),
  });
  assert.equal(rAfter.status, 200);
  assert.equal(rAfter.body.summary.added, 1, '復元で消えた課題2が再登録される');
  assert.equal(rAfter.body.summary.appended, 1, '古い締切に戻った課題1は差分追記＋wcNewDue で知らせる');
  assert.equal(rAfter.body.summary.unchanged, 1, '変化の無い課題4は余計な更新をしない');
  assert.equal(rAfter.body.summary.skippedDeleted, 1, '利用者が削除した課題3は復活させない');

  doc = await getDoc();
  const it1 = doc.data.items.find((x) => x.wcKey === 'c1:m1');
  const it2 = doc.data.items.find((x) => x.wcKey === 'c1:m2');
  const it3 = doc.data.items.find((x) => x.wcKey === 'c1:m3');
  assert.ok(it2, '課題2が存在する');
  assert.equal(it2.due, '2026-12-24T14:59:00.000Z');
  assert.equal(it1.wcNewDue, '2026-12-19T14:59:00.000Z', '課題1の新しい締切が wcNewDue で知らされる');
  assert.equal(it3, undefined, '課題3は復活しない');
});

test('docs 更新と同時に webclass_item_state 書き込みが失敗した場合、docs もロールバックされて状態がズレない（#270）', async () => {
  const s = await setup();
  const revBefore = (await s.getDoc()).rev;
  // webclass_item_state への書き込みだけを失敗させる
  const failingDb = withFailingWrites(s.env.DB, /INSERT OR REPLACE INTO webclass_item_state/i);
  const failingEnv = { ...s.env, DB: failingDb };
  const res = await worker.fetch(new Request('https://x.test/api/webclass/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${WC_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(makeBatch()),
  }), failingEnv);
  assert.equal(res.status, 500, 'バッチ書き込み失敗はエラー応答になる');

  // docs もロールバックされて rev も items も変化していないこと
  const afterDoc = await s.getDoc();
  assert.equal(afterDoc.rev, revBefore, 'docs の rev が進んでいないこと');
  assert.equal(afterDoc.data.items.length, 0, 'docs に未追跡の項目が残っていないこと');
  const states = (await s.env.DB.prepare('SELECT * FROM webclass_item_state').all()).results;
  assert.equal(states.length, 0, 'webclass_item_state も空のまま');
});





