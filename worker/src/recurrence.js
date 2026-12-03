// 繰り返しの日付計算（アプリの app-calc.js の nextOccurrence と同じ規則）。
import { DAY, dateStr, jstParts, fromJst, daysInMonth } from './time.js';

/** 繰り返しの種類。これ以外（none など）は繰り返さない予定として扱う */
export const REP_KINDS = ['weekly', 'biweekly', 'monthly', 'yearly'];
/** repCount が 0（無期限）のときに数える回数の上限（毎週なら約20年分） */
export const REP_COUNT_CAP = 1100;
/** 1回進むあいだの日数の上限（月は最長31日、年は最長366日）。回の位置を下から見積もるのに使う */
const SPAN_DAYS = { weekly: 7, biweekly: 14, monthly: 31, yearly: 366 };

/**
 * base（ミリ秒）を n 回分進める。毎月・毎年は基準日 anchor を保ち、無い日は月末に丸める。
 * weekly / biweekly 以外は、毎月（monthly）でなければ毎年として扱う（build_feed.py と同じ）。
 */
export function addRep(base, rep, n, anchor) {
  if (rep === 'weekly') return base + 7 * n * DAY;
  if (rep === 'biweekly') return base + 14 * n * DAY;
  const months = rep === 'monthly' ? n : 12 * n;
  const p = jstParts(base);
  const m0 = p.mo - 1 + months;
  const y = p.y + Math.floor(m0 / 12);
  const m = (m0 % 12) + 1;
  const day = Math.min(anchor || p.d, daysInMonth(y, m));
  return fromJst(y, m, day, p.h, p.mi, p.s, p.ms);
}

/**
 * 繰り返しの予定の各回（epoch 秒）を、先頭の回から順に返す。
 * - repCount は「今の回から数えた残り回数」（0 は無期限で REP_COUNT_CAP まで）。取りやめた回（skip の "YYYY-MM-DD"）は返さないが、回の数えには入る
 * - fromSec より前の回は計算を省く。結果は、先頭から数えた場合と同じ（test/unit/recurrence.test.js で確かめている）
 * - REP_KINDS 以外の rep は、基準の回だけを返す
 */
export function* occurrences(baseSec, rep, { anchor = null, repCount = 0, skip = [], fromSec = -Infinity } = {}) {
  if (!REP_KINDS.includes(rep)) {
    if (!skip.includes(dateStr(baseSec * 1000))) yield baseSec;
    return;
  }
  const lim = Number(repCount);
  const max = Number.isFinite(lim) && lim > 0 ? lim : REP_COUNT_CAP;
  // 月や年の回は、基準日と anchor がずれても数え落とさないよう、2回ぶん手前から数える
  const first = fromSec > baseSec ? Math.max(0, Math.floor((fromSec - baseSec) / (SPAN_DAYS[rep] * 86400)) - 2) : 0;
  for (let n = first; n < max; n++) {
    const o = n === 0 ? baseSec : addRep(baseSec * 1000, rep, n, anchor) / 1000;
    if (!skip.includes(dateStr(o * 1000))) yield o;
  }
}
