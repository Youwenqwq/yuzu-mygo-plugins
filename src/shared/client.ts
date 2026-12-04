import type {
  Account,
  Album,
  Artist,
  Playlist,
  Track,
  YuzuIdentity,
  YuzuPlaylist,
  YuzuTrack,
} from "./types";

const STORAGE_TOKEN = "token";
const STORAGE_IDENTITY = "identity";

export interface PluginError extends Error {
  code?: "signIn" | "setup" | "unavailable" | "unsupported";
  status?: number;
  apiCode?: string;
}

export function fail(
  code: "signIn" | "setup" | "unavailable" | "unsupported",
  message: string,
): PluginError {
  const err = new Error(message) as PluginError;
  err.code = code;
  return err;
}

export function serverBaseUrl(): string {
  const raw = (host.setting("server") || "").trim().replace(/\/+$/, "");
  if (!raw) {
    throw fail("setup", host.t("Set the Yuzu Jukebox server URL first."));
  }
  if (!/^https?:\/\//i.test(raw)) {
    throw fail("setup", host.t("Server URL must start with http:// or https://"));
  }
  return raw;
}

export function absUrl(pathOrUrl?: string): string | undefined {
  if (!pathOrUrl) return undefined;
  if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl;
  const base = serverBaseUrl();
  if (pathOrUrl.startsWith("/")) return `${base}${pathOrUrl}`;
  return `${base}/${pathOrUrl}`;
}

function optimizeCoverUrl(url?: string): string | undefined {
  if (!url) return undefined;
  // MyGo Music fills {size} with 40 in track rows and 600 in Now Playing,
  // avoiding downloading multi-megabyte full-res NetEase covers for tiny rows.
  if (
    /^https?:\/\/[^/]*\.music\.126\.net\//i.test(url) &&
    !url.includes("param=") &&
    !url.includes("{size}")
  ) {
    const sep = url.includes("?") ? "&" : "?";
    return `${url}${sep}param={size}y{size}`;
  }
  return url;
}

export function trackCoverUrl(trackRef: string, explicitCover?: string): string | undefined {
  if (explicitCover) return optimizeCoverUrl(absUrl(explicitCover));
  if (!trackRef) return undefined;
  return absUrl(`/api/v1/cover/${encodeURIComponent(trackRef)}`);
}

export function clearSession(): void {
  host.storage.remove(STORAGE_TOKEN);
  host.storage.remove(STORAGE_IDENTITY);
}

export function storedToken(): string {
  return (host.storage.get<string>(STORAGE_TOKEN) || "").trim();
}

export function storedIdentity(): YuzuIdentity | null {
  return host.storage.get<YuzuIdentity>(STORAGE_IDENTITY) ?? null;
}

function saveSession(token: string, identity: YuzuIdentity): void {
  host.storage.set(STORAGE_TOKEN, token);
  host.storage.set(STORAGE_IDENTITY, identity);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface YuzuErrorBody {
  error?: string | { code?: string; message?: string };
  message?: string;
}

function extractErrorInfo(data: YuzuErrorBody | null): { code?: string; message?: string } {
  if (!data) return {};
  if (data.error && typeof data.error === "object") {
    return {
      code: data.error.code,
      message: data.error.message || data.message,
    };
  }
  return {
    code: typeof data.error === "string" ? data.error : undefined,
    message: data.message || (typeof data.error === "string" ? data.error : undefined),
  };
}

async function parseJsonSafe<T>(res: Response): Promise<T | null> {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

export async function loginGuest(): Promise<{ token: string; identity: YuzuIdentity }> {
  const base = serverBaseUrl();
  const password = host.setting("password") || "";
  const res = await fetch(`${base}/api/v1/auth/guest`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "mygo-music", password }),
  });
  const data = await parseJsonSafe<{
    session_token?: string;
    identity?: YuzuIdentity;
  } & YuzuErrorBody>(res);
  if (!res.ok || !data?.session_token || !data?.identity) {
    const info = extractErrorInfo(data);
    throw fail("signIn", info.message || `Guest login failed (${res.status})`);
  }
  saveSession(data.session_token, data.identity);
  return { token: data.session_token, identity: data.identity };
}

