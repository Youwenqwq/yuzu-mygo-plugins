import {
  account,
  apiRequest,
  fail,
  handleAuthSettingChange,
  serverBaseUrl,
  signIn,
  signOut,
  toTrack,
} from "../shared/client";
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
} from "../shared/catalog";
import type {
  Device,
  RemoteState,
  SpawnedProcess,
  YuzuRoomInfo,
  YuzuRoomSnapshot,
} from "../shared/types";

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
  signOut,
  stationNext,
  stations,
};

const STORAGE_ACTIVE_ROOM = "activeRoomId";
const READY_GATE_WINDOW_MS = 15_000;

let agentProc: SpawnedProcess | null = null;
let agentSignature = "";
let lastPlayedTrackId = "";
let lastPlayAt = 0;

function stopLocalAgent(): void {
  if (!agentProc) return;
  try {
    agentProc.kill();
  } catch {
    // Ignore kill failures on already-exited process.
  }
  agentProc = null;
  agentSignature = "";
}

function syncLocalAgent(): void {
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
      socket,
    ]);
    agentProc = proc;
    agentSignature = sig;
    proc
      .wait()
      .then(() => {
        if (agentProc === proc) {
          agentProc = null;
          agentSignature = "";
        }
      })
      .catch(() => {
        if (agentProc === proc) {
          agentProc = null;
          agentSignature = "";
        }
      });
  } catch (err) {
    console.warn("yuzu-room: failed to spawn yuzu-agent:", String(err));
  }
}

export function setSetting({ key }: { key: string; value: string }): void {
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

async function resolveActiveRoomId(): Promise<string> {
  const stored = (host.storage.get<string>(STORAGE_ACTIVE_ROOM) || "").trim();
  if (stored) return stored;

  const configured = (host.setting("roomId") || "").trim();
  if (configured) {
    host.storage.set(STORAGE_ACTIVE_ROOM, configured);
    return configured;
  }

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
  const active =
    (host.storage.get<string>(STORAGE_ACTIVE_ROOM) || "").trim() ||
    (host.setting("roomId") || "").trim();
  return (res.rooms || []).map((rm, idx) => ({
    id: rm.id,
    name: rm.name && rm.name !== rm.id ? `${rm.name} (${rm.id})` : rm.id,
    active: active ? rm.id === active : idx === 0,
  }));
}

export async function remoteUse({ deviceId }: { deviceId: string }): Promise<void> {
  if (!deviceId) return;
  host.storage.set(STORAGE_ACTIVE_ROOM, deviceId);
  syncLocalAgent();
}

export async function remoteState(): Promise<RemoteState | null> {
  syncLocalAgent();
  const roomId = await resolveActiveRoomId();
  const snap = await apiRequest<YuzuRoomSnapshot>(
    `/api/v1/rooms/${encodeURIComponent(roomId)}/state`,
  );

  const cur = snap.playback?.current;
  let volume = 100;
  try {
    const out = await apiRequest<{ output?: { volume?: number | null } }>(
      `/api/v1/rooms/${encodeURIComponent(roomId)}/output`,
    );
    if (typeof out.output?.volume === "number") {
      volume = out.output.volume;
    }
  } catch {
    // Non-controller roles may not have room output access; fall back to 100.
  }

  if (!cur) {
    // While Yuzu's ready gate is buffering a cold track (up to 15s), playback.current
    // is still null. Keep reporting it as playing so MyGo Music's 4-poll remoteGrace
    // does not prematurely mark the track as ended.
    if (lastPlayedTrackId && Date.now() - lastPlayAt < READY_GATE_WINDOW_MS) {
      return {
        playing: true,
        trackId: lastPlayedTrackId,
        position: 0,
        duration: 0,
        volume,
        device: roomId,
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
  if (pos < 0) pos = 0;
  const duration = cur.duration_ms || 0;
  if (duration > 0 && pos > duration) pos = duration;

  return {
    playing: Boolean(snap.playback.playing),
    trackId: cur.track_ref,
    track: toTrack(cur),
    position: pos,
    duration,
    volume,
    device: roomId,
  };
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
        method: "DELETE",
      });
    } catch (err: unknown) {
      // Clearing an already-empty queue returns 409 conflict; safe to ignore.
      if ((err as { status?: number })?.status !== 409) throw err;
    }
    await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/queue`, {
      method: "POST",
      body: { track_refs: ordered },
    });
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
    // Default "enqueue": append the clicked track to the shared room queue.
    await apiRequest(`/api/v1/rooms/${encodeURIComponent(roomId)}/queue`, {
      method: "POST",
      body: { track_ref: selected },
    });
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
    // Pausing an idle room returns 409 ("nothing is playing"); treat as idempotent.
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
      // Room is either still inside Yuzu's ready-gate buffering window or idle.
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
