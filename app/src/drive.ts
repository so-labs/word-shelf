// クラウド連携の親玉（ハブ）です。同期先ごとの認証やAPIの違いは
// drive-<プロバイダ>.ts 側に閉じ込め、画面（App.tsx）はこのファイルの
// 関数だけを使います。
// 同期先にできるのは常に1つだけ（排他利用）です。切り替えるときは、
// 先に今の同期先との接続を解除します。
// 接続解除はアプリ側で切るだけです。プロバイダ側の認可（連携）や
// クラウド上のファイル、端末に残した認証情報には触れないため、
// 繋ぎ直したら即座に使えます。本当の意味での連携解除は、利用者が
// プロバイダ側の設定（連携済みアプリの管理）から行います。
import { googleDriveProvider } from "./drive-google";
import { dropboxProvider, handleDropboxAuthRedirect } from "./drive-dropbox";

/** 同期先プロバイダの識別子 */
export type CloudProviderId = "google-drive" | "dropbox";

/** 保存対象のファイル1件分です */
export interface CloudSaveFile {
  name: string;
  body: Blob;
}

/** 同期先プロバイダが満たすインターフェース */
export interface CloudProvider {
  readonly id: CloudProviderId;
  /** 画面に表示する名前（例: Google Drive） */
  readonly label: string;
  /** 利用に必要な設定（環境変数など）が揃っているかどうか */
  isConfigured(): boolean;
  /** この端末で接続済み（保存済みの認証情報が使える）かどうか */
  isConnected(): boolean;
  /** 接続する（必要なら認証画面が出る）。認証情報はブラウザ内に保存する */
  connect(): Promise<void>;
  /**
   * この端末での接続を解除する（アプリ側のみ）。
   * プロバイダ側の認可やクラウド上のファイル、端末に残した認証情報には
   * 触れないため、繋ぎ直したらそのまま使える。
   */
  disconnect(): void;
  /** 接続中アカウントの控え（Google のメールアドレス。ない場合は null） */
  accountHint(): string | null;
  /** クラウド上の正本を開き、内容を文字列で返す */
  openMaster(): Promise<string>;
  /**
   * 正本とIME用ファイルをクラウドへ保存する。正本は保存前に競合を
   * 確認し、競合していれば CloudConflictError を投げる（force のときは
   * 確認を省いて上書きする）。
   */
  saveFiles(files: CloudSaveFile[], options: { force?: boolean }): Promise<void>;
  /** このプロバイダの競合確認の控えを消す（クラウド以外から開いたとき用） */
  clearBaseline(): void;
}

// 競合が見つかったときに投げるエラーです。UI側はこれを受けて、
// クラウド側の更新日時を示して上書きするか確認します。
export class CloudConflictError extends Error {
  readonly remoteModifiedTime: string;
  constructor(providerLabel: string, remoteModifiedTime: string) {
    super(`${providerLabel}上の正本が、開いた後に変更されています。`);
    this.name = "CloudConflictError";
    this.remoteModifiedTime = remoteModifiedTime;
  }
}

// 利用者が認証を途中でやめたときに投げるエラーです。失敗ではないため、
// UI側はエラー表示を出さず、接続を始める前の状態に戻します。
export class CloudAuthCancelledError extends Error {
  constructor(message = "認証がキャンセルされました。") {
    super(message);
    this.name = "CloudAuthCancelledError";
  }
}

export const MASTER_FILE_NAME = "DictionaryMaster.tsv";

// プロバイダの一覧は、モジュールの読み込み順に左右されないよう、
// 使うときに組み立てます（各プロバイダのモジュールがこのファイルを
// 型とエラーのために参照しているため）。
function allProviders(): CloudProvider[] {
  return [googleDriveProvider, dropboxProvider];
}

/** 設定が揃っていて利用できるプロバイダの一覧です */
export function configuredProviders(): CloudProvider[] {
  return allProviders().filter((provider) => provider.isConfigured());
}

export function cloudProviderById(id: CloudProviderId): CloudProvider {
  return id === "dropbox" ? dropboxProvider : googleDriveProvider;
}

// ---------- 有効なプロバイダの選択 ----------
const ACTIVE_PROVIDER_KEY = "word-shelf:cloud-provider";

/** 有効なプロバイダの識別子（なければ null） */
export function getActiveCloudProviderId(): CloudProviderId | null {
  try {
    const value = localStorage.getItem(ACTIVE_PROVIDER_KEY);
    return value === "google-drive" || value === "dropbox" ? value : null;
  } catch {
    return null;
  }
}

function setActiveCloudProviderId(id: CloudProviderId | null): void {
  try {
    if (id === null) localStorage.removeItem(ACTIVE_PROVIDER_KEY);
    else localStorage.setItem(ACTIVE_PROVIDER_KEY, id);
  } catch {
    // 選択を保存できなくても、今回のセッションでは続けられます
  }
}

/** 有効なプロバイダ（なければ null） */
export function activeCloudProvider(): CloudProvider | null {
  const id = getActiveCloudProviderId();
  return id === null ? null : cloudProviderById(id);
}

/**
 * 指定したプロバイダを有効にして接続します。Dropbox は認証ページへ
 * 遷移するため、戻ってきたときに有効なプロバイダが分かるよう、接続の
 * 前に選択を記録します（接続に失敗した場合は選択を取り消します。
 * 遷移した場合はこの処理自体が中断されるため、影響しません）。
 */
export async function cloudConnect(id: CloudProviderId): Promise<void> {
  const provider = cloudProviderById(id);
  setActiveCloudProviderId(id);
  try {
    await provider.connect();
  } catch (error) {
    setActiveCloudProviderId(null);
    throw error;
  }
}

/** 有効なプロバイダとの接続を解除します（アプリ側のみ）。 */
export function cloudDisconnect(): void {
  activeCloudProvider()?.disconnect();
  setActiveCloudProviderId(null);
}

/** 有効なプロバイダに接続済みかどうか */
export function cloudIsConnected(): boolean {
  return activeCloudProvider()?.isConnected() ?? false;
}

/** 有効なプロバイダの接続中アカウントの控え（なければ null） */
export function cloudAccountHint(): string | null {
  return activeCloudProvider()?.accountHint() ?? null;
}

/** 有効なプロバイダ上の正本を開きます */
export async function cloudOpenMaster(): Promise<string> {
  const provider = activeCloudProvider();
  if (!provider) throw new Error("クラウドに接続されていません。");
  return provider.openMaster();
}

/** 有効なプロバイダへ、正本とIME用ファイルを保存します */
export async function cloudSaveFiles(
  files: CloudSaveFile[],
  options: { force?: boolean } = {},
): Promise<void> {
  const provider = activeCloudProvider();
  if (!provider) throw new Error("クラウドに接続されていません。");
  return provider.saveFiles(files, options);
}

/** クラウド以外から開いたセッションでは、有効なプロバイダの競合確認の控えを引き継ぎません */
export function clearActiveProviderBaseline(): void {
  activeCloudProvider()?.clearBaseline();
}

/**
 * クラウドの認証ページから戻ってきた場合の処理です（Dropbox のリダイレクト
 * 方式用。それ以外は null を返します）。
 */
export async function handleCloudAuthRedirect(): Promise<
  | { status: "connected" }
  | { status: "cancelled" }
  | { status: "error"; message: string }
  | null
> {
  return handleDropboxAuthRedirect();
}
