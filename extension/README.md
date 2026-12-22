# 期日帳 WebClass 連携 ブラウザ拡張機能

ログイン済みの WebClass から今期全科目・全種類（課題・小テスト・アンケート・教材資料）を抽出し、期日帳（`deadline-tracker`）の Cloudflare Worker API へ同期する Manifest V3 拡張機能です。

- 大学固有の URL・名称・学籍番号・実 HTML はコードに含めず、すべて設定画面から入力します。
- 大学の ID・パスワード・Cookie 文字列は保存しません（ブラウザのログイン済みセッションのみ使用）。

## 導入と初期設定（Chromium 系ブラウザ）

1. 期日帳の Cloudflare Worker に専用シークレット `WEBCLASS_SYNC_TOKEN`（24文字以上のランダム値、`APP_KEY` 等とは別の値）を登録します。
2. ブラウザで `chrome://extensions` を開き、「デベロッパー モード」をオンにします。
3. 「パッケージ化されていない拡張機能を読み込む」からこの `extension/` フォルダを選択します。
4. 拡張の設定画面を開き、以下を入力して保存します（入力した 2 オリジンにのみホスト権限を要求します）：
   - WebClass の URL（`https://...`）
   - 期日帳の URL（`https://...`）
   - `WEBCLASS_SYNC_TOKEN`
   - 対象学期 ID（同期管理用の任意 ID。例：`2026-fall`。期日帳の「時間割」の学期名とは独立しています）
5. ポップアップのボタンの使い分け：
   - **試し実行**：WebClass から抽出し、期日帳 Worker へ `?dry=1` で検査だけ行います（D1 は変更せず、日次実行クールダウンにも影響しません）。
   - **今すぐ同期**：通常の差分同期を実行します（詳細取得済みの既知教材はキャッシュを利用します）。
   - **詳細も再取得**：キャッシュを無視してホワイトリスト対象の詳細ページを取り直します。
6. 自動で取り込むのは「毎日自動実行」だけです（設定でオフにできます）。
   - PC とブラウザの起動中に、指定した時刻以降、その日に1回成功するまで（「今すぐ同期」での成功も含む）約1時間おきに試します。
   - WebClass へのログインが必要です。ログインした・ページを開いただけでは始まりません。すぐ取り込みたいときは、ログインしてから「今すぐ同期」を押します。
   - 一部の科目だけ失敗した回と、1回の上限に達した回も、その日は成功として扱います。続きは翌日の自動実行か「今すぐ同期」で取り込みます（失敗した科目はポップアップに出ます）。
   - ログインしていない状態で3回続けて失敗すると、締切メールの末尾に「ログイン切れ」と出ます。ログインして「今すぐ同期」が成功すると消えます。
7. このフォルダを新しい版に更新したら、`chrome://extensions` でこの拡張の「再読み込み」を押します（ブラウザの再起動だけでは、古い処理が動き続けることがあります）。設定はそのまま残ります。

## 別の WebClass 拡張機能との共存・拡張方法

本拡張は次の 3 層で拡張性・共存性を確保しています。

1. **他の WebClass 拡張機能との共存**:
   - WebClass のページにはスクリプトを入れません（DOM・CSS・グローバル変数に触れません）。
   - 内部メッセージは `dt-wc:`、ストレージキーは `dtWc` プレフィックスで分離しています。
2. **サイトアダプターの差し替え・追加（`src/adapters/`）**:
   - 大学ごとの HTML 構造に合わせる場合、`src/adapters/default-webclass.js` と同じ 5 メソッドを実装し、`adapterRegistry.register(customAdapter)` を呼ぶファイルを作成して `src/adapters/index.js` から `import` すると、設定画面の選択肢に追加されます。
   - 5 メソッド契約（Offscreen Document 内で実行されるため、戻り値は JSON シリアライズ可能な値にしてください。`sync` / `async` のどちらでも対応します）：
     - `sanitizeUrl(rawUrl, baseUrl) -> string`
     - `detectLoginRequired({ doc, responseUrl, expectedOrigin, status, redirectType? }) -> boolean`
     - `parseCourseList(doc, { origin, baseUrl?, termLabel?, excludedCourseIds? }) -> [{ courseId, courseRaw, courseName, courseUrl }]`
     - `parseCoursePage(doc, { origin, baseUrl?, courseId, courseName, courseRaw? }) -> { candidateCount, parsedCount, parseErrors, items }`
     - `parseDetailPage(doc, { origin, baseUrl? }) -> { bodyText, attachments: [{ name, url }] }`
3. **別機能モジュールの追加（`src/modules/`）**:
   - `{ id, name, onAlarm?(ctx), onManualRun?(ctx), onMessage?(ctx) }` を実装して `moduleRegistry.register(...)` し、`src/modules/index.js` から読み込むことで、期日帳同期と疎結合な別機能を同居させられます。
   - 設定の `enabledModules` が `null`（既定）のときは登録済みの全モジュールが有効になります（配列を指定するとその ID のみ実行されます）。`dt-wc:` プレフィックスのカスタムメッセージは `onMessage(ctx)`（`ctx.opts.message`・`ctx.opts.sender`）へ中継されます。
   - また、別の WebClass 拡張機能から期日帳の `POST /api/webclass/sync`（`schemaVersion: 1`、仕様は `docs/WEBCLASS-IMPORT.md` §8）を直接呼び出すこともできます。
