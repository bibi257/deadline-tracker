# claude-notes 週次まとめの通知

Muse から `POST /api/notes/weekly` に週次まとめの項目を送り、Worker が文面を組み立てて Discord に投稿します。`?dry=1` は検査結果と投稿予定の文面だけを返します。`GET /api/notes/weekly?week=2026-W48` で週ごとの送信記録を確認できます。

認証には `NOTES_DIGEST_TOKEN` を使います。`APP_KEY`・`DISCORD_IMPORT_TOKEN`・`USAGE_TOKEN` とは別の値を Cloudflare のシークレットに設定してください。鍵はリポジトリやログに書きません。

まとめには週・期間・ログ数・プロジェクト・要点・決定数・未解決数を載せます。Worker が GitHub の週次ファイルへのリンクを作ります。`NOTES_DIGEST_DETAIL=counts` の場合は要点を省略します。通知のメンションは無効です。

送信記録は D1 の `notes_weekly` に保存し、成功済みの週は二重送信しません。失敗通知は同じ週・段階につき JST の1日1回です。Webhook の設定不備は 400、Discord への投稿失敗は 502 となり、まとめは失敗記録を残して再送できます。火曜の朝の一覧では、前週の通知が未達なら警告を表示します。記録は90日後に掃除されます。
