# yuzu-mygo-plugins

MyGo Music plugins for [Yuzu Jukebox](https://github.com/Youwenqwq/yuzu-jukebox).

## Plugins

- **`plugins/yuzu-library`** (`playback: "stream"`) — Stream tracks directly from your Yuzu Jukebox server (local uploads + enabled providers) with MyGo Music's native audio engine, cache, lyrics, and playlists. Requires `POST /api/v1/stream-tickets` on the Yuzu server.
- **`plugins/yuzu-room`** (`playback: "remote"`) — Remote-control Yuzu rooms from MyGo Music (switch rooms via the device picker, enqueue/skip/pause/seek, adjust room output volume), with an optional toggle to spawn a local `yuzu-agent` for synchronized playback.

## Install

Clone this repository, then in MyGo Music open **Plugins → + → Install from folder** and pick:

- `plugins/yuzu-library`
- `plugins/yuzu-room`

## Configuration

- **Server URL**: Base URL of your Yuzu Jukebox server (e.g. `http://127.0.0.1:8080`).
- **Sign-in method**:
  - **Guest / Admin password**: Signs in via `/api/v1/auth/guest` and refreshes automatically.
  - **Manual Session Token**: Use an existing session token (e.g. from OIDC or `yuzu-cli`).
  - **OIDC**: Reserved entry point.
- **Search source filtering**:
  - Prefix your query with a provider ID to filter on the fly: `ncm:周杰伦`, `qq:周杰伦`, `bili:曼波`, `local:demo`.
  - Without a prefix, results are interleaved across enabled providers (music providers prioritized) and tagged with `[NCM]` / `[QQ]` / `[Bili]` / `[Local]`.
- **Local synchronized playback (`yuzu-room`)**: Enable the toggle, set your `Player key` (`yzp_...`), place `yuzu-agent` on `PATH` (or `plugins/yuzu-room/bin/yuzu-agent`), and grant the plugin process permission in MyGo Music.

## Build

Requires [Bun](https://bun.sh/) and Node.js:

```bash
node scripts/build.mjs
```
