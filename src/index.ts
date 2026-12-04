import {
  absUrl,
  account,
  apiRequest,
  fail,
  handleAuthSettingChange,
  signIn,
  signOut as baseSignOut,
} from "./shared/client";
import {
  buildRemoteState,
  ensureRoomSync,
  getWsQueueEntries,
  getWsRemoteState,
  setKnownVolume,
  stopRoomSync,
} from "./shared/ws";
import {
  addToPlaylist,
  album,
  artist,
  browse,
  createPlaylist,
  deletePlaylist,
  home,
  isLiked,
  like,
  lyrics,
  movePlaylistTrack,
  playlist,
  playlists,
  recent,
  removeFromPlaylist,
  renamePlaylist,
  search,
  searchFilters,
  stationNext,
  stations,
  syncPlaylist,
} from "./shared/catalog";
import type {
  Device,
  RemoteState,
  YuzuRoomInfo,
  YuzuRoomSnapshot,
} from "./shared/types";

export {
  account,
  addToPlaylist,
  album,
  artist,
  browse,
  createPlaylist,
  deletePlaylist,
  home,
  isLiked,
  like,
  lyrics,
  movePlaylistTrack,
  playlist,
  playlists,
  recent,
  removeFromPlaylist,
  renamePlaylist,
  search,
  searchFilters,
  signIn,
  stationNext,
  stations,
  syncPlaylist,
};

export async function signOut(): Promise<void> {
  stopRoomSync();
  await baseSignOut();
}

const STORAGE_ACTIVE_ROOM = "activeRoomId";
const READY_GATE_WINDOW_MS = 15_000;

let lastPlayedTrackId = "";
let lastPlayAt = 0;

export function setSetting({ key, value }: { key: string; value: string }): void {
  handleAuthSettingChange(key);
  if (key === "server" || (key === "playbackMode" && value !== "remote")) {
    stopRoomSync();
  }
}

// Local stream playback (used in "This Computer" mode and "Play Audio Here").
export async function stream({
  id,
}: {
  id: string;
  quality?: string;
}): Promise<{
  url: string;
  type: string;
  size?: number;
  bitRate?: number;
}> {
  const res = await apiRequest<{
    stream_url?: string;
    format?: string;
    size_bytes?: number;
    bitrate_kbps?: number;
  }>("/api/v1/stream-tickets", {
    method: "POST",
    body: { track_ref: id },
  });
  const url = absUrl(res.stream_url);
  if (!url) {
    throw fail("unavailable", host.t("Failed to obtain stream URL from Yuzu server."));
  }
  return {
    url,
    type: res.format || "mp3",
    size: res.size_bytes || undefined,
    bitRate: res.bitrate_kbps || undefined,
  };
}

// Remote room control.
async function resolveActiveRoomId(): Promise<string> {
  const stored = (host.storage.get<string>(STORAGE_ACTIVE_ROOM) || "").trim();
  if (stored) return stored;

  const res = await apiRequest<{ rooms?: YuzuRoomInfo[] }>("/api/v1/rooms");
  const first = res.rooms?.[0];
  if (!first) {
    throw fail("setup", host.t("No rooms found on the Yuzu server. Create a room first."));
  }
  host.storage.set(STORAGE_ACTIVE_ROOM, first.id);
  return first.id;
}

export async function remoteDevices(): Promise<Device[]> {
  const res = await apiRequest<{ rooms?: YuzuRoomInfo[] }>("/api/v1/rooms");
  const active = (host.storage.get<string>(STORAGE_ACTIVE_ROOM) || "").trim();
  return (res.rooms || []).map((rm, idx) => ({
    id: rm.id,
    name: rm.name && rm.name !== rm.id ? `${rm.name} (${rm.id})` : rm.id,
    active: active ? rm.id === active : idx === 0,
  }));
}

export async function remoteUse({ deviceId }: { deviceId: string }): Promise<void> {
  if (!deviceId) return;
  host.storage.set(STORAGE_ACTIVE_ROOM, deviceId);
  if ((host.setting("playbackMode") || "").trim() === "remote") {
    ensureRoomSync(deviceId);
  }
}

