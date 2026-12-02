# デザインの改善案（deadline-tracker）

画面の見た目と使い勝手についての改善案。機能・不具合・セキュリティの改善案は `docs/IMPROVEMENTS.md` にある。
書き方（1件ごとの項目、状態の意味、2回目以降の更新方法）は `docs/IMPROVEMENTS.md` と同じ。番号は `D` を付けて区別する。

## 更新履歴

| 回 | 日付 | 対象のコミット | 内容 |
|---|---|---|---|
| 1 | 2026-10-29 | `92e10aa` | 初回。12件 |
| 2 | 2026-10-31 | `8b0d711`（v3.1） | D1〜D12 がすべて完了したことを確認。円卓議論の結果から D13・D14 を追加（機能側は `docs/IMPROVEMENTS.md` の 17・18） |
| 3 | 2026-11-07 | `0dfe4b4`（PR #104 のマージ） | 手帳風の効果音を円卓議論（5人・3ラウンド）で検討し、D15〜D18 を追加 |
| 4 | 2026-11-07 | `0dfe4b4`（コードの変更なし） | D15〜D18 を大人数（64人・3ラウンド）で批評し、D16・D18 を見直して D19・D20 を追加 |
| 5 | 2026-11-09 | `aab48d9`（PR #116 のマージ。コードの変更なし） | Meta のデザインシステム Astryx の考え方を参考に、テーマの仕組み（抹茶・石・墨の3テーマ）を D21 に追加。持ち主の指定で、今回はテーマの計画表だけを記載 |
| 6 | 2026-11-28 | — | 全項目が完了したため、項目の全文を claude-notes の `plans/` へ移行。この文書には方針と参考資料だけを残す |
| 7 | 2026-11-30 | PR #173 | デザインの一新（v5.4）。方針を差し替え |
## 確かめた方法

- テスト用の架空データ（`test/fixtures/data.json`）を、日付を今日の前後にずらしてブラウザ（Chromium）で表示した
- スマホ幅（390×844）のライト・ダークと、パソコン幅（1280×900）を見た。スクリーンショットは `docs/design-screenshots/` にある
- Web フォント（IBM Plex Sans JP）は読み込まずに撮った（環境の都合）。字形は実機と違うが、配置・大きさの判断には影響しない
- 日付入力が「10/29/2026」と出ているのは撮影したブラウザが英語設定のため。日本語の iPhone では日本の形式になる
- 実機（iPhone の Safari・ホーム画面のアプリ）では確かめていない。各項目の「完了の条件」で実機の確認を求めている

## 今のデザインの方針（守るもの）

`styles.css` の冒頭に書かれている方針は、改善案でも守る。

- 1色1役割。オレンジの面は主ボタンだけ、薄いオレンジの面と濃いオレンジの文字は選択と今日、赤は超過と、同期・通知の失敗、手帳風の朱印、登録画面の丸シール（淡い朱）、取り返しのつかない操作だけ（注意の印は太字の文字で示す）
- 装飾は線・四芒星・点と、用紙の飾り（テープ・パンチ穴・ストライプ・丸シール）。用紙の飾りは決めた面だけに付け、カードには付けない（予定カードは付箋：淡い地・柔らかい影・小さいテープだけ持つ）。設定の紙（設定の各節と、一覧に差し込む .ics の書き出しの案内）も付箋と同じ紙の繊維と画像のテープを持つ。影は今日の一手・ダイアログ・プルダウンの一覧・予定カード（付箋）・設定の紙だけ。ぼかしは使わない（ストライプとパンチ穴の模様だけ、背景のグラデーションで描く）
- 角は 4px（予定カード＝付箋・設定の紙）・6px（ボタン・チップ）・10px（カード）・12px（欄・ダイアログ・通知の帯）・14px（用紙：ダイアログ・今日の一手・カレンダー・空の表示）
- 数字を大きく、単位を小さく。階層は罫線と文字の大きさ・書体（画面は Zen Maru Gothic、自分が書いた言葉は IBM Plex Sans JP。数字は Zen Maru Gothic）で作る。英大文字の飾り（ENEMY など）は使わない
- 状態は記号と文字の「判子」でも示す（色覚の違いへの配慮）。進み具合は、置く場所に合わせた形で示す（カードは点の並び）
- 主役だけ大きいボタン（今日の一手の「完了にする」）。それ以外の操作は枠のボタンか文字ボタン
- 通知は画面の上部に出る白い帯

この方針は一貫していて、よくできている。以下は方針の範囲で、読みやすさ・押しやすさ・迷いにくさを上げる案。

**D21（v5.4 で置き換えた）**：D21 で角を 2px から 6px（ボタン・カード）にし、影を付けた。v5.4 で、テーマは柿・墨の2つになり、影は今日の一手だけになった（上の方針を参照）。紙の手帳の世界観（罫線・判子・演出の「手帳風」）は残す。

## 参考にしたもの

| 参考 | 使ったところ |
|---|---|
| W3C「[Understanding SC 2.5.8 Target Size (Minimum)](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html)」、[Deque の target-size 規則](https://dequeuniversity.com/rules/axe/4.7/target-size)、[DAISY の解説](https://kb.daisy.org/publishing/docs/wcag/target-size-minimum.html) | 押せる部分の最小の大きさ（WCAG 2.2 の AA は 24×24 CSS px、AAA は 44×44） |
| [Deque の iOS 向け touch target 規則](https://dequeuniversity.com/rules/attest-ios/1.0/touch-target-size)、[specification.website の touch target size](https://specification.website/spec/accessibility/touch-target-size.md) | Apple の推奨 44pt・Material の 48dp の目安 |
| Material Design の [Snackbars](https://material.io/components/snackbars)、[MUI の Snackbar の説明](https://v6.mui.com/material-ui/react-snackbar/) | 通知（トースト）は浮いたボタンの上に出し、ナビゲーションなど大事な操作の前に重ねない |
| [Things のデザイン研究（Blake Crosley）](https://blakecrosley.com/blog/design-study-things)、[TickTick と Things 3 の比較（ClickUp）](https://clickup.com/blog/ticktick-vs-things3/) | 「いつやるか」と「締切」を分ける考え方、落ち着いた見た目 |
| [Todoist の iOS アプリのデザイン批評（Pratt IXD）](https://ixd.prattsi.org/2024/01/design-critique-todoist-ios-app/)、[TickTick と Todoist の比較（Zapier）](https://zapier.com/blog/ticktick-vs-todoist/) | 自然な文での入力、登録画面の項目の少なさ |
| [TickTick のレビュー（Upbase）](https://upbase.io/blog/?p=8895)、[タスク管理アプリの比較（Dupple）](https://dupple.com/learn/best-task-management-apps) | 「今日」「次の7日」の見せ方。カードは太字のタイトル・色の目印・小さめの日付で一目で分かるようにする |

参考先は、公式の仕様（W3C）以外はレビュー記事・解説で、意見として扱った。数値の根拠には W3C を使った。

## 一覧
全27項目が完了したため、2026-11-28 に claude-notes の `plans/deadline-tracker-design-improvements.md` へ移しました。
