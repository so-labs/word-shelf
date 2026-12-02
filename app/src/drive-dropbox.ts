// Dropbox 連携です（drive.ts の CloudProvider 実装）。
// 保存先は Dropbox のアプリフォルダ（このアプリ専用のフォルダ）で、正本と
// IME用ファイルをそのままの形で置きます。アプリフォルダは Dropbox 上に
// 通常のフォルダとして表示されるため、利用者自身が中身を確認でき、
// Excel など他のツールからも同じファイルにアクセスできます。
// 認証は PKCE 方式の認可コードフロー（token_access_type=offline）で、
// リフレッシュトークンが得られるため、初回連携後は認証画面なしに
// アクセストークン（約4時間）を自動更新できます。サーバーもクライアント
// シークレットも使いません。App キーは公開情報ですが、Google のクライアント
// IDと同様にコードには書かず、環境変数 VITE_DROPBOX_APP_KEY から読み込み
// ます（本番はGitHub ActionsのVariables、ローカルは app/.env.local）。
// リフレッシュトークンはブラウザ内に保存し、接続を解除しても消しません
// （解除はアプリ側だけのもので、繋ぎ直したら即座に使えるようにするため。
// 連携自体の取り消しは、利用者が Dropbox 側の設定から行います）。
import {
  CloudConflictError,
  MASTER_FILE_NAME,
  type CloudProvider,
  type CloudSaveFile,
} from "./drive";

const DROPBOX_APP_KEY: string = import.meta.env?.VITE_DROPBOX_APP_KEY ?? "";
const API_BASE = "https://api.dropboxapi.com";
const CONTENT_BASE = "https://content.dropboxapi.com";
const REFRESH_TOKEN_KEY = "word-shelf:dropbox-refresh-token";
const TOKEN_KEY = "word-shelf:dropbox-token";
const BASELINE_KEY = "word-shelf:dropbox-baseline";
// PKCE の検証子は、認証ページへ遷移して戻ってくるまでの間だけ必要です。
// 同じタブの遷移では保持される sessionStorage に置きます。
const VERIFIER_KEY = "word-shelf:dropbox-code-verifier";

