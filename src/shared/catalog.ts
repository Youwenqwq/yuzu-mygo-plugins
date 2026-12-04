import {
  absUrl,
  apiRequest,
  fail,
  splitTrackRef,
  storedIdentity,
  toPlaylist,
  toTrack,
  trackCoverUrl,
} from "./client";
import type {
  Album,
  Artist,
  Browse,
  BrowseLink,
  BrowseSection,
  Playlist,
  Station,
  Track,
  YuzuPlaylist,
  YuzuPlaylistItem,
  YuzuRadioCatalogEntry,
  YuzuRoomInfo,
  YuzuRoomSnapshot,
  YuzuSearchResult,
  YuzuTrack,
} from "./types";

interface ProviderEntry {
  id: string;
  capabilities?: {
    search_categories?: string[];
    entity_albums?: boolean;
  };
}

let cachedProviders: ProviderEntry[] | null = null;
let cachedProvidersAt = 0;

async function getEnabledProviders(): Promise<ProviderEntry[]> {
  const now = Date.now();
  if (cachedProviders && now - cachedProvidersAt < 60_000) {
    return cachedProviders;
  }
  const res = await apiRequest<{ providers?: ProviderEntry[] }>("/api/v1/providers");
  cachedProviders = res.providers || [];
  cachedProvidersAt = now;
  return cachedProviders;
}

async function resolveSearchProviders(): Promise<string[]> {
  const configured = (host.setting("provider") || "").trim();
  if (configured) return [configured];
  const providers = await getEnabledProviders();
  if (providers.length === 0) return ["local"];
  // Prefer online providers (e.g. ncm) before local so results feel rich.
  const ids = providers.map((p) => p.id);
  ids.sort((a, b) => {
    if (a === "local" && b !== "local") return 1;
    if (b === "local" && a !== "local") return -1;
    return a.localeCompare(b);
  });
  return ids;
}

export async function home(): Promise<Browse> {
  const [hotRes, playlistsRes, roomsRes, radioRes] = await Promise.allSettled([
    apiRequest<{ tracks?: Array<{ track_ref: string; title: string; artist?: string; play_count?: number }> }>(
      "/api/v1/stats/hot",
      { query: { days: 7, limit: 20 } },
    ),
    apiRequest<{ playlists?: YuzuPlaylist[] }>("/api/v1/playlists"),
    apiRequest<{ rooms?: YuzuRoomInfo[] }>("/api/v1/rooms"),
    apiRequest<{ entries?: YuzuRadioCatalogEntry[] }>("/api/v1/radio/catalog"),
  ]);

  const sections: BrowseSection[] = [];

  if (hotRes.status === "fulfilled" && (hotRes.value.tracks?.length || 0) > 0) {
    const tracks = (hotRes.value.tracks || []).map((t) =>
      toTrack({
        track_ref: t.track_ref,
        title: t.title,
        artist: t.artist,
      }),
    );
    sections.push({
      title: host.t("Hot Tracks"),
      pageTitle: host.t("Hot Tracks"),
      subtitle: host.t("Most played across rooms in the last 7 days"),
      tracks,
      morePage: "hot",
    });
  }

  if (roomsRes.status === "fulfilled") {
    const rooms = roomsRes.value.rooms || [];
    const links: BrowseLink[] = rooms.map((rm) => ({
      title: rm.name || rm.id,
      subtitle: rm.now_playing?.title
        ? `${rm.now_playing.title}${rm.now_playing.artist ? " - " + rm.now_playing.artist : ""}`
        : `${rm.listener_count || 0} ${host.t("listeners")}`,
      imageUrl: absUrl(rm.now_playing?.cover_url),
      page: `room:${rm.id}`,
    }));
    sections.push({
      title: host.t("Rooms"),
      links,
      empty: host.t("No rooms yet"),
      morePage: rooms.length > 0 ? "rooms" : undefined,
    });
  }

  if (playlistsRes.status === "fulfilled") {
    const me = storedIdentity()?.id;
    const pls = (playlistsRes.value.playlists || []).map((p) => toPlaylist(p, me));
    sections.push({
      title: host.t("Playlists"),
      playlists: pls,
      empty: host.t("No playlists yet"),
    });
  }

  if (radioRes.status === "fulfilled" && (radioRes.value.entries?.length || 0) > 0) {
    const stations: Station[] = (radioRes.value.entries || []).slice(0, 8).map((e) => ({
      id: e.spec,
      name: e.name,
      description: e.detail || e.provider,
      imageUrl: absUrl(e.cover_url),
    }));
    sections.push({
      title: host.t("Radio"),
      stations,
    });
  }

  return {
    title: "Yuzu Jukebox",
    sections,
  };
}

