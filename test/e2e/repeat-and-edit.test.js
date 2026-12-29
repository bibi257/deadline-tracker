// 繰り返し予定の編集・完了取り消し・カレンダー表示・隔離修復に関する E2E テスト（#246, #258, #257 ほか）。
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

test('#258: 休みにした日へ編集で戻すと skip から外れて repCount が戻り、今週・通知・.ics に出る（未来の休みや手動指定回数は増やさない）', async () => {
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

    // 2. 編集で日付を 12/24 に戻して保存 → skip から 12/24 が外れ repCount が 3 に戻る
    await card('ゼミ').locator('.more-btn').click();
    await card('ゼミ').getByRole('button', { name: '編集', exact: true }).click();
    await page.locator('#fDate').evaluate((el) => { el.value = '2026-12-24'; el.dispatchEvent(new Event('change', { bubbles: true })); });
    await page.locator('#dlg button[value="save"]').click();

    const it = await page.evaluate(() => JSON.parse(JSON.stringify(db.items[0])));
    assert.deepEqual(it.skip, ['2027-01-07'], '12/24 だけ skip から外れ、ほかの日の休みは残る');
    assert.equal(it.repCount, 3, '休みを戻した分だけ残り回数が +1 される');

    // 今週タブ・朝の一覧・.ics にも 12/24 が出て、EXDATE に入っていない
    await tab('week');
    await page.locator('.wday[data-key="2026-12-24"] .witem', { hasText: 'ゼミ' }).waitFor();
    const nowMs = new Date('2026-12-24T00:00:00+09:00').getTime();
    const digest = buildDigest({ items: [it] }, { now: nowMs });
    assert.match(digest.content, /ゼミ/);
    assert.match(digest.content, /12\/24/);
    const ics = buildIcs({ items: [it] }, { now: nowMs });
    assert.doesNotMatch(ics.ics, /EXDATE.*20261224/);

    // 3. 未来の休み（2027-01-07）へ進めても、skip は外れるが repCount は増えない
    await tab('list');
    await card('ゼミ').locator('.more-btn').click();
    await card('ゼミ').getByRole('button', { name: '編集', exact: true }).click();
    await page.locator('#fDate').evaluate((el) => { el.value = '2027-01-07'; el.dispatchEvent(new Event('change', { bubbles: true })); });
    await page.locator('#dlg button[value="save"]').click();
    const afterFuture = await page.evaluate(() => JSON.parse(JSON.stringify(db.items[0])));
    assert.equal(afterFuture.skip, undefined, '進めた先の未来の休みも skip から外れる');
    assert.equal(afterFuture.repCount, 3, '未来の休みでは消費していなかったため repCount は増えない');
  } finally {
    await done();
  }
});

test('#257: 繰り返しの最終回をカレンダーから「戻す」と、完了記録と EXP が取り消され、休み完了なら skip も外れる', async () => {
  const { page, card, tab, done } = await app.open({
    items: [
      item('rep1', '最終ゼミ', '12-24 10:00', { rep: 'weekly', repCount: 1 }),
      item('rep2', '休み最終ゼミ', '12-25 10:00', { rep: 'weekly', repCount: 1 }),
    ],
  });
  try {
    page.on('dialog', (d) => d.accept());
    // 1. 残り1回の繰り返しを完了にして、カレンダーから「戻す」
    await card('最終ゼミ').locator('.done-btn').click();
    await page.waitForFunction(() => db.items[0].done === true && db.completions.length === 1);
    await tab('cal');
    await page.locator('[data-key="2026-12-24"]').click();
    await card('最終ゼミ').locator('.done-summary').click();
    await card('最終ゼミ').getByRole('button', { name: '戻す' }).click();
    const state = await page.evaluate(() => ({ done: db.items[0].done, comps: db.completions.length, exp: totalExp() }));
    assert.deepEqual(state, { done: false, comps: 0, exp: 0 }, '元の予定も未完了に戻り、記録と EXP も取り消される');

    // 2. 残り1回の繰り返しを「この回は休み」で完了にしたあと完了タブから「戻す」と skip も外れる
    await tab('list');
    await card('休み最終ゼミ').locator('.more-btn').click();
    await card('休み最終ゼミ').getByRole('button', { name: 'この回は休み' }).click();
    await page.waitForFunction(() => db.items[1].done === true);
    await tab('done');
    await card('休み最終ゼミ').locator('.done-summary').click();
    await card('休み最終ゼミ').getByRole('button', { name: '戻す' }).click();
    const skippedUndo = await page.evaluate(() => ({ done: db.items[1].done, skip: db.items[1].skip }));
    assert.deepEqual(skippedUndo, { done: false, skip: undefined }, '休み完了からの「戻す」で締切日の skip も外れる');
  } finally {
    await done();
  }
});

test('期間の予定: 開始日が空のままでは保存できず開始日欄へフォーカスが移る', async () => {
  const { page, done } = await app.open({ items: [] });
  try {
    await page.locator('#fabAdd').click();
    await page.locator('#fTitle').fill('開始なし期間');
    await page.locator('#dlgMore summary').click();
    await page.locator('#fSpan').check();
    await page.locator('#fStart').evaluate((el) => { el.value = ''; });
    await page.locator('#dlg button[value="save"]').click();
    const res = await page.evaluate(() => ({
      open: document.getElementById('dlg').open,
      focusedId: document.activeElement?.id || '',
    }));
    assert.equal(res.open, true, '開始日が空なら保存せずダイアログを開いたままにする');
    assert.equal(res.focusedId, 'fStart-mdate', '開始日の入力ボタンへフォーカスが移る');
  } finally {
    await done();
  }
});

