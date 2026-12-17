// 複数日の予定の帯。表示設定や calHide は負荷・選択日の一覧に影響させず、帯の割り当てだけを制御する。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadAppFunctions } from '../support/appFns.js';

const ctx = loadAppFunctions(['calendarSpanLayout', 'parseItemDate', 'toLocalISO', 'isRepeating']);
const day = (d) => `2026-11-${String(d).padStart(2, '0')}`;
const item = (id, start, end, extra = {}) => ({ id, start: `${start}T03:00:00.000Z`, due: `${end}T03:00:00.000Z`, ...extra });
const keys = Array.from({ length: 7 }, (_, i) => day(i + 1));

test('同日予定は帯にせず、複数日帯は開始・途中・終了を描き分ける（同月・月またぎ）', () => {
  const one = item('one', day(2), day(2));
  const cross = item('cross', '2026-10-31', '2026-11-02');
  const layout = ctx.calendarSpanLayout([one, cross], ['2026-10-31', day(1), day(2)], true);
  assert.deepEqual(Array.from(layout['2026-10-31'].segments, (s) => s.pos), ['start']);
  assert.deepEqual(Array.from(layout[day(1)].segments, (s) => s.pos), ['middle']);
  assert.deepEqual(Array.from(layout[day(2)].segments, (s) => s.pos), ['end']);
});

test('重なりは3段まで。4件目以降を +N にまとめ、calHide は帯に出さない', () => {
  const spans = [1, 2, 3, 4, 5].map((n) => item(String(n), day(2), day(4), n === 5 ? { calHide: true } : {}));
  const cell = ctx.calendarSpanLayout(spans, keys, true)[day(3)];
  assert.equal(cell.segments.length, 3);
  assert.equal(cell.overflow, 1);
  assert.equal(ctx.calendarSpanLayout([spans[0]], keys, false)[day(3)].segments.length, 0);
});

test('週の途中で段が空けば後続予定を入れ、週内の段は維持する', () => {
  const spans = [
    item('C', day(1), day(3)), item('A', day(1), day(10)),
    item('B', day(1), day(10)), item('D', day(2), day(5))
  ];
  const layout = ctx.calendarSpanLayout(spans, keys, true);
  assert.equal(layout[day(1)].segments.length, 3);
  assert.equal(layout[day(1)].overflow, 0);
  assert.equal(layout[day(2)].overflow, 1);
  const fourth = layout[day(4)];
  assert.equal(fourth.segments.length, 3);
  assert.equal(fourth.overflow, 0);
  assert.deepEqual(Array.from(fourth.segments, (s) => s.lane).sort(), [0, 1, 2]);
  for (const id of ['A', 'B', 'D']) {
    const lanes = [day(2), day(3), day(4), day(5)].flatMap((key) => layout[key].segments)
      .filter((s) => s.item.id === id).map((s) => s.lane);
    assert.equal(new Set(lanes).size, 1, `${id} は週内で同じ段`);
  }
});

test('開始日なし・表より前の開始・時刻だけ違う同日予定を正しく扱う', () => {
  const noStart = { id: 'none', due: `${day(3)}T03:00:00.000Z` };
  const before = { id: 'before', start: '2026-10-30T12:00:00.000Z', due: `${day(2)}T12:00:00.000Z` };
  const sameDay = { id: 'same', start: `${day(3)}T03:00:00.000Z`, due: `${day(3)}T12:00:00.000Z` };
  const beforeLayout = ctx.calendarSpanLayout([before], [day(1), day(2)], true);
  assert.equal(beforeLayout[day(1)].segments.length, 1);
  assert.equal(beforeLayout[day(1)].segments[0].pos, 'middle');
  assert.equal(beforeLayout[day(2)].segments[0].pos, 'end');
  assert.equal(ctx.calendarSpanLayout([noStart], [day(3)], true)[day(3)].segments.length, 0);
  assert.equal(ctx.calendarSpanLayout([sameDay], [day(3)], true)[day(3)].segments.length, 0);
});

test('定期予定の calHide も帯と共用し、完了済みは出さない', () => {
  const recurring = item('r', day(2), day(4), { rep: 'weekly', calHide: true });
  const done = item('d', day(2), day(4), { done: true });
  assert.equal(ctx.calendarSpanLayout([recurring, done], keys, true)[day(3)].segments.length, 0);
});

test('既存の定期予定帯の設定と calHide を維持し、複数日帯設定は既定オンで独立する', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../../js/app-calendar.js', import.meta.url), 'utf8');
  assert.match(source, /store\.get\("cal-show-routine"\)!=="0"/);
  assert.match(source, /!isRepeating\(i\) \|\| \(showRoutine && !i\.calHide\)/);
  assert.match(source, /store\.get\("cal-show-span"\)!=="0"/);
  assert.match(source, /store\.set\("cal-show-span"/);
});
