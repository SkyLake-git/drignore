# drignore

**drignore** は、Google Drive API v3 でローカルフォルダと Google ドライブを同期しつつ、`.gitignore` 互換の Glob パターンおよび**正規表現**で同期対象をフィルタリングできる Windows 向けデスクトップアプリです。

**Electron（内蔵 Chromium）＋ Node.js 標準機能** で実装しているため、Microsoft Edge / WebView2 や Python / PyInstaller に一切依存せず、公式 Google ドライブ風のモダンな Material 3 WebUI とタスクトレイ常駐 UX を実現しています。

## 主な機能

- **公式 Google ドライブ風の Electron WebUI ＋ タスクトレイ常駐**
  - 内蔵 Chromium によるモダンな Material 3 UI（Microsoft Edge / WebView2 非依存）
  - Windows タスクトレイ常駐（状態別アイコン切替、×ボタンでトレイへ最小化、クリックで右下タスクバー付近に表示）
  - ストレージ使用量バー、一時停止／再開、手動同期、2ペイン構成の環境設定モーダル、ネイティブフォルダ選択ダイアログを搭載
- **`.gitignore` 構文 + 正規表現フィルタ（`.drignore`）**
  - `node_modules/`、`*.tmp`、`**/*.log`、`!important.log` などの `.gitignore` 互換構文
  - `re:<正規表現>` および `/<正規表現>/i` による正規表現フィルタ（`!re:...` で再包含も可能）
  - 同期フォルダ内の階層 `.drignore` と `.gitignore`（自動読み込み切替可）に対応
  - UI 内の**リアルタイム フィルタテスト**で入力と同時に除外判定・一致ルールを表示
- **Google Drive API v3 同期**
  - 双方向同期（3-way マージ＋競合解決ポリシー）／アップロードのみ／ダウンロードのみ
  - MD5 チェックサム比較、ドライランモード、ゴミ箱移動（完全削除回避）、Windows スタートアップ登録に対応

## 使い方（リリース版）

1. [Releases](https://github.com/SkyLake-git/drignore/releases) から `drignore-v0.4.0-windows-x64.zip` をダウンロードして展開し、`drignore.exe` を起動します。
2. [Google Cloud Console](https://console.cloud.google.com/) で Google Drive API を有効化し、「デスクトップ アプリ」用の OAuth クライアント ID（`credentials.json`）を作成して保存します。
3. 右上の `⚙`（環境設定）→ **Google アカウント** から `credentials.json` を指定してログインします。
4. **マイ パソコン** から同期するローカルフォルダと Drive フォルダを追加して保存すると同期が始まります。

## 開発・ビルド

```powershell
npm install
npm test
npm start

# Windows x64 パッケージ生成 (dist/drignore-win32-x64/drignore.exe)
npm run build:win
```

## ライセンス

MIT License
