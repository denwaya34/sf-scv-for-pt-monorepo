/* eslint-disable @typescript-eslint/require-await */

import {
  type AgentWork,
  AgentStatusInfo,
  type ContactsFilter,
  Constants,
  GenericResult,
  InitResult,
  LogoutResult,
  PhoneContactsResult,
  SharedCapabilitiesResult,
  VendorConnector,
} from '@salesforce/scv-connector-base';

import { SampleTelephonyConnector } from './sample-telephony-connector.ts';

type AgentStatusValue = (typeof Constants.AGENT_STATUS)[keyof typeof Constants.AGENT_STATUS];

/**
 * VendorConnector とは?
 * -----------------------------------------
 * - Salesforce Service Cloud Voice(以下 SCV) の UI から最初に呼び出され、
 *   TelephonyConnector(実際の電話処理) を返す役割を担う「入口」クラス。
 * - エージェントのログイン/ログアウト、ステータス変更、共有機能のサポート情報など
 *   TelephonyConnector では扱わないメタ情報をやりとりする。
 *
 * 本サンプルのゴール:
 * - SCV の API を知らない読者でも「どのイベントがいつ来るのか」「何を返せば良いのか」
 *   を理解できるよう、すべてのメソッドに詳細コメントを記載。
 * - 実装をカスタマイズする際、ログの出力箇所や返却値の組み立て方を容易に差し替えられるようにする。
 *
 * ベンダー実装の典型的な呼び出し順序:
 * 1. init() → getTelephonyConnector()
 * 2. (ユーザー操作) setAgentStatus / getAgentStatus
 * 3. (通話イベント) telephony 側が publishEvent / CallResult を返す
 * 4. logout() でクリーンアップ
 */
export class SampleVendorConnector extends VendorConnector {
  /**
   * TelephonyConnector のインスタンス。
   * - Service Cloud Voice は VendorConnector から telephony インスタンスを得て、
   *   その後の通話操作 (dial/hold 等) を委ねる。
   * - NOTE: 実運用では依存注入や lazy loading を行い、初期化コストを最適化する。
   * - DI を使う場合、このフィールドはコンストラクタ引数に置き換えるとテストが容易になる。
   */
  private readonly telephony = new SampleTelephonyConnector();

  /**
   * Salesforce が「現在のエージェント状態」を問い合わせた際に返す値をここで保持する。
   * - SCV UI の左下にあるステータス表示(Online/After Call Workなど)と 1:1 で対応する。
   * - API から渡される `AgentStatusInfo` をそのまま保存し、getAgentStatus で返却する。
   * - state を vendor 側で永続化したい場合は localStorage/IndexedDB/外部DB などに書き込む。
   */
  private currentStatus = new AgentStatusInfo({
    statusId: Constants.AGENT_STATUS.OFFLINE,
    statusApiName: 'Offline',
    statusName: 'Offline',
  });

  /**
   * ================================
   * 初期化フェーズ (init)
   * ================================
   * SCV UI が Telephony Adapter をロードすると最初に呼ばれるメソッド。
   * - ここで必要な初期設定やベンダー側でのログイン画面表示の有無を返す。
   *
   * @param config Salesforce から渡される設定値
   *   - 例: ベンダー独自の設定、組織 ID、region など。サンプルではログ用途のみ。
   * @returns InitResult
   *   - showLogin: true にすると独自ログイン UI を表示する。
   *   - isSilentLogin: true にすると SCV が自動ログインできるように振る舞う。
   *   - showStorageAccess: ブラウザストレージ権限を確認するかどうか。
   *
   * NOTE: 実装により、ここでトークン取得や PBX とのセッション確立を行うこともある。
   *       showLogin=false の場合でも、裏で silent login をしておくとユーザー体験が向上する。
   */
  async init(config: Record<string, unknown> = {}): Promise<InitResult> {
    // ① Salesforce から渡された設定値をログ
    this.logMessageToVendor('INFO', 'init called', config);

    // ② SCV へ「追加のログイン画面は不要」と伝える
    return new InitResult({
      showLogin: false,
      isSilentLogin: false,
      showStorageAccess: false,
    });
  }

  /**
   * SCV が TelephonyConnector を取得するメソッド。
   * - init 後すぐに呼ばれ、以降の通話処理はすべて返却したインスタンスに委譲される。
   *
   * @returns SampleTelephonyConnector
   */
  async getTelephonyConnector(): Promise<SampleTelephonyConnector> {
    // ① 呼び出しログ
    this.logMessageToVendor('INFO', 'getTelephonyConnector called');
    // ② 事前に生成済みの telephony を返却
    return this.telephony;
  }

  /**
   * Salesforce の Omni-Channel などから渡される「エージェントワークイベント」を受け取る。
   * - 例: 新しいワークアイテムが割り当てられた、キュー待ち状況が変わった等。
   * - 本サンプルではログ出力のみだが、実運用ではこのイベントをトリガに外部システムを更新する。
   *
   * @param agentWork Salesforce から提供されるワーク情報
   */
  onAgentWorkEvent(agentWork: AgentWork): void {
    this.logMessageToVendor('INFO', 'onAgentWorkEvent received', agentWork);
  }

