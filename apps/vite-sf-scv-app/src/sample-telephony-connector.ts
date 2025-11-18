/* eslint-disable @typescript-eslint/require-await */

import {
  ActiveCallsResult,
  type AgentConfig,
  type ContactsFilter,
  type DialOptions,
  AgentConfigResult,
  CallInfo,
  CallResult,
  Contact,
  Constants,
  GenericResult,
  HangupResult,
  HoldToggleResult,
  MuteToggleResult,
  ParticipantResult,
  Phone,
  PhoneCall,
  PhoneContactsResult,
  RecordingToggleResult,
  SignedRecordingUrlResult,
  SuperviseCallResult,
  SupervisorHangupResult,
  TelephonyConnector,
  VoiceCapabilitiesResult,
  publishEvent,
  PhoneCallAttributes,
  type SupervisedCallInfo,
} from '@salesforce/scv-connector-base';

/**
 * Service Cloud Voice と外部電話システムの間で通信を仲介するサンプル実装。
 * TelephonyConnector 基底クラスを継承し、Salesforce から呼ばれる各種 API を
 * オーバーライドすることで、通話の開始・制御・監視をエミュレートしている。
 * 実際の電話網と接続していないため、すべての応答はモックデータで完結する。
 *
 * 主な責務:
 * 1. activeCalls Map を介して PhoneCall 状態を保持し、UI からの問い合わせに即座に答える。
 * 2. publishEvent を使って SCV のイベントバスへ CALL_STARTED / CALL_CONNECTED などを通知する。
 * 3. isMuted / isOnHold / isRecordingPaused などのローカルフラグを維持し、CallInfo 経由で返却する。
 *
 * ライフサイクル概要:
 * - 初期化: constructor で擬似着信を予約し、SCV UI に通話が届くことを確認できるようにする。
 * - 状態復元: getActiveCalls で activeCalls の内容を渡す。
 * - 通話操作: acceptCall / hold / dial / pauseRecording などで UI と相互作用。
 * - 終話: endCall → wrapUpCall で activeCalls から削除し、録音 URL を渡す。
 * - 監督者操作: superviseCall → supervisorBargeIn / supervisorDisconnect で別系統の通話を表現。
 *
 * 依存している SCV コンポーネント:
 * - `@salesforce/scv-connector-base`: TelephonyConnector 抽象クラスおよび PhoneCall / Contact などのモデル定義。
 * - Salesforce イベントバス: publishEvent を介して CTI パネルへ状態遷移を配信。
 * - ブラウザ環境: setTimeout による遅延実行や console ログを利用。
 */
export class SampleTelephonyConnector extends TelephonyConnector {
  /**
   * Salesforce 側の UI に通話が接続済みと見なされるまでの遅延 (ms)。
   * - `scheduleCallConnectedEvent` が CALL_CONNECTED を publish するまでの待機時間。
   * - 実 PBX では 200~3000ms 程度の遅延があるため、体感に合わせて 3 秒に設定している。
   */
  private static readonly CALL_CONNECTED_DELAY_MS = 3 * 1000;
  /**
   * アプリ読み込み後に着信イベントを擬似的に発火するまでの遅延 (ms)。
   * - constructor で scheduleMockIncomingCall を呼び、UX 確認のため一定時間後に CALL_STARTED を送出する。
   */
  private static readonly INCOMING_CALL_DELAY_MS = 10 * 1000;

  /**
   * 現在アクティブな通話を通話 ID ごとに保持する簡易メモリストア。
   * - Map を採用することで callId → PhoneCall の参照が O(1) で済み、resolveCall 等の更新が高速。
   * - 値として PhoneCall 全体を保持し、CallInfo や Contact 情報も完全に追跡できるようにしている。
   * - NOTE: Map は挿入順を保持するため、Array.from した際に通話作成順で返り、UI 表示順とも一致する。
   */
  private readonly activeCalls = new Map<string, PhoneCall>();

  /**
   * 発信・転送時に利用するデフォルトのエージェント情報。
   * - SCV では Contact 情報が必須のため、モックでも id/name/phone を持たせて UI が壊れないようにする。
   * - listType=All にしておくと電話帳検索の際に常に表示対象になり、HMI 検証が容易。
   * - TIP: Salesforce の電話帳 UI では contact.listType をタグ表示に活用するため、必要に応じて変えると UX を検証できる。
   */
  private readonly defaultContact = new Contact({
    id: 'mock-contact',
    type: Constants.CONTACT_TYPE.AGENT as 'Agent',
    name: 'Mock Contact',
    listType: Constants.CONTACT_LIST_TYPE.ALL as 'All',
    phoneNumber: '+10000000000',
  });

  /**
   * 擬似的な着信シナリオで利用する固定の発信者情報。
   * - type=PhoneNumber に設定することで、UI が「外線番号からの着信」と解釈する。
   * - phoneNumber を +1 形式にし、SCV の番号正規化ロジックで国番号付きとして扱われるようにしている。
   * - NOTE: ここを変更すると CTI パネル上の Caller ID 表示も変わるため、デモ用シナリオに合わせて編集可能。
   */
  private readonly defaultIncomingContact = new Contact({
    id: 'mock-incoming-contact',
    type: Constants.CONTACT_TYPE.PHONENUMBER as 'PhoneNumber',
    name: 'Mock Incoming Caller',
    listType: Constants.CONTACT_LIST_TYPE.ALL as 'All',
    phoneNumber: '+15555550100',
  });

  /**
   * getAgentConfig で返却するソフトフォンのモック設定。
   * - type=SOFT_PHONE を指定し、ブラウザ内蔵ソフトフォンであることを示す。
   * - number は UI 表示用で、実際のダイヤルには使われないが、空文字だと SCV が警告を出すため固定値を入れる。
   * - NOTE: 実プロダクトではこの Phone オブジェクトに deviceId や displayName を埋め、複数デバイス切替を可能にする。
   */
  private readonly defaultPhone = new Phone({
    type: Constants.PHONE_TYPE.SOFT_PHONE,
    number: '+10000000000',
  });

  /**
   * 以下 3 つのフラグは UI に反映させるためのローカル状態保持用。
   * - isMuted: mute/unmute API を跨いで保持し、buildCallInfo 経由で SCV に伝達。
   * - isOnHold: hold/resume で制御し、state=TRANSFERRING の補助にも利用。
   * - isRecordingPaused: pause/resumeRecording 両 API から参照されるフラグ。
   * - いずれも通話終了時に resetFlags で初期化し、次回の通話に状態を持ち越さないようにする。
   */
  private isMuted = false;
  private isOnHold = false;
  private isRecordingPaused = false;

  /**
   * コンストラクタでは初期ログを出力し、擬似着信イベントをスケジュールする。
   * 実際の PBX ではソケット接続やトークン取得などを実行する想定箇所。
   *
   * 処理の流れ:
   * 1. super() で TelephonyConnector の初期化ロジックを実行（内部でイベントハンドラ登録等が行われる）。
   * 2. log を用いてブラウザコンソールで初期化完了を可視化。
   * 3. scheduleMockIncomingCall を呼び出し、INCOMING_CALL_DELAY_MS だけ遅延した疑似着信を準備。
   *    - 実案件ではここで WebSocket を接続し、着信イベントを購読する。
   */
  constructor() {
    super();
    this.log('SampleTelephonyConnector start');
    this.scheduleMockIncomingCall();
  }

  /**
   * NOTE for 読者:
   * 以降のメソッド群は「状態復元」「着信処理」「通話制御」「コンタクト操作」「録音・デバイス」
   * 「wrap-up／録音URL」「監督者」「内部ヘルパー」という順に並んでいる。
   * フェーズごとにコメントを設置しているので、関心のある機能にジャンプしやすい構成。
   */

