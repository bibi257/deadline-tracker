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
