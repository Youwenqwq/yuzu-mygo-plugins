// src/shared/client.ts
var STORAGE_TOKEN = "token";
var STORAGE_IDENTITY = "identity";
function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}
function serverBaseUrl() {
  const raw = (host.setting("server") || "").trim().replace(/\/+$/, "");
  if (!raw) {
    throw fail("setup", host.t("Set the Yuzu Jukebox server URL first."));
  }
  if (!/^https?:\/\//i.test(raw)) {
    throw fail("setup", host.t("Server URL must start with http:// or https://"));
  }
  return raw;
}
function absUrl(pathOrUrl) {
  if (!pathOrUrl)
    return;
  if (/^https?:\/\//i.test(pathOrUrl))
    return pathOrUrl;
  const base = serverBaseUrl();
  if (pathOrUrl.startsWith("/"))
    return `${base}${pathOrUrl}`;
  return `${base}/${pathOrUrl}`;
}
function optimizeCoverUrl(url) {
  if (!url)
    return;
  if (/^https?:\/\/[^/]*\.music\.126\.net\//i.test(url) && !url.includes("param=") && !url.includes("{size}")) {
    const sep = url.includes("?") ? "&" : "?";
    return `${url}${sep}param={size}y{size}`;
  }
  return url;
}
function trackCoverUrl(trackRef, explicitCover) {
  if (explicitCover)
    return optimizeCoverUrl(absUrl(explicitCover));
  if (!trackRef)
    return;
  return absUrl(`/api/v1/cover/${encodeURIComponent(trackRef)}`);
}
function clearSession() {
  host.storage.remove(STORAGE_TOKEN);
  host.storage.remove(STORAGE_IDENTITY);
}
function storedToken() {
  return (host.storage.get(STORAGE_TOKEN) || "").trim();
}
function storedIdentity() {
  return host.storage.get(STORAGE_IDENTITY) ?? null;
}
function saveSession(token, identity) {
  host.storage.set(STORAGE_TOKEN, token);
  host.storage.set(STORAGE_IDENTITY, identity);
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function extractErrorInfo(data) {
  if (!data)
    return {};
  if (data.error && typeof data.error === "object") {
    return {
      code: data.error.code,
      message: data.error.message || data.message
    };
  }
  return {
    code: typeof data.error === "string" ? data.error : undefined,
    message: data.message || (typeof data.error === "string" ? data.error : undefined)
  };
}
async function parseJsonSafe(res) {
  const text = await res.text();
  if (!text)
    return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
async function loginGuest() {
  const base = serverBaseUrl();
  const password = host.setting("password") || "";
  const res = await fetch(`${base}/api/v1/auth/guest`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "mygo-music", password })
  });
  const data = await parseJsonSafe(res);
  if (!res.ok || !data?.session_token || !data?.identity) {
    const info = extractErrorInfo(data);
    throw fail("signIn", info.message || `Guest login failed (${res.status})`);
  }
  saveSession(data.session_token, data.identity);
  return { token: data.session_token, identity: data.identity };
}
async function loginOIDCDeviceFlow(base, issuerRaw, clientId) {
  const issuer = issuerRaw.replace(/\/+$/, "");
  let deviceEndpoint = `${issuer}/oauth/v2/device_authorization`;
  let tokenEndpoint = `${issuer}/oauth/v2/token`;
  try {
    const discRes = await fetch(`${issuer}/.well-known/openid-configuration`);
    if (discRes.ok) {
      const disc = await parseJsonSafe(discRes);
      if (disc?.device_authorization_endpoint) {
        deviceEndpoint = disc.device_authorization_endpoint;
      }
      if (disc?.token_endpoint) {
        tokenEndpoint = disc.token_endpoint;
      }
    }
  } catch {}
  const authBody = new URLSearchParams({
    client_id: clientId,
    scope: "openid profile"
  }).toString();
  const devRes = await fetch(deviceEndpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: authBody
  });
  const dev = await parseJsonSafe(devRes);
  if (!devRes.ok || !dev?.device_code) {
    throw new Error(dev?.error_description || dev?.error || `OIDC device authorization failed (${devRes.status})`);
  }
  const verifyUrl = dev.verification_uri_complete || dev.verification_uri || "";
  const userCode = dev.user_code || "";
  host.signInPrompt({
    qr: verifyUrl || undefined,
    text: userCode ? `${host.t("Confirm sign-in in your browser or scan the QR code.")}
${host.t("Code")}: ${userCode}` : host.t("Confirm sign-in in your browser or scan the QR code.")
  });
  if (verifyUrl) {
    try {
      host.openURL(verifyUrl);
    } catch {}
  }
  let intervalMs = Math.max(2, dev.interval || 5) * 1000;
  const deadline = Date.now() + Math.max(60, dev.expires_in || 300) * 1000;
  const pollBody = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    device_code: dev.device_code,
    client_id: clientId
  }).toString();
  let idToken = "";
  let accessToken = "";
  while (Date.now() < deadline) {
    await sleep(intervalMs);
    const tokRes = await fetch(tokenEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: pollBody
    });
    const tok = await parseJsonSafe(tokRes);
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
    throw new Error(tok?.error_description || tok?.error || `OIDC token exchange failed (${tokRes.status})`);
  }
  if (!idToken) {
    throw new Error(host.t("Sign-in timed out. Please try again."));
  }
  const yuzuRes = await fetch(`${base}/api/v1/auth/oidc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id_token: idToken, access_token: accessToken })
  });
  const yuzu = await parseJsonSafe(yuzuRes);
  if (!yuzuRes.ok || !yuzu?.session_token || !yuzu?.identity) {
    const info = extractErrorInfo(yuzu);
    throw new Error(info.message || `Yuzu OIDC sign-in failed (${yuzuRes.status})`);
  }
  saveSession(yuzu.session_token, yuzu.identity);
  return { token: yuzu.session_token, identity: yuzu.identity };
}
async function ensureToken() {
  const existing = storedToken();
  if (existing)
    return existing;
  const base = serverBaseUrl();
  try {
    const oidcRes = await fetch(`${base}/api/v1/auth/oidc/config`);
    if (oidcRes.status === 404) {
      const { token } = await loginGuest();
      return token;
    }
  } catch {}
  throw fail("signIn", host.t("Please sign in to Yuzu Jukebox."));
}
async function apiRequest(path, opts = {}) {
  const base = serverBaseUrl();
  const token = await ensureToken();
  const method = opts.method || "GET";
  let url = `${base}${path}`;
  if (opts.query) {
    const params = new URLSearchParams;
    for (const [k, v] of Object.entries(opts.query)) {
      if (v !== undefined && v !== "")
        params.set(k, String(v));
    }
    const qs = params.toString();
    if (qs)
      url += (url.includes("?") ? "&" : "?") + qs;
  }
  const headers = {
    authorization: `Bearer ${token}`
  };
  let bodyStr;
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
        return apiRequest(path, { ...opts, retryAuth: false });
      }
    } catch {}
  }
  const data = await parseJsonSafe(res);
  const errInfo = extractErrorInfo(data);
  if (res.status === 401) {
    clearSession();
    throw fail("signIn", errInfo.message || host.t("Session expired, please sign in again."));
  }
  if (res.status === 501) {
    throw fail("unsupported", errInfo.message || "Not supported");
  }
  if (!res.ok) {
    const err = new Error(errInfo.message || `Yuzu API error (${res.status})`);
    err.status = res.status;
    err.apiCode = errInfo.code;
    throw err;
  }
  return data ?? {};
}
async function signIn() {
  const base = serverBaseUrl();
  const oidcRes = await fetch(`${base}/api/v1/auth/oidc/config`);
  if (oidcRes.ok) {
    const cfg = await parseJsonSafe(oidcRes);
    if (cfg?.issuer && cfg?.client_id) {
      const { identity: identity2 } = await loginOIDCDeviceFlow(base, cfg.issuer, cfg.client_id);
      return toAccount(identity2);
    }
  }
  const { identity } = await loginGuest();
  return toAccount(identity);
}
async function signOut() {
  const token = storedToken();
  if (token) {
    try {
      const base = serverBaseUrl();
      await fetch(`${base}/api/v1/auth/session`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${token}` }
      });
    } catch {}
  }
  clearSession();
}
async function account() {
  const id = storedIdentity();
  return id ? toAccount(id) : null;
}
function toAccount(identity) {
  return {
    id: identity.id,
    name: identity.name,
    imageUrl: absUrl(identity.avatar || identity.avatar_url)
  };
}
function handleAuthSettingChange(key) {
  if (["server", "password"].includes(key)) {
    clearSession();
  }
}
function splitTrackRef(trackRef) {
  const idx = trackRef.indexOf(":");
  if (idx <= 0 || idx === trackRef.length - 1)
    return null;
  return { provider: trackRef.slice(0, idx), rawId: trackRef.slice(idx + 1) };
}
function toArtists(artistStr, contributors, providerId) {
  if (contributors && contributors.length > 0) {
    const artists = contributors.filter((c) => !c.role || c.role === "artist" || c.role === "uploader").map((c) => ({
      id: c.entity_id && providerId ? `${providerId}:${c.entity_id}` : c.name,
      name: c.name
    }));
    if (artists.length > 0)
      return artists;
  }
  if (!artistStr)
    return [];
  return artistStr.split(/\s*[/、,]\s*/).map((s) => s.trim()).filter(Boolean).map((name) => ({ id: name, name }));
}
function toTrack(t) {
  const split = splitTrackRef(t.track_ref);
  const cover = trackCoverUrl(t.track_ref, t.cover_url);
  const artists = toArtists(t.artist, t.contributors, split?.provider);
  const album = {
    id: t.album ? `${split?.provider || "yuzu"}:album:${t.album}` : "",
    name: t.album || "",
    imageUrl: cover,
    artists
  };
  return {
    id: t.track_ref,
    name: t.title || t.track_ref,
    artists,
    album,
    duration: t.duration_ms || 0,
    url: t.source_url || undefined
  };
}
function toPlaylist(p, myIdentityId) {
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
    fixed: isBound
  };
}

