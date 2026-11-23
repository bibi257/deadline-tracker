// 正解のファイル（test/expected/）と比べる。
// 文面をわざと変えたときは UPDATE_EXPECTED=1 npm test で、比べずに今の Worker の出力で正解のファイルを書き換える。
// 書き換えたあとは、git diff で差分が意図した変更だけかを確かめてからコミットする。
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';

/** p は test/ からの相対パス（例 'expected/digest-daily.txt'） */
export function matchExpected(actual, p) {
  const url = new URL(`../${p}`, import.meta.url);
  if (process.env.UPDATE_EXPECTED === '1') writeFileSync(url, actual);
  else assert.equal(actual, readFileSync(url, 'utf8'));
}