  /**
   * ================================
   * 状態復元フェーズ (Restore Phase)
   * ================================
   * - ブラウザを開いた直後に Salesforce から呼び出される。
   * - activeCalls Map に載っているすべての通話を配列化し、CTI パネル初期描画の元データにする。
   * - ここで返した通話が UI の「進行中」カードとしてそのまま表示されるため、欠損があると
   *   Salesforce との状態同期が破綻する。
   *
   * activeCalls Map の設計:
   * - key: callId (string)。`mock-call-id` のような仮 ID は UI に残したくないため登録をスキップする。
   * - value: PhoneCall インスタンス。CallInfo や CallAttributes を含む完全な状態。
   * - Map を使用する理由: 通話 ID でのランダムアクセスが多く、配列検索より高速かつ簡潔。
   */
  /**
   * 現在メモリに保持している通話一覧を Salesforce UI に渡す。
   *
   * 呼び出しタイミング:
   * - エージェントが CTI パネルを開いた直後
   * - ブラウザの再読み込み後に Salesforce が状態復元を要求したとき
   *
   * @returns ActiveCallsResult
   *   - activeCalls: 通話 ID → PhoneCall のメモリキャッシュを配列化したもの。
   *
   * 実装ノート:
   * - Service Cloud Voice では「現在も継続中の通話」をこの戻り値から復元するため、
   *   モックでも常に最新の Map → Array 変換を行う。
   */
  async getActiveCalls(): Promise<ActiveCallsResult> {
    // 1) デバッグ容易化のため、誰が呼んだかログを出力
    this.log('getActiveCalls');
    // 2) activeCalls(Map) → Array へ変換し、SCV が期待する payload 形式に揃える
    //    (SCV は JSON payload を受け取り、callId をキーに UI へ適用)
    return new ActiveCallsResult({
      activeCalls: Array.from(this.activeCalls.values()),
    });
  }

  /**
   * ================================
   * 着信処理フェーズ (Inbound Handling)
   * ================================
   * - CALL_STARTED イベント後、エージェントの応答によって acceptCall もしくは declineCall が呼ばれる。
   * - その後、endCall → wrapUpCall という順序でクローズされるのが定常フロー。
   * - ここで state を正しく更新しないと、Salesforce 側の wrap-up タイミングがずれてしまう。
   *
   * 状態遷移例:
   * ```
   * publishEvent(CALL_STARTED) → acceptCall → CALL_CONNECTED → endCall → wrapUpCall
   * publishEvent(CALL_STARTED) → declineCall → wrapUpCall (呼ばれないケースもあるので decline 内で削除)
   * ```
   */
  /**
   * 着信をエージェントが応答した際に呼ばれ、通話状態を CONNECTED に更新する。
   *
   * @param call Salesforce から渡される着信オブジェクト
   *   - call.callId: SCV が追跡している通話 ID。activeCalls で状態を突き合わせる主キー。
   *   - call.state: RINGING のまま渡されることが多いため、こちらで CONNECTED に上書きする。
   * @returns CallResult
   *   - call: resolveCall で最新化された PhoneCall。UI はこの値で通話パネルを更新する。
   *
   * 実装ノート:
   * - SCV の仕様では acceptCall 成功時に CONNECTED 状態へ遷移しないと UI が固まるため、
   *   resolveCall を必ず通し state を確実に更新する。
   * - 同時着信が複数存在する場合でも callId を元に正しい通話を取得できるよう、
   *   activeCalls を Map で保持している。
   */
  async acceptCall(call: PhoneCall): Promise<CallResult> {
    // ① イベントトレース用ログ
    this.log('acceptCall', call);
    // ② callId に合致する通話を Map から引き当て、状態のみ CONNECTED に置き換え
    const resolvedCall = this.resolveCall(call, { state: Constants.CALL_STATE.CONNECTED });
    // ③ Salesforce へ返却する CallResult を生成
    return new CallResult({
      call: resolvedCall,
    });
  }

  /**
   * 着信を拒否した際に呼ばれ、通話を RINGING 状態のままアクティブ一覧から削除する。
   *
   * @param call 拒否対象の通話
   *   - call.callId: 未指定でも問題ないが、resolveCall がダミー ID を補う。
   *   - call.reason: Salesforce から理由が渡ることもあるため、CallResult へ引き継ぐ。
   * @returns CallResult
   *   - call: RINGING のまま removeActiveCall 済みの PhoneCall。UI が「拒否済み」を描画する。
   *
   * 実装ノート:
   * - SCV からは decline 後に wrapUp が呼ばれないケースがあるため、
   *   ここで activeCalls から確実に削除してリークを防ぐ。
   * - 同期的に removeActiveCall を呼び、以降の getActiveCalls で当該通話が復元されないようにする。
   */
  async declineCall(call: PhoneCall): Promise<CallResult> {
    // ① 拒否リクエストの詳細を記録
    this.log('declineCall', call);
    // ② resolveCall でマップへ同期してから removeActiveCall で削除
    const resolvedCall = this.resolveCall(call, { state: Constants.CALL_STATE.RINGING });
    this.removeActiveCall(resolvedCall);
    // ③ Salesforce へ拒否結果を返却
    return new CallResult({
      call: resolvedCall,
    });
  }

  /**
   * 通話終了ボタンから呼ばれ、初期発信者の通話を優先的に ENDED としてクリーンアップする。
   *
   * @param call UI でフォーカスされている通話
   *   - 相談転送中などで initial caller と異なる場合もあるため、あくまで候補として扱う。
   * @param agentStatus エージェントの状態文字列
   *   - Salesforce 側は終話後にプレゼンスを変えたい場合があり、ここでログに残しておく。
   * @returns HangupResult
   *   - calls: ENDED 状態へ移行した PhoneCall の配列。通常は 1 件のみ。
   *
   * 実装ノート:
   * - Service Cloud Voice では「初期発信者（INITIAL_CALLER）」の通話が残っていると
   *   UI が wrap-up に進めないため、getInitialCallerActiveCall を最優先で終話させている。
   * - フラグ reset により次回の通話へ状態を持ち越さない点も重要。
   * - agentStatus は例えば「テキスト作業中」「Available へ戻す」などプレゼンス制御の足がかりであり、
   *   実装者はここで PBX プレゼンス API に連動させることが多い。
   */
  async endCall(call: PhoneCall, agentStatus: string): Promise<HangupResult> {
    // ① UI 状態と agentStatus をまとめてログ
    this.log('endCall', { call, agentStatus });
    // ② INITIAL_CALLER を優先的に終了させ、なければ UI から渡された call を終話
    const initialCallerCall = this.getInitialCallerActiveCall();
    const resolvedCall = this.resolveCall(initialCallerCall ?? call, {
      state: Constants.CALL_STATE.ENDED,
    });
    // ③ 終話後はアクティブ一覧から除去し、副作用フラグをリセット
    this.removeActiveCall(resolvedCall);
    this.resetFlags();
    // ④ HangupResult を返却して Salesforce 側 wrap-up を促す
    return new HangupResult({ calls: [resolvedCall] });
  }

