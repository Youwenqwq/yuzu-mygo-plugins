import { ensureToken, serverBaseUrl, toTrack } from "./client";
import type {
  HostWebSocket,
  RemoteState,
  YuzuQueueEntry,
  YuzuRoomSnapshot,
} from "./types";

interface WsEnvelope {
  type: string;
  ref?: string;
  data?: unknown;
}

type PlaybackState = YuzuRoomSnapshot["playback"];

let activeGen = 0;
let activeRoomId = "";
let activeWs: HostWebSocket | null = null;
let wsReady = false;
let clockOffsetMs = 0;
let lastSyncAt = 0;

let latestPlayback: PlaybackState | null = null;
let latestQueue: YuzuQueueEntry[] = [];
let latestVolume = 100;
let queueSnapshotChunks: YuzuQueueEntry[] = [];
let queuePatchOps: QueuePatchOp[] = [];

interface QueuePatchOp {
  op: "add" | "remove" | "move" | "clear";
  index?: number;
  item?: YuzuQueueEntry;
  entry_id?: string;
  to_index?: number;
}

let refSeq = 0;
const pendingCalls = new Map<
  string,
  { resolve: (msg: WsEnvelope) => void; reject: (err: Error) => void }
>();

export function serverNowMs(): number {
  return Date.now() + clockOffsetMs;
}

export function setKnownVolume(vol: number): void {
  latestVolume = vol;
}

export function stopRoomSync(): void {
  activeGen++;
  activeRoomId = "";
  wsReady = false;
  latestPlayback = null;
  latestQueue = [];
  if (activeWs) {
    try {
      activeWs.close();
    } catch {
      // Ignore close error.
    }
    activeWs = null;
  }
  for (const [, p] of pendingCalls) {
    p.reject(new Error("ws closed"));
  }
  pendingCalls.clear();
}

export function ensureRoomSync(roomId: string): void {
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
  void runWsLoop(gen, roomId);
}

export function getWsQueueEntries(roomId: string): YuzuQueueEntry[] | null {
  if (!wsReady || activeRoomId !== roomId) return null;
  return latestQueue;
}

export function getWsRemoteState(roomId: string): RemoteState | null | undefined {
  if (!wsReady || activeRoomId !== roomId || !latestPlayback) {
    return undefined; // Caller should fall back to HTTP state.
  }
  return buildRemoteState(roomId, latestPlayback, latestQueue, latestVolume);
}

export function buildRemoteState(
  roomId: string,
  playback: PlaybackState,
  queue: YuzuQueueEntry[],
  volume: number,
): RemoteState | null {
  const cur = playback?.current;
  if (!cur) return null;

  const rate = playback.rate || 1;
  let pos = playback.position_ms || 0;
  if (playback.playing && playback.updated_at) {
    pos += Math.round((serverNowMs() - playback.updated_at) * rate);
  }
  // Keep negative start-lead values so MyGo Music can prebuffer and start on time.
  const duration = cur.duration_ms || 0;
  if (duration > 0 && pos > duration) pos = duration;

  return {
    playing: Boolean(playback.playing),
    trackId: cur.track_ref,
    track: toTrack(cur),
    queue: (queue || []).map(toTrack),
    position: pos,
    duration,
    volume,
    device: roomId,
  };
}

function emitNow(roomId: string): void {
  if (typeof host.emitRemoteState !== "function") return;
  if (!latestPlayback) {
    host.emitRemoteState(null);
    return;
  }
  host.emitRemoteState(buildRemoteState(roomId, latestPlayback, latestQueue, latestVolume));
}