export async function remoteState(): Promise<RemoteState | null> {
  const roomId = await resolveActiveRoomId();
  ensureRoomSync(roomId);

  const wsState = getWsRemoteState(roomId);
  if (wsState !== undefined) {
    if (wsState === null && lastPlayedTrackId && Date.now() - lastPlayAt < READY_GATE_WINDOW_MS) {
      // Negative position tells MyGo Music the room is still in Yuzu's ready-gate
      // prebuffer window so local follow-audio stays paused at 0 instead of looping 0..1s.
      return {
        playing: true,
        trackId: lastPlayedTrackId,
        position: -500,
        duration: 0,
        volume: 100,
        device: roomId,
      };
    }
    if (wsState?.trackId) {
      lastPlayedTrackId = wsState.trackId;
    }
    return wsState;
  }

  // Fallback to HTTP state while WebSocket is connecting or reconnecting.
  const snap = await apiRequest<YuzuRoomSnapshot>(
    `/api/v1/rooms/${encodeURIComponent(roomId)}/state`,
  );

  let volume = 100;
  try {
    const out = await apiRequest<{ output?: { volume?: number | null } }>(
      `/api/v1/rooms/${encodeURIComponent(roomId)}/output`,
    );
    if (typeof out.output?.volume === "number") {
      volume = out.output.volume;
      setKnownVolume(volume);
    }
  } catch {
    // Non-controller roles may not have room output access; fall back to 100.
  }

  const state = buildRemoteState(roomId, snap.playback, snap.queue || [], volume);
  if (!state) {
    if (lastPlayedTrackId && Date.now() - lastPlayAt < READY_GATE_WINDOW_MS) {
      return {
        playing: true,
        trackId: lastPlayedTrackId,
        position: -500,
        duration: 0,
        volume,
        device: roomId,
      };
    }
    return null;
  }

  if (state.trackId) {
    lastPlayedTrackId = state.trackId;
  }
  return state;
}

export async function remotePlay({
  ids,
  start = 0,
  position = 0,
}: {
  ids: string[];
  start?: number;
  position?: number;
}): Promise<void> {
  if (!ids || ids.length === 0) return;
  const roomId = await resolveActiveRoomId();
  const action = (host.setting("playAction") || "").trim() || "playNext";
  const selected = ids[start] || ids[0];

  if (action === "replace") {
    const ordered = ids.slice(start, start + 100);
    try {
      await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/queue`, {
        method: "DELETE",
      });
    } catch (err: unknown) {
      if ((err as { status?: number })?.status !== 409) throw err;
    }
    await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/queue`, {
      method: "POST",
      body: { track_refs: ordered },
    });
    lastPlayedTrackId = selected;
    lastPlayAt = Date.now();
    try {
      await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/playback/skip`, {
        method: "POST",
      });
    } catch {
      // Room might have been idle so queue add already started playback.
    }
  } else if (action === "playNext") {
    const res = await apiRequest<{ entry_ids?: string[] }>(
      `/api/v1/rooms/${encodeURIComponent(roomId)}/queue`,
      {
        method: "POST",
        body: { track_ref: selected },
      },
    );
    lastPlayedTrackId = selected;
    lastPlayAt = Date.now();
    const entryId = res.entry_ids?.[0];
    if (entryId) {
      try {
        await apiRequest(
          `/api/v1/rooms/${encodeURIComponent(roomId)}/queue/${encodeURIComponent(entryId)}`,
          { method: "PATCH", body: { to_index: 0 } },
        );
      } catch {
        // Ignore if entry is already playing or at index 0.
      }
      try {
        await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/playback/skip`, {
          method: "POST",
        });
      } catch {
        // Ignore if room was idle.
      }
    }
  } else {
    await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/queue`, {
      method: "POST",
      body: { track_ref: selected },
    });
    lastPlayedTrackId = selected;
    lastPlayAt = Date.now();
  }

  if (position > 0) {
    try {
      await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/playback/seek`, {
        method: "POST",
        body: { position_ms: Math.round(position) },
      });
    } catch {
      // Best-effort seek.
    }
  }
}