  /**
   * ================================
   * 通話制御フェーズ (In-call Controls)
   * ================================
   * - 通話接続後に UI からトグル操作が走ると呼び出されるメソッド群。
   * - Salesforce はそれぞれのメソッドの戻り値を即座に UI へ反映するため、
   *   状態反映とレスポンス生成の順序が重要になる。
   * - NOTE: 各メソッドで local state → log → resolveCall/Result の順に処理しているのは、
   *   どの時点で例外が起きても状態が過不足なく保持されるようにするため。
   */
  /**
   * エージェント側マイクをミュートにしたことを UI と同期する。
   *
   * @param call 操作対象の通話
   *   - consult 中は複数の通話が存在するため、呼び出し元が指定した callId を必ず反映する。
   * @returns MuteToggleResult
   *   - isMuted: true 固定。Service Cloud Voice がミュートボタンを赤くするトリガー。
   *   - call: resolveCall 済みの PhoneCall。複数通話のどれをミュートしたか UI が判断する。
   *
   * 実装ノート:
   * - 実機 PBX ではここでマイク制御 API を呼ぶが、サンプルではフラグ更新＋結果返却のみ。
   */
  async mute(call: PhoneCall): Promise<MuteToggleResult> {
    // ① ローカル state を true へ変更
    this.isMuted = true;
    // ② 操作ログを出力し、デバッグ時に通話 ID を追跡可能にする
    this.log('mute', call);
    // ③ resolveCall により最新の PhoneCall を取得し、isMuted=true の結果を返却
    return new MuteToggleResult({
      isMuted: true,
      isGlobal: false,
      call: this.resolveCall(call),
    });
  }

  /**
   * ミュート解除イベント。Service Cloud Voice では isMuted フラグを見てボタン表示を切り替える。
   *
   * @param call 解除対象の通話
   *   - callId が提供されないケースもあるため、getCallId でフォールバック ID を設定する。
   * @returns MuteToggleResult
   *   - isMuted: false へ戻した値。
   *
   * 実装ノート:
   * - グローバルミュート（isGlobal=true）をサポートしていない点をコメントで示しておくと、
   *   実装者が後から機能を足しやすい。
   */
  async unmute(call: PhoneCall): Promise<MuteToggleResult> {
    // ① ローカル state を false に戻す
    this.isMuted = false;
    // ② 操作ログ
    this.log('unmute', call);
    // ③ resolveCall の結果を UI に返却して isMuted=false を通知
    return new MuteToggleResult({
      isMuted: false,
      isGlobal: false,
      call: this.resolveCall(call),
    });
  }

  /**
   * 顧客を保留にした際に呼ばれ、CALL_STATE を TRANSFERRING（保留相当）に更新する。
   *
   * @param call 保留対象の通話
   *   - エージェントが複数通話を扱っている場合も想定し、callId で特定する。
   * @returns HoldToggleResult
   *   - isCustomerOnHold: true にして UI が「顧客保留」アイコンを点灯できるようにする。
   *   - calls: resolveCall 後の PhoneCall を 1 件配列で返す。
   *
   * 実装ノート:
   * - TRANSFERRING 状態を使うのは SCV UI が hold 状態とみなすためで、SFDC 公式ドキュメントの推奨。
   * - 実PBX連携ではここで RTP をミュートし、顧客に保留音を流す処理が入る。
   */
  async hold(call: PhoneCall): Promise<HoldToggleResult> {
    // ① 内部フラグ更新
    this.isOnHold = true;
    // ② 操作ログ
    this.log('hold', call);
    // ③ Salesforce では TRANSFERRING が保留表示に相当するため state を変換
    return new HoldToggleResult({
      isThirdPartyOnHold: false,
      isCustomerOnHold: true,
      isCallMerged: false,
      calls: [this.resolveCall(call, { state: Constants.CALL_STATE.TRANSFERRING })],
    });
  }

  /**
   * 保留復帰。isCustomerOnHold を false に戻し、CALL_STATE を CONNECTED にする。
   *
   * @param call 復帰対象の通話。
   * @returns HoldToggleResult
   *   - isCustomerOnHold: false に戻す。
   *   - calls: CONNECTED に更新した PhoneCall を返す。
   *
   * 実装ノート:
   * - isOnHold フラグは buildCallInfo で間接的に参照されるため、ここで false を設定しておく。
   * - resume を呼び忘れて endCall すると顧客側が保留音のまま終了してしまうため、
   *   resetFlags でも isOnHold=false に戻す保険を掛けている。
   */
  async resume(call: PhoneCall): Promise<HoldToggleResult> {
    // ① 内部フラグを解除
    this.isOnHold = false;
    // ② 操作ログ
    this.log('resume', call);
    // ③ resolveCall で CONNECTED に戻し、UI の各フラグを解除
    return new HoldToggleResult({
      isThirdPartyOnHold: false,
      isCustomerOnHold: false,
      isCallMerged: false,
      calls: [this.resolveCall(call, { state: Constants.CALL_STATE.CONNECTED })],
    });
  }

  /**
   * ================================
   * 複数通話フェーズ (Consult / Conference)
   * ================================
   * - consult や transfer を行うと Salesforce は swap / conference / addParticipant を順次呼出。
   * - 返却値のフラグにより UI の「第三者保留」「会議状態」表示が制御されるため、
   *   どのフラグを true にするかを明文化しておく。
   */
  /**
   * Salesforce から発信要求を受けた際に新しい PhoneCall を作成し、接続イベントを予約する。
   *
   * @param contact 発信先（顧客・エージェント）
   *   - contact.id / phoneNumber など、Salesforce のアドレス帳で選択された情報が渡される。
   * @param dialOptions Salesforce から渡される発信のオプション
   *   - 例: 予測発信 / プレビュー発信、録音有無、キャンペーン ID など。本サンプルではログのみ。
   * @returns CallResult
   *   - call: 新規 PhoneCall（CALL_STATE=RINGING）。UI が着信音を鳴らす根拠となる。
   *
   * 実装ノート:
   * - 実際の Partner Telephony では外部 PBX へ REST/WS API で発信指示を行う箇所だが、
   *   ここでは buildCall → addActiveCall → scheduleCallConnectedEvent で疑似的に遷移させる。
   * - callAttributes.participantType を INITIAL_CALLER に設定しておくと、
   *   後続の endCall で初期発信者判定が正しく機能する。
   */
  async dial(contact: Contact, dialOptions: DialOptions): Promise<CallResult> {
    // ① 発信要求をログ。dialOptions を把握するとデバッグしやすい
    this.log('dial', { contact, dialOptions });
    // ② Salesforce で発番した通話 ID と連絡先情報を基に PhoneCall を組み立て
    const call = this.buildCall({
      callId: `mock-dialed-call-id-${Math.random().toString(36).substring(7)}`,
      callType: Constants.CALL_TYPE.OUTBOUND,
      phoneNumber: this.getPhoneNumber(contact),
      callAttributes: new PhoneCallAttributes({
        participantType: Constants.PARTICIPANT_TYPE.INITIAL_CALLER,
      }),
      contact,
      toContact: contact,
      state: Constants.CALL_STATE.RINGING,
      callInfo: new CallInfo({
        isMuted: false, // OUTBOUND では発信直後にミュートされることはない想定
        isOnHold: false, // 呼び出し直後は保留ではない
        isRecordingPaused: false, // 録音は開始されていない
        callStateTimestamp: new Date(), // 現在時刻を設定し、UI の経過時間表示に利用
      }),
    });

    // ③ Map へ登録して CallResult を構築
    const trackedCall = this.addActiveCall(call);
    const result = new CallResult({ call: trackedCall });
    // 実際の PBX では通話状態変化を待つ。ここでは擬似的に CALL_CONNECTED を遅延送信
    this.scheduleCallConnectedEvent(trackedCall);
    // ④ Salesforce へ応答
    return result;
  }

