# Discord 転送メッセージの日次振り返り・締切取り込み

自分専用の Discord サーバーに手で転送したメッセージを、1日1回 Worker が読み取ります。AI で振り返りを作って Discord に投稿し、期日のあるものは締切トラッカーに「AI追加・未確認」として足します。

元の指示書は、移行前の構成（deadline-data の `data.json`、GitHub Actions）を前提に書かれています。この文書では、それを今の構成（Cloudflare Worker + D1）に読み替えています。

## 決まったこと（フェーズ1）

| 役割 | 決定 | 理由 |
|---|---|---|
| 定期実行 | 既存の Worker（deadline-tracker）の Cron に1本足す。毎日 23 時台（日本時間） | D1・Secret・webhook をそのまま使える。Cron は無料プランの上限（5本）に収まる（今は3本） |
| 言語 | JavaScript（既存の Worker と同じ） | |
| Discord からの取得 | Bot トークンで REST API（`GET /channels/{id}/messages`）を呼ぶ。常駐する Bot は使わない | |
| AI | Claude Haiku 5.5（Anthropic API） | 日本語と JSON 出力が安定している。1日1回なので費用は小さい |
| 秘密情報 | Cloudflare の Secret（Bot トークン、AI の API キー） | 投稿先は既存の Discord webhook を使う |
| 締切の保存先 | D1 の締切データ（`/api/data` と同じ保存処理を通す） | 版番号が衝突したら、読み直してから追加する |
| 状態（どこまで処理したか・削除したメッセージID） | D1 の新しいテーブル | |
| 設定（チャンネルID、サーバーの対応表） | Secret か D1 に置き、リポジトリには書かない | リポジトリが公開のため |

公開リポジトリに置くのはコードだけです。メッセージの本文、チャンネルID、サーバー名は、リポジトリにもログにも出しません。

## 締切データに足す項目

既存の項目（`title` `due` `allDay` `memo` `cat` `done` …）はそのまま使い、次の項目を足します。アプリは知らない項目も消さずに保存します（`normalizeItemTypes` が `Object.assign` で写すため）。古い版のアプリから保存しても、足した項目は残ります。

| 指示書の名前 | 実装での名前 | 内容 |
|---|---|---|
| source | `src` | `"discord-ai"` |
| verified | `unverified` | 未確認なら `true`。確認したら項目を消す（既存の項目は何も変えずに「確認済み」として扱える） |
| discord_message_id | `dmid` | 重複防止用。元メッセージのIDを優先し、なければ転送先のID |
| evidence | `ev` | 期日の根拠になった元の文の抜粋 |
| sender | `sender` | 送り主（転送時のコメントから） |
| origin_server | `srv` | 元のサーバー名（対応表にないときはID） |
| confidence | `conf` | `high` / `medium` / `low` |
| note | `aiNote` | 期日が曖昧などの補足 |
| added_at | `addedAt` | 追加した日時（ISO 8601） |
| due_date + due_time | `due` / `allDay` | 時刻がなければ `allDay: true` |

Worker の保存時の検査（`checkData`）に、これらの項目の型の確認を足します。

## フェーズ

| フェーズ | やること | 状態 |
|---|---|---|
| 1 調査と選定 | 構成の確認、ソフトウェアの決定、項目の対応表 | 済（この文書） |
| 2 取得 | 転送用チャンネルから取得し、中間データを試し実行で表示する。転送メッセージの API の形を実際の応答で確かめる | 済（テスト転送3件で確認。続きの位置からの取得はテストで確認） |
| 3 AI処理 | プロンプト（別ファイル）と JSON の検証 | 未着手 |
| 4 出力 | webhook への投稿と締切の追加。重複防止 | 未着手 |
| 5 トラッカー表示 | 未確認の印、根拠の表示、確認・修正・削除 | 未着手 |
| 6 定期実行と運用 | Cron、失敗時の通知、README（費用の目安・設定方法） | 未着手 |

## フェーズ2の使い方

1. Cloudflare のダッシュボードで、Worker のシークレットに次を登録する（値はチャットやリポジトリに書かない）。
   * `DISCORD_BOT_TOKEN`：Bot のトークン
   * `DISCORD_CHANNELS`：`チャンネルID:締切,チャンネルID:連絡` の形
   * `DISCORD_SERVERS`：`サーバーID:新聞委員会,サーバーID:ゼミ` の形（任意）
2. `GET /api/discord/preview?hours=72&raw=1` を、アプリと同じアクセスキーで呼ぶ。
   * `messages`：中間データ（AI に渡す前の形）
   * `channels`：チャンネルごとの取得件数と、どこから取ったか（`first-run` は初回の過去24時間、`cursor` は前回の続き、`since` は `hours` の指定）
   * `shapes`：API の応答に含まれる欄の名前（本文は含まない）。転送の形を確かめるのに使う
3. 試し実行では、続きの位置を保存しない。位置を保存するのは、フェーズ4で投稿と締切の追加がすべて成功したときだけ。

Bot の準備（開発者ポータル）
* Bot のページで **Message Content Intent** をオンにする。オフのままだと本文・添付・転送の中身が空で返る（エラーにはならない）。このとき試し実行の `warnings` に注意が出る。
* OAuth2 → URL Generator で、スコープ `bot`、権限「チャンネルを見る」「メッセージ履歴を読む」だけを選び、連携タイプを「Guild Install」にして招待する。
* 権限が足りないときのエラーには、チャンネルの表示名が付く（例：「締切」: Bot にこのチャンネルを読む権限がありません）。

## 実際の応答で確かめたこと（2026-11-22）

- 転送は `message_reference.type = 1` で、`guild_id`・`channel_id`・`message_id`（元のメッセージ）が入っている。
- 本文・添付・元の投稿日時（`timestamp`）は `message_snapshots[0].message` に入っている。元の送り主（`author`）は入っていない。
- 転送メッセージ自身の本文（`content`）は空。転送時に付けたコメントは、転送の直後に**別のメッセージ**として届く（1秒ほど後）。`pairComments` が、本文の空いた転送の直後（同じ人・15秒以内）のメモをその転送のコメントにまとめる。テスト転送3件で確認した。
- 毎朝のダイジェストが届くチャンネルを転送用にも使うと、webhook の投稿（`webhook_id` がある）も取得される。これは取り込みの対象から除いている。
- Bot を招待するときは、連携タイプ（Integration Type）を「Guild Install」にする。「User Install」のままだと「ユーザーインストレーションに提供されているスコープが無効です」というエラーになる。
