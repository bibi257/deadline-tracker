# 期日帳（deadline-tracker）WebClass 自動取り込み機能 設計書

- **対象リポジトリ**: `deadline-tracker`（期日帳）
- **前提**: 現行の手動 CSV 取り込み機能（`js/webclass-import.js`・`js/app-webclass.js`）は残し、別機能として提供する。従量課金 API は使用しない。大学固有の URL・名称・学籍番号・実 HTML はリポジトリに含めない。

---

## 1. 確定した方針と要件

1. **方式**: Chromium 系ブラウザ向け Manifest V3 ブラウザ拡張機能（`extension/`）＋ 期日帳 Cloudflare Worker 専用同期 API（`POST /api/webclass/sync`・`POST /api/webclass/failure`・`GET /api/webclass/status`）。
2. **締切のない項目（教材資料・期限なしアンケート等）**: **仮日付・完了登録方式**を採用。公開日（不明時は同期当日）の終日（`23:59` JST）を仮 `due` とし、`allDay: true`・最初から `done: true` として `items` に登録する。期限切れ一覧や締切メールを汚さず、期日帳内で検索・備考閲覧ができる（※締切日時の解析に失敗した未提出項目 `dueParseError: true` は対象外とし、`done: false` のまま登録する。拡張が締切なしとみなすのは、空欄・「-」・「なし」「無期限」などだけで、それ以外の読めない文字は解析失敗にする）。
3. **備考欄と締切メール**:
   - `index.html` の `#fMemo` の `maxlength` を `4000` に緩和する。
   - 直書き本文の抽出上限は 1 件 `800` 字（超過時は省略し WebClass リンクへ誘導）、添付 URL は最大 `10` 件、自動生成ブロック全体の上限を `2400` 字としてリンクと終端マーカーを必ず保持する。別ファイルの保存・本文抽出・文字起こしは行わない。
   - 締切メール（`worker/src/mail.js`）では、WebClass 自動生成ブロックを短い要約（`[WebClass] 科目／種類／提出状況`）に圧縮して出力し、手書きメモがあれば併記する（通常のメモ出力は従来どおり）。
4. **小テスト・アンケートの安全方針**: 読み取り専用 `GET` のみ・フォーム送信禁止。初期版の詳細ページ本文取得は **ホワイトリスト制（既定：`課題`・`教材資料` のみ）** とし、小テスト・アンケートは一覧および安全な案内情報までとする。また詳細リンクが存在しない場合は教材本体 URL へフォールバックしない。
5. **失敗記録と締切メール通知条件**: 失敗は `webclass_sync_fail` テーブルに記録し、**未解消かつ 3 回以上連続で失敗したエラーのみ**、既存の締切メール末尾に載せる。成功時および解消後はメールに出さない。
6. **初回同期とカテゴリ割り当て**:
   - 初回同期時に既に提出済みの今期項目も `done: true` で登録する。
   - 種類ごとの既定カテゴリ：`課題`→`課題`、`小テスト`→`課題`、`アンケート`→`提出物`、`教材資料`→`資料`、`その他`→締切あり/解析失敗 `課題`／締切なし `資料`（`categories` に無ければ自動追加）。
   - 取り込む種類・ジャンル（カテゴリ）の割り当て・取り込み条件（締切なし、提出済み、自動完了、自主学習・任意項目など）は、期日帳の「設定 → データ → WebClass 自動取り込みの設定」（`wcConfig`）から変更できる。
7. **置き場所**: `deadline-tracker` リポジトリ内の `extension/` に同居させ、大学固有情報はすべてランタイム設定（`chrome.storage.local`）に外出しする。

---

## 2. 拡張性アーキテクチャ（別の WebClass 拡張機能との共存・拡張対応）

別の WebClass 拡張機能を併用したり、将来この基盤へ追加機能を組み込んだりできるよう、以下の 3 層で拡張性を確保する。

1. **他拡張との非干渉（共存保証）**
   - **WebClass のページにスクリプトを入れない**（Content Script なし・`scripting` 権限なし。DOM・CSS・グローバル変数に触れない）。
   - 内部メッセージは `dt-wc:` プレフィックス、ストレージキーは `dtWc` プレフィックスで名前空間を分離し、未知メッセージは無視する。