  /**
   * 通話中の DTMF 送信をモック。ここではログのみだが、実機では PBX API に転送する。
   *
   * @param digits エージェントがキーパッドで押下した番号列
   *   - Salesforce のダイヤルパッドは "*" "#" も送信するため、任意文字列として受け取る。
   * @returns void
   *
   * 実装ノート:
   * - 実運用では PBX 側の「in-call DTMF」エンドポイントを呼び出す想定で、
   *   成功/失敗を UI に返す場合は例外を投げる必要がある。
   * - 連続入力（例: 「123#」）も 1 回の呼び出しで渡ってくるため、PBX API 側がまとめて処理できる設計だと扱いやすい。
   */
  sendDigits(digits: string): void {
    // ① 送信要求内容をログ。これしか行っていないことを明示
    this.log('sendDigits', digits);
    // ここでは PBX 連携を行わず、ログ出力のみで UI 操作をトレース
    // ② TIP: 実装拡張時は PBX への DTMF API 呼び出し後に成功/失敗をログし、例外で UI へ伝える
  }

  /**
   * 電話帳検索 API。フィルターは未使用だが、UI 上の検索ボックスと連動する。
   *
   * @param _filter Salesforce から渡されるフィルタ条件
   *   - _filter.type などで Agent / Queue / Number の別が来る。ここではログだけ残す。
   * @returns PhoneContactsResult
   *   - contacts: 発信候補のリスト。モックでは defaultContact のみを返す。
   *
   * 実装ノート:
   * - 大規模実装では Salesforce の directory API か、外部電話帳の検索を行うポイント。
   * - filter には `query`, `type`, `pageNumber` 等が含まれるため、将来的に検索機能を実装する際の足掛かりになる。
   */
  async getPhoneContacts(_filter: ContactsFilter): Promise<PhoneContactsResult> {
    // ① フィルター条件をログ
    this.log('getPhoneContacts', _filter);
    // 実装コスト削減のため単一のモック連絡先を常に返す
    return new PhoneContactsResult({
      contacts: [this.defaultContact],
    });
  }

  /**
   * エージェント⇔顧客、顧客⇔第三者の通話を切り替える機能。ここでは状態を入れ替えるのみ。
   *
   * @param call1 現在アクティブに話している通話
   *   - UI 表示では「現在話している相手」として扱われる。
   * @param call2 保留中の通話
   *   - consult 中の別通話。swap でこちらが表側に出る。
   * @returns HoldToggleResult
   *   - calls: 両方の PhoneCall を resolve した配列で、UI は配列順に状態を描画する。
   *
   * 実装ノート:
   * - 実機では PBX で hold / resume を同時に操作する必要があるが、サンプルではフラグのみ更新。
   * - SCV UI は `isThirdPartyOnHold` と `isCustomerOnHold` の組み合わせでラベルを切り替えるため、
   *   swap の場合は「第三者を保留」に固定している。
   */
  async swap(call1: PhoneCall, call2: PhoneCall): Promise<HoldToggleResult> {
    // ① 2 通話の情報をログ
    this.log('swap', { call1, call2 });
    // 2 本の通話を resolve して最新状態を確定させ、片方のみが on hold になるように返却
    return new HoldToggleResult({
      isThirdPartyOnHold: true,
      isCustomerOnHold: false,
      isCallMerged: false,
      calls: [this.resolveCall(call1), this.resolveCall(call2)],
    });
  }

  /**
   * 3 者以上の会議通話を開始した際に呼ばれ、isCallMerged を true に設定する。
   *
   * @param calls 連結対象の通話配列
   *   - Salesforce からは参加者順に渡ってくる。空配列の場合はモック通話を生成し UI 崩れを回避。
   * @returns HoldToggleResult
   *   - isCallMerged: true 固定。SCV の「会議通話」UI を有効にするフラグ。
   *
   * 実装ノート:
   * - 実際には PBX 側で conference bridge を作成する必要がある。ここでは UI に合図を送るのみ。
   * - `calls.length ? calls : [this.buildCall()]` としているのは、Salesforce 側が空配列を許容しないための安全策。
   * - TIP: 参加者が多い場合、UI 表示順の保証が必要なら calls 配列の並びを明示的に制御する。
   */
  async conference(calls: PhoneCall[]): Promise<HoldToggleResult> {
    // ① 参加予定の通話をログ
    this.log('conference', calls);
    // calls が空配列の場合、UI が崩れないようダミー通話を生成
    return new HoldToggleResult({
      isThirdPartyOnHold: false,
      isCustomerOnHold: false,
      isCallMerged: true,
      calls: calls.length ? calls : [this.buildCall()],
    });
  }

  /**
   * 追加参加者（コンサル/転送先）を呼び出す。isBlindTransfer が true の場合は即座に親通話終了扱い。
   * @param contact 追加する相手先。Contact#phoneNumber を PBX 呼び出しに利用する想定。
   * @param parentCall 親通話（現行の顧客対話）。callId を新しい通話通知に引き継ぐ。
   * @param isBlindTransfer 盲転送（顧客を待たせずに転送）かどうか。true なら initialCallHasEnded を設定。
   * @returns ParticipantResult Salesforce が CTI パネルで新しい参加者を表示するための情報。
   *
   * 実装ノート:
   * - ParticipantResult#initialCallHasEnded を true にすると Salesforce は親通話 UI をクローズし、
   *   完全転送扱いになる。ここで正しく制御しないと UI が二重表示になる。
   * - isBlindTransfer=false の場合、エージェントが consult 通話を行いながら顧客へ戻れるよう、
   *   親通話 callId を返し続ける必要がある。
   */
  async addParticipant(contact: Contact, parentCall: PhoneCall, isBlindTransfer: boolean): Promise<ParticipantResult> {
    // ① 呼び出し条件をログ
    this.log('addParticipant', { contact, parentCall, isBlindTransfer });
    // initialCallHasEnded を盲転送フラグに連動させ、UI に親通話終了を知らせる
    return new ParticipantResult({
      initialCallHasEnded: isBlindTransfer,
      callInfo: this.buildCallInfo(),
      phoneNumber: this.getPhoneNumber(contact),
      callId: this.getCallId(parentCall),
      contact,
    });
  }

  /**
   * ================================
   * 録音・デバイス・機能宣言フェーズ
   * ================================
   * - 通話中や初期化時に Salesforce から pauseRecording 等が呼ばれ、UI へ録音状態を反映する。
   * - さらに getAgentConfig / getVoiceCapabilities は CTI ペインがロードされるたびに実行されるため、
   *   実用実装ではブラウザの MediaDevice API と連携することを想定しておく。
   */
  /**
   * 通話録音の一時停止。録音一時停止フラグを立てて UI に伝播する。
   *
   * @returns RecordingToggleResult
   *   - isRecordingPaused: true。録音一時停止中のトーストやバッジ表示に使われる。
   *
   * 実装ノート:
   * - 通常は法的要件により録音停止理由やサーバー応答を記録する必要があるが、
   *   サンプルでは boolean フラグのみ保持している。
   * - 将来的に録音再開時刻などのメタデータが必要になった場合、このメソッドでタイムスタンプを記録すると良い。
   */
  async pauseRecording(): Promise<RecordingToggleResult> {
    // ① フラグ更新
    this.isRecordingPaused = true;
    // ② 操作ログ
    this.log('pauseRecording');
    // buildCallInfo ではなくフラグのみ返せば UI がトグルできる
    return new RecordingToggleResult({ isRecordingPaused: true });
  }