export async function browse({ page }: { page: string }): Promise<Browse> {
  if (page === "rooms") {
    const res = await apiRequest<{ rooms?: YuzuRoomInfo[] }>("/api/v1/rooms");
    const links: BrowseLink[] = (res.rooms || []).map((rm) => ({
      title: rm.name || rm.id,
      subtitle: rm.now_playing?.title
        ? `${rm.now_playing.title}${rm.now_playing.artist ? " - " + rm.now_playing.artist : ""}`
        : `${rm.listener_count || 0} ${host.t("listeners")}`,
      imageUrl: absUrl(rm.now_playing?.cover_url),
      page: `room:${rm.id}`,
    }));
    return {
      title: host.t("Rooms"),
      sections: [{ title: host.t("All Rooms"), links, empty: host.t("No rooms yet") }],
    };
  }

  if (page === "hot") {
    const res = await apiRequest<{
      tracks?: Array<{ track_ref: string; title: string; artist?: string }>;
    }>("/api/v1/stats/hot", { query: { days: 30, limit: 100 } });
    const tracks = (res.tracks || []).map((t) =>
      toTrack({ track_ref: t.track_ref, title: t.title, artist: t.artist }),
    );
    return {
      title: host.t("Hot Tracks"),
      subtitle: host.t("Last 30 days"),
      sections: [{ title: host.t("Hot Tracks"), tracks, empty: host.t("No play history yet") }],
    };
  }

  if (page.startsWith("room:")) {
    const roomId = page.slice("room:".length);
    const snap = await apiRequest<YuzuRoomSnapshot>(
      `/api/v1/rooms/${encodeURIComponent(roomId)}/state`,
    );
    const sections: BrowseSection[] = [];
    if (snap.playback?.current) {
      sections.push({
        title: host.t("Now Playing"),
        tracks: [toTrack(snap.playback.current)],
      });
    }
    sections.push({
      title: host.t("Up Next"),
      tracks: (snap.queue || []).map(toTrack),
      empty: host.t("Queue is empty"),
    });
    const listenerCount = snap.listeners?.length || 0;
    return {
      title: roomId,
      subtitle: snap.radio
        ? `${host.t("Radio")}: ${snap.radio.description || snap.radio.source}`
        : `${listenerCount} ${host.t("listeners")}`,
      sections,
    };
  }

  throw fail("unavailable", `Unknown page: ${page}`);
}

export async function search({
  query,
  kind,
  offset = 0,
}: {
  query: string;
  kind: "tracks" | "albums" | "artists" | "playlists" | "shows";
  offset?: number;
}): Promise<{
  tracks?: Track[];
  albums?: Album[];
  artists?: Artist[];
  playlists?: Playlist[];
  more?: boolean;
}> {
  if (!query?.trim()) return {};
  if (kind === "shows") return {};

  const limit = 25;
  const providers = await resolveSearchProviders();

  if (kind === "tracks") {
    const results = await Promise.allSettled(
      providers.map((provider) =>
        apiRequest<{ tracks?: YuzuTrack[] }>("/api/v1/search", {
          query: { q: query, provider, category: "song", limit, offset },
        }),
      ),
    );
    const tracks: Track[] = [];
    const seen = new Set<string>();
    let more = false;
    for (const r of results) {
      if (r.status !== "fulfilled") continue;
      const list = r.value.tracks || [];
      if (list.length >= limit) more = true;
      for (const item of list) {
        if (seen.has(item.track_ref)) continue;
        seen.add(item.track_ref);
        tracks.push(toTrack(item));
      }
    }
    return { tracks, more };
  }

  const catMap: Record<string, string> = {
    albums: "album",
    artists: "artist",
    playlists: "playlist",
  };
  const category = catMap[kind];
  const results = await Promise.allSettled(
    providers.map(async (provider) => {
      const res = await apiRequest<{ results?: YuzuSearchResult[] }>("/api/v1/search", {
        query: { q: query, provider, category, limit, offset },
      });
      return { provider, list: res.results || [] };
    }),
  );

  let more = false;
  if (kind === "albums") {
    const albums: Album[] = [];
    for (const r of results) {
      if (r.status !== "fulfilled") continue;
      if (r.value.list.length >= limit) more = true;
      for (const item of r.value.list) {
        if (!item.entity_id) continue;
        albums.push({
          id: `${r.value.provider}:${item.entity_id}`,
          name: item.name || item.entity_id,
          imageUrl: absUrl(item.cover_url),
          artists: item.detail ? [{ id: item.detail, name: item.detail }] : undefined,
        });
      }
    }
    return { albums, more };
  }

  if (kind === "artists") {
    const artists: Artist[] = [];
    for (const r of results) {
      if (r.status !== "fulfilled") continue;
      if (r.value.list.length >= limit) more = true;
      for (const item of r.value.list) {
        if (!item.entity_id) continue;
        artists.push({
          id: `${r.value.provider}:${item.entity_id}`,
          name: item.name || item.entity_id,
          imageUrl: absUrl(item.cover_url),
        });
      }
    }
    return { artists, more };
  }

  if (kind === "playlists") {
    const playlists: Playlist[] = [];
    for (const r of results) {
      if (r.status !== "fulfilled") continue;
      if (r.value.list.length >= limit) more = true;
      for (const item of r.value.list) {
        if (!item.entity_id) continue;
        playlists.push({
          id: `ext:${r.value.provider}:${item.entity_id}`,
          name: item.name || item.entity_id,
          imageUrl: absUrl(item.cover_url),
          description: item.detail || undefined,
        });
      }
    }
    return { playlists, more };
  }

  return {};
}

