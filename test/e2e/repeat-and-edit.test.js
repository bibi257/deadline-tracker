// PR 2（#246・#258・#257 および関連する編集・カレンダー表示の修正）の E2E 再現テスト。
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { at, startApp } from '../support/appPage.js';
import { buildDigest } from '../../worker/src/digest.js';
import { buildIcs } from '../../worker/src/ics.js';

let app;
before(async () => { app = await startApp(); });
after(async () => { await app?.close(); });

const item = (id, title, due, extra = {}) => ({ id, title, due: at(due), cat: '課題', rep: 'none', done: false, ...extra });

test('#246: 毎月31日の予定を2月28日の回でメモだけ編集しても repDay が残り、日付を変えたときだけ更新される', async () => {
  const dueFeb = new Date('2027-02-28T10:00:00+09:00').toISOString();
  const { page, card, done } = await app.open({
    items: [{ id: 'm31', title: '家賃引き落とし', due: dueFeb, cat: '支払い', rep: 'monthly', repCount: 0, repDay: 31, done: false }],
  });
  try {
    // 1. 日付を変えずメモだけ変更して保存 → repDay: 31 が残る
    await card('家賃引き落とし').locator('.more-btn').click();
    await card('家賃引き落とし').getByRole('button', { name: '編集', exact: true }).click();
    await page.locator('#fMemo').fill('残高確認');
    await page.locator('#dlg button[value="save"]').click();

    const afterMemo = await page.evaluate(() => {
      const it = db.items.find((x) => x.id === 'm31');
      const occ = expandOccurrences(it, new Date('2027-02-01T00:00:00+09:00'), new Date('2027-06-30T23:59:59+09:00'));
      return { repDay: it.repDay, days: occ.map((c) => toLocalISO(parseItemDate(c))) };
    });
    assert.equal(afterMemo.repDay, 31, 'メモだけの編集で repDay が消えない');
    assert.deepEqual(afterMemo.days, ['2027-02-28', '2027-03-31', '2027-04-30', '2027-05-31', '2027-06-30']);

    // 2. 日付を 2/15 に変えて保存 → 以後は毎月15日になる
    await card('家賃引き落とし').locator('.more-btn').click();
    await card('家賃引き落とし').getByRole('button', { name: '編集', exact: true }).click();
    await page.locator('#fDate').evaluate((el) => { el.value = '2027-02-15'; el.dispatchEvent(new Event('change', { bubbles: true })); });
    await page.locator('#dlg button[value="save"]').click();

    const afterDate = await page.evaluate(() => {
      const it = db.items.find((x) => x.id === 'm31');
      const occ = expandOccurrences(it, new Date('2027-02-01T00:00:00+09:00'), new Date('2027-05-31T23:59:59+09:00'));
      return { repDay: it.repDay, days: occ.map((c) => toLocalISO(parseItemDate(c))) };
    });
    assert.equal(afterDate.repDay, undefined, '日付を変えたら repDay を取り直す');
    assert.deepEqual(afterDate.days, ['2027-02-15', '2027-03-15', '2027-04-15', '2027-05-15']);
  } finally {
    await done();
  }
});

test('#258: 休みにした日へ編集で戻すと skip から外れて repCount が戻り、今週・通知・.ics に出る（ほかの休みは残る）', async () => {
  const { page, card, tab, done } = await app.open({
    items: [item('semi', 'ゼミ', '12-24 10:00', { rep: 'weekly', repCount: 3, skip: ['2027-01-07'] })],
  });
  try {
    page.on('dialog', (d) => d.accept());
    // 1. 12/24 を「この回は休み」にする → 締切が 12/31、repCount が 2 になる
    await card('ゼミ').locator('.more-btn').click();
    await card('ゼミ').getByRole('button', { name: 'この回は休み' }).click();
    await page.waitForFunction(() => toLocalISO(parseItemDate(db.items[0])) === '2026-12-31');
    assert.equal(await page.evaluate(() => db.items[0].repCount), 2);

    // 2. 編集で日付を 12/24 に戻して保存
    await card('ゼミ').locator('.more-btn').click();
    await card('ゼミ').getByRole('button', { name: '編集', exact: true }).click();
    await page.locator('#fDate').evaluate((el) => { el.value = '2026-12-24'; el.dispatchEvent(new Event('change', { bubbles: true })); });
    await page.locator('#dlg button[value="save"]').click();

    const it = await page.evaluate(() => JSON.parse(JSON.stringify(db.items[0])));
    assert.deepEqual(it.skip, ['2027-01-07'], '12/24 だけ skip から外れ、ほかの日の休みは残る');
    assert.equal(it.repCount, 3, '休みを戻した分だけ残り回数が +1 される');

    // 今週タブの 12/24 行に表示される
    await tab('week');
    await page.locator('.wday[data-key="2026-12-24"] .witem', { hasText: 'ゼミ' }).waitFor();

    // 朝の一覧と .ics にも 12/24 が出て、EXDATE に入っていない
    const nowMs = new Date('2026-12-24T00:00:00+09:00').getTime();
    const digest = buildDigest({ items: [it] }, { now: nowMs });
    assert.match(digest.content, /ゼミ/);
    assert.match(digest.content, /12\/24/);
    const ics = buildIcs({ items: [it] }, { now: nowMs });
    assert.doesNotMatch(ics.ics, /EXDATE.*20261224/);
  } finally {
    await done();
  }
});