  /**
   * 録音再開。pauseRecording と対になる。
   *
   * @returns RecordingToggleResult
   *   - isRecordingPaused: false。録音再開を UI へ通知。
   *
   * 実装ノート:
   * - このメソッドを呼び出さずに通話を終了すると録音停止扱いが残ってしまうため、
   *   resetFlags でも isRecordingPaused を false に戻している。
   * - pause/resume の往復が頻発する環境では、コンプライアンスログとして回数や理由を記録する拡張余地がある。
   */
  async resumeRecording(): Promise<RecordingToggleResult> {
    // ① フラグ解除
    this.isRecordingPaused = false;
    // ② 操作ログ
    this.log('resumeRecording');
    // RecordingToggleResult で false を返し、録音中 UI を復帰
    return new RecordingToggleResult({ isRecordingPaused: false });
  }

  /**
   * エージェントごとのハード/ソフトフォン設定を返す。ここでは単一のモックデバイスのみ返却。
   *
   * @returns AgentConfigResult
   *   - phones: 利用可能な電話デバイス一覧。モックでは空配列。
   *   - selectedPhone: 現在選ばれているデバイス。defaultPhone を返し UI を安定させる。
   *   - speakerDeviceId / microphoneDeviceId: ブラウザの MediaDeviceId。ここではダミー文字列。
   *   - speaker/mic の ID を更新すると Salesforce 側で `navigator.mediaDevices.setSinkId` 等が呼ばれる。
   *
   * 実装ノート:
   * - 実環境ではブラウザの `navigator.mediaDevices.enumerateDevices()` 結果をキャッシュして返す。
   * - `selectedPhone.id` を Salesforce が保存するため、将来的に複数デバイスをサポートする際は
   *   ここで固有 ID を払い出す必要がある。
   */
  async getAgentConfig(): Promise<AgentConfigResult> {
    // ① 呼び出しログ
    this.log('getAgentConfig');
    // Service Cloud Voice が最初に読み込むデバイス設定。ここでは固定値を返却
    return new AgentConfigResult({
      phones: [],
      selectedPhone: this.defaultPhone,
      speakerDeviceId: 'default-speaker',
      microphoneDeviceId: 'default-microphone',
    });
  }

  /**
   * エージェントが電話デバイスを変更した際の保存 API。サンプルでは成功のみ返す。
   *
   * @param config Salesforce UI から送られる最新のデバイス設定
   *   - config.selectedPhone などが含まれる。ここでは永続化せずログのみ。
   * @returns GenericResult
   *   - success: true 固定。
   *
   * 実装ノート:
   * - ログに残すことで、後から実際の保存処理（ブラウザ localStorage 等）を実装する際の参考になる。
   * - エラーを返す場合は GenericResult.success=false として理由を記載すると Salesforce 側が通知を表示する。
   * - TIP: 実装を拡張する際は `selectedPhone` と `speakerDeviceId` をローカルストレージに保持し、
   *   次回 getAgentConfig で復元すると UX が向上する。
   */
  async setAgentConfig(config: AgentConfig): Promise<GenericResult> {
    // ① 受信した設定をログ
    this.log('setAgentConfig', config);
    // 実際には永続化が必要だが、モックのため success=true のみ返す
    return new GenericResult({ success: true });
  }

  /**
   * UI が表示可能な機能群を宣言する。False にした項目はボタンが無効化される。
   *
   * @returns VoiceCapabilitiesResult
   *   - hasMute / hasRecord / hasMerge など、各フラグが true の場合のみ該当ボタンが CTI パネルに表示される。
   *   - ここでは最小限の機能（ミュートのみ）を有効化し、他は実装対象外であることを示す。
   *   - isDialPadDisabled / isPhoneBookDisabled など disable 系フラグを true にすると UI 上のタブが非表示になる。
   *
   * 実装ノート:
   * - `hasSupervisorBargeIn` を true にしない限り Salesforce から supervisorBargeIn は呼ばれない。
   *   サンプルではハンドラーを用意しているが、実装状況に合わせてフラグを変更できる。
   * - `isPhoneBookDisabled: true` にしているため、SCV UI の電話帳タブはグレーアウトされる。
   *   機能を有効化する際は getPhoneContacts の実装を同時に強化する必要がある。
   * - TIP: `supportsMos` を true にすると通話品質指標 (Mean Opinion Score) の入力欄が表示される。
   */
  async getVoiceCapabilities(): Promise<VoiceCapabilitiesResult> {
    // ① 呼び出しログ
    this.log('getVoiceCapabilities');
    // UI 上の各アイコンを制御するフラグ群。未実装の機能は false
    return new VoiceCapabilitiesResult({
      hasMute: true,
      hasRecord: false,
      hasMerge: false,
      hasSwap: false,
      hasBlindTransfer: false,
      hasSignedRecordingUrl: false,
      supportsMos: false,
      hasSupervisorListenIn: false,
      hasSupervisorBargeIn: false,
      hasPhoneBook: false,
      hasGetExternalSpeakerDeviceSetting: false,
      hasSetExternalSpeakerDeviceSetting: false,
      hasGetExternalMicrophoneDeviceSetting: false,
      hasSetExternalMicrophoneDeviceSetting: false,
      canConsult: false,
      isDialPadDisabled: false,
      isHidSupported: false,
      isPhoneBookDisabled: true,
    });
  }

  /**
   * ================================
   * Wrap-up / 録音取得フェーズ
   * ================================
   * - endCall 後、Salesforce は wrapUpCall → getSignedRecordingUrl を順に呼び出し、
   *   その結果をもとにアフターワーク画面・録音プレビューを描画する。
   */
  /**
   * Wrap up（後処理）開始時にアクティブリストから通話を除去し、UI をすっきりさせる。
   * @param call 後処理対象の通話。callId を元に removeActiveCall を実施。
   * @returns void
   *
   * 実装ノート:
   * - Salesforce の wrap-up 画面は active call の数に応じてリスト表示されるため、
   *   終了済みの通話を残しておくと UI が再度 wrap-up を要求してしまう。
   * - 複数通話の wrap-up が並行するケースでも、callId をキーに removeActiveCall することで
   *   正しい通話だけが消えるよう担保している。
   */
  wrapUpCall(call: PhoneCall): void {
    // ① wrap-up 対象をログしておくと後続分析が容易
    this.log('wrapUpCall', call);
    // ② 後処理開始時は activeCalls から削除して UI の履歴を整理
    this.removeActiveCall(call);
    // ③ wrap-up 後に getSignedRecordingUrl → after work pane のフローへ進むため、ここでの削除が必須
  }

  /**
   * Salesforce に保存されている録音ファイルを外部から再生するための署名付き URL を発行する。
   * @param recordingUrl 既に発行済みの URL。null/空文字の際はモック URL を返す。
   * @param vendorCallKey 外部ベンダーでの通話キー。URL の一部としても利用。
   * @param callId Salesforce 側の通話 ID。応答に含め UI が紐付けを維持する。
   * @returns SignedRecordingUrlResult 期限付きの録音 URL 情報。
   *
   * 実装ノート:
   * - Partner Telephony では録音を外部システムに保存している前提のため、
   *   Salesforce がダウンロード可能な署名付き URL を要求してくる。
   * - duration を 0 にしているが、実際には録音秒数を返すと UI での表示がリッチになる。
   * - `vendorCallKey` は外部システム側の主キーであり、ベンダーコンソールへジャンプするリンクを組む際にも利用できる。
   */
  async getSignedRecordingUrl(
    recordingUrl: string,
    vendorCallKey: string,
    callId: string,
  ): Promise<SignedRecordingUrlResult> {
    // ① 依頼内容をログ
    this.log('getSignedRecordingUrl', { recordingUrl, vendorCallKey, callId });
    // 実システムでは署名サービスを呼ぶ。ここでは vendorCallKey を元にダミー URL を生成
    return new SignedRecordingUrlResult({
      success: true,
      url: recordingUrl || `https://example.invalid/recording/${vendorCallKey}`,
      duration: 0, // 録音秒数をここに設定すると UI のラベルに反映される
      callId, // Salesforce が録音再生 UI を該当通話に紐づけるために利用
    });
  }

