# 期日帳（deadline-tracker）WebClass 自動取り込み機能 設計書

- **対象リポジトリ**: `deadline-tracker`（期日帳）
- **前提**: 現行の手動 CSV 取り込み機能（`js/webclass-import.js`・`js/app-webclass.js`）は残し、別機能として提供する。従量課金 API は使用しない。大学固有の URL・名称・学籍番号・実 HTML はリポジトリに含めない。

---

## 1. 確定した方針と要件

1. **方式**: Chromium 系ブラウザ向け Manifest V3 ブラウザ拡張機能（`extension/`）＋ 期日帳 Cloudflare Worker 専用同期 API（`POST /api/webclass/sync`・`POST /api/webclass/failure`・`GET /api/webclass/status`）。
2. **締切のない項目（教材資料・期限なしアンケート等）**: **案A**を採用。公開日（不明時は同期当日）の終日（`23:59` JST）を仮 `due` とし、`allDay: true`・最初から `done: true` として `items` に登録する。期限切れ一覧や締切メールを汚さず、期日帳内で検索・備考閲覧ができる。
3. **備考欄と締切メール**:
   - `index.html` の `#fMemo` の `maxlength` を `4000` に緩和する。
   - 直書き本文の抽出上限は 1 件 `800` 字（超過時は省略し WebClass リンクへ誘導）、添付 URL は最大 `10` 件。別ファイルの保存・本文抽出・文字起こしは行わない。
   - 締切メール（`worker/src/mail.js`）では、WebClass 自動生成ブロックを短い要約（`[WebClass] 科目／種類／提出状況`）に圧縮して出力し、手書きメモがあれば併記する（通常のメモ出力は従来どおり）。
4. **小テスト・アンケートの安全方針**: 読み取り専用 `GET` のみ・フォーム送信禁止。初期版の詳細ページ本文取得は **ホワイトリスト制（既定：`課題`・`教材資料` のみ）** とし、小テスト・アンケートは一覧および安全な案内情報までとする。
5. **失敗記録と締切メール通知条件**: 失敗は `webclass_sync_fail` テーブルに記録し、**未解消かつ 3 回以上失敗したエラーのみ** 既存の締切メール末尾に載せる。成功時および解消後はメールに出さない。
6. **初回同期とカテゴリ割り当て**:
   - 初回同期時に既に提出済みの今期項目も `done: true` で登録する。
   - 種類ごとの既定カテゴリ：`課題`→`課題`、`小テスト`→`課題`、`アンケート`→`提出物`、`教材資料`→`資料`、`その他`→締切あり `課題`／締切なし `資料`（`categories` に無ければ自動追加）。
7. **置き場所**: `deadline-tracker` リポジトリ内の `extension/` に同居させ、大学固有情報はすべてランタイム設定（`chrome.storage.local`）に外出しする。

---

## 2. 拡張性アーキテクチャ（別の WebClass 拡張機能との共存・拡張対応）

別の WebClass 拡張機能を併用したり、将来この基盤へ追加機能を組み込んだりできるよう、以下の 3 層で拡張性を確保する。

1. **他拡張との非干渉（共存保証）**
   - Content Script（`extension/src/content-trigger.js`）は **WebClass ページの DOM・CSS・グローバル変数を一切変更しない**（読み取り・通知専用）。
   - 内部メッセージは `dt-wc:` プレフィックス、ストレージキーは `dtWc` プレフィックスで名前空間を分離し、未知メッセージは無視する。
2. **拡張内のプラグイン構造（アダプター層＋モジュール層）**
   - **サイトアダプター・レジストリ（`extension/src/adapters/registry.js`）**: ログイン判定・コース一覧抽出・コースページ抽出・詳細ページ抽出・URL サニタイズを共通インターフェースに分離。大学ごとの HTML 差異や別拡張向けパーサーを差し替え・追加登録できる。
   - **機能モジュール・レジストリ（`extension/src/modules/registry.js`）**: Background Service Worker が `{ id, name, onAlarm, onPageOpened, onManualRun, onMessage }` を持つモジュール群を管理する。期日帳同期（`deadline-sync.js`）はその 1 モジュールとして実装し、将来別の WebClass 機能を疎結合に追加できる。
3. **バージョン付き同期契約（Worker API）**
   - `POST /api/webclass/sync` は `schemaVersion: 1` と任意の `source` / `adapter` 識別子を受け付ける。別の WebClass 拡張機能から同じスキーマで同期 API を利用することも可能。

---

## 3. 全体構成とデータの流れ

```mermaid
flowchart LR
  WC["WebClass（ログイン済みセッション）"]
  CS["Content Script（非破壊・表示検知のみ）"]
  BG["Background Service Worker（モジュール管理・alarms・直列実行）"]
  AD["Site Adapter（登録式パーサー）"]
  OS["Offscreen Document（DOMParser専用）"]
  API["期日帳 Worker（/api/webclass/sync, /failure, /status）"]
  D1["D1（docs + webclass_item_state + webclass_sync_fail + webclass_sync_meta）"]
  MAIL["既存締切メール（未解消かつ3回以上の失敗のみ掲載）"]
  PWA["期日帳 PWA（PC / スマホ自動同期）"]

  CS -->|"dt-wc:page-opened"| BG
  BG -->|"GETのみ・直列・間隔待機"| WC
  WC -->|"HTML"| BG
  BG -->|"HTML文字列"| OS
  OS -->|"DOM解析結果（Adapter）"| AD
  AD --> BG
  BG -->|"抽出バッチ（schemaVersion:1）"| API
  API -->|"差分マージ・rev楽観ロック"| D1
  D1 -->|"未解消3回以上エラーのみ"| MAIL
  D1 -->|"既存autoPull"| PWA
```

---

