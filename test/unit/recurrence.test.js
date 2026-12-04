// 繰り返しの回の数え方（recurrence.js の occurrences）。nextOcc と繰り返しの予定の負荷予報の両方がこれに従う
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { occurrences, REP_COUNT_CAP } from '../../worker/src/recurrence.js';

const ALL = (base, rep, opts) => [...occurrences(base, rep, opts)];
const jst = (y, mo, d, h = 9) => Date.UTC(y, mo - 1, d, h - 9) / 1000; // JST の時刻を epoch 秒に

test('occurrences: repCount は今の回から数えた残り回数（残り1回なら基準の回だけ）', () => {
  const base = jst(2026, 3, 2);
  assert.equal(ALL(base, 'weekly', { repCount: 1 }).length, 1);
  assert.equal(ALL(base, 'weekly', { repCount: 3 }).length, 3);
  assert.equal(ALL(base, 'weekly', { repCount: 0 }).length, REP_COUNT_CAP, '0 は無期限（上限まで）');
});

test('occurrences: 取りやめた回（skip）は返さないが、回の数えには入る', () => {
  const base = jst(2026, 3, 2);
  const got = ALL(base, 'weekly', { repCount: 3, skip: ['2026-03-09'] });
  assert.deepEqual(got, [base, jst(2026, 3, 16)], '2回目を飛ばしても、残り3回のうち3回目までを数える');
});

test('occurrences: fromSec の下限を入れても、先頭から数えた結果と同じ（毎月の基準日と anchor がずれる場合も）', () => {
  const bases = [jst(2026, 1, 31), jst(2026, 1, 1), jst(2024, 2, 29), jst(2025, 12, 31)];
  const reps = ['weekly', 'biweekly', 'monthly', 'yearly'];
  const anchors = [null, 31, 1, 15];
  const repCounts = [0, 3, 40];
  let checked = 0;
  for (const base of bases) for (const rep of reps) for (const anchor of anchors) for (const repCount of repCounts) {
    const all = ALL(base, rep, { anchor, repCount });
    const skip = all.length > 2 ? [new Date(all[2] * 1000 + 9 * 3600e3).toISOString().slice(0, 10)] : [];
    const full = ALL(base, rep, { anchor, repCount, skip });
    for (let k = -1; k < 40; k++) {
      const fromSec = base + k * 90 * 86400 + 5;
      const expect = full.filter((o) => o >= fromSec);
      const got = ALL(base, rep, { anchor, repCount, skip, fromSec }).filter((o) => o >= fromSec);
      assert.deepEqual(got, expect, `${rep} anchor=${anchor} repCount=${repCount} from=${k}`);
      checked++;
    }
  }
  assert.ok(checked > 1000);
});

test('occurrences: 繰り返さない予定（none）は基準の回だけ、取りやめていれば何も返さない', () => {
  const base = jst(2026, 3, 2);
  assert.deepEqual(ALL(base, 'none'), [base]);
  assert.deepEqual(ALL(base, 'none', { skip: ['2026-03-02'] }), []);
});