// src/shared/ws.ts
var activeGen = 0;
var activeRoomId = "";
var activeWs = null;
var wsReady = false;
var clockOffsetMs = 0;
var lastSyncAt = 0;
var latestPlayback = null;
var latestQueue = [];
var latestVolume = 100;
var queueSnapshotChunks = [];
var refSeq = 0;
var pendingCalls = new Map;
function serverNowMs() {
  return Date.now() + clockOffsetMs;
}
function setKnownVolume(vol) {
  latestVolume = vol;
}
function stopRoomSync() {
  activeGen++;
  activeRoomId = "";
  wsReady = false;
  latestPlayback = null;
  latestQueue = [];
  if (activeWs) {
    try {
      activeWs.close();
    } catch {}
    activeWs = null;
  }
  for (const [, p] of pendingCalls) {
    p.reject(new Error("ws closed"));
  }
  pendingCalls.clear();
}
function ensureRoomSync(roomId) {
  if (typeof host.ws !== "function" || typeof host.emitRemoteState !== "function") {
    return;
  }
  if (!roomId) {
    stopRoomSync();
    return;
  }
  if (activeRoomId === roomId && activeWs) {
    return;
  }
  stopRoomSync();
  activeRoomId = roomId;
  const gen = activeGen;
  runWsLoop(gen, roomId);
}
function getWsQueueEntries(roomId) {
  if (!wsReady || activeRoomId !== roomId)
    return null;
  return latestQueue;
}
function getWsRemoteState(roomId) {
  if (!wsReady || activeRoomId !== roomId || !latestPlayback) {
    return;
  }
  return buildRemoteState(roomId, latestPlayback, latestQueue, latestVolume);
}
function buildRemoteState(roomId, playback, queue, volume) {
  const cur = playback?.current;
  if (!cur)
    return null;
  const rate = playback.rate || 1;
  let pos = playback.position_ms || 0;
  if (playback.playing && playback.updated_at) {
    pos += Math.round((serverNowMs() - playback.updated_at) * rate);
  }
  const duration = cur.duration_ms || 0;
  if (duration > 0 && pos > duration)
    pos = duration;
  return {
    playing: Boolean(playback.playing),
    trackId: cur.track_ref,
    track: toTrack(cur),
    queue: (queue || []).map(toTrack),
    position: pos,
    duration,
    volume,
    device: roomId
  };
}
function emitNow(roomId) {
  if (typeof host.emitRemoteState !== "function")
    return;
  if (!latestPlayback) {
    host.emitRemoteState(null);
    return;
  }
  host.emitRemoteState(buildRemoteState(roomId, latestPlayback, latestQueue, latestVolume));
}
function wsCall(ws, type, data) {
  const ref = `r${++refSeq}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingCalls.delete(ref);
      reject(new Error(`ws ${type} timeout`));
    }, 1e4);
    pendingCalls.set(ref, {
      resolve: (msg) => {
        clearTimeout(timer);
        resolve(msg);
      },
      reject: (err) => {
        clearTimeout(timer);
        reject(err);
      }
    });
    ws.send(JSON.stringify({ type, ref, data })).catch((err) => {
      clearTimeout(timer);
      pendingCalls.delete(ref);
      reject(err instanceof Error ? err : new Error(String(err)));
    });
  });
}
async function syncClock(ws, rounds) {
  let bestRTT = Number.MAX_SAFE_INTEGER;
  let bestOffset = clockOffsetMs;
  for (let i = 0;i < rounds; i++) {
    const t0 = Date.now();
    const res = await wsCall(ws, "ping", { client_time: t0 });
    const now = Date.now();
    const d = res.data;
    if (typeof d?.server_time === "number") {
      const rtt = now - t0;
      if (rtt < bestRTT) {
        bestRTT = rtt;
        bestOffset = Math.round(d.server_time + rtt / 2 - now);
      }
    }
    if (i < rounds - 1) {
      await new Promise((r) => setTimeout(r, 40));
    }
  }
  clockOffsetMs = bestOffset;
  lastSyncAt = Date.now();
}
function toWsUrl(base) {
  if (/^https:\/\//i.test(base))
    return base.replace(/^https:\/\//i, "wss://") + "/ws/v1";
  return base.replace(/^http:\/\//i, "ws://") + "/ws/v1";
}
function applyQueuePatch(patch) {
  switch (patch.op) {
    case "add":
      if (patch.entries && patch.entries.length > 0) {
        latestQueue = [...latestQueue, ...patch.entries];
      } else if (patch.entry) {
        latestQueue = [...latestQueue, patch.entry];
      }
      break;
    case "remove":
      if (patch.entry_id) {
        latestQueue = latestQueue.filter((e) => e.entry_id !== patch.entry_id);
      }
      break;
    case "move":
      if (patch.entry_id && typeof patch.to_index === "number") {
        const idx = latestQueue.findIndex((e) => e.entry_id === patch.entry_id);
        if (idx >= 0) {
          const next = [...latestQueue];
          const [moved] = next.splice(idx, 1);
          const to = Math.max(0, Math.min(next.length, patch.to_index));
          next.splice(to, 0, moved);
          latestQueue = next;
        }
      }
      break;
    case "clear":
      latestQueue = [];
      break;
    case "pop":
      latestQueue = latestQueue.slice(1);
      break;
  }
}
async function runWsLoop(gen, roomId) {
  let backoffMs = 1000;
  while (gen === activeGen && activeRoomId === roomId) {
    let ws = null;
    const startedAt = Date.now();
    try {
      const base = serverBaseUrl();
      const token = await ensureToken();
      if (gen !== activeGen)
        return;
      ws = await host.ws(toWsUrl(base));
      if (gen !== activeGen) {
        ws.close();
        return;
      }
      activeWs = ws;
      const readerDone = (async () => {
        for (;; ) {
          const raw = await ws.recv();
          if (raw === null)
            break;
          let msg;
          try {
            msg = JSON.parse(raw);
          } catch {
            continue;
          }
          if (msg.ref && pendingCalls.has(msg.ref)) {
            const p = pendingCalls.get(msg.ref);
            pendingCalls.delete(msg.ref);
            if (msg.type === "error") {
              const errData = msg.data;
              p.reject(new Error(errData?.message || "ws error"));
            } else {
              p.resolve(msg);
            }
            continue;
          }
          if (gen !== activeGen)
            continue;
          if (msg.type === "playback.changed") {
            const pb = msg.data;
            if (pb) {
              latestPlayback = pb;
              emitNow(roomId);
            }
          } else if (msg.type === "queue.snapshot") {
            const snap = msg.data;
            const entries = snap?.entries || snap?.items || [];
            if (!snap?.total_chunks || snap.total_chunks <= 1) {
              latestQueue = entries;
              emitNow(roomId);
            } else {
              if ((snap.chunk_index || 0) === 0)
                queueSnapshotChunks = [];
              queueSnapshotChunks.push(...entries);
              if ((snap.chunk_index || 0) + 1 >= snap.total_chunks) {
                latestQueue = queueSnapshotChunks;
                queueSnapshotChunks = [];
                emitNow(roomId);
              }
            }
          } else if (msg.type === "queue.patch") {
            const patch = msg.data;
            if (patch) {
              applyQueuePatch(patch);
              emitNow(roomId);
            }
          }
        }
      })();
      await syncClock(ws, 3);
      await wsCall(ws, "auth", { session_token: token });
      await wsCall(ws, "room.join", { room_id: roomId, password: "" });
      wsReady = true;
      const resyncTimer = setInterval(() => {
        if (gen !== activeGen || activeWs !== ws || !wsReady)
          return;
        if (Date.now() - lastSyncAt >= 55000) {
          syncClock(ws, 2).catch(() => {});
        }
      }, 30000);
      try {
        await readerDone;
      } finally {
        clearInterval(resyncTimer);
      }
    } catch (err) {
      console.warn("yuzu-jukebox ws:", String(err));
    } finally {
      wsReady = false;
      if (activeWs === ws) {
        activeWs = null;
      }
      if (ws) {
        try {
          ws.close();
        } catch {}
      }
      for (const [, p] of pendingCalls) {
        p.reject(new Error("ws disconnected"));
      }
      pendingCalls.clear();
    }
    if (gen !== activeGen || activeRoomId !== roomId)
      return;
    if (Date.now() - startedAt > 1e4) {
      backoffMs = 1000;
    }
    await new Promise((r) => setTimeout(r, backoffMs));
    backoffMs = Math.min(30000, backoffMs * 2);
  }
}

// src/shared/catalog.ts
var cachedProviders = null;
var cachedProvidersAt = 0;
async function getEnabledProviders() {
  const now = Date.now();
  if (cachedProviders && now - cachedProvidersAt < 60000) {
    return cachedProviders;
  }
  const res = await apiRequest("/api/v1/providers");
  cachedProviders = res.providers || [];
  cachedProvidersAt = now;
  return cachedProviders;
}
var PROVIDER_PRIORITY = {
  ncm: 1,
  qq: 2,
  local: 3,
  bili: 4
};
var PROVIDER_LABELS = {
  ncm: "NCM",
  qq: "QQ",
  bili: "Bili",
  local: "Local"
};
function providerOrder(id) {
  return PROVIDER_PRIORITY[id] ?? 10;
}
function parseSearchQuery(rawQuery, enabledIds) {
  const trimmed = rawQuery.trim();
  const match = trimmed.match(/^([a-zA-Z0-9_-]+)\s*[:：]\s*(.+)$/);
  if (match) {
    const prefix = match[1].toLowerCase();
    const rest = match[2].trim();
    if (rest && (enabledIds.includes(prefix) || (prefix in PROVIDER_PRIORITY))) {
      return { query: rest, forcedProvider: prefix };
    }
  }
  return { query: trimmed };
}
function tagTrackSource(track) {
  const split = splitTrackRef(track.id);
  if (!split)
    return track;
  const label = PROVIDER_LABELS[split.provider] || split.provider.toUpperCase();
  const albumName = track.album?.name ? `[${label}] ${track.album.name}` : `[${label}]`;
  return {
    ...track,
    album: {
      ...track.album,
      name: albumName
    }
  };
}
async function resolveSearchProviders(forcedProvider) {
  if (forcedProvider)
    return [forcedProvider];
  const configured = (host.setting("provider") || "").trim();
  if (configured)
    return [configured];
  const providers = await getEnabledProviders();
  if (providers.length === 0)
    return ["local"];
  const ids = providers.map((p) => p.id);
  ids.sort((a, b) => {
    const diff = providerOrder(a) - providerOrder(b);
    return diff !== 0 ? diff : a.localeCompare(b);
  });
  return ids;
}
var radioCoverCache = new Map;
async function enrichStationCovers(entries) {
  const missing = entries.filter((e) => !e.cover_url && !radioCoverCache.has(e.spec)).slice(0, 6);
  if (missing.length > 0) {
    await Promise.allSettled(missing.map(async (entry) => {
      const res = await apiRequest("/api/v1/radio/tracks", {
        query: { source: entry.spec, limit: 1, offset: 0 }
      });
      const first = res.tracks?.[0];
      if (first) {
        const cover = trackCoverUrl(first.track_ref, first.cover_url);
        if (cover)
          radioCoverCache.set(entry.spec, cover);
      }
    }));
  }
  const mapped = entries.map((e) => ({
    id: e.spec,
    name: e.name,
    description: e.detail || (PROVIDER_LABELS[e.provider] || e.provider),
    imageUrl: absUrl(e.cover_url) || radioCoverCache.get(e.spec)
  }));
  mapped.sort((a, b) => {
    const ah = a.imageUrl ? 0 : 1;
    const bh = b.imageUrl ? 0 : 1;
    return ah - bh;
  });
  return mapped;
}
async function home() {
  const [hotRes, playlistsRes, roomsRes, radioRes] = await Promise.allSettled([
    apiRequest("/api/v1/stats/hot", { query: { days: 7, limit: 20 } }),
    apiRequest("/api/v1/playlists"),
    apiRequest("/api/v1/rooms"),
    apiRequest("/api/v1/radio/catalog")
  ]);
  const sections = [];
  let fallbackCover;
  if (hotRes.status === "fulfilled" && (hotRes.value.tracks?.length || 0) > 0) {
    const tracks = (hotRes.value.tracks || []).map((t) => toTrack({
      track_ref: t.track_ref,
      title: t.title,
      artist: t.artist
    }));
    fallbackCover = tracks[0]?.album?.imageUrl;
    sections.push({
      title: host.t("Hot Tracks"),
      pageTitle: host.t("Hot Tracks"),
      subtitle: host.t("Most played across rooms in the last 7 days"),
      tracks,
      morePage: "hot"
    });
  }
  if (roomsRes.status === "fulfilled") {
    const rooms = roomsRes.value.rooms || [];
    const links = rooms.map((rm) => ({
      title: rm.name || rm.id,
      subtitle: rm.now_playing?.title ? `${rm.now_playing.title}${rm.now_playing.artist ? " - " + rm.now_playing.artist : ""}` : `${rm.listener_count || 0} ${host.t("listeners")}`,
      imageUrl: absUrl(rm.now_playing?.cover_url) || fallbackCover,
      page: `room:${rm.id}`
    }));
    sections.push({
      title: host.t("Rooms"),
      links,
      empty: host.t("No rooms yet"),
      morePage: rooms.length > 0 ? "rooms" : undefined
    });
  }
  if (playlistsRes.status === "fulfilled") {
    const me = storedIdentity()?.id;
    const pls = (playlistsRes.value.playlists || []).map((p) => toPlaylist(p, me));
    sections.push({
      title: host.t("Playlists"),
      playlists: pls,
      empty: host.t("No playlists yet")
    });
  }
  if (radioRes.status === "fulfilled" && (radioRes.value.entries?.length || 0) > 0) {
    const stations = (await enrichStationCovers(radioRes.value.entries || [])).slice(0, 8);
    sections.push({
      title: host.t("Radio"),
      stations
    });
  }
  return {
    title: "Yuzu Jukebox",
    sections
  };
}
async function browse({ page }) {
  if (page === "rooms") {
    const [res, hotRes] = await Promise.allSettled([
      apiRequest("/api/v1/rooms"),
      apiRequest("/api/v1/stats/hot", {
        query: { days: 7, limit: 1 }
      })
    ]);
    if (res.status !== "fulfilled")
      throw res.reason;
    const fallbackCover = hotRes.status === "fulfilled" && hotRes.value.tracks?.[0]?.track_ref ? trackCoverUrl(hotRes.value.tracks[0].track_ref) : undefined;
    const links = (res.value.rooms || []).map((rm) => ({
      title: rm.name || rm.id,
      subtitle: rm.now_playing?.title ? `${rm.now_playing.title}${rm.now_playing.artist ? " - " + rm.now_playing.artist : ""}` : `${rm.listener_count || 0} ${host.t("listeners")}`,
      imageUrl: absUrl(rm.now_playing?.cover_url) || fallbackCover,
      page: `room:${rm.id}`
    }));
    return {
      title: host.t("Rooms"),
      sections: [{ title: host.t("All Rooms"), links, empty: host.t("No rooms yet") }]
    };
  }
  if (page === "hot") {
    const res = await apiRequest("/api/v1/stats/hot", { query: { days: 30, limit: 100 } });
    const tracks = (res.tracks || []).map((t) => toTrack({ track_ref: t.track_ref, title: t.title, artist: t.artist }));
    return {
      title: host.t("Hot Tracks"),
      subtitle: host.t("Last 30 days"),
      sections: [{ title: host.t("Hot Tracks"), tracks, empty: host.t("No play history yet") }]
    };
  }
  if (page.startsWith("room:")) {
    const roomId = page.slice("room:".length);
    const snap = await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/state`);
    const sections = [];
    if (snap.playback?.current) {
      sections.push({
        title: host.t("Now Playing"),
        tracks: [toTrack(snap.playback.current)]
      });
    }
    sections.push({
      title: host.t("Up Next"),
      tracks: (snap.queue || []).map(toTrack),
      empty: host.t("Queue is empty")
    });
    const listenerCount = snap.listeners?.length || 0;
    return {
      title: roomId,
      subtitle: snap.radio ? `${host.t("Radio")}: ${snap.radio.description || snap.radio.source}` : `${listenerCount} ${host.t("listeners")}`,
      sections
    };
  }
  throw fail("unavailable", `Unknown page: ${page}`);
}
async function searchFilters() {
  const providers = await getEnabledProviders().catch(() => []);
  if (providers.length < 2)
    return [];
  const ids = providers.map((p) => p.id);
  ids.sort((a, b) => {
    const diff = providerOrder(a) - providerOrder(b);
    return diff !== 0 ? diff : a.localeCompare(b);
  });
  return [
    { id: "", label: host.t("All") },
    ...ids.map((id) => ({ id, label: PROVIDER_LABELS[id] || id.toUpperCase() }))
  ];
}
async function search({
  query,
  kind,
  offset = 0,
  filter = ""
}) {
  if (!query?.trim())
    return {};
  if (kind === "shows")
    return {};
  const enabled = await getEnabledProviders().catch(() => []);
  const parsed = parseSearchQuery(query, enabled.map((p) => p.id));
  const cleanQuery = parsed.query;
  const limit = 25;
  const providers = await resolveSearchProviders(parsed.forcedProvider || filter || undefined);
  if (kind === "tracks") {
    const results2 = await Promise.allSettled(providers.map((provider) => apiRequest("/api/v1/search", {
      query: { q: cleanQuery, provider, category: "song", limit, offset }
    })));
    const buckets = [];
    let more2 = false;
    for (const r of results2) {
      if (r.status !== "fulfilled")
        continue;
      const list = r.value.tracks || [];
      if (list.length >= limit)
        more2 = true;
      buckets.push(list.map((item) => tagTrackSource(toTrack(item))));
    }
    const tracks = [];
    const seen = new Set;
    const maxLen = buckets.reduce((m, b) => Math.max(m, b.length), 0);
    for (let i = 0;i < maxLen; i++) {
      for (const bucket of buckets) {
        const item = bucket[i];
        if (!item || seen.has(item.id))
          continue;
        seen.add(item.id);
        tracks.push(item);
      }
    }
    return { tracks, more: more2 };
  }
  const catMap = {
    albums: "album",
    artists: "artist",
    playlists: "playlist"
  };
  const category = catMap[kind];
  const results = await Promise.allSettled(providers.map(async (provider) => {
    const res = await apiRequest("/api/v1/search", {
      query: { q: cleanQuery, provider, category, limit, offset }
    });
    return { provider, list: res.results || [] };
  }));
  let more = false;
  if (kind === "albums") {
    const albums = [];
    for (const r of results) {
      if (r.status !== "fulfilled")
        continue;
      if (r.value.list.length >= limit)
        more = true;
      for (const item of r.value.list) {
        if (!item.entity_id)
          continue;
        albums.push({
          id: `${r.value.provider}:${item.entity_id}`,
          name: item.name || item.entity_id,
          imageUrl: absUrl(item.cover_url),
          artists: item.detail ? [{ id: item.detail, name: item.detail }] : undefined
        });
      }
    }
    return { albums, more };
  }
  if (kind === "artists") {
    const artists = [];
    for (const r of results) {
      if (r.status !== "fulfilled")
        continue;
      if (r.value.list.length >= limit)
        more = true;
      for (const item of r.value.list) {
        if (!item.entity_id)
          continue;
        artists.push({
          id: `${r.value.provider}:${item.entity_id}`,
          name: item.name || item.entity_id,
          imageUrl: absUrl(item.cover_url)
        });
      }
    }
    return { artists, more };
  }
  if (kind === "playlists") {
    const playlists = [];
    for (const r of results) {
      if (r.status !== "fulfilled")
        continue;
      if (r.value.list.length >= limit)
        more = true;
      for (const item of r.value.list) {
        if (!item.entity_id)
          continue;
        playlists.push({
          id: `ext:${r.value.provider}:${item.entity_id}`,
          name: item.name || item.entity_id,
          imageUrl: absUrl(item.cover_url),
          description: item.detail || undefined
        });
      }
    }
    return { playlists, more };
  }
  return {};
}
async function album({ id }) {
  const split = splitTrackRef(id);
  if (!split)
    throw fail("unavailable", "Album details not available");
  const res = await apiRequest("/api/v1/search/entity", {
    query: { provider: split.provider, category: "album", id: split.rawId, limit: 100, offset: 0 }
  });
  const tracks = (res.tracks || []).map(toTrack);
  const first = tracks[0];
  return {
    album: {
      id,
      name: first?.album?.name || split.rawId,
      imageUrl: first?.album?.imageUrl,
      artists: first?.artists
    },
    tracks
  };
}
async function artist({
  id
}) {
  let providerId = "";
  let entityId = "";
  let artistName = id;
  let avatarUrl;
  const split = splitTrackRef(id);
  if (split) {
    providerId = split.provider;
    entityId = split.rawId;
  } else {
    const prof = await apiRequest(`/api/v1/artists/${encodeURIComponent(id)}`).catch(() => null);
    if (prof?.artist) {
      artistName = prof.artist.name || id;
      providerId = prof.artist.provider || "";
      entityId = prof.artist.entity_id || "";
      avatarUrl = absUrl(prof.artist.avatar_url);
    }
  }
  if (!providerId || !entityId) {
    throw fail("unavailable", "Artist details not available");
  }
  const [tracksRes, albumsRes, profileRes] = await Promise.allSettled([
    apiRequest("/api/v1/search/entity", {
      query: { provider: providerId, category: "artist", id: entityId, into: "tracks", limit: 50, offset: 0 }
    }),
    apiRequest("/api/v1/search/entity", {
      query: { provider: providerId, category: "artist", id: entityId, into: "albums", limit: 30, offset: 0 }
    }),
    avatarUrl ? Promise.resolve(null) : apiRequest(`/api/v1/artists/${encodeURIComponent(artistName)}`, {
      query: { provider: providerId, entity_id: entityId }
    })
  ]);
  const tracks = tracksRes.status === "fulfilled" ? (tracksRes.value.tracks || []).map(toTrack) : [];
  const albums = albumsRes.status === "fulfilled" ? (albumsRes.value.results || []).filter((item) => item.entity_id).map((item) => ({
    id: `${providerId}:${item.entity_id}`,
    name: item.name || item.entity_id,
    imageUrl: absUrl(item.cover_url),
    artists: item.detail ? [{ id: item.detail, name: item.detail }] : undefined
  })) : [];
  if (profileRes.status === "fulfilled" && profileRes.value?.artist) {
    if (profileRes.value.artist.name && profileRes.value.artist.name !== id) {
      artistName = profileRes.value.artist.name;
    }
    if (profileRes.value.artist.avatar_url) {
      avatarUrl = absUrl(profileRes.value.artist.avatar_url);
    }
  }
  if (artistName === id || artistName === entityId) {
    const matched = tracks[0]?.artists?.find((a) => a.id === id) || tracks[0]?.artists?.[0];
    if (matched?.name)
      artistName = matched.name;
  }
  return {
    artist: {
      id,
      name: artistName,
      imageUrl: avatarUrl || tracks[0]?.album?.imageUrl
    },
    tracks,
    albums: albums.length > 0 ? albums : undefined
  };
}
async function playlists() {
  const res = await apiRequest("/api/v1/playlists");
  const me = storedIdentity()?.id;
  return (res.playlists || []).map((p) => toPlaylist(p, me));
}
async function fetchAllPlaylistDetail(id) {
  const limit = 200;
  let offset = 0;
  let meta = null;
  const items = [];
  for (let page = 0;page < 25; page++) {
    const res = await apiRequest(`/api/v1/playlists/${encodeURIComponent(id)}`, { query: { offset, limit } });
    if (!meta)
      meta = res.playlist;
    const batch = res.items || [];
    items.push(...batch);
    if (batch.length < limit)
      break;
    offset += batch.length;
  }
  return {
    playlist: meta || { id, name: id },
    items
  };
}
async function playlist({ id }) {
  if (id.startsWith("ext:")) {
    throw fail("unsupported", host.t("External search playlists must be imported in Yuzu first."));
  }
  const { playlist: pl, items } = await fetchAllPlaylistDetail(id);
  const me = storedIdentity()?.id;
  const base = toPlaylist(pl, me);
  const tracks = items.map(toTrack);
  return {
    ...base,
    trackCount: tracks.length,
    tracks
  };
}
async function createPlaylist({ name }) {
  const res = await apiRequest("/api/v1/playlists", {
    method: "POST",
    body: { name }
  });
  return toPlaylist(res.playlist, storedIdentity()?.id);
}
async function renamePlaylist({ id, name }) {
  await apiRequest(`/api/v1/playlists/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: { name }
  });
}
async function deletePlaylist({ id }) {
  await apiRequest(`/api/v1/playlists/${encodeURIComponent(id)}`, {
    method: "DELETE"
  });
}
async function addToPlaylist({
  id,
  trackIds
}) {
  await apiRequest(`/api/v1/playlists/${encodeURIComponent(id)}/items`, {
    method: "POST",
    body: { track_refs: trackIds }
  });
}
async function removeFromPlaylist({
  id,
  trackIds
}) {
  const { items } = await fetchAllPlaylistDetail(id);
  const toDelete = new Set(trackIds);
  const ords = items.filter((item) => toDelete.has(item.track_ref)).map((item) => item.ord).sort((a, b) => b - a);
  for (const ord of ords) {
    await apiRequest(`/api/v1/playlists/${encodeURIComponent(id)}/items/${ord}`, {
      method: "DELETE"
    });
  }
}
async function movePlaylistTrack({
  id,
  from,
  to
}) {
  const { items } = await fetchAllPlaylistDetail(id);
  const src = items[from];
  const dst = items[to];
  if (!src || !dst)
    return;
  await apiRequest(`/api/v1/playlists/${encodeURIComponent(id)}/items/${src.ord}`, {
    method: "PATCH",
    body: { to_ord: dst.ord }
  });
}
async function syncPlaylist({ id }) {
  try {
    await apiRequest(`/api/v1/playlists/${encodeURIComponent(id)}/sync`, {
      method: "POST"
    });
  } catch (err) {
    if (err?.status !== 400) {
      throw err;
    }
  }
}
async function recent() {
  const res = await apiRequest("/api/v1/history", { query: { requester: "me", limit: 50 } });
  const seen = new Set;
  const out = [];
  for (const row of res.history || []) {
    if (seen.has(row.track_ref))
      continue;
    seen.add(row.track_ref);
    out.push(toTrack({
      track_ref: row.track_ref,
      title: row.title,
      artist: row.artist,
      cover_url: trackCoverUrl(row.track_ref)
    }));
  }
  return out;
}
var stationOffsets = new Map;
async function stations() {
  const res = await apiRequest("/api/v1/radio/catalog");
  return enrichStationCovers(res.entries || []);
}
async function stationNext({ id }) {
  const offset = stationOffsets.get(id) || 0;
  const limit = 20;
  const res = await apiRequest("/api/v1/radio/tracks", {
    query: { source: id, limit, offset }
  });
  const tracks = (res.tracks || []).map(toTrack);
  stationOffsets.set(id, tracks.length < limit ? 0 : offset + tracks.length);
  return tracks;
}
async function lyrics({ id }) {
  const res = await apiRequest("/api/v1/lyrics", {
    query: { track_ref: id }
  });
  return {
    lrc: res.lrc || "",
    translation: res.tlrc || ""
  };
}
async function isLiked({ ids }) {
  const byProvider = new Map;
  for (const ref of ids) {
    const split = splitTrackRef(ref);
    if (!split || split.provider === "local")
      continue;
    const list = byProvider.get(split.provider) || [];
    list.push(split.rawId);
    byProvider.set(split.provider, list);
  }
  const result = {};
  await Promise.allSettled([...byProvider.entries()].map(async ([provider, rawIds]) => {
    const res = await apiRequest(`/api/v1/providers/${encodeURIComponent(provider)}/like-check`, { query: { ids: rawIds.join(",") } });
    for (const [rawId, liked] of Object.entries(res.liked || {})) {
      result[`${provider}:${rawId}`] = Boolean(liked);
    }
  }));
  return result;
}
async function like({ id, on }) {
  const split = splitTrackRef(id);
  if (!split || split.provider === "local") {
    throw fail("unsupported", host.t("This source does not support liking tracks."));
  }
  await apiRequest(`/api/v1/providers/${encodeURIComponent(split.provider)}/like`, {
    method: "POST",
    body: { track_id: split.rawId, like: on }
  });
}

// src/index.ts
async function signOut2() {
  stopRoomSync();
  await signOut();
}
var STORAGE_ACTIVE_ROOM = "activeRoomId";
var READY_GATE_WINDOW_MS = 15000;
var lastPlayedTrackId = "";
var lastPlayAt = 0;
function setSetting({ key, value }) {
  handleAuthSettingChange(key);
  if (key === "server" || key === "playbackMode" && value !== "remote") {
    stopRoomSync();
  }
}
async function stream({
  id
}) {
  const res = await apiRequest("/api/v1/stream-tickets", {
    method: "POST",
    body: { track_ref: id }
  });
  const url = absUrl(res.stream_url);
  if (!url) {
    throw fail("unavailable", host.t("Failed to obtain stream URL from Yuzu server."));
  }
  return {
    url,
    type: res.format || "mp3",
    size: res.size_bytes || undefined,
    bitRate: res.bitrate_kbps || undefined
  };
}
async function resolveActiveRoomId() {
  const stored = (host.storage.get(STORAGE_ACTIVE_ROOM) || "").trim();
  if (stored)
    return stored;
  const res = await apiRequest("/api/v1/rooms");
  const first = res.rooms?.[0];
  if (!first) {
    throw fail("setup", host.t("No rooms found on the Yuzu server. Create a room first."));
  }
  host.storage.set(STORAGE_ACTIVE_ROOM, first.id);
  return first.id;
}
async function remoteDevices() {
  const res = await apiRequest("/api/v1/rooms");
  const active = (host.storage.get(STORAGE_ACTIVE_ROOM) || "").trim();
  return (res.rooms || []).map((rm, idx) => ({
    id: rm.id,
    name: rm.name && rm.name !== rm.id ? `${rm.name} (${rm.id})` : rm.id,
    active: active ? rm.id === active : idx === 0
  }));
}
async function remoteUse({ deviceId }) {
  if (!deviceId)
    return;
  host.storage.set(STORAGE_ACTIVE_ROOM, deviceId);
  if ((host.setting("playbackMode") || "").trim() === "remote") {
    ensureRoomSync(deviceId);
  }
}
async function remoteState() {
  const roomId = await resolveActiveRoomId();
  ensureRoomSync(roomId);
  const wsState = getWsRemoteState(roomId);
  if (wsState !== undefined) {
    if (wsState === null && lastPlayedTrackId && Date.now() - lastPlayAt < READY_GATE_WINDOW_MS) {
      return {
        playing: true,
        trackId: lastPlayedTrackId,
        position: -500,
        duration: 0,
        volume: 100,
        device: roomId
      };
    }
    if (wsState?.trackId) {
      lastPlayedTrackId = wsState.trackId;
    }
    return wsState;
  }
  const snap = await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/state`);
  let volume = 100;
  try {
    const out = await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/output`);
    if (typeof out.output?.volume === "number") {
      volume = out.output.volume;
      setKnownVolume(volume);
    }
  } catch {}
  const state = buildRemoteState(roomId, snap.playback, snap.queue || [], volume);
  if (!state) {
    if (lastPlayedTrackId && Date.now() - lastPlayAt < READY_GATE_WINDOW_MS) {
      return {
        playing: true,
        trackId: lastPlayedTrackId,
        position: -500,
        duration: 0,
        volume,
        device: roomId
      };
    }
    return null;
  }
  if (state.trackId) {
    lastPlayedTrackId = state.trackId;
  }
  return state;
}
async function remotePlay({
  ids,
  start = 0,
  position = 0
}) {
  if (!ids || ids.length === 0)
    return;
  const roomId = await resolveActiveRoomId();
  const action = (host.setting("playAction") || "").trim() || "playNext";
  const selected = ids[start] || ids[0];
  if (action === "replace") {
    const ordered = ids.slice(start, start + 100);
    try {
      await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/queue`, {
        method: "DELETE"
      });
    } catch (err) {
      if (err?.status !== 409)
        throw err;
    }
    await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/queue`, {
      method: "POST",
      body: { track_refs: ordered }
    });
    lastPlayedTrackId = selected;
    lastPlayAt = Date.now();
    try {
      await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/playback/skip`, {
        method: "POST"
      });
    } catch {}
  } else if (action === "playNext") {
    const res = await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/queue`, {
      method: "POST",
      body: { track_ref: selected }
    });
    lastPlayedTrackId = selected;
    lastPlayAt = Date.now();
    const entryId = res.entry_ids?.[0];
    if (entryId) {
      try {
        await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/queue/${encodeURIComponent(entryId)}`, { method: "PATCH", body: { to_index: 0 } });
      } catch {}
      try {
        await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/playback/skip`, {
          method: "POST"
        });
      } catch {}
    }
  } else {
    await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/queue`, {
      method: "POST",
      body: { track_ref: selected }
    });
    lastPlayedTrackId = selected;
    lastPlayAt = Date.now();
  }
  if (position > 0) {
    try {
      await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/playback/seek`, {
        method: "POST",
        body: { position_ms: Math.round(position) }
      });
    } catch {}
  }
}
async function remotePause() {
  const roomId = await resolveActiveRoomId();
  try {
    await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/playback/pause`, {
      method: "POST"
    });
  } catch (err) {
    if (err?.status !== 409)
      throw err;
  }
}
async function remoteResume() {
  const roomId = await resolveActiveRoomId();
  try {
    await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/playback/resume`, {
      method: "POST"
    });
  } catch (err) {
    if (err?.status === 409) {
      if (Date.now() - lastPlayAt < READY_GATE_WINDOW_MS) {
        return;
      }
      if (lastPlayedTrackId) {
        await remotePlay({ ids: [lastPlayedTrackId], start: 0, position: 0 });
        return;
      }
    }
    throw err;
  }
}
async function remoteSeek({ position }) {
  const roomId = await resolveActiveRoomId();
  try {
    await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/playback/seek`, {
      method: "POST",
      body: { position_ms: Math.max(0, Math.round(position)) }
    });
  } catch (err) {
    if (err?.status === 409 && Date.now() - lastPlayAt < READY_GATE_WINDOW_MS) {
      return;
    }
    throw err;
  }
}
async function remoteVolume({ percent }) {
  const roomId = await resolveActiveRoomId();
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/output`, {
    method: "PATCH",
    body: { volume: clamped }
  });
}
async function remoteEnqueue({ ids }) {
  if (!ids || ids.length === 0)
    return;
  const roomId = await resolveActiveRoomId();
  await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/queue`, {
    method: "POST",
    body: ids.length === 1 ? { track_ref: ids[0] } : { track_refs: ids.slice(0, 100) }
  });
}
async function remoteSkip() {
  const roomId = await resolveActiveRoomId();
  try {
    await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/playback/skip`, {
      method: "POST"
    });
  } catch (err) {
    if (err?.status !== 409)
      throw err;
  }
}
async function resolveQueueEntryId(roomId, index, trackId) {
  let queue = getWsQueueEntries(roomId);
  if (!queue) {
    const snap = await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/state`);
    queue = snap.queue || [];
  }
  const byIdx = queue[index];
  if (byIdx && (!trackId || byIdx.track_ref === trackId)) {
    return byIdx.entry_id;
  }
  if (trackId) {
    const byTrack = queue.find((e) => e.track_ref === trackId);
    if (byTrack)
      return byTrack.entry_id;
  }
  return byIdx?.entry_id || null;
}
async function remoteRemoveQueue({
  index,
  trackId
}) {
  const roomId = await resolveActiveRoomId();
  const entryId = await resolveQueueEntryId(roomId, index, trackId);
  if (!entryId)
    return;
  await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/queue/${encodeURIComponent(entryId)}`, { method: "DELETE" });
}
async function remoteMoveQueue({
  from,
  to,
  trackId
}) {
  const roomId = await resolveActiveRoomId();
  const entryId = await resolveQueueEntryId(roomId, from, trackId);
  if (!entryId)
    return;
  await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/queue/${encodeURIComponent(entryId)}`, { method: "PATCH", body: { to_index: Math.max(0, to) } });
}
async function remoteClearQueue() {
  const roomId = await resolveActiveRoomId();
  try {
    await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/queue`, {
      method: "DELETE"
    });
  } catch (err) {
    if (err?.status !== 409)
      throw err;
  }
}
export {
  syncPlaylist,
  stream,
  stations,
  stationNext,
  signOut2 as signOut,
  signIn,
  setSetting,
  searchFilters,
  search,
  renamePlaylist,
  removeFromPlaylist,
  remoteVolume,
  remoteUse,
  remoteState,
  remoteSkip,
  remoteSeek,
  remoteResume,
  remoteRemoveQueue,
  remotePlay,
  remotePause,
  remoteMoveQueue,
  remoteEnqueue,
  remoteDevices,
  remoteClearQueue,
  recent,
  playlists,
  playlist,
  movePlaylistTrack,
  lyrics,
  like,
  isLiked,
  home,
  deletePlaylist,
  createPlaylist,
  browse,
  artist,
  album,
  addToPlaylist,
  account
};