## 4. 同期ルールと状態遷移

- **重複キー**: `wcKey = "v2:<host>:<courseId>:<contentsId>"`（`contentsId` 不明時は正規化 URL ハッシュ `v2u:<host>:<courseId>:<hash16>`）。現行 CSV 由来項目（`item.wc`）とは初回のみ正規化コース名＋教材名で突合し、二重登録を防ぐ。
- **未編集／変更あり判定**: D1 の `webclass_item_state` に項目ハッシュ（`last_item_hash`: `title`, `due`, `cat`, `done`, `memo`）と永続保護フラグ **`user_modified`** を保持する。チェックリスト切替（`seq` を増やさない操作）を含め、1度でも期日帳側で変更を検知したら `user_modified = 1` に固定し、以後ずっと上書き禁止・備考末尾追記（`【WebClass更新 YYYY/MM/DD HH:MM】`）とする。
- **自動完了と競合保護**:
  - `未提出` → `提出済み` で自動完了（`done: true`, `completions` に `src: 'webclass-auto', exp: 0`）。
  - 手動で完了にした項目が WebClass で未提出でも **未完了へ戻さない**。
  - 自動完了後に手動で未完了へ戻した場合は `reopened_by_user = 1` とし、再度自動完了しない。
- **消えた課題・過去期・ユーザー削除**:
  - 正常取得できた今期コースから消えた項目は **削除せず**、備考末尾に 1 回だけ注記（`missing_notified = 1`）。取得失敗コースや過去期コース（`term` が異なる項目）は凍結し一切触らない。
  - ユーザーが期日帳から削除して `docs.items` に無くなった項目は `user_deleted = 1` として自動復活させない（ゴミ箱から復元されたら自動で 0 へ戻る）。
- **差分 0 件時**: `docs` テーブルを書き換えず `rev` も進めない（他端末との不要な 409 競合を防止）。

---

## 5. 備考欄フォーマット

手書きメモを上部に、固定マーカーで囲んだ自動生成ブロックを下部に配置する。WebClass 本文中の行頭 `- [ ] ` / `- [x] ` は `・[ ] ` / `・[x] ` に置換してチェックリスト誤認を防ぐ。

```text
（ユーザーの手書きメモ・チェックリスト領域）

=== WebClass自動取得（ここから下は自動更新） ===
【科目】架空情報システム概論（水2）
【種類】課題
【提出状況】未提出
【本文】
直書きされた課題説明（最大800字）
【添付URL】
・資料名.pdf: https://webclass.example.ac.jp/webclass/file_down.php?id=dummy001
【WebClassリンク】
https://webclass.example.ac.jp/webclass/do_contents.php?course=dummy2026a&contents=dummy05
【最終同期】2026/12/17 08:30
=== WebClass自動取得ここまで ===
```

期日帳側で変更済み（`user_modified = 1`）の項目に WebClass 側更新が入った場合は既存内容を変えず末尾に追記する：

```text
【WebClass更新 2026/12/19 18:10】
・締切変更：2026/12/20 23:59 → 2026/12/22 23:59
・提出状況：未提出 → 提出済み
```

---

## 6. 認証・セキュリティ・プライバシー

- **認証**: 既存 `authorize(env, request, 'WEBCLASS_SYNC_TOKEN')` を流用。24文字以上・`APP_KEY` および他トークンと別値を強制。独立した IP レート制限（`auth:webclass:`）を適用。
- **漏洩時の失効**: Cloudflare シークレットの `WEBCLASS_SYNC_TOKEN` を差し替えるだけで即時失効。不正書き込みがあれば既存の世代バックアップ（`/api/snapshots`）から復元可能。
- **認証情報・Cookie 非保持**: 大学 ID/パスワードは扱わない。拡張に `cookies` 権限を持たせず `credentials: 'include'` のみ使用。`WEBCLASS_SYNC_TOKEN` は `chrome.storage.local` 専用（クラウド同期不可）。
- **ログ・エラー記録の非個人情報化**: Worker のログや `webclass_sync_fail` にはエラーコード・件数・短い科目ラベルのみを扱い、課題本文・HTML・トークン・学籍番号は残さない。

---

## 7. 悪魔の代弁者／プレモーテム（失敗場面と対策）

1. **制限時間付き小テストの誤開始**: 読み取り専用 `GET` のみ・フォーム送信禁止・詳細取得ホワイトリスト制（初期は `課題`・`教材資料` のみ）。
2. **`docs` 1.9MB 上限・CPU 10ms 超過**: 本文 800 字・添付 10 件・備考合計 4,000 字上限、同期メタデータの D1 別テーブル分離、75% 到達時の `payload_limit` 警告、差分 0 時の書き込み省略。
3. **締切なし教材資料による一覧・メール汚染**: 案A（仮日付＋初回から `done: true`）で既存バリデーションとメールを保全。
4. **HTML 変更・JS 動的描画による 0 件誤消滅**: 件数急減検知（0 件／前回比 50% 減）で同期中止＋アダプター差し替え可能な設計。
5. **短い SSO セッションによるメールノイズ**: 同一失敗の集約＋3 回以上未解消の失敗のみメール掲載＋WebClass 表示時の自動リカバリ＆即解消。
6. **チェックリスト操作の見落とし・再上書き**: `seq` 非依存の項目ハッシュ比較＋永続 `user_modified = 1` フラグ。
7. **過剰アクセスによる WAF 遮断**: 完全直列（並列 1）・コース間 1.5〜2.5 秒／詳細間 1.0〜2.0 秒のランダム待機・既知項目の詳細再取得スキップ・上限 200 リクエスト / 5 分・429/503 即停止。
8. **他拡張機能との競合**: 非破壊 Content Script・`dt-wc:` 名前空間分離・プラグイン式レジストリ。
