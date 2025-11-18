// Salesforce Service Cloud Voice (SCV) SDK が提供するエントリーポイント。
// ここから SCV 側の iframe と postMessage チャネルを張り、すべてのイベント／RPC が流れ込む。
import { initializeConnector } from '@salesforce/scv-connector-base';

// Telephony Connector の具象クラス。SCV ↔ ベンダー PBX 間でセッション状態や操作イベントを仲介する。
// main.tsx でのみ生成されるため、インスタンスライフサイクルをブラウザタブと 1:1 に保てる。
import { SampleVendorConnector } from './sample-vendor-connector.ts';

// `load` を待ってから初期化する理由：
// 1) iframe / DOM が完全構築され、SCV SDK がリスナー登録済みであることを保証。
// 2) devcert が発行した自己署名証明書がブラウザに反映され、HTTPS 制約を満たすタイミングを揃える。
// 3) 外部システムと接続する前に、ブラウザプラグイン・ポリシー等の初期処理が完了するまで待機。
window.addEventListener('load', () => {
  // ロード基点をコンソールへ記録。SCV 側では `initialize` → `handleInit` 等のイベントが連鎖するため、
  // ここのタイムスタンプがデバッグ時の照合ポイントになる。
  console.log('!!! Load event fired !!!');

  // 毎ロードで 1 インスタンスを生成。内部で WebSocket・REST クライアントなどを確立する前提のため、
  // ページライフサイクルと揃えてリソースリークを防ぐ。
  const sampleVendorConnector = new SampleVendorConnector();

  // SCV ランタイムへ渡す最重要ステップ。これにより SCV → VendorConnector のイベント配線が開き、
  // `handleInit`, `handleAgentStatusChanged`, `handleCallStarted` などのハンドラが呼ばれるようになる。
  // 逆方向（ベンダー → SCV）の通知も、この登録を境に `publishEvent` API で送信可能になる。
  initializeConnector(sampleVendorConnector);
});
