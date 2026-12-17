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
   - 対象学期 ID（例：`2026-fall`）
5. 最初はポップアップの「試し実行」で抽出結果を確認し、問題なければ「今すぐ同期」を実行してください。

## 別の WebClass 拡張機能との共存・拡張方法

本拡張は次の 3 層で拡張性・共存性を確保しています。

1. **他の WebClass 拡張機能との共存**:
   - `src/content-trigger.js` は WebClass の DOM・CSS・グローバル変数を一切変更しません。
   - 内部メッセージは `dt-wc:`、ストレージキーは `dtWc` プレフィックスで分離しています。
2. **サイトアダプターの差し替え・追加（`src/adapters/`）**:
   - 大学ごとの HTML 構造に合わせる場合、`src/adapters/default-webclass.js` と同じインターフェース（`detectLoginRequired`, `parseCourseList`, `parseCoursePage`, `parseDetailPage`, `sanitizeUrl`）で別ファイルを作り、`src/adapters/index.js` から `import` すると設定画面の選択肢に追加されます。
3. **別機能モジュールの追加（`src/modules/`）**:
   - `{ id, name, onAlarm?, onPageOpened?, onManualRun? }` を実装して `moduleRegistry.register(...)` し、`src/modules/index.js` から読み込むことで、期日帳同期と疎結合な別機能を同居させられます。
   - また、別の WebClass 拡張機能から期日帳の `POST /api/webclass/sync`（`schemaVersion: 1`）を直接呼び出すこともできます。