  /**
   * ================================
   * 監督者フェーズ (Supervisor Interactions)
   * ================================
   * - Supervisor がエージェント通話を監視/割込みする際に Salesforce から呼ばれる。
   * - superviseCall → supervisorBargeIn / supervisorDisconnect の順序で繰り返し実行されるため、
   *   callId の整合性が特に重要。
   */
  /**
   * 監督者（スーパーバイザー）が通話をモニタリング開始する際のハンドラー。
   * @param supervisedCallInfo 監視対象通話のメタ情報。callId や参加者を含む。
   * @returns SuperviseCallResult 監督者用の PhoneCall。
   *
   * 実装ノート:
   * - superviseCall が呼ばれて初めて supervisorListen セッションが始まるため、
   *   ここで固有の callId を返さないと Salesforce 側で通話が追跡できなくなる。
   * - supervisedCallInfo には monitored agent の Salesforce userId 等も含まれるため、
   *   実装者はそれらを利用してアクセス制御を行うことができる。
   */
  async superviseCall(supervisedCallInfo: SupervisedCallInfo): Promise<SuperviseCallResult> {
    // ① 監督者リクエストをログ
    this.log('superviseCall', supervisedCallInfo);
    // 監督者専用の通話 ID を生成し、CONNECTED 状態にして返却
    return new SuperviseCallResult({
      call: this.buildCall({
        callId: this.getSupervisedCallId(supervisedCallInfo),
        state: Constants.CALL_STATE.CONNECTED,
      }),
    });
  }

  /**
   * 監督者が通話を離脱する際に呼ばれる。監督者用通話を ENDED に更新。
   * @param supervisedCallInfo 監視対象通話の識別子。
   * @returns SupervisorHangupResult 終了済みの通話一覧。
   *
   * 実装ノート:
   * - 監督者通話も activeCalls に混ぜて管理する実装が多いため、
   *   必要に応じて removeActiveCall を呼ぶ場所としても利用できる。
   * - 監督者向け callId を別 Namespace で管理している場合は、ここで prefix を付ける等の工夫が必要。
   */
  async supervisorDisconnect(supervisedCallInfo: SupervisedCallInfo): Promise<SupervisorHangupResult> {
    // ① 監督者離脱ログ
    this.log('supervisorDisconnect', supervisedCallInfo);
    // ENDED 状態の PhoneCall を配列で返し、監督者 UI を閉じさせる
    return new SupervisorHangupResult({
      calls: [
        this.buildCall({
          callId: this.getSupervisedCallId(supervisedCallInfo),
          state: Constants.CALL_STATE.ENDED,
        }),
      ],
    });
  }

  /**
   * 監督者が Barge-In（通話割り込み）した場合も CONNECTED 状態のモック通話を返す。
   * @param supervisedCallInfo 監視対象通話の識別子。
   * @returns SuperviseCallResult 割込み後の通話。
   *
   * 実装ノート:
   * - Supervisor が会話へ参加した扱いにするため、state は CONNECTED、かつ
   *   callId は superviseCall で払い出した値を再利用する。
   * - Barge-In 中はエージェント UI 側でも call が追加表示されるため、追加の publishEvent を
   *   投げる設計に拡張することもある（本サンプルでは割込み成功イベントのみ）。
   */
  async supervisorBargeIn(supervisedCallInfo: SupervisedCallInfo): Promise<SuperviseCallResult> {
    // ① 監督者割込みログ
    this.log('supervisorBargeIn', supervisedCallInfo);
    // Barge-In 後も CONNECTED 状態の通話を作成し、UI に割込み成功を通知
    return new SuperviseCallResult({
      call: this.buildCall({
        callId: this.getSupervisedCallId(supervisedCallInfo),
        state: Constants.CALL_STATE.CONNECTED,
      }),
    });
  }

  /**
   * ================================
   * イベント発火・状態管理ヘルパー
   * ================================
   * - 以下の private メソッドは publishEvent を用いて Salesforce のイベントバスへ通知を送りつつ、
   *   activeCalls Map やローカルの isMuted/isOnHold を同期する基盤層。
   * - PBX と連動する実プロダクトでもメソッド構成はほぼ共通になるため、
   *   どのメソッドが何を保証するかをコメントで細かく説明している。
   */
  /**
   * 単純なコンソール出力ラッパー。運用時は専用ロガーへ置換予定の箇所。
   * @param method 呼び出し元メソッド名。
   * @param payload 付随情報（任意）。
   */
  private log(method: string, payload?: unknown): void {
    // すべてのメソッドから同一フォーマットでログを吐き出し、デバッグしやすくする
    // NOTE: ここで wrap しておけば console 以外のロガー（Sentry 等）へ後から差し替え可能
    console.info(`[SampleTelephonyConnector] ${method}`, payload);
  }

  /**
   * アプリ読み込み後に擬似着信を遅延実行するタイマーを登録する。
   * 引数は無く、late binding された publishMockIncomingCall を setTimeout で呼ぶ。
   *
   * 実装ノート:
   * - 実際のシステムでは WebSocket / WebRTC イベントを購読しており、
   *   それらを受け取る前にダミーの着信を投げることで UI 動作確認を容易にしている。
   */
  private scheduleMockIncomingCall(): void {
    // ① setTimeout を用いて UI 起動直後に擬似着信が来たように演出
    setTimeout(() => {
      // ② 一定時間経過後に publishMockIncomingCall を実行
      this.publishMockIncomingCall();
    }, SampleTelephonyConnector.INCOMING_CALL_DELAY_MS);
  }

  /**
   * 実際の電話網の代わりに「着信開始」イベントを手動発火する。
   * publishEvent を通じて Salesforce 側の CTI パネルに通話開始を通知。
   *
   * 実装ノート:
   * - 発信者 / 受信者双方の Contact を埋めると UI で名前・番号が表示される。
   * - publishEvent は Promise を返すため、then/catch でログを出力して動作確認しやすくしている。
   * - `callAttributes.participantType` を INITIAL_CALLER にすると、endCall で優先的に切られる通話になる。
   * - `callInfo.callStateTimestamp` は UI の経過時間表示に利用されるため、現在時刻を設定。
   */
  private publishMockIncomingCall(): void {
    // 擬似的な inbound PhoneCall を生成
    // ① UI 表示用の inbound PhoneCall を生成
    const incomingCall = this.buildCall({
      callId: `mock-inbound-call-id-${Math.random().toString(36).substring(2)}`,
      callType: Constants.CALL_TYPE.INBOUND,
      state: Constants.CALL_STATE.RINGING,
      contact: this.defaultIncomingContact,
      fromContact: this.defaultIncomingContact,
      toContact: this.defaultContact,
      phoneNumber: this.defaultIncomingContact.phoneNumber,
      callAttributes: new PhoneCallAttributes({
        participantType: Constants.PARTICIPANT_TYPE.INITIAL_CALLER,
      }),
      callInfo: new CallInfo({
        isMuted: false,
        isOnHold: false,
        isRecordingPaused: false,
        callStateTimestamp: new Date(),
      }),
    });

    // ② activeCalls へ登録し、SCV イベント用 payload を準備
    const trackedCall = this.addActiveCall(incomingCall);
    const payload = new CallResult({ call: trackedCall });

    // Salesforce SCV のイベントバスへ CALL_STARTED を発行し、CTI パネルに着信を表示させる
    // registerLog=true にすることで Salesforce 側の Voice Logs にも履歴が残る
    publishEvent({
      eventType: Constants.VOICE_EVENT_TYPE.CALL_STARTED as 'CALL_STARTED',
      payload,
      registerLog: true,
    })
      .then(() => {
        this.log('incomingCallEventPublished', { callId: trackedCall.callId });
      })
      .catch((error: unknown) => {
        this.log('incomingCallEventFailed', error);
      });
  }

