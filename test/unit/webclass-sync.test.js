// WebClass 自動取り込み Worker API・同期マージ・失敗記録・締切メール連携の単体テスト（ダミーデータのみ）。
import { readFileSync } from 'node:fs';
import { after, before, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import worker from '../../worker/src/index.js';
import { previewMail } from '../../worker/src/jobs.js';
import { runMaintenance } from '../../worker/src/maintenance.js';
import { FAIL_MAIL_THRESHOLD, WC_AUTO_END, WC_AUTO_START, summarizeWebclassMemoForMail } from '../../worker/src/webclass-sync.js';
import { parseNow } from '../../worker/src/time.js';
import { createD1 } from '../support/d1Shim.js';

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