export async function album({ id }: { id: string }): Promise<{ album: Album; tracks: Track[] }> {
  const split = splitTrackRef(id);
  if (!split) throw fail("unavailable", "Album details not available");
  const res = await apiRequest<{ tracks?: YuzuTrack[] }>("/api/v1/search/entity", {
    query: { provider: split.provider, category: "album", id: split.rawId, limit: 100, offset: 0 },
  });
  const tracks = (res.tracks || []).map(toTrack);
  const first = tracks[0];
  return {
    album: {
      id,
      name: first?.album?.name || split.rawId,
      imageUrl: first?.album?.imageUrl,
      artists: first?.artists,
    },
    tracks,
  };
}

export async function artist({
  id,
}: {
  id: string;
}): Promise<{ artist: Artist; tracks: Track[]; albums?: Album[] }> {
  const split = splitTrackRef(id);
  if (!split) throw fail("unavailable", "Artist details not available");
  const res = await apiRequest<{ tracks?: YuzuTrack[] }>("/api/v1/search/entity", {
    query: { provider: split.provider, category: "artist", id: split.rawId, limit: 50, offset: 0 },
  });
  const tracks = (res.tracks || []).map(toTrack);
  return {
    artist: {
      id,
      name: tracks[0]?.artists?.[0]?.name || split.rawId,
    },
    tracks,
  };
}

export async function playlists(): Promise<Playlist[]> {
  const res = await apiRequest<{ playlists?: YuzuPlaylist[] }>("/api/v1/playlists");
  const me = storedIdentity()?.id;
  return (res.playlists || []).map((p) => toPlaylist(p, me));
}

export async function playlist({ id }: { id: string }): Promise<Playlist> {
  if (id.startsWith("ext:")) {
    throw fail("unsupported", host.t("External search playlists must be imported in Yuzu first."));
  }
  const res = await apiRequest<{ playlist: YuzuPlaylist; items?: YuzuPlaylistItem[] }>(
    `/api/v1/playlists/${encodeURIComponent(id)}`,
  );
  const me = storedIdentity()?.id;
  const base = toPlaylist(res.playlist, me);
  const tracks = (res.items || []).map(toTrack);
  return {
    ...base,
    trackCount: tracks.length,
    tracks,
  };
}

export async function createPlaylist({ name }: { name: string }): Promise<Playlist> {
  const res = await apiRequest<{ playlist: YuzuPlaylist }>("/api/v1/playlists", {
    method: "POST",
    body: { name },
  });
  return toPlaylist(res.playlist, storedIdentity()?.id);
}