async function loginOIDCDeviceFlow(
  base: string,
  issuerRaw: string,
  clientId: string,
): Promise<{ token: string; identity: YuzuIdentity }> {
  const issuer = issuerRaw.replace(/\/+$/, "");
  let deviceEndpoint = `${issuer}/oauth/v2/device_authorization`;
  let tokenEndpoint = `${issuer}/oauth/v2/token`;

  // Discover standard OIDC endpoints when available (falls back to Zitadel defaults).
  try {
    const discRes = await fetch(`${issuer}/.well-known/openid-configuration`);
    if (discRes.ok) {
      const disc = await parseJsonSafe<{
        device_authorization_endpoint?: string;
        token_endpoint?: string;
      }>(discRes);
      if (disc?.device_authorization_endpoint) {
        deviceEndpoint = disc.device_authorization_endpoint;
      }
      if (disc?.token_endpoint) {
        tokenEndpoint = disc.token_endpoint;
      }
    }
  } catch {
    // Use default endpoints.
  }

  const authBody = new URLSearchParams({
    client_id: clientId,
    scope: "openid profile",
  }).toString();
  const devRes = await fetch(deviceEndpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: authBody,
  });
  const dev = await parseJsonSafe<{
    device_code?: string;
    user_code?: string;
    verification_uri?: string;
    verification_uri_complete?: string;
    expires_in?: number;
    interval?: number;
    error_description?: string;
    error?: string;
  }>(devRes);
  if (!devRes.ok || !dev?.device_code) {
    throw new Error(
      dev?.error_description || dev?.error || `OIDC device authorization failed (${devRes.status})`,
    );
  }

  const verifyUrl = dev.verification_uri_complete || dev.verification_uri || "";
  const userCode = dev.user_code || "";
  host.signInPrompt({
    qr: verifyUrl || undefined,
    text: userCode
      ? `${host.t("Confirm sign-in in your browser or scan the QR code.")}\n${host.t("Code")}: ${userCode}`
      : host.t("Confirm sign-in in your browser or scan the QR code."),
  });
  if (verifyUrl) {
    try {
      host.openURL(verifyUrl);
    } catch {
      // Ignore if browser cannot be launched.
    }
  }

  let intervalMs = Math.max(2, dev.interval || 5) * 1000;
  const deadline = Date.now() + Math.max(60, dev.expires_in || 300) * 1000;
  const pollBody = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    device_code: dev.device_code,
    client_id: clientId,
  }).toString();

  let idToken = "";
  let accessToken = "";
  while (Date.now() < deadline) {
    await sleep(intervalMs);
    const tokRes = await fetch(tokenEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: pollBody,
    });
    const tok = await parseJsonSafe<{
      id_token?: string;
      access_token?: string;
      error?: string;
      error_description?: string;
    }>(tokRes);
    if (tokRes.ok && tok?.id_token) {
      idToken = tok.id_token;
      accessToken = tok.access_token || "";
      break;
    }
    if (tok?.error === "authorization_pending") {
      continue;
    }
    if (tok?.error === "slow_down") {
      intervalMs += 5000;
      continue;
    }
    if (tok?.error === "expired_token") {
      throw new Error(host.t("Sign-in code expired. Please try again."));
    }
    if (tok?.error === "access_denied") {
      throw new Error(host.t("Sign-in was cancelled."));
    }
    throw new Error(
      tok?.error_description || tok?.error || `OIDC token exchange failed (${tokRes.status})`,
    );
  }

  if (!idToken) {
    throw new Error(host.t("Sign-in timed out. Please try again."));
  }

  const yuzuRes = await fetch(`${base}/api/v1/auth/oidc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id_token: idToken, access_token: accessToken }),
  });
  const yuzu = await parseJsonSafe<{
    session_token?: string;
    identity?: YuzuIdentity;
  } & YuzuErrorBody>(yuzuRes);
  if (!yuzuRes.ok || !yuzu?.session_token || !yuzu?.identity) {
    const info = extractErrorInfo(yuzu);
    throw new Error(info.message || `Yuzu OIDC sign-in failed (${yuzuRes.status})`);
  }
  saveSession(yuzu.session_token, yuzu.identity);
  return { token: yuzu.session_token, identity: yuzu.identity };
}

export async function ensureToken(): Promise<string> {
  const existing = storedToken();
  if (existing) return existing;

  // If the server does not enable OIDC, transparently sign in as Guest.
  const base = serverBaseUrl();
  try {
    const oidcRes = await fetch(`${base}/api/v1/auth/oidc/config`);
    if (oidcRes.status === 404) {
      const { token } = await loginGuest();
      return token;
    }
  } catch {
    // Fall through to signIn prompt.
  }

  throw fail("signIn", host.t("Please sign in to Yuzu Jukebox."));
}

export interface RequestOptions {
  method?: string;
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined>;
  retryAuth?: boolean;
}

export async function apiRequest<T = unknown>(
  path: string,
  opts: RequestOptions = {},
): Promise<T> {
  const base = serverBaseUrl();
  const token = await ensureToken();
  const method = opts.method || "GET";

  let url = `${base}${path}`;
  if (opts.query) {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(opts.query)) {
      if (v !== undefined && v !== "") params.set(k, String(v));
    }
    const qs = params.toString();
    if (qs) url += (url.includes("?") ? "&" : "?") + qs;
  }

  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
  };
  let bodyStr: string | undefined;
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    bodyStr = JSON.stringify(opts.body);
  }

  const res = await fetch(url, { method, headers, body: bodyStr });

  if (res.status === 401 && opts.retryAuth !== false && storedIdentity()?.kind !== "oidc") {
    clearSession();
    try {
      const oidcRes = await fetch(`${base}/api/v1/auth/oidc/config`);
      if (oidcRes.status === 404) {
        await loginGuest();
        return apiRequest<T>(path, { ...opts, retryAuth: false });
      }
    } catch {
      // Fall through to signIn error.
    }
  }

  const data = await parseJsonSafe<T & YuzuErrorBody>(res);
  const errInfo = extractErrorInfo(data);
  if (res.status === 401) {
    clearSession();
    throw fail("signIn", errInfo.message || host.t("Session expired, please sign in again."));
  }
  if (res.status === 501) {
    throw fail("unsupported", errInfo.message || "Not supported");
  }
  if (!res.ok) {
    const err = new Error(
      errInfo.message || `Yuzu API error (${res.status})`,
    ) as PluginError;
    err.status = res.status;
    err.apiCode = errInfo.code;
    throw err;
  }
  return (data ?? ({} as T)) as T;
}

export async function signIn(): Promise<Account> {
  const base = serverBaseUrl();
  const oidcRes = await fetch(`${base}/api/v1/auth/oidc/config`);
  if (oidcRes.ok) {
    const cfg = await parseJsonSafe<{ issuer?: string; client_id?: string }>(oidcRes);
    if (cfg?.issuer && cfg?.client_id) {
      const { identity } = await loginOIDCDeviceFlow(base, cfg.issuer, cfg.client_id);
      return toAccount(identity);
    }
  }
  const { identity } = await loginGuest();
  return toAccount(identity);
}

export async function signOut(): Promise<void> {
  const token = storedToken();
  if (token) {
    try {
      const base = serverBaseUrl();
      await fetch(`${base}/api/v1/auth/session`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${token}` },
      });
    } catch {
      // Best-effort server logout.
    }
  }
  clearSession();
}