2. **拡張内のプラグイン構造（アダプター層＋モジュール層）**
   - **サイトアダプター・レジストリ（`extension/src/adapters/registry.js`）**: ログイン判定・コース一覧抽出・コースページ抽出・詳細ページ抽出・URL サニタイズを共通インターフェースに分離。大学ごとの HTML 差異や別拡張向けパーサーを `adapterRegistry.register(...)` で差し替え・追加登録できる（Offscreen 内で同期・非同期の両方に対応）。
   - **機能モジュール・レジストリ（`extension/src/modules/registry.js`）**: Background Service Worker が `{ id, name, onAlarm, onManualRun, onMessage }` を持つモジュール群を管理する。`enabledModules` が `null`（既定）の場合は登録済み全モジュールが有効になり、期日帳同期（`deadline-sync.js`）と別機能を疎結合に追加・共存できる。
3. **バージョン付き同期契約（Worker API）**
   - `POST /api/webclass/sync` は `schemaVersion: 1` と任意の `source` / `adapter` 識別子を受け付ける。別の WebClass 拡張機能から同じスキーマで同期 API を利用することもできる（仕様は §8）。

---

## 3. 全体構成とデータの流れ

**取り込みを始めるきっかけ**は、次の2つだけ。ログインやページを開いたことをきっかけに始める動作は、意図しないときに動く事故を避けるため、2026-12-22 に廃止した。

- 毎日の自動実行（`chrome.alarms`、約1時間おき）：指定した時刻以降、その日に1回成功するまで試す。手動での成功も数える。一部の科目の失敗・1回の上限への到達も「成功」に含まれ、続きは翌日か手動で取り込む
- ポップアップのボタン（今すぐ同期・試し実行・詳細も再取得）

```mermaid
flowchart LR
  WC["WebClass（ログイン済みセッション）"]
  BG["Background Service Worker（モジュール管理・alarms・直列実行）"]
  AD["Site Adapter（登録式パーサー）"]
  OS["Offscreen Document（DOMParser専用・1回解析）"]
  TRG["毎日の自動実行・ポップアップのボタン"]
  API["期日帳 Worker（/api/webclass/sync, /failure, /status）"]
  D1["D1（docs + webclass_item_state + webclass_sync_fail + webclass_sync_meta）"]
  MAIL["既存締切メール（未解消かつ3回以上の失敗のみ掲載）"]
  PWA["期日帳 PWA（PC / スマホ自動同期）"]

  TRG --> BG
  BG -->|"GETのみ・直列・間隔待機"| WC
  WC -->|"HTML"| BG
  BG -->|"HTML文字列（1パス解析）"| OS
  OS -->|"DOM解析結果（Adapter）"| AD
  AD --> BG
  BG -->|"抽出バッチ（schemaVersion:1）"| API
  API -->|"差分マージ・rev楽観ロック"| D1
  D1 -->|"未解消3回以上エラーのみ"| MAIL
  D1 -->|"既存autoPull"| PWA
```

---

## 4. 同期ルールと状態遷移

- **重複キー**: `wcKey = "v2:<host>:<courseId>:<contentsId>"`（文字種/長さ超過時は `v2h:`、ID 不明時は正規化 URL またはタイトル等からのハッシュ `v2u:`）。現行 CSV 由来項目（`item.wc`）とは初回のみ正規化コース名＋教材名で突合し、二重登録を防ぐ。
- **未編集／変更あり判定**: D1 の `webclass_item_state` に編集可能属性を含む項目ハッシュ（`last_item_hash`: `title`, `due`, `start`, `place`, `cat`, `rep`, `repCount`, `classId`, `allDay`, `done`, `memo` の軽量 64bit FNV ハッシュ）と永続保護フラグ **`user_modified`** を保持する。チェックリスト切替（`seq` を増やさない操作）を含め、1度でも期日帳側で変更を検知したら `user_modified = 1` に固定し、以後ずっと上書き禁止・備考末尾追記（`【WebClass更新 YYYY/MM/DD HH:MM】`）とする。
- **上書きしない項目の締切変更**: WebClass の締切が前回の同期から変わったときは、期日帳の締切を変えずに、新しい締切を項目の `wcNewDue` に残す。カードに「WebClass の締切が早まりました（変わりました）」と出し、「この締切にする」か「このまま」を選んでもらう（どちらも `wcNewDue` を消す。`js/app-items.js` の `settleWcDue`）。同じ締切を2度は知らせない。早まったものは、朝の一覧の先頭でも知らせる。完了した項目・繰り返しにした項目には付けない。
- **自動完了と競合保護**:
  - `未提出` → `提出済み` で自動完了（`done: true`, `completions` に `src: 'webclass-auto', exp: 0`）。
  - 手動で完了にした項目が WebClass で未提出でも **未完了へ戻さない**。
  - 自動で完了にした項目（`auto_done = 1`）は、あとから締切が付いた（読めない締切を含む）とき、または未提出（再提出）に変わったときに **未完了へ戻す**。利用者が編集した項目・自分で完了にした項目・開始が新しい締切より後の項目は戻さない。以前の版で隠れたままの項目も、締切が先のものは次の同期で戻す。
  - 自動完了後に手動で未完了へ戻した場合は `reopened_by_user = 1` とし、再度自動完了しない。