export async function renamePlaylist({ id, name }: { id: string; name: string }): Promise<void> {
  await apiRequest(`/api/v1/playlists/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: { name },
  });
}

export async function deletePlaylist({ id }: { id: string }): Promise<void> {
  await apiRequest(`/api/v1/playlists/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export async function addToPlaylist({
  id,
  trackIds,
}: {
  id: string;
  trackIds: string[];
}): Promise<void> {
  await apiRequest(`/api/v1/playlists/${encodeURIComponent(id)}/items`, {
    method: "POST",
    body: { track_refs: trackIds },
  });
}

export async function removeFromPlaylist({
  id,
  trackIds,
}: {
  id: string;
  trackIds: string[];
}): Promise<void> {
  const detail = await apiRequest<{ items?: YuzuPlaylistItem[] }>(
    `/api/v1/playlists/${encodeURIComponent(id)}`,
  );
  const items = detail.items || [];
  const toDelete = new Set(trackIds);
  // Delete in descending ord so earlier indices do not shift remaining ords.
  const ords = items
    .filter((item) => toDelete.has(item.track_ref))
    .map((item) => item.ord)
    .sort((a, b) => b - a);
  for (const ord of ords) {
    await apiRequest(`/api/v1/playlists/${encodeURIComponent(id)}/items/${ord}`, {
      method: "DELETE",
    });
  }
}

export async function movePlaylistTrack({
  id,
  from,
  to,
}: {
  id: string;
  from: number;
  to: number;
}): Promise<void> {
  const detail = await apiRequest<{ items?: YuzuPlaylistItem[] }>(
    `/api/v1/playlists/${encodeURIComponent(id)}`,
  );
  const items = detail.items || [];
  const src = items[from];
  const dst = items[to];
  if (!src || !dst) return;
  await apiRequest(`/api/v1/playlists/${encodeURIComponent(id)}/items/${src.ord}`, {
    method: "PATCH",
    body: { to_ord: dst.ord },
  });
}

export async function recent(): Promise<Track[]> {
  const res = await apiRequest<{
    history?: Array<{ track_ref: string; title: string; artist?: string }>;
  }>("/api/v1/history", { query: { requester: "me", limit: 50 } });
  const seen = new Set<string>();
  const out: Track[] = [];
  for (const row of res.history || []) {
    if (seen.has(row.track_ref)) continue;
    seen.add(row.track_ref);
    out.push(
      toTrack({
        track_ref: row.track_ref,
        title: row.title,
        artist: row.artist,
        cover_url: trackCoverUrl(row.track_ref),
      }),
    );
  }
  return out;
}

const stationOffsets = new Map<string, number>();

export async function stations(): Promise<Station[]> {
  const res = await apiRequest<{ entries?: YuzuRadioCatalogEntry[] }>("/api/v1/radio/catalog");
  return (res.entries || []).map((e) => ({
    id: e.spec,
    name: e.name,
    description: e.detail || e.provider,
    imageUrl: absUrl(e.cover_url),
  }));
}

export async function stationNext({ id }: { id: string }): Promise<Track[]> {
  const offset = stationOffsets.get(id) || 0;
  const limit = 20;
  const res = await apiRequest<{ tracks?: YuzuTrack[] }>("/api/v1/radio/tracks", {
    query: { source: id, limit, offset },
  });
  const tracks = (res.tracks || []).map(toTrack);
  stationOffsets.set(id, tracks.length < limit ? 0 : offset + tracks.length);
  return tracks;
}

export async function lyrics({ id }: { id: string }): Promise<{ lrc?: string; translation?: string }> {
  const res = await apiRequest<{ lrc?: string; tlrc?: string }>("/api/v1/lyrics", {
    query: { track_ref: id },
  });
  return {
    lrc: res.lrc || "",
    translation: res.tlrc || "",
  };
}

export async function isLiked({ ids }: { ids: string[] }): Promise<Record<string, boolean>> {
  const byProvider = new Map<string, string[]>();
  for (const ref of ids) {
    const split = splitTrackRef(ref);
    if (!split || split.provider === "local") continue;
    const list = byProvider.get(split.provider) || [];
    list.push(split.rawId);
    byProvider.set(split.provider, list);
  }

  const result: Record<string, boolean> = {};
  await Promise.allSettled(
    [...byProvider.entries()].map(async ([provider, rawIds]) => {
      const res = await apiRequest<{ liked?: Record<string, boolean> }>(
        `/api/v1/providers/${encodeURIComponent(provider)}/like-check`,
        { query: { ids: rawIds.join(",") } },
      );
      for (const [rawId, liked] of Object.entries(res.liked || {})) {
        result[`${provider}:${rawId}`] = Boolean(liked);
      }
    }),
  );
  return result;
}

export async function like({ id, on }: { id: string; on: boolean }): Promise<void> {
  const split = splitTrackRef(id);
  if (!split || split.provider === "local") {
    throw fail("unsupported", host.t("This source does not support liking tracks."));
  }
  await apiRequest(`/api/v1/providers/${encodeURIComponent(split.provider)}/like`, {
    method: "POST",
    body: { track_id: split.rawId, like: on },
  });
}