  /**
   * 発信後、数秒で通話が CONNECTED になるシナリオを再現する。
   * 実装では PBX のステータスが変化した時点で publishEvent を呼び出す想定。
   *
   * @param call 発信直後の通話。callId を保持したまま CONNECTED へ遷移させる。
   *
   * 実装ノート:
   * - PBX から「接続完了」通知を受けたタイミングで publishEvent を叩くのが本番運用。
   *   ここでは setTimeout で遅延させ、UI の遷移を体感できるようにしている。
   */
  private scheduleCallConnectedEvent(call: PhoneCall): void {
    setTimeout(() => {
      // ① activeCalls を CONNECTED 状態に更新
      const connectedCall = this.createConnectedCall(call);
      console.log('connected Call', connectedCall);
      const payload = new CallResult({ call: connectedCall });

      // 発信通話が CONNECTED になったことを Service Cloud Voice に伝播
      publishEvent({
        eventType: Constants.VOICE_EVENT_TYPE.CALL_CONNECTED as 'CALL_CONNECTED',
        payload,
        registerLog: true, // Salesforce の Voice Logs にも記録されるようにする
      })
        .then(() => {
          // ② イベント配信成功をログ
          this.log('callConnectedEventPublished', { callId: call.callId });
        })
        .catch((error: unknown) => {
          // ③ 失敗時もエラーログを残す
          this.log('callConnectedEventFailed', error);
        });
    }, SampleTelephonyConnector.CALL_CONNECTED_DELAY_MS);
  }

  /**
   * 通話を CONNECTED 状態に上書きした PhoneCall を作成し、activeCalls を更新する。
   *
   * @param call 基にする通話。activeCalls に存在しない場合はそのまま使用。
   * @returns PhoneCall CONNECTED 状態へアップデートした結果。
   *
   * 実装ノート:
   * - Salesforce は toContact が undefined の場合に UI へ正しく表示できないため、
   *   trackedCall.toContact がなければ contact を流用して穴埋めしている。
   */
  private createConnectedCall(call: PhoneCall): PhoneCall {
    const trackedCall = this.getActiveCall(call) ?? call;
    const toContact = (trackedCall.toContact as Contact | undefined) ?? trackedCall.contact;
    const callInfo = (trackedCall.callInfo as CallInfo | undefined) ?? this.buildCallInfo();

    // state, callInfo を CONNECTED 用に上書きした新しい PhoneCall を activeCalls に保存
    return this.addActiveCall(
      new PhoneCall({
        callId: trackedCall.callId,
        callType: trackedCall.callType,
        callSubtype: trackedCall.callSubtype,
        contact: trackedCall.contact,
        fromContact: trackedCall.fromContact,
        toContact,
        state: Constants.CALL_STATE.CONNECTED,
        phoneNumber: trackedCall.phoneNumber,
        callAttributes: trackedCall.callAttributes,
        reason: trackedCall.reason,
        callInfo: new CallInfo({
          isMuted: callInfo.isMuted,
          isOnHold: false,
          isRecordingPaused: callInfo.isRecordingPaused,
          callStateTimestamp: new Date(), // CONNECTED になった瞬間の時刻を記録
        }),
      }),
    );
  }

  /**
   * isMuted / isOnHold / isRecordingPaused をまとめて CallInfo 化するヘルパー。
   *
   * @returns CallInfo 現在の UI 状態を示す構造体。
   *
   * 実装ノート:
   * - CallInfo.callStateTimestamp など他プロパティが必要になったらここに集約する。
   *   そうすることで全通話の state 表示が同期しやすくなる。
   */
  private buildCallInfo(): CallInfo {
    // 現在のローカルフラグを CallInfo に詰め替えるだけの単純なマッピング
    return new CallInfo({
      isOnHold: this.isOnHold,
      isMuted: this.isMuted,
      isRecordingPaused: this.isRecordingPaused,
      // callStateTimestamp は必要に応じて個別メソッドで上書きする（例: createConnectedCall）
    });
  }

  /**
   * PhoneCall を簡潔に組み立てるためのファクトリ関数。
   * 引数を省略するとデフォルトのエージェント/顧客情報を自動で埋める。
   * @param overrides Salesforce から受け取った差分。省略プロパティはデフォルトを使用。
   * @returns PhoneCall 構築済みオブジェクト。
   *
   * 実装ノート:
   * - 通話種別や参加者を個別に指定しなくてもモックが成立するよう、
   *   defaultContact や isOnHold 状態を活用して合理的なデフォルトを設定している。
   * - `reason` は wrap-up 時に Salesforce が通話終了理由として表示するため、
   *   実装者は PBX からの切断コードをここにマッピングできる。
   */
  private buildCall(overrides: PhoneCallInit = {}): PhoneCall {
    // overrides に指定があればそれを優先し、無ければデフォルト連絡先を採用
    return new PhoneCall({
      callId: overrides.callId ?? 'mock-call-id',
      callType: overrides.callType ?? Constants.CALL_TYPE.INBOUND,
      callSubtype: overrides.callSubtype ?? Constants.CALL_SUBTYPE.WEB_RTC,
      contact: overrides.contact ?? this.defaultContact,
      fromContact: overrides.fromContact ?? this.defaultContact,
      toContact: overrides.toContact ?? overrides.contact ?? this.defaultContact,
      state: overrides.state ?? (this.isOnHold ? Constants.CALL_STATE.TRANSFERRING : Constants.CALL_STATE.CONNECTED),
      phoneNumber: overrides.phoneNumber ?? this.defaultContact.phoneNumber,
      callInfo: overrides.callInfo ?? this.buildCallInfo(),
      callAttributes: overrides.callAttributes,
      reason: overrides.reason,
    });
  }

  /**
   * 渡された通話 ID から activeCalls を引き、必要に応じてオーバーライドして再登録する。
   * @param call Salesforce から渡された PhoneCall。callId を主キーとして参照。
   * @param overrides 強制的に変更したい項目（call state など）。
   * @returns PhoneCall 最新値で上書きされた呼び出し結果。
   *
   * 実装ノート:
   * - SCV は毎回最新の PhoneCall 全体を受け取りたい仕様のため、
   *   局所的な state 変更でも buildCall を通して完全なオブジェクトを返す。
   * - overrides の merge 順序は「既存値 → overrides」。既存値を完全コピーした上で
   *   一部だけ上書きすることで、CallResult の欠損を防いでいる。
   */
  private resolveCall(call?: PhoneCall, overrides: PhoneCallInit = {}): PhoneCall {
    // ① callId を元に activeCalls から現在の通話を取得
    const trackedCall = this.getActiveCall(call);
    // ② 既存通話（trackedCall）を CallInit に変換し、上書き指定の overrides を合成
    const resolved = this.buildCall({
      ...this.toCallInit(trackedCall ?? call),
      ...overrides,
    });
    // ③ 更新済みの通話を activeCalls に再登録し、常に最新状態を返す
    return this.addActiveCall(resolved);
  }