function wsCall(ws: HostWebSocket, type: string, data: unknown): Promise<WsEnvelope> {
  const ref = `r${++refSeq}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingCalls.delete(ref);
      reject(new Error(`ws ${type} timeout`));
    }, 10_000);
    pendingCalls.set(ref, {
      resolve: (msg) => {
        clearTimeout(timer);
        resolve(msg);
      },
      reject: (err) => {
        clearTimeout(timer);
        reject(err);
      },
    });
    ws.send(JSON.stringify({ type, ref, data })).catch((err) => {
      clearTimeout(timer);
      pendingCalls.delete(ref);
      reject(err instanceof Error ? err : new Error(String(err)));
    });
  });
}

async function syncClock(ws: HostWebSocket, rounds: number): Promise<void> {
  let bestRTT = Number.MAX_SAFE_INTEGER;
  let bestOffset = clockOffsetMs;
  for (let i = 0; i < rounds; i++) {
    const t0 = Date.now();
    const res = await wsCall(ws, "ping", { client_time: t0 });
    const now = Date.now();
    const d = res.data as { server_time?: number } | undefined;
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

function toWsUrl(base: string): string {
  if (/^https:\/\//i.test(base)) return base.replace(/^https:\/\//i, "wss://") + "/ws/v1";
  return base.replace(/^http:\/\//i, "ws://") + "/ws/v1";
}

function applyQueuePatchOps(ops: QueuePatchOp[]): void {
  let next = [...latestQueue];
  for (const op of ops) {
    switch (op.op) {
      case "add":
        if (op.item) {
          const idx =
            typeof op.index === "number"
              ? Math.max(0, Math.min(next.length, op.index))
              : next.length;
          next.splice(idx, 0, op.item);
        }
        break;
      case "remove":
        if (op.entry_id) {
          next = next.filter((e) => e.entry_id !== op.entry_id);
        }
        break;
      case "move":
        if (op.entry_id && typeof op.to_index === "number") {
          const idx = next.findIndex((e) => e.entry_id === op.entry_id);
          if (idx >= 0) {
            const [moved] = next.splice(idx, 1);
            const to = Math.max(0, Math.min(next.length, op.to_index));
            next.splice(to, 0, moved);
          }
        }
        break;
      case "clear":
        next = [];
        break;
    }
  }
  latestQueue = next;
}

async function runWsLoop(gen: number, roomId: string): Promise<void> {
  let backoffMs = 1000;

  while (gen === activeGen && activeRoomId === roomId) {
    let ws: HostWebSocket | null = null;
    const startedAt = Date.now();
    try {
      const base = serverBaseUrl();
      const token = await ensureToken();
      if (gen !== activeGen) return;

      ws = await host.ws!(toWsUrl(base));
      if (gen !== activeGen) {
        ws.close();
        return;
      }
      activeWs = ws;

      // Start reader pump so wsCall() can receive responses concurrently.
      const readerDone = (async () => {
        for (;;) {
          const raw = await ws!.recv();
          if (raw === null) break;
          let msg: WsEnvelope;
          try {
            msg = JSON.parse(raw) as WsEnvelope;
          } catch {
            continue;
          }
          if (msg.ref && pendingCalls.has(msg.ref)) {
            const p = pendingCalls.get(msg.ref)!;
            pendingCalls.delete(msg.ref);
            if (msg.type === "error") {
              const errData = msg.data as { message?: string } | undefined;
              p.reject(new Error(errData?.message || "ws error"));
            } else {
              p.resolve(msg);
            }
            continue;
          }
          if (gen !== activeGen) continue;

          if (msg.type === "playback.changed") {
            const pb = msg.data as PlaybackState | undefined;
            if (pb) {
              latestPlayback = pb;
              emitNow(roomId);
            }
          } else if (msg.type === "queue.snapshot") {
            const snap = msg.data as {
              part?: number;
              items?: YuzuQueueEntry[];
              done?: boolean;
            } | undefined;
            if ((snap?.part || 0) === 0) {
              queueSnapshotChunks = [];
            }
            if (snap?.items?.length) {
              queueSnapshotChunks.push(...snap.items);
            }
            if (snap?.done !== false) {
              latestQueue = queueSnapshotChunks;
              queueSnapshotChunks = [];
              emitNow(roomId);
            }
          } else if (msg.type === "queue.patch") {
            const patch = msg.data as {
              part?: number;
              ops?: QueuePatchOp[];
              done?: boolean;
            } | undefined;
            if ((patch?.part || 0) === 0) {
              queuePatchOps = [];
            }
            if (patch?.ops?.length) {
              queuePatchOps.push(...patch.ops);
            }
            if (patch?.done !== false) {
              applyQueuePatchOps(queuePatchOps);
              queuePatchOps = [];
              emitNow(roomId);
            }
          }
        }
      })();

      await syncClock(ws, 3);
      await wsCall(ws, "auth", { session_token: token });
      await wsCall(ws, "room.join", { room_id: roomId, password: "" });
      wsReady = true;

      // Periodic 60s clock resync while connected.
      const resyncTimer = setInterval(() => {
        if (gen !== activeGen || activeWs !== ws || !wsReady) return;
        if (Date.now() - lastSyncAt >= 55_000) {
          void syncClock(ws!, 2).catch(() => {});
        }
      }, 30_000);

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
        } catch {
          // Ignore.
        }
      }
      for (const [, p] of pendingCalls) {
        p.reject(new Error("ws disconnected"));
      }
      pendingCalls.clear();
    }

    if (gen !== activeGen || activeRoomId !== roomId) return;
    if (Date.now() - startedAt > 10_000) {
      backoffMs = 1000;
    }
    await new Promise((r) => setTimeout(r, backoffMs));
    backoffMs = Math.min(30_000, backoffMs * 2);
  }
}