export async function account(): Promise<Account | null> {
  const id = storedIdentity();
  return id ? toAccount(id) : null;
}

export function toAccount(identity: YuzuIdentity): Account {
  return {
    id: identity.id,
    name: identity.name,
    imageUrl: absUrl(identity.avatar || identity.avatar_url),
  };
}

export function handleAuthSettingChange(key: string): void {
  if (["server", "password"].includes(key)) {
    clearSession();
  }
}

export function splitTrackRef(trackRef: string): { provider: string; rawId: string } | null {
  const idx = trackRef.indexOf(":");
  if (idx <= 0 || idx === trackRef.length - 1) return null;
  return { provider: trackRef.slice(0, idx), rawId: trackRef.slice(idx + 1) };
}

export function toArtists(artistStr?: string, contributors?: Array<{ role: string; name: string; entity_id?: string }>, providerId?: string): Artist[] {
  if (contributors && contributors.length > 0) {
    const artists = contributors
      .filter((c) => !c.role || c.role === "artist" || c.role === "uploader")
      .map((c) => ({
        id: c.entity_id && providerId ? `${providerId}:${c.entity_id}` : c.name,
        name: c.name,
      }));
    if (artists.length > 0) return artists;
  }
  if (!artistStr) return [];
  return artistStr
    .split(/\s*[/、,]\s*/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((name) => ({ id: name, name }));
}

export function toTrack(t: YuzuTrack): Track {
  const split = splitTrackRef(t.track_ref);
  const cover = trackCoverUrl(t.track_ref, t.cover_url);
  const artists = toArtists(t.artist, t.contributors, split?.provider);
  const album: Album = {
    id: t.album ? `${split?.provider || "yuzu"}:album:${t.album}` : "",
    name: t.album || "",
    imageUrl: cover,
    artists,
  };
  return {
    id: t.track_ref,
    name: t.title || t.track_ref,
    artists,
    album,
    duration: t.duration_ms || 0,
    url: t.source_url || undefined,
  };
}

export function toPlaylist(p: YuzuPlaylist, myIdentityId?: string): Playlist {
  const isBound = Boolean(p.bound_provider);
  const isMine = !isBound && (!myIdentityId || p.created_by === myIdentityId);
  return {
    id: p.id,
    name: p.name,
    imageUrl: absUrl(p.cover_url),
    description: p.description || undefined,
    owner: p.bound_provider ? `${p.bound_provider}` : p.created_by || undefined,
    trackCount: p.track_count ?? p.item_count ?? 0,
    mine: isMine,
    saved: !isMine,
    fixed: isBound,
  };
}
