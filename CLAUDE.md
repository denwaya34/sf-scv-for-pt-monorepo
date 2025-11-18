# CLAUDE.md



This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Primary Directive

- Think in English, interact with the user in Japanese.

## プロジェクト概要

技術書典19「Salesforce Service Cloud Voice for Partner Telephony 開発入門」のサンプルコードリポジトリ。Salesforce Service Cloud Voice (SCV) の Partner Telephony 実装を提供する。

## モノレポ構成

pnpm + Turborepo を使用した 2 アプリケーション構成：

```
apps/
├── sf-scv-app/          # Salesforce DX プロジェクト (Apex + LWC)
└── vite-sf-scv-app/     # React + Vite 開発サーバー (Telephony Connector UI)
```

### 必須環境

- **Node.js**: >= 18
- **パッケージマネージャー**: pnpm 10.22.0
- **Salesforce CLI**: sf コマンド必須

## 開発コマンド

### モノレポレベル（ルートディレクトリ）

### sf-scv-app (Salesforce)

```bash
# スクラッチ組織作成
sf org create scratch -f config/project-scratch-def.json -a sf-scv-app -y 30 -d

# スクラッチ組織を開く
pnpm sf-scv-app:sf:open

# Salesforce へデプロイ
pnpm sf-scv-app:sf:deploy

# LWC ユニットテスト実行
cd apps/sf-scv-app
pnpm test

# LWC テスト（watch モード）
pnpm test:unit:watch

# LWC テスト（カバレッジ）
pnpm test:unit:coverage

# コードフォーマット
pnpm prettier

# lint
pnpm lint
```

### vite-sf-scv-app (React + Vite)

```bash
# 開発サーバー起動（HTTPS、localhost:5173）
pnpm vite-sf-scv-app:dev

# または
cd apps/vite-sf-scv-app
pnpm dev

# プロダクションビルド
pnpm build

# lint
pnpm lint
```

## アーキテクチャ

### 2層統合アーキテクチャ

このプロジェクトは Salesforce SCV の Partner Telephony を実装するため、以下の 2 層で構成される：

#### 1. Salesforce 側 (`sf-scv-app`)

**役割**: Partner Connector API の実装

- **統合クラス**: `SampleIntegrationImpl.cls`
  - 7 つの service_cloud_voice インターフェースを実装：
    - `PartnerConnector`: パートナー接続
    - `RecordingMediaProvider`: 通話録音メディア提供
    - `TransferDestinationProvider`: 転送先キュー提供
    - `PartnerSSO`: SAML SSO 設定
    - `UserSyncing`: ユーザー同期
    - `KeyProvider`: 公開鍵提供
    - `PhoneNumberProvider`: 電話番号リスト提供

- **ConversationVendorInformation**: `samplecc.ConversationVendorInformation-meta.xml`
  - `connectorUrl`: Vite 開発サーバーの URL (`https://localhost:5173/index.html`)
  - `integrationClass`: Apex 統合クラス名
  - `vendorType`: `ServiceCloudVoicePartner`
  - 各種機能フラグの設定

#### 2. Web UI 側 (`vite-sf-scv-app`)

**役割**: Telephony Connector UI の実装

- **VendorConnector**: `SampleVendorConnector`
  - `@salesforce/scv-connector-base` の `VendorConnector` を継承
  - ベンダー固有のロジックを実装

- **TelephonyConnector**: `SampleTelephonyConnector`
  - `@salesforce/scv-connector-base` の `TelephonyConnector` を継承
  - 電話システムとの通信ロジックを実装

### 統合フロー

```
Salesforce Org
  ↓ (ConversationVendorInformation で connectorUrl 参照)
  ↓
HTTPS 開発サーバー (localhost:5173)
  ↓ (VendorConnector / TelephonyConnector)
  ↓
Partner Telephony System (外部電話システム)
```

### CSP Trusted Site

`localhost:5173` が CSP Trusted Site として登録されており、Salesforce から HTTPS 経由でアクセス可能。

## 重要な技術仕様

### Vite 設定の特殊事項

- **Vite オーバーライド**: `vite` を `rolldown-vite@7.2.5` でオーバーライド（高速ビルド）
- **HTTPS 必須**: `devcert` で自己署名証明書を自動生成し、localhost:5173 で HTTPS サーバーを起動
- **strictPort**: ポート 5173 固定（ConversationVendorInformation の connectorUrl と一致必須）

### Salesforce プロジェクト設定

- **namespace**: `denwayabook`
- **sourceApiVersion**: `64.0`
- **packageDirectories**: `force-app` のみ

## 開発ワークフロー

1. **Salesforce 環境準備**:
   ```bash
   sf org create scratch -f config/project-scratch-def.json -a sf-scv-app -y 30 -d
   pnpm sf-scv-app:sf:deploy
   ```

2. **Vite 開発サーバー起動**:
   ```bash
   pnpm vite-sf-scv-app:dev
   ```

3. **Salesforce から接続**:
   - Service Cloud Voice 設定で Partner Telephony を選択
   - `https://localhost:5173/index.html` が自動的にロードされる

4. **開発・デバッグ**:
   - **Apex 側**: `SampleIntegrationImpl.cls` を編集してデプロイ
   - **UI 側**: `sample-vendor-connector.ts` / `sample-telephony-connector.ts` を編集（HMR で即座に反映）

## コード編集時の注意点

### Apex クラス編集時

- `SampleIntegrationImpl.cls` は 7 つのインターフェースを実装しているため、すべてのメソッドシグネチャを維持する必要がある
- Salesforce へのデプロイ後に Service Cloud Voice の設定を更新する必要がある場合がある

### ConversationVendorInformation 編集時

- `connectorUrl` を変更した場合、Vite の開発サーバー設定（ポート番号）と一致させる
- `integrationClass` は Apex クラス名と正確に一致させる

### Connector クラス編集時

- `@salesforce/scv-connector-base` の API に準拠する
- HTTPS 環境でのみ動作するため、開発時も必ず HTTPS を使用する
