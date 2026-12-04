// MyGo Music plugin host global declarations & shared data types.

export interface HostStorage {
  get<T = unknown>(key: string): T | undefined;
  set(key: string, value: unknown): void;
  remove(key: string): void;
}

export interface SpawnedProcess {
  pid: number;
  write(text: string): void;
  closeStdin(): void;
  readLine(): Promise<string | null>;
  wait(): Promise<number>;
  kill(): void;
  errorOutput(): string;
}

export interface HostWebSocket {
  send(text: string): Promise<void>;
  recv(): Promise<string | null>;
  close(): void;
}

export interface HostAPI {
  platform: string;
  arch: string;
  dir: string;
  dataDir: string;
  storage: HostStorage;
  setting(key: string): string;
  t(text: string): string;
  language(): string;
  openURL(url: string): void;
  signInPrompt(prompt: { qr?: string; text?: string }): void;
  waitForRedirect(opts: {
    port: number;
    path?: string;
    timeout?: number;
    page?: string;
  }): Promise<Record<string, string>>;
  spawn(command: string, args: string[]): SpawnedProcess;
  ws?: (url: string, headers?: Record<string, string>) => Promise<HostWebSocket>;
  emitRemoteState?: (state: RemoteState | null) => void;
}

declare global {
  const host: HostAPI;
}

// MyGo Music JSON shapes (internal/music/music.go)

export interface Artist {
  id: string;
  name: string;
  imageUrl?: string;
  following?: boolean;
}

export interface Album {
  id: string;
  name: string;
  imageUrl?: string;
  artists?: Artist[];
  released?: string;
  saved?: boolean;
}

export interface Track {
  id: string;
  name: string;
  artists?: Artist[];
  album: Album;
  duration: number;
  url?: string;
  unavailable?: boolean;
}

export interface Playlist {
  id: string;
  name: string;
  imageUrl?: string;
  description?: string;
  owner?: string;
  trackCount?: number;
  mine?: boolean;
  saved?: boolean;
  fixed?: boolean;
  tracks?: Track[];
}

export interface Station {
  id: string;
  name: string;
  description?: string;
  imageUrl?: string;
}

export interface BrowseLink {
  title: string;
  subtitle?: string;
  imageUrl?: string;
  page: string;
}

export interface BrowseSection {
  title?: string;
  tracks?: Track[];
  albums?: Album[];
  artists?: Artist[];
  playlists?: Playlist[];
  stations?: Station[];
  links?: BrowseLink[];
  morePage?: string;
  empty?: string;
  pageTitle?: string;
  subtitle?: string;
}

export interface Browse {
  title?: string;
  subtitle?: string;
  imageUrl?: string;
  description?: string;
  sections?: BrowseSection[];
}

export interface Account {
  id: string;
  name: string;
  imageUrl?: string;
  page?: string;
}

export interface Device {
  id: string;
  name: string;
  active?: boolean;
}

export interface RemoteState {
  playing: boolean;
  trackId?: string;
  track?: Track;
  queue?: Track[];
  position: number;
  duration: number;
  volume: number;
  device?: string;
}

// Yuzu Jukebox API shapes

export interface YuzuIdentity {
  id: string;
  name: string;
  kind?: string;
  roles?: string[];
  avatar?: string;
  avatar_url?: string;
}

export interface YuzuContributor {
  role: string;
  name: string;
  entity_id?: string;
}

export interface YuzuTrack {
  track_ref: string;
  title: string;
  artist?: string;
  duration_ms?: number;
  album?: string;
  cover_url?: string;
  source_url?: string;
  contributors?: YuzuContributor[];
}

export interface YuzuSearchResult {
  type: "song" | "artist" | "album" | "playlist";
  track?: YuzuTrack;
  entity_id?: string;
  name?: string;
  detail?: string;
  cover_url?: string;
}

export interface YuzuPlaylist {
  id: string;
  name: string;
  description?: string;
  cover_url?: string;
  created_by?: string;
  bound_provider?: string;
  bound_remote_id?: string;
  track_count?: number;
  item_count?: number;
}

export interface YuzuPlaylistItem extends YuzuTrack {
  ord: number;
  added_at?: number;
}

export interface YuzuRoomInfo {
  id: string;
  name: string;
  listener_count?: number;
  now_playing?: {
    title: string;
    artist?: string;
    duration_ms?: number;
    cover_url?: string;
    position_ms?: number;
    updated_at?: number;
    playing?: boolean;
    rate?: number;
  } | null;
}

export interface YuzuQueueEntry extends YuzuTrack {
  entry_id: string;
  requested_by?: string;
  requester_name?: string;
  added_at?: number;
}

export interface YuzuRoomSnapshot {
  playback: {
    current: YuzuQueueEntry | null;
    position_ms: number;
    updated_at: number;
    playing: boolean;
    rate: number;
  };
  queue: YuzuQueueEntry[];
  radio?: {
    source: string;
    description: string;
    finite: boolean;
    shuffle: boolean;
    once: boolean;
  } | null;
  listeners?: Array<{ id: string; name: string }>;
}

export interface YuzuRadioCatalogEntry {
  provider: string;
  spec: string;
  name: string;
  cover_url?: string;
  detail?: string;
  finite: boolean;
  requires_credential?: boolean;
}