test('#257: 繰り返しの最終回をカレンダーから「戻す」と、予定も未完了に戻り記録と EXP が取り消される', async () => {
  const { page, card, tab, done } = await app.open({
    items: [item('rep1', '最終ゼミ', '12-24 10:00', { rep: 'weekly', repCount: 1 })],
  });
  try {
    // 1. 残り1回の繰り返しを完了にする（最終回なので done: true）
    await card('最終ゼミ').locator('.done-btn').click();
    await page.waitForFunction(() => db.items[0].done === true && db.completions.length === 1);

    // 2. カレンダーから 12/24 を開き、「✓ 済」を展開して「戻す」を押す
    await tab('cal');
    await page.locator('[data-key="2026-12-24"]').click();
    await card('最終ゼミ').locator('.done-summary').click();
    await card('最終ゼミ').getByRole('button', { name: '戻す' }).click();

    const state = await page.evaluate(() => ({ done: db.items[0].done, comps: db.completions.length, exp: totalExp() }));
    assert.deepEqual(state, { done: false, comps: 0, exp: 0 }, '元の予定も未完了に戻り、記録と EXP も取り消される');
  } finally {
    await done();
  }
});

test('編集・表示: 期間の開始日空を拒否／今週タブに期間つき繰り返し表示／0:15 締切の日表示位置／隔離項目の全項目修復', async () => {
  const { page, tab, done } = await app.open({
    items: [
      // 今週（12/22〜12/28）の 12/27 に始まり 1/3 に終わる毎月予定
      item('spanRep', '年末年始の定期作業', '12-22 18:00', {
        due: new Date('2027-01-03T18:00:00+09:00').toISOString(),
        start: at('12-27 09:00'),
        rep: 'monthly',
      }),
      // 12/24 0:15 締切（30分前が前日 23:45 になる）
      item('mid', '深夜提出', '12-24 00:15'),
    ],
    quarantine: [{
      qid: 'q1',
      reason: 'idが無い、または不正',
      raw: {
        title: '壊れた予定',
        due: at('12-26 14:30'),
        start: at('12-25 10:00'),
        cat: '課題',
        place: 'A棟201',
        memo: '持ち物あり',
        rep: 'weekly',
        repCount: 4,
        autoComplete: true,
      },
    }],
  });
  try {
    // 1. 「期間の予定にする」をオンにして開始日を空のまま保存すると止まる
    await page.locator('#fabAdd').click();
    await page.locator('#fTitle').fill('開始なし期間');
    await page.locator('#dlgMore summary').click();
    await page.locator('#fSpan').check();
    await page.locator('#fStart').evaluate((el) => { el.value = ''; });
    await page.locator('#dlg button[value="save"]').click();
    assert.equal(await page.locator('#dlg').evaluate((d) => d.open), true, '開始日が空なら保存せずダイアログを開いたままにする');
    await page.locator('#dlg button[value="cancel"]').click();

    // 2. 今週タブに終了が7日より先の期間つき繰り返しが出る
    await tab('week');
    await page.locator('.wday[data-key="2026-12-27"] .witem', { hasText: '年末年始の定期作業' }).waitFor();

    // 3. 日表示で 0:15 締切が 23:45 ではなく 0:00（top:0px）に出る
    await page.locator('.wday[data-key="2026-12-24"] .wday-head').click();
    const evStyle = await page.locator('.dv-ev', { hasText: '深夜提出' }).getAttribute('style');
    assert.match(evStyle || '', /top:\s*0px/, '0:15 締切は 0:00 の位置（top:0px）に出る');

    // 4. 隔離項目の修復で時刻・場所・繰り返し・開始などが引き継がれる
    await page.evaluate(() => openQuarantineFixDialog('q1'));
    const formVals = await page.evaluate(() => ({
      title: document.getElementById('fTitle').value,
      time: document.getElementById('fTime').value,
      place: document.getElementById('fPlace').value,
      rep: document.getElementById('fRep').value,
      repCount: document.getElementById('fRepCount').value,
      span: document.getElementById('fSpan').checked,
      start: document.getElementById('fStart').value,
      startTime: document.getElementById('fStartTime').value,
      autoComplete: document.getElementById('fAutoComplete').checked,
    }));
    assert.deepEqual(formVals, {
      title: '壊れた予定',
      time: '14:30',
      place: 'A棟201',
      rep: 'weekly',
      repCount: '4',
      span: true,
      start: '2026-12-25',
      startTime: '10:00',
      autoComplete: true,
    });
    await page.locator('#dlg button[value="cancel"]').click();
  } finally {
    await done();
  }
});