- **消えた課題・過去期・ユーザー削除**:
  - 正常取得できた今期コースから消えた項目は **削除せず**、備考末尾に 1 回だけ注記（`missing_notified = 1`）。取得失敗コースや過去期コース（`term` が異なる項目）は凍結し、一切触らない。
  - ユーザーが期日帳から削除して `docs.items` に無くなった項目は `user_deleted = 1` として自動復活させない（ゴミ箱から復元されたら自動で 0 へ戻る）。
  - 旧 CSV 取り込みの除外リスト（`wcExcluded`）とキー・締切が一致する未登録項目も自動でスキップする（締切が変わった場合や除外リストを空にした場合は取り込める）。
- **差分 0 件時・リトライ整合**: 差分 0 件時は `docs` も `webclass_item_state` も書き換えず `rev` も進めない。409 再試行時は毎回最新の `webclass_item_state` を読み直してからマージし、状態更新もリトライ付きで書き込む。

---

## 5. 備考欄フォーマット

手書きメモを上部に、固定マーカーで囲んだ自動生成ブロックを下部に配置する。WebClass 本文中の行頭 `- [ ] ` / `- [x] ` および境界マーカー文字列は無害化して誤認・誤分割を防ぐ。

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
- **認証情報・Cookie 非保持**: 大学 ID/パスワードは扱わない。拡張に `cookies` 権限を持たせず `credentials: 'include'` のみ使用。巡回 URL は設定された WebClass オリジンと同一オリジンのみに制限し、外部 SSO リダイレクトは即中断する。`WEBCLASS_SYNC_TOKEN` は `chrome.storage.local` 専用（クラウド同期不可）。
- **ログ・エラー記録の非個人情報化**: Worker のログや `webclass_sync_fail` にはエラーコード・件数・短い科目ラベルのみを扱い、課題本文・HTML・トークン・学籍番号は残さない。

---

## 7. 悪魔の代弁者／プレモーテム（失敗場面と対策）

1. **制限時間付き小テストの誤開始**: 読み取り専用 `GET` のみ・フォーム送信禁止・詳細取得ホワイトリスト制（初期は `課題`・`教材資料` のみ）・詳細リンク不在時の本体 URL フォールバック禁止。
2. **`docs` 1.9MB 上限・CPU 10ms 超過**: 本文 800 字・添付 10 件・自動生成ブロック 2,400 字・備考合計 4,000 字上限、軽量同期ハッシュ（非同期 WebCrypto 連打廃止）、`?dry=1` 複製廃止、同期メタデータの D1 別テーブル分離、実 UTF-8 バイト数での 75% `payload_limit` 警戒、差分 0 時の書き込み省略。
3. **締切なし教材資料による一覧・メール汚染**: 仮日付・完了登録方式（仮日付＋初回から `done: true`）で既存バリデーションとメールを保全し、日時解析失敗項目は未完了のまま保護。
4. **HTML 変更・JS 動的描画による 0 件誤消滅**: 件数急減検知（0 件／前回比 50% 減）で同期中止＋`termLabel` 不一致時の全学期フォールバック禁止＋アダプター差し替え可能な設計。
5. **短い SSO セッション・対象外科目エラーのメールノイズ**: 同一失敗の集約＋3 回以上未解消のみメール掲載＋履修外れ/理由変化時の旧エラー解消＋毎日の自動実行の再試行と、ログイン後の「今すぐ同期」での復旧（きっかけは §3）。
6. **チェックリスト操作・`start` 編集の見落としと競合**: 編集可能項目を含む軽量ハッシュ比較＋永続 `user_modified = 1` フラグ＋`start > due` 競合時は非上書きへ退避。
7. **過剰アクセスによる WAF 遮断**: 完全直列（並列 1）・コース間 1.5〜2.5 秒／詳細間 1.0〜2.0 秒のランダム待機・既知項目の詳細再取得スキップ・未提出優先＆1回あたり詳細上限（80 件）・`429`/`503` 即停止・タイムアウト制御。
8. **他拡張機能との競合**: WebClass のページにスクリプトを入れない・`dt-wc:` / `dtWc` 名前空間分離・プラグイン式レジストリ。