  /**
   * エージェントのプレゼンスを更新する API。
   * - SCV UI で「オンライン/オフライン/ACW」などを切り替えると呼ばれる。
   *
   * @param agentStatus Salesforce から要求されたステータス（定数値）
   * @param statusInfo  ステータス ID や表示名などの詳細。未指定の場合は agentStatus から推測。
   * @param enqueueNextState true の場合、現在の通話が終わったあとに状態を変える (SCV のキュー状態管理用)。
   * @returns GenericResult 成功/失敗を示すフラグ
   *
   * 処理の流れ:
   * 1. 受け取ったパラメータをログ出力（監査・デバッグ目的）。
   * 2. statusInfo があればそれを尊重し、無ければ agentStatus からラベルを推測して currentStatus を更新。
   * 3. 成功レスポンスを返却。
   *
   * NOTE: 実運用では PBX へのプレゼンス更新 API を呼ぶか、SIP REGISTER 状態を変える等の処理を挟む。
   */
  async setAgentStatus(
    agentStatus: AgentStatusValue,
    statusInfo: AgentStatusInfo | undefined,
    enqueueNextState = false,
  ): Promise<GenericResult> {
    this.logMessageToVendor('INFO', 'setAgentStatus called', {
      agentStatus,
      statusInfo,
      enqueueNextState,
    });

    this.currentStatus = new AgentStatusInfo({
      statusId: statusInfo?.statusId ?? 'mock-status',
      statusApiName: statusInfo?.statusApiName ?? 'MockStatus',
      statusName: statusInfo?.statusName ?? this.getStatusLabel(agentStatus),
    });

    return new GenericResult({ success: true });
  }

  /**
   * 現在保持しているエージェントステータスを返す。
   * - 通話明けやログイン直後に SCV が照会してくる。
   */
  async getAgentStatus(): Promise<AgentStatusInfo> {
    this.logMessageToVendor('INFO', 'getAgentStatus called');
    return this.currentStatus;
  }

  /**
   * ベンダー側のログアウト処理。
   * - showLogin=true の場合はログイン iframe の高さなどを返す必要があるが、
   *   今回はモックなので success=true を返すのみ。
   */
  async logout(): Promise<LogoutResult> {
    this.logMessageToVendor('INFO', 'logout called');
    return new LogoutResult({ success: true, loginFrameHeight: 0 });
  }

  /**
   * Salesforce からベンダーへ送られる任意メッセージをハンドリングする。
   * - SCV 側のデバッグメニューなどから呼ばれることがある。
   */
  handleMessage(message: object): void {
    this.logMessageToVendor('INFO', 'handleMessage called', message);
  }

  /**
   * ユーザーが「ログをダウンロード」操作を実施した際に呼び出される。
   * - 実装者はここでファイルダウンロードを開始したり、外部監査サービスへ送信する。
   */
  downloadLogs(logs: string[]): void {
    console.log('downloadLogs', logs);
  }

  /**
   * 共通のログ出力関数。
   * - Salesforce から提供される logMessageToVendor API のサンプル実装。
   * - 実運用では logLevel や payload を使い分け、監視基盤へ送信するなどの処理を追加。
   */
  logMessageToVendor(_logLevel: string, message: string, _payload?: unknown): void {
    console.info('SampleVendorConnector log', message);
  }

  /**
   * Salesforce の「連絡先検索」から呼び出される API。
   * - workItemId は現在の通話やケースを示す ID。フィルタ条件と組み合わせて電話帳検索ができる。
   *
   * @returns PhoneContactsResult 検索結果（本サンプルでは空配列）。
   * NOTE: TelephonyConnector の getPhoneContacts と役割が似ているが、
   *       vendor 側で独自検索をしたい場合にこちらを実装する。
   */
  async getContacts(filter: ContactsFilter, workItemId: string): Promise<PhoneContactsResult> {
    this.logMessageToVendor('INFO', 'getContacts called', { filter, workItemId });

    return new PhoneContactsResult({ contacts: [] });
  }

  /**
   * ブラウザのオーディオデバイス一覧を取得するリクエスト。
   * - 実装するときは `navigator.mediaDevices.enumerateDevices()` を呼び、
   *   デバイスリストを Salesforce へ返す。ここではログのみ。
   */
  getAudioDevices(): void {
    this.logMessageToVendor('INFO', 'getAudioDevices called');
  }

  /**
   * Salesforce とベンダーが共有する機能群のサポート可否を宣言する。
   * - UI はこの値を用いてボタン表示やデバッグメニューを切り替える。
   */
  async getSharedCapabilities(): Promise<SharedCapabilitiesResult> {
    this.logMessageToVendor('INFO', 'getSharedCapabilities called');

    return new SharedCapabilitiesResult({
      debugEnabled: true, // デバッグログダウンロードを有効化
      hasContactSearch: true, // getContacts を呼び出してもらう
      hasAgentAvailability: false,
      hasQueueWaitTime: false,
      hasTransferToOmniFlow: false,
      hasPendingStatusChange: false,
      hasSFDCPendingState: false,
      hasAutoAcceptEnabled: false,
    });
  }

  /**
   * agentStatus(定数) → 表示名 のマッピング関数。
   * - Salesforce から statusInfo が渡されないケースのフォールバックとして利用。
   */
  private getStatusLabel(agentStatus?: AgentStatusValue): string {
    switch (agentStatus) {
      case Constants.AGENT_STATUS.ONLINE:
        return 'Online';
      case Constants.AGENT_STATUS.ACW:
        return 'After Call Work';
      case Constants.AGENT_STATUS.OFFLINE:
      default:
        return 'Offline';
    }
  }
}
