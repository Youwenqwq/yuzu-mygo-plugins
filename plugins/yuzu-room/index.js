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
function trackCoverUrl(trackRef, explicitCover) {
  if (explicitCover)
    return absUrl(explicitCover);
  if (!trackRef)
    return;
  return absUrl(`/api/v1/cover/${encodeURIComponent(trackRef)}`);
}
function getAuthMode() {
  const raw = (host.setting("authMode") || "").trim().toLowerCase();
  if (raw === "token")
    return "token";
  if (raw === "oidc")
    return "oidc";
  return "guest";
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
  const name = (host.setting("name") || "").trim() || "mygo-music";
  const password = host.setting("password") || "";
  const res = await fetch(`${base}/api/v1/auth/guest`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, password })
  });
  const data = await parseJsonSafe(res);
  if (!res.ok || !data?.session_token || !data?.identity) {
    const info = extractErrorInfo(data);
    throw fail("signIn", info.message || `Guest login failed (${res.status})`);
  }
  saveSession(data.session_token, data.identity);
  return { token: data.session_token, identity: data.identity };
}
async function fetchIdentityForToken(base, token) {
  const headers = { authorization: `Bearer ${token}` };
  const sessionRes = await fetch(`${base}/api/v1/auth/session`, { headers });
  if (sessionRes.status === 401) {
    throw fail("signIn", host.t("Session token is invalid or expired."));
  }
  if (sessionRes.ok) {
    const data = await parseJsonSafe(sessionRes);
    if (data?.identity?.id) {
      return data.identity;
    }
  }
  const roomsRes = await fetch(`${base}/api/v1/rooms`, { headers });
  if (roomsRes.status === 401) {
    throw fail("signIn", host.t("Session token is invalid or expired."));
  }
  if (!roomsRes.ok) {
    const err = await parseJsonSafe(roomsRes);
    const info = extractErrorInfo(err);
    throw new Error(info.message || `Token verification failed (${roomsRes.status})`);
  }
  try {
    const histRes = await fetch(`${base}/api/v1/history?requester=me&limit=1`, { headers });
    if (histRes.ok) {
      const hist = await parseJsonSafe(histRes);
      const principalId = hist?.history?.[0]?.requested_by;
      if (principalId) {
        const pRes = await fetch(`${base}/api/v1/principals?q=${encodeURIComponent(principalId)}&limit=10`, { headers });
        if (pRes.ok) {
          const pData = await parseJsonSafe(pRes);
          const matched = (pData?.principals || []).find((p) => p.id === principalId);
          if (matched)
            return matched;
        }
        return {
          id: principalId,
          name: (host.setting("name") || "").trim() || principalId,
          kind: "token"
        };
      }
    }
  } catch {}
  return {
    id: "token-user",
    name: (host.setting("name") || "").trim() || "Yuzu Token",
    kind: "token"
  };
}
async function loginWithManualToken() {
  const base = serverBaseUrl();
  const token = (host.setting("token") || "").trim();
  if (!token) {
    throw fail("setup", host.t("Enter a session token in plugin settings."));
  }
  const identity = await fetchIdentityForToken(base, token);
  saveSession(token, identity);
  return { token, identity };
}
async function ensureToken() {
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
  if (existing)
    return existing;
  if (mode === "guest") {
    const { token } = await loginGuest();
    return token;
  }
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
  if (res.status === 401 && opts.retryAuth !== false && getAuthMode() === "guest") {
    clearSession();
    await loginGuest();
    return apiRequest(path, { ...opts, retryAuth: false });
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
  const mode = getAuthMode();
  if (mode === "token") {
    const { identity: identity2 } = await loginWithManualToken();
    return toAccount(identity2);
  }
  if (mode === "oidc") {
    const base = serverBaseUrl();
    const res = await fetch(`${base}/api/v1/auth/oidc/config`);
    if (res.status === 404) {
      throw new Error(host.t("OIDC is not enabled on this Yuzu server. Switch to Guest or Token mode."));
    }
    const cfg = await parseJsonSafe(res);
    const webUrl = `${base}/`;
    host.signInPrompt({
      text: host.t("OIDC is enabled on this server. Sign in via the Yuzu WebUI in your browser, copy your session token, and switch Auth Mode to Token.") + (cfg?.issuer ? `
Issuer: ${cfg.issuer}` : "")
    });
    try {
      host.openURL(webUrl);
    } catch {}
    throw fail("setup", host.t("OIDC browser sign-in is reserved for a future update; please paste your session token in Token mode for now."));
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
function toAccount(identity) {
  return {
    id: identity.id,
    name: identity.name,
    imageUrl: absUrl(identity.avatar || identity.avatar_url)
  };
}
function handleAuthSettingChange(key) {
  if (["server", "authMode", "name", "password", "token"].includes(key)) {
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
async function playlist({ id }) {
  if (id.startsWith("ext:")) {
    throw fail("unsupported", host.t("External search playlists must be imported in Yuzu first."));
  }
  const res = await apiRequest(`/api/v1/playlists/${encodeURIComponent(id)}`);
  const me = storedIdentity()?.id;
  const base = toPlaylist(res.playlist, me);
  const tracks = (res.items || []).map(toTrack);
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
  const detail = await apiRequest(`/api/v1/playlists/${encodeURIComponent(id)}`);
  const items = detail.items || [];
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
  const detail = await apiRequest(`/api/v1/playlists/${encodeURIComponent(id)}`);
  const items = detail.items || [];
  const src = items[from];
  const dst = items[to];
  if (!src || !dst)
    return;
  await apiRequest(`/api/v1/playlists/${encodeURIComponent(id)}/items/${src.ord}`, {
    method: "PATCH",
    body: { to_ord: dst.ord }
  });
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

// src/room/index.ts
var STORAGE_ACTIVE_ROOM = "activeRoomId";
var READY_GATE_WINDOW_MS = 15000;
var agentProc = null;
var agentSignature = "";
var lastPlayedTrackId = "";
var lastPlayAt = 0;
function stopLocalAgent() {
  if (!agentProc)
    return;
  try {
    agentProc.kill();
  } catch {}
  agentProc = null;
  agentSignature = "";
}
function syncLocalAgent() {
  const enabled = host.setting("localAgent") === "true";
  if (!enabled) {
    stopLocalAgent();
    return;
  }
  const key = (host.setting("playerKey") || "").trim();
  if (!key) {
    stopLocalAgent();
    return;
  }
  const server = serverBaseUrl();
  const bin = (host.setting("agentBinary") || "").trim() || "yuzu-agent";
  const socket = `${host.dataDir}/yuzu-agent.sock`;
  const sig = `${bin}|${server}|${key}`;
  if (agentProc && agentSignature === sig) {
    return;
  }
  stopLocalAgent();
  try {
    const proc = host.spawn(bin, [
      "-server",
      server,
      "-key",
      key,
      "-socket",
      socket
    ]);
    agentProc = proc;
    agentSignature = sig;
    proc.wait().then(() => {
      if (agentProc === proc) {
        agentProc = null;
        agentSignature = "";
      }
    }).catch(() => {
      if (agentProc === proc) {
        agentProc = null;
        agentSignature = "";
      }
    });
  } catch (err) {
    console.warn("yuzu-room: failed to spawn yuzu-agent:", String(err));
  }
}
function setSetting({ key }) {
  handleAuthSettingChange(key);
  if (key === "roomId") {
    const configured = (host.setting("roomId") || "").trim();
    if (configured) {
      host.storage.set(STORAGE_ACTIVE_ROOM, configured);
    }
  }
  if (["localAgent", "agentBinary", "playerKey", "server"].includes(key)) {
    syncLocalAgent();
  }
}
async function resolveActiveRoomId() {
  const stored = (host.storage.get(STORAGE_ACTIVE_ROOM) || "").trim();
  if (stored)
    return stored;
  const configured = (host.setting("roomId") || "").trim();
  if (configured) {
    host.storage.set(STORAGE_ACTIVE_ROOM, configured);
    return configured;
  }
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
  const active = (host.storage.get(STORAGE_ACTIVE_ROOM) || "").trim() || (host.setting("roomId") || "").trim();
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
  syncLocalAgent();
}
async function remoteState() {
  syncLocalAgent();
  const roomId = await resolveActiveRoomId();
  const snap = await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/state`);
  const cur = snap.playback?.current;
  let volume = 100;
  try {
    const out = await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/output`);
    if (typeof out.output?.volume === "number") {
      volume = out.output.volume;
    }
  } catch {}
  if (!cur) {
    if (lastPlayedTrackId && Date.now() - lastPlayAt < READY_GATE_WINDOW_MS) {
      return {
        playing: true,
        trackId: lastPlayedTrackId,
        position: 0,
        duration: 0,
        volume,
        device: roomId
      };
    }
    return null;
  }
  lastPlayedTrackId = cur.track_ref;
  const rate = snap.playback.rate || 1;
  let pos = snap.playback.position_ms || 0;
  if (snap.playback.playing && snap.playback.updated_at) {
    pos += Math.round((Date.now() - snap.playback.updated_at) * rate);
  }
  if (pos < 0)
    pos = 0;
  const duration = cur.duration_ms || 0;
  if (duration > 0 && pos > duration)
    pos = duration;
  return {
    playing: Boolean(snap.playback.playing),
    trackId: cur.track_ref,
    track: toTrack(cur),
    position: pos,
    duration,
    volume,
    device: roomId
  };
}
async function remotePlay({
  ids,
  start = 0,
  position = 0
}) {
  if (!ids || ids.length === 0)
    return;
  syncLocalAgent();
  const roomId = await resolveActiveRoomId();
  const action = (host.setting("playAction") || "").trim() || "enqueue";
  const selected = ids[start] || ids[0];
  lastPlayedTrackId = selected;
  lastPlayAt = Date.now();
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
export {
  stations,
  stationNext,
  signOut,
  signIn,
  setSetting,
  searchFilters,
  search,
  renamePlaylist,
  removeFromPlaylist,
  remoteVolume,
  remoteUse,
  remoteState,
  remoteSeek,
  remoteResume,
  remotePlay,
  remotePause,
  remoteEnqueue,
  remoteDevices,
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
