import {
  absUrl,
  account,
  apiRequest,
  fail,
  handleAuthSettingChange,
  signIn,
  signOut,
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

export function setSetting({ key }: { key: string; value: string }): void {
  handleAuthSettingChange(key);
}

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
