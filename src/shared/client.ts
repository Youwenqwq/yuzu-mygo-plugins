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

export function trackCoverUrl(trackRef: string, explicitCover?: string): string | undefined {
  if (explicitCover) return absUrl(explicitCover);
  if (!trackRef) return undefined;
  return absUrl(`/api/v1/cover/${encodeURIComponent(trackRef)}`);
}

export function getAuthMode(): "guest" | "token" | "oidc" {
  const raw = (host.setting("authMode") || "").trim().toLowerCase();
  if (raw === "token") return "token";
  if (raw === "oidc") return "oidc";
  return "guest";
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
  const name = (host.setting("name") || "").trim() || "mygo-music";
  const password = host.setting("password") || "";
  const res = await fetch(`${base}/api/v1/auth/guest`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, password }),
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

async function fetchIdentityForToken(base: string, token: string): Promise<YuzuIdentity> {
  const headers = { authorization: `Bearer ${token}` };

  // 1. Prefer GET /api/v1/auth/session when supported by the server.
  const sessionRes = await fetch(`${base}/api/v1/auth/session`, { headers });
  if (sessionRes.status === 401) {
    throw fail("signIn", host.t("Session token is invalid or expired."));
  }
  if (sessionRes.ok) {
    const data = await parseJsonSafe<{ identity?: YuzuIdentity }>(sessionRes);
    if (data?.identity?.id) {
      return data.identity;
    }
  }

  // 2. Fallback for older servers without GET /api/v1/auth/session:
  //    verify token via /api/v1/rooms, then infer principal via history + principals.
  const roomsRes = await fetch(`${base}/api/v1/rooms`, { headers });
  if (roomsRes.status === 401) {
    throw fail("signIn", host.t("Session token is invalid or expired."));
  }
  if (!roomsRes.ok) {
    const err = await parseJsonSafe<YuzuErrorBody>(roomsRes);
    const info = extractErrorInfo(err);
    throw new Error(info.message || `Token verification failed (${roomsRes.status})`);
  }

  try {
    const histRes = await fetch(`${base}/api/v1/history?requester=me&limit=1`, { headers });
    if (histRes.ok) {
      const hist = await parseJsonSafe<{ history?: Array<{ requested_by?: string }> }>(histRes);
      const principalId = hist?.history?.[0]?.requested_by;
      if (principalId) {
        const pRes = await fetch(
          `${base}/api/v1/principals?q=${encodeURIComponent(principalId)}&limit=10`,
          { headers },
        );
        if (pRes.ok) {
          const pData = await parseJsonSafe<{ principals?: YuzuIdentity[] }>(pRes);
          const matched = (pData?.principals || []).find((p) => p.id === principalId);
          if (matched) return matched;
        }
        return {
          id: principalId,
          name: (host.setting("name") || "").trim() || principalId,
          kind: "token",
        };
      }
    }
  } catch {
    // Best-effort profile lookup.
  }

  return {
    id: "token-user",
    name: (host.setting("name") || "").trim() || "Yuzu Token",
    kind: "token",
  };
}

export async function loginWithManualToken(): Promise<{ token: string; identity: YuzuIdentity }> {
  const base = serverBaseUrl();
  const token = (host.setting("token") || "").trim();
  if (!token) {
    throw fail("setup", host.t("Enter a session token in plugin settings."));
  }
  const identity = await fetchIdentityForToken(base, token);
  saveSession(token, identity);
  return { token, identity };
}

export async function ensureToken(): Promise<string> {
  const mode = getAuthMode();
  if (mode === "token") {
    const configured = (host.setting("token") || "").trim();
    if (!configured) {
      throw fail("setup", host.t("Enter a session token in plugin settings."));
    }
    if (storedToken() !== configured) {
      const { token } = await loginWithManualToken();
      return token;
    }
    return configured;
  }

  const existing = storedToken();
  if (existing) return existing;

  if (mode === "guest") {
    const { token } = await loginGuest();
    return token;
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

  if (res.status === 401 && opts.retryAuth !== false && getAuthMode() === "guest") {
    clearSession();
    await loginGuest();
    return apiRequest<T>(path, { ...opts, retryAuth: false });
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
  const mode = getAuthMode();
  if (mode === "token") {
    const { identity } = await loginWithManualToken();
    return toAccount(identity);
  }
  if (mode === "oidc") {
    const base = serverBaseUrl();
    const res = await fetch(`${base}/api/v1/auth/oidc/config`);
    if (res.status === 404) {
      throw new Error(host.t("OIDC is not enabled on this Yuzu server. Switch to Guest or Token mode."));
    }
    const cfg = await parseJsonSafe<{ issuer?: string; client_id?: string }>(res);
    const webUrl = `${base}/`;
    host.signInPrompt({
      text: host.t(
        "OIDC is enabled on this server. Sign in via the Yuzu WebUI in your browser, copy your session token, and switch Auth Mode to Token.",
      ) + (cfg?.issuer ? `\nIssuer: ${cfg.issuer}` : ""),
    });
    try {
      host.openURL(webUrl);
    } catch {
      // Ignore if browser cannot be opened in headless tests.
    }
    throw fail(
      "setup",
      host.t("OIDC browser sign-in is reserved for a future update; please paste your session token in Token mode for now."),
    );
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
  if (id && id.id !== "token-user") {
    return toAccount(id);
  }
  if (getAuthMode() === "token" && (host.setting("token") || "").trim()) {
    try {
      const { identity } = await loginWithManualToken();
      return toAccount(identity);
    } catch {
      return id ? toAccount(id) : null;
    }
  }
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
  if (["server", "authMode", "name", "password", "token"].includes(key)) {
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