// ---------- PKCE ----------
function base64UrlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function generateCodeVerifier(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

// テストから検証できるよう公開しています（RFC 7636 のテストベクトル）。
export async function codeChallengeOf(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64UrlEncode(new Uint8Array(digest));
}

/** 認可時の redirect_uri（登録済みのものと完全一致させるため、開いているページの origin + pathname を使う） */
function redirectUri(): string {
  return `${window.location.origin}${window.location.pathname}`;
}

// ---------- 競合確認の基準（ベースライン） ----------
// Dropboxから正本を開いた時点（または保存した時点）のファイルID・版（rev）・
// 更新日時を控えておき、次に保存する前に、Dropbox側がその後変わっていないか
// 比べます。アップロード時は rev も条件に使うため、控えに含めます。
export interface DropboxBaseline {
  id: string;
  rev: string;
  updatedAt: string;
}

export function isDropboxBaseline(value: unknown): value is DropboxBaseline {
  if (typeof value !== "object" || value === null) return false;
  const base = value as Partial<DropboxBaseline>;
  return (
    typeof base.id === "string" &&
    typeof base.rev === "string" &&
    typeof base.updatedAt === "string"
  );
}

function loadDropboxBaseline(): DropboxBaseline | null {
  try {
    const raw = localStorage.getItem(BASELINE_KEY);
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    return isDropboxBaseline(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function saveDropboxBaseline(base: DropboxBaseline): void {
  try {
    localStorage.setItem(BASELINE_KEY, JSON.stringify(base));
  } catch {
    // 控えが保存できなくても、今回の保存自体は完了として扱います
  }
}

function clearDropboxBaseline(): void {
  try {
    localStorage.removeItem(BASELINE_KEY);
  } catch {
    // 消せなくても実害はありません
  }
}

// 保存前の競合判定です。Google Drive版と同じ考え方で、控えがないのに
// Dropbox側に正本がある場合も、上書きになるので競合として扱います。
export function detectDropboxConflict(
  baseline: DropboxBaseline | null,
  remote: { id: string; updatedAt: string } | null,
): boolean {
  if (remote === null) return false;
  if (baseline === null) return true;
  return baseline.id !== remote.id || baseline.updatedAt !== remote.updatedAt;
}

// ---------- トークン管理 ----------
let accessToken: string | null = null;
let accessTokenExpiresAt = 0;

function loadRefreshToken(): string | null {
  try {
    return localStorage.getItem(REFRESH_TOKEN_KEY);
  } catch {
    return null;
  }
}

// 保存したアクセストークンの読み書きです。開き直しても有効期限内なら
// リフレッシュを省くため、トークンと有効期限を localStorage に持ちます
// （壊れた値は無いものとして扱います）。
function loadStoredToken(): { token: string; expiresAt: number } | null {
  try {
    const raw = localStorage.getItem(TOKEN_KEY);
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as { token?: unknown; expiresAt?: unknown };
    if (typeof parsed.token !== "string" || typeof parsed.expiresAt !== "number") return null;
    return { token: parsed.token, expiresAt: parsed.expiresAt };
  } catch {
    return null;
  }
}

function saveStoredToken(): void {
  if (accessToken === null) return;
  try {
    localStorage.setItem(
      TOKEN_KEY,
      JSON.stringify({ token: accessToken, expiresAt: accessTokenExpiresAt }),
    );
  } catch {
    // 保存できなくても、今回のセッションでは接続を続けられます
  }
}

function clearStoredToken(): void {
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch {
    // 消せなくても実害はありません
  }
}

/** メモリ上または保存済みのアクセストークンがまだ使えれば true（保存済みの場合はメモリにも載せる） */
function hasUsableAccessToken(): boolean {
  if (accessToken !== null && Date.now() < accessTokenExpiresAt - 60_000) return true;
  const stored = loadStoredToken();
  if (stored === null) return false;
  if (Date.now() >= stored.expiresAt - 60_000) {
    clearStoredToken();
    return false;
  }
  accessToken = stored.token;
  accessTokenExpiresAt = stored.expiresAt;
  return true;
}

async function refreshAccessToken(): Promise<string> {
  const refreshToken = loadRefreshToken();
  if (refreshToken === null) {
    throw new Error("Dropboxに接続されていません。設定から接続してください。");
  }
  const res = await fetch(`${API_BASE}/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: DROPBOX_APP_KEY,
    }),
  });
  if (!res.ok) {
    // リフレッシュできなければ、Dropbox側で連携が取り消された可能性が高い
    // です。残していても使えないので、認証情報は破棄して接続し直しを促します。
    try {
      localStorage.removeItem(REFRESH_TOKEN_KEY);
    } catch {
      // 消せなくても実害はありません
    }
    clearStoredToken();
    accessToken = null;
    accessTokenExpiresAt = 0;
    throw new Error("Dropboxとの連携が無効になっています。設定から接続し直してください。");
  }
  const data = (await res.json()) as { access_token: string; expires_in?: number };
  accessToken = data.access_token;
  accessTokenExpiresAt = Date.now() + (data.expires_in ?? 14400) * 1000;
  saveStoredToken();
  return accessToken;
}

/** 使えるアクセストークンを返します（期限切れなら裏でリフレッシュします。認証画面は出ません）。 */
async function getAccessToken(): Promise<string> {
  if (!DROPBOX_APP_KEY) {
    throw new Error(
      "DropboxのAppキーが設定されていません。環境変数 VITE_DROPBOX_APP_KEY を設定してください。",
    );
  }
  if (hasUsableAccessToken()) return accessToken!;
  return refreshAccessToken();
}

/** 認証つきで fetch し、401 ならリフレッシュして1回だけ再試行します。 */
async function fetchWithToken(url: string, init: RequestInit): Promise<Response> {
  const send = async () => {
    const token = await getAccessToken();
    return fetch(url, {
      ...init,
      headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
    });
  };
  let res = await send();
  if (res.status === 401) {
    accessToken = null;
    accessTokenExpiresAt = 0;
    clearStoredToken();
    res = await send();
  }
  return res;
}

// ---------- 認証（リダイレクト方式） ----------
async function connect(): Promise<void> {
  if (!DROPBOX_APP_KEY) {
    throw new Error(
      "DropboxのAppキーが設定されていません。環境変数 VITE_DROPBOX_APP_KEY を設定してください。",
    );
  }
  if (loadRefreshToken() !== null) {
    // 連携済みなら、認証画面なしでアクセストークンを用意するだけです。
    await getAccessToken();
    return;
  }
  const verifier = generateCodeVerifier();
  try {
    sessionStorage.setItem(VERIFIER_KEY, verifier);
  } catch {
    // 検証子を置けなければ連携を続けられません
    throw new Error("Dropboxの連携を開始できませんでした。ブラウザの設定を確認してください。");
  }
  const challenge = await codeChallengeOf(verifier);
  const params = new URLSearchParams({
    client_id: DROPBOX_APP_KEY,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    token_access_type: "offline",
    redirect_uri: redirectUri(),
  });
  window.location.assign(`https://www.dropbox.com/oauth2/authorize?${params.toString()}`);
  // 認証ページへ遷移するため、この Promise は解決しません。
  // 戻ってきた後の処理は handleDropboxAuthRedirect が引き継ぎます。
  await new Promise<never>(() => {
    // 遷移待ち
  });
}

/**
 * 認証ページから戻ってきた場合に、認可コードをトークンと交換します。
 * 戻りでなければ null、成功すれば 'connected'、利用者が認可をやめた
 * 場合は 'cancelled'、失敗すれば理由を返します。
 * コードやエラーは履歴に残らないよう、URLから取り除きます。
 */
export async function handleDropboxAuthRedirect(): Promise<
  | { status: "connected" }
  | { status: "cancelled" }
  | { status: "error"; message: string }
  | null
> {
  const params = new URLSearchParams(window.location.search);
  const code = params.get("code");
  const error = params.get("error");
  if (code === null && error === null) return null;
  window.history.replaceState(null, "", window.location.pathname + window.location.hash);
  let verifier: string | null = null;
  try {
    verifier = sessionStorage.getItem(VERIFIER_KEY);
    sessionStorage.removeItem(VERIFIER_KEY);
  } catch {
    // 検証子が読めなければ連携を確認できません
  }
  if (error !== null) {
    // 利用者が認可画面でやめた場合は失敗ではなく、キャンセルとして
    // 返します（UI側はエラー表示を出さず、選択を取り消します）。
    if (error === "access_denied") return { status: "cancelled" };
    return {
      status: "error",
      message: "Dropboxの連携に失敗しました。設定から接続し直してください。",
    };
  }
  if (verifier === null) {
    return {
      status: "error",
      message: "Dropboxの連携を確認できませんでした。設定から接続し直してください。",
    };
  }
  try {
    const res = await fetch(`${API_BASE}/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code!,
        code_verifier: verifier,
        client_id: DROPBOX_APP_KEY,
        redirect_uri: redirectUri(),
      }),
    });
    if (!res.ok) {
      return {
        status: "error",
        message: "Dropboxの連携に失敗しました。設定から接続し直してください。",
      };
    }
    const data = (await res.json()) as {
      access_token: string;
      expires_in?: number;
      refresh_token?: string;
    };
    if (!data.refresh_token) {
      return {
        status: "error",
        message:
          "Dropboxの連携に失敗しました（更新用の情報が得られませんでした）。設定から接続し直してください。",
      };
    }
    try {
      localStorage.setItem(REFRESH_TOKEN_KEY, data.refresh_token);
    } catch {
      // 保存できなければ連携を続けられません
      return {
        status: "error",
        message: "Dropboxの連携情報を保存できませんでした。ブラウザの設定を確認してください。",
      };
    }
    accessToken = data.access_token;
    accessTokenExpiresAt = Date.now() + (data.expires_in ?? 14400) * 1000;
    saveStoredToken();
    return { status: "connected" };
  } catch {
    return {
      status: "error",
      message: "Dropboxの連携に失敗しました。通信環境を確認して、設定から接続し直してください。",
    };
  }
}

// ---------- ファイルの操作 ----------
interface DropboxFileMetadata {
  ".tag": string;
  id: string;
  rev: string;
  server_modified: string;
  size: number;
}

interface MasterMeta {
  id: string;
  rev: string;
  updatedAt: string;
}

// 直近に把握した正本の rev です。アップロード時にこれを条件に指定すると、
// その後クラウド側が変わっていた場合に Dropbox 側で競合として失敗させ
// られます（保存前の更新日時チェックとの二重ガード）。
let lastKnownRev: { id: string; rev: string } | null = null;

function toMasterMeta(meta: DropboxFileMetadata): MasterMeta {
  lastKnownRev = { id: meta.id, rev: meta.rev };
  return { id: meta.id, rev: meta.rev, updatedAt: meta.server_modified };
}

// アプリフォルダ内のパスです（フォルダ相対で、ファイル名だけを指定します）。
function filePath(name: string): string {
  return `/${name}`;
}

async function findMasterMeta(): Promise<MasterMeta | null> {
  const res = await fetchWithToken(`${API_BASE}/2/files/get_metadata`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path: filePath(MASTER_FILE_NAME) }),
  });
  if (res.status === 409) {
    const data = (await res.json().catch(() => null)) as { error_summary?: string } | null;
    if (data?.error_summary?.includes("not_found")) return null;
    throw new Error(`Dropboxのファイル確認に失敗しました（${res.status}）`);
  }
  if (!res.ok) throw new Error(`Dropboxのファイル確認に失敗しました（${res.status}）`);
  const meta = (await res.json()) as DropboxFileMetadata;
  if (meta[".tag"] !== "file") return null;
  return toMasterMeta(meta);
}

async function uploadFile(
  name: string,
  body: Blob,
  guarded: MasterMeta | null,
): Promise<MasterMeta> {
  // 把握している rev があればそれを条件に更新し、食い違えば競合として
  // 失敗させます。条件にできないファイル（正本以外、初回）は上書きします。
  const mode =
    guarded !== null && lastKnownRev?.id === guarded.id
      ? { ".tag": "update", update: lastKnownRev.rev }
      : { ".tag": "overwrite" };
  const arg = { path: filePath(name), mode, autorename: false, mute: true };
  const res = await fetchWithToken(`${CONTENT_BASE}/2/files/upload`, {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "Dropbox-API-Arg": JSON.stringify(arg),
    },
    body,
  });
  if (res.status === 409) {
    throw new Error(
      "Dropbox上のファイルが他の端末で更新されています。内容を確認して、もう一度保存してください。",
    );
  }
  if (!res.ok) throw new Error(`Dropboxへの保存に失敗しました（${res.status}）`);
  const meta = (await res.json()) as DropboxFileMetadata;
  // rev の控えは正本だけを追います（IME用ファイルの版は条件に使いません）。
  if (name === MASTER_FILE_NAME) return toMasterMeta(meta);
  return { id: meta.id, rev: meta.rev, updatedAt: meta.server_modified };
}

// Dropbox上の正本を開きます。開いた時点の状態を競合確認の控えに残します。
async function openMaster(): Promise<string> {
  if (loadRefreshToken() === null) {
    // 未接続なら、まず認証ページへ遷移します（戻ってきたら開けます）。
    await connect();
    // connect は遷移するため、通常ここには到達しません。
    throw new Error("Dropboxの接続に進みました。戻ってきたら、もう一度開いてください。");
  }
  const meta = await findMasterMeta();
  if (meta === null) {
    throw new Error(
      "Dropboxのアプリフォルダに正本ファイルが見つかりませんでした。先にこのアプリからDropboxへ保存してください。",
    );
  }
  const res = await fetchWithToken(`${CONTENT_BASE}/2/files/download`, {
    method: "POST",
    headers: { "Dropbox-API-Arg": JSON.stringify({ path: meta.id }) },
  });
  if (!res.ok) throw new Error(`Dropboxからの読み込みに失敗しました（${res.status}）`);
  const text = await res.text();
  saveDropboxBaseline({ id: meta.id, rev: meta.rev, updatedAt: meta.updatedAt });
  return text;
}

// 正本とIME用ファイルをDropboxへ保存します。正本は保存前に競合を確認し、
// 競合していれば CloudConflictError を投げます（force のときは確認を
// 省いて上書きします）。保存できたら新しい控えを残します。
async function saveFiles(
  files: CloudSaveFile[],
  options: { force?: boolean } = {},
): Promise<void> {
  if (loadRefreshToken() === null) {
    throw new Error("Dropboxに接続されていません。設定から接続してください。");
  }
  const remoteMaster = await findMasterMeta();
  if (!options.force && detectDropboxConflict(loadDropboxBaseline(), remoteMaster)) {
    throw new CloudConflictError("Dropbox", remoteMaster!.updatedAt);
  }
  let masterSaved = false;
  for (const file of files) {
    const isMaster = file.name === MASTER_FILE_NAME;
    const meta = await uploadFile(file.name, file.body, isMaster ? remoteMaster : null);
    if (isMaster) {
      saveDropboxBaseline({ id: meta.id, rev: meta.rev, updatedAt: meta.updatedAt });
      masterSaved = true;
    }
  }
  if (!masterSaved) {
    throw new Error("正本ファイルが保存対象に含まれていません。");
  }
}

export const dropboxProvider: CloudProvider = {
  id: "dropbox",
  label: "Dropbox",
  isConfigured() {
    return DROPBOX_APP_KEY !== "";
  },
  isConnected() {
    // 接続の本体はリフレッシュトークンです（アクセストークンは自動更新
    // されます）。
    return loadRefreshToken() !== null;
  },
  connect,
  disconnect() {
    // 解除はアプリ側だけです。Dropbox側の連携（認可）も、端末に保存した
    // リフレッシュトークンも消しません。繋ぎ直したら即座に使えます。
    // 連携自体を取り消したい場合は、利用者が Dropbox 側の設定から行います。
    // ここでは、この画面で保持しているトークンだけを手放します。
    accessToken = null;
    accessTokenExpiresAt = 0;
  },
  accountHint() {
    return null;
  },
  openMaster,
  saveFiles,
  clearBaseline() {
    clearDropboxBaseline();
  },
};