export async function remotePause(): Promise<void> {
  const roomId = await resolveActiveRoomId();
  try {
    await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/playback/pause`, {
      method: "POST",
    });
  } catch (err: unknown) {
    if ((err as { status?: number })?.status !== 409) throw err;
  }
}

export async function remoteResume(): Promise<void> {
  const roomId = await resolveActiveRoomId();
  try {
    await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/playback/resume`, {
      method: "POST",
    });
  } catch (err: unknown) {
    if ((err as { status?: number })?.status === 409) {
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

export async function remoteSeek({ position }: { position: number }): Promise<void> {
  const roomId = await resolveActiveRoomId();
  try {
    await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/playback/seek`, {
      method: "POST",
      body: { position_ms: Math.max(0, Math.round(position)) },
    });
  } catch (err: unknown) {
    if ((err as { status?: number })?.status === 409 && Date.now() - lastPlayAt < READY_GATE_WINDOW_MS) {
      return;
    }
    throw err;
  }
}

export async function remoteVolume({ percent }: { percent: number }): Promise<void> {
  const roomId = await resolveActiveRoomId();
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/output`, {
    method: "PATCH",
    body: { volume: clamped },
  });
}

export async function remoteEnqueue({ ids }: { ids: string[] }): Promise<void> {
  if (!ids || ids.length === 0) return;
  const roomId = await resolveActiveRoomId();
  await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/queue`, {
    method: "POST",
    body: ids.length === 1 ? { track_ref: ids[0] } : { track_refs: ids.slice(0, 100) },
  });
}

export async function remoteSkip(): Promise<void> {
  const roomId = await resolveActiveRoomId();
  try {
    await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/playback/skip`, {
      method: "POST",
    });
  } catch (err: unknown) {
    if ((err as { status?: number })?.status !== 409) throw err;
  }
}

async function resolveQueueEntryId(
  roomId: string,
  index: number,
  trackId?: string,
): Promise<string | null> {
  let queue = getWsQueueEntries(roomId);
  if (!queue) {
    const snap = await apiRequest<YuzuRoomSnapshot>(
      `/api/v1/rooms/${encodeURIComponent(roomId)}/state`,
    );
    queue = snap.queue || [];
  }
  const byIdx = queue[index];
  if (byIdx && (!trackId || byIdx.track_ref === trackId)) {
    return byIdx.entry_id;
  }
  if (trackId) {
    const byTrack = queue.find((e) => e.track_ref === trackId);
    if (byTrack) return byTrack.entry_id;
  }
  return byIdx?.entry_id || null;
}

export async function remoteRemoveQueue({
  index,
  trackId,
}: {
  index: number;
  trackId?: string;
}): Promise<void> {
  const roomId = await resolveActiveRoomId();
  const entryId = await resolveQueueEntryId(roomId, index, trackId);
  if (!entryId) return;
  await apiRequest(
    `/api/v1/rooms/${encodeURIComponent(roomId)}/queue/${encodeURIComponent(entryId)}`,
    { method: "DELETE" },
  );
}

export async function remoteMoveQueue({
  from,
  to,
  trackId,
}: {
  from: number;
  to: number;
  trackId?: string;
}): Promise<void> {
  const roomId = await resolveActiveRoomId();
  const entryId = await resolveQueueEntryId(roomId, from, trackId);
  if (!entryId) return;
  await apiRequest(
    `/api/v1/rooms/${encodeURIComponent(roomId)}/queue/${encodeURIComponent(entryId)}`,
    { method: "PATCH", body: { to_index: Math.max(0, to) } },
  );
}

export async function remoteClearQueue(): Promise<void> {
  const roomId = await resolveActiveRoomId();
  try {
    await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/queue`, {
      method: "DELETE",
    });
  } catch (err: unknown) {
    if ((err as { status?: number })?.status !== 409) throw err;
  }
}