  /**
   * 通話終了時にミュート/保留/録音停止状態を初期化する。
   * - いずれかのフラグが true のまま次の通話へ入ると UI 表示が矛盾するため必須。
   */
  private resetFlags(): void {
    // 通話終了後は UI 状態を初期化して次の通話へ影響が出ないようにする
    this.isMuted = false;
    this.isOnHold = false;
    this.isRecordingPaused = false;
  }

  /**
   * activeCalls マップへ安全に追加する。モック ID の場合はノイズ防止のため登録しない。
   * @param call 追跡対象の通話。
   * @returns PhoneCall 登録後の同一インスタンス。
   *
   * 実装ノート:
   * - Salesforce は callId='mock-call-id' のような仮 ID を受け取ると履歴に残してしまうため、
   *   実 ID が払い出されてから登録することで UI をシンプルに保つ。
   * - Map の set は既存値を置き換えるため、同じ callId に対して複数回呼び出しても常に最新状態が保持される。
   */
  private addActiveCall(call: PhoneCall): PhoneCall {
    if (call.callId && call.callId !== 'mock-call-id') {
      // 生成した通話を通話 ID をキーにメモリへ保存
      this.activeCalls.set(call.callId, call);
    }
    // TIP: Map#set は参照をそのまま保持するため、call オブジェクトを mutate すると activeCalls 内も更新される点に注意
    return call;
  }

  /**
   * 通話 ID をキーに activeCalls から削除し、削除できた実体を返す。
   * @param call 削除対象。callId が undefined の場合は null を返却。
   * @returns PhoneCall | null 実際に削除できた通話、もしくは null。
   *
   * 実装ノート:
   * - remove 成功時に実体を返しているのは、HangupResult などでそのまま UI へ返却できるようにするため。
   */
  private removeActiveCall(call?: PhoneCall): PhoneCall | null {
    // ① callId 抽出。無ければ null を返して終了
    const callId = call?.callId;
    if (callId === undefined) {
      return null;
    }
    // ② Map から該当通話を取得
    const activeCall = this.activeCalls.get(callId);
    if (activeCall === undefined) {
      return null;
    }
    // ③ 追跡対象から削除し、呼び出し元に削除前の通話を返す
    this.activeCalls.delete(callId);
    return activeCall;
  }

  /**
   * activeCalls から通話 ID で検索するユーティリティ。
   * @param call 探索の手がかりとなる PhoneCall。callId のみ使用。
   * @returns PhoneCall | undefined 見つかった通話。
   *
   * 実装ノート:
   * - callId が undefined の場合は undefined を返し、呼び出し側で buildCall を使って補完する想定。
   */
  private getActiveCall(call?: PhoneCall): PhoneCall | undefined {
    const callId = call?.callId;
    if (!callId) {
      return undefined;
    }
    // callId があれば activeCalls から直接取得
    // NOTE: 非同期イベントが競合する場合でも Map からの参照は O(1) で行われる
    return this.activeCalls.get(callId);
  }

  /**
   * 参加者タイプが INITIAL_CALLER の通話を探索し、終話時に優先的に終了させるために使用。
   * @returns PhoneCall | undefined 見つかった場合は該当通話。
   *
   * 実装ノート:
   * - consult → transfer のフローでは INITIAL_CALLER が顧客を指すため、
   *   この通話を落とすことで wrap-up が顧客側に紐づく。
   */
  private getInitialCallerActiveCall(): PhoneCall | undefined {
    for (const activeCall of this.activeCalls.values()) {
      const callAttributes = activeCall.callAttributes as PhoneCallAttributes | undefined;
      if (callAttributes?.participantType === Constants.PARTICIPANT_TYPE.INITIAL_CALLER) {
        // INITIAL_CALLER を見つけ次第返す。終話時に優先して削除したい
        return activeCall;
      }
    }
    return undefined;
  }

  /**
   * PhoneCall → PhoneCallInit へ変換し、スプレッド演算子で再利用しやすくする。
   * @param call 変換元 PhoneCall。
   * @returns PhoneCallInit CallResult を組み立てる際の材料。
   *
   * 実装ノート:
   * - TelephonyConnector では partial オブジェクトを扱うシーンが多いため、
   *   ここで undefined 防止をしておくと呼び出し側が簡潔になる。
   */
  private toCallInit(call?: PhoneCall): PhoneCallInit {
    if (!call) {
      return {};
    }
    // PhoneCall が持つプロパティを素直にコピーし、buildCall へ渡しやすい形に揃える
    return {
      callId: call.callId,
      callType: call.callType,
      callSubtype: call.callSubtype,
      contact: call.contact,
      fromContact: call.fromContact,
      toContact: call.toContact,
      state: call.state,
      phoneNumber: call.phoneNumber,
      callInfo: call.callInfo,
      callAttributes: call.callAttributes,
      reason: call.reason,
    };
  }

  /**
   * Contact に電話番号が無い場合でも UI が壊れないようフォールバック番号を返す。
   * @param contact 電話番号を取得したい Contact。
   * @returns string 電話番号（フォールバックを含む）。
   *
   * 実装ノート:
   * - Salesforce のダイヤルパッドは undefined を許容しないため、fallback を返して例外を防ぐ。
   */
  private getPhoneNumber(contact?: Contact): string {
    // Contact が undefined の場合は defaultContact の電話番号を利用
    return contact?.phoneNumber ?? this.defaultContact.phoneNumber;
  }

  /**
   * Salesforce 側で通話 ID が未確定のケースに備えてモック ID を返す。
   * @param call 通話 ID を確認したい PhoneCall。
   * @returns string callId もしくはモック ID。
   *
   * 実装ノート:
   * - 呼び出し元は戻り値をそのままレスポンスに含めるため、空文字を返さないことが重要。
   */
  private getCallId(call?: PhoneCall): string {
    // callId が決まっていない場合でも 'mock-call-id' を返すことで UI を破綻させない
    return call?.callId ?? 'mock-call-id';
  }

  /**
   * 監督者用の通話 ID を抽出。未指定時はモック ID を使用。
   * @param info SupervisedCallInfo 監督中の通話情報。
   * @returns string 監督者通話の ID。
   *
   * 実装ノート:
   * - 監督者関連の API では callId が一致しないと Salesforce がイベントを結び付けられないため、
   *   ここで一元的にフォールバック値を管理する。
   */
  private getSupervisedCallId(info?: SupervisedCallInfo): string {
    // supervisedCallInfo が undefined のケースも考慮し、安定したダミー ID を返す
    return info?.callId ?? 'mock-supervised-call';
  }
}

interface PhoneCallInit {
  /** Salesforce → PBX → Salesforce 間で PhoneCall を部分更新したいときに使う補助インターフェース。 */
  /** 通話を一意に識別する ID。未指定時はモック ID が使用される。 */
  callId?: string;
  /** INBOUND / OUTBOUND などの種類。UI のバッジ表示に影響。 */
  callType?: string;
  /** WEB_RTC や PSTN などのサブタイプ。 */
  callSubtype?: string;
  /** UI に表示するメインの Contact。 */
  contact?: Contact;
  /** 発信元 Contact。caller ID 表示に使用。 */
  fromContact?: Contact;
  /** 発信先 Contact。転送や会議で利用。 */
  toContact?: Contact;
  /** 現在の通話状態（RINGING/CONNECTED/ENDED 等）。 */
  state?: string;
  /** 呼び出し対象の電話番号。 */
  phoneNumber?: string;
  /** ミュート/保留/録音停止などの付随情報。 */
  callInfo?: CallInfo;
  /** 参加者タイプなど追加属性。 */
  callAttributes?: PhoneCallAttributes;
  /** 終話理由や転送理由など任意の文字列。 */
  reason?: string;
}
