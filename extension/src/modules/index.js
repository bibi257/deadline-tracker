// 機能モジュールの登録エントリポイント。
// 別の WebClass 連携機能（UI補助・通知・整理など）を足すときは、このファイルに import を1行足す。
import './deadline-sync.js';
export { moduleRegistry } from './registry.js';