---

## 8. Worker API 契約仕様（別拡張機能・互換クライアント向け）

全エンドポイントで `Authorization: Bearer <WEBCLASS_SYNC_TOKEN>` が必須です（CORS 拒否を維持）。

- **`POST /api/webclass/sync`**（最大 1.2MB、`?dry=1` で保存せず差分サマリーのみ返却）
  - リクエスト JSON:
    - `schemaVersion`: `1`（必須）
    - `term`: 学期 ID（1〜40 字、必須）
    - `source` / `adapter`: 任意識別子（`[A-Za-z0-9._:@/-]`、60 字まで）
    - `skipMissingCheck`: 真偽値（任意。分割送信時は `true` を指定して欠損誤判定を抑止）
    - `partialRun`: 真偽値（任意。時間切れなどで回れなかった科目があるときに `true`。`courses` に無い科目の失敗を解消扱いにせず、最後に成功した時刻も更新しない）
    - `courses`: `[{ courseId, courseName (<=80字), status ('ok'|'partial'|'failed'), reason? }]`（最大 100 件。分割送信では最後の1通にだけ入れ、途中の通は空にする。空の通では「最後に成功した時刻」を更新しない）
    - `items`: 最大 1,000 件。各要素は `wcKey` (`[A-Za-z0-9._:@/-]`, <=160字), `courseId`, `courseName` (<=80字), `courseRaw?` (<=140字), `title` (<=240字), `kind` (`課題`|`小テスト`|`アンケート`|`教材資料`|`その他`), `dueAt` (ISO 日時または `null`), `dueParseError?` (真偽値), `dueRaw?` (<=120字), `publishedDate?` (`YYYY-MM-DD`|`null`), `submissionStatus` (`unsubmitted`|`submitted`|`viewed`|`unknown`), `bodyText?` (<=4000字), `attachments?` (`[{ name?, url }]` 最大 30 件・各 URL `https://` <=500字), `itemUrl` (`https://` <=500字), `detailMissing?` (真偽値。詳細ページを取れず、拡張の控えも無いとき `true`。保存済みのメモの本文・添付を残し、その科目の `partial_course` の解消と「最後に成功した時刻」の更新を保留)
  - 応答: `200 { ok, valid, docsChanged, summary, failedCourses, nearLimit }`（不正形式は `422 { ok:false, valid:false, problems }`）
- **`POST /api/webclass/failure`**（最大 16KB）
  - リクエスト JSON: `{ scope?: 'global'|courseId, reason: 'auth_expired'|'fetch_error'|'parse_error'|'count_drop'|'partial_course'|'payload_limit'|'server_error', courseLabel?: string (<=40字・URL/秘密不可) }`
  - 応答: `200 { ok, scope, reason, count, mailThreshold }`
- **`GET /api/webclass/status`**
  - 応答: `200 { ok, meta, mailThreshold, failures }`
- **`GET /api/webclass/summary`**（期日帳の設定画面用。これだけは `APP_KEY` で認証する）
  - 応答: `200 { ok, state, lastTryAt, lastOkAt, items, failures: [{ text, since, count }] }`。`state` は `none`（まだ取り込んでいない）・`ok`（すべて読めた）・`partial`（一部だけ読めた）・`failed`（ログイン切れなどで取り込めていない）。`none` のときは `state` と空の `failures` だけを返す

---

## 9. 取り込みが止まったことの知らせ

取り込みは PC の拡張だけが行うので、PC を開いていない・拡張が無効になったときは、拡張からは知らせられない。そこで Worker が、朝の一覧と締切メールの末尾に1行添える（`webclass-sync.js` の `webclassStaleNote`）。

- **数え始め**: 最後に取り込みが届いた時刻。ログイン切れなどで失敗が続いているときは、その失敗が始まった時刻。
- **出す期間**: 3日を超えてから14日まで。土日に PC を開かないだけでは出さない。14日を超えたら、使うのをやめたか長期休暇とみなして出さない。
- **「最後に成功した時刻」（`last_ok_at`）では決めない**: 詳細がそろうまでの数日は進まないので、締切を読めていても止まって見えるため。
- いつでも、設定の「WebClass 自動取り込みの設定」の「取り込みの状況を確かめる」で見られる。