test('今週タブ: 終了が7日より先の期間つき繰り返し予定も表示される', async () => {
  const { page, tab, done } = await app.open({
    items: [{
      id: 'spanRep',
      title: '年末年始の定期作業',
      due: new Date('2027-01-03T18:00:00+09:00').toISOString(),
      start: at('12-27 09:00'),
      cat: '課題',
      rep: 'monthly',
      done: false,
    }],
  });
  try {
    await tab('week');
    await page.locator('.wday[data-key="2026-12-27"] .witem', { hasText: '年末年始の定期作業' }).waitFor();
  } finally {
    await done();
  }
});

test('日表示・重複警告: 0:00〜0:29 締切は当日 0:00 に配置され、複数の 0:00 締切も横に並び重複警告も対称に出る', async () => {
  const { page, tab, done } = await app.open({
    items: [
      item('mid1', '深夜提出A', '12-24 00:00'),
      item('mid2', '深夜提出B', '12-24 00:00'),
      item('mid3', '深夜提出C', '12-24 00:15'),
    ],
  });
  try {
    await tab('week');
    await page.locator('.wday[data-key="2026-12-24"] .wday-head').click();
    const styles = await page.evaluate(() =>
      Array.from(document.querySelectorAll('.dv-ev')).map((el) => ({
        text: el.textContent,
        style: el.getAttribute('style') || '',
      }))
    );
    assert.equal(styles.length, 3);
    for (const s of styles) {
      assert.match(s.style, /top:\s*0px/, '0:00〜0:15 締切は当日 0:00（top:0px）に出る');
      assert.match(s.style, /width:\s*calc\(33\.3/, '3件すべて横並び（3列）に配置される');
    }

    // 登録画面で 12/24 0:00 を入力しても、既存の 0:00 / 0:15 締切との重複警告が出る
    await page.locator('#fabAdd').click();
    await page.locator('#fDate').evaluate((el) => { el.value = '2026-12-24'; el.dispatchEvent(new Event('change', { bubbles: true })); });
    await page.locator('#fTime').evaluate((el) => { el.value = '00:00'; el.dispatchEvent(new Event('change', { bubbles: true })); });
    const overlap = await page.evaluate(() => ({
      hidden: document.getElementById('overlapNote').hidden,
      text: document.getElementById('overlapNote').textContent,
    }));
    assert.equal(overlap.hidden, false, '0:00 入力時にも重複警告が出る');
    assert.match(overlap.text, /深夜提出A/);
  } finally {
    await done();
  }
});

test('隔離項目の修復: 全項目・個別色・月末基準日 repDay・due 不正時の start が正しく引き継がれる', async () => {
  const { page, done } = await app.open({
    items: [],
    quarantine: [
      {
        qid: 'q1',
        reason: 'idが無い、または不正',
        raw: {
          title: '壊れた月末予定',
          due: new Date('2027-02-28T14:30:00+09:00').toISOString(),
          start: new Date('2027-02-27T10:00:00+09:00').toISOString(),
          cat: '課題',
          place: 'A棟201',
          memo: '持ち物あり',
          rep: 'monthly',
          repCount: 4,
          repDay: 31,
          autoComplete: true,
          color: '#B2343E',
        },
      },
      {
        qid: 'q2',
        reason: 'dueが不正',
        raw: {
          title: '締切欠損',
          due: 'invalid-date',
          start: at('12-22 08:00'),
          cat: '課題',
        },
      },
    ],
  });
  try {
    // 1. 色・全項目がフォームとカラーピッカー UI に反映され、保存すると repDay: 31 も引き継がれる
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
      dlgColor,
      pickerLabel: document.querySelector('#fColorHost .cp-cur')?.textContent || '',
    }));
    assert.deepEqual(formVals, {
      title: '壊れた月末予定',
      time: '14:30',
      place: 'A棟201',
      rep: 'monthly',
      repCount: '4',
      span: true,
      start: '2027-02-27',
      startTime: '10:00',
      autoComplete: true,
      dlgColor: '#B2343E',
      pickerLabel: '選択色',
    });
    await page.locator('#dlg button[value="save"]').click();
    const saved = await page.evaluate(() => db.items.find((x) => x.title === '壊れた月末予定'));
    assert.equal(saved.repDay, 31, '隔離修復で月末基準日 repDay が引き継がれる');
    assert.equal(saved.color, '#B2343E', '個別色が保存される');

    // 2. due が不正でも、当日より前の有効な start が期間開始として残る
    await page.evaluate(() => openQuarantineFixDialog('q2'));
    const q2Vals = await page.evaluate(() => ({
      span: document.getElementById('fSpan').checked,
      start: document.getElementById('fStart').value,
      startTime: document.getElementById('fStartTime').value,
    }));
    assert.deepEqual(q2Vals, { span: true, start: '2026-12-22', startTime: '08:00' });
    await page.locator('#dlg button[value="cancel"]').click();
  } finally {
    await done();
  }
});
