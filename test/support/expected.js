// Discord の文面（朝の一覧・夜の再通知・週次レビュー）の正解のファイル（test/expected/ の digest-*.txt と review/）と比べる。
// feed・.ics・メールの正解はこの補助を使わないので、変えたときは手で書き換える。
// 文面をわざと変えたときは、環境変数 UPDATE_EXPECTED=1 を付けて Discord の文面のテストだけを動かし、今の Worker の出力で
// 正解のファイルを書き換える（npm test 全体で動かすと、同じ正解を読む別のテスト（jobs.test.js）と並列に読み書きが重なる）:
//   UPDATE_EXPECTED=1 node --test test/unit/digest.test.js test/unit/review.test.js
// このモードでは比べないので、テストは常に成功する。matchExpected を使うテストのファイルを足したら、上のコマンドにも足す。
// 書き換えたあとは、通常の npm test を通し、git diff で差分が意図した変更だけかを確かめてからコミットする。
// あわせて、各テストの冒頭の「正解の出どころ（旧環境の send_digest.sh で作った）」と、テスト名の「bash 版と同じ」を、
// 書き換えた正解については直す（Worker の出力に置き換わったため）。
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

/** p は test/ からの相対パス（例 'expected/digest-daily.txt'） */
export function matchExpected(actual, p) {
  const url = new URL(`../${p}`, import.meta.url);
  if (process.env.UPDATE_EXPECTED !== '1') {
    assert.equal(actual, readFileSync(url, 'utf8'));
    return;
  }
  // 内容が変わったときだけ書き、どのファイルを書き換えたかを表示する（UPDATE_EXPECTED を付けたままの実行に気づけるように）
  if (existsSync(url) && readFileSync(url, 'utf8') === actual) return;
  mkdirSync(new URL('.', url), { recursive: true });
  writeFileSync(url, actual);
  console.log(`正解のファイルを書き換えました: test/${p}`);
}
