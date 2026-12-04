# yuzu-mygo-plugins

Unified MyGo Music plugin for [Yuzu Jukebox](https://github.com/Youwenqwq/yuzu-jukebox).

## Features

Switch seamlessly between three playback modes inside a single plugin (using the **Playback mode** setting + optional **Local synchronized playback** toggle):

1. **Local stream (`stream`)** — Stream directly from your Yuzu Jukebox server (local uploads + NCM/QQ/Bili providers) through MyGo Music's native audio engine, cache, lyrics stage, and downloads.
2. **Remote room control (`remote`)** — Control Yuzu rooms (switch rooms via the device picker, right-click **Add to Remote Queue**, sync room playback & Up Next queue automatically even while paused/idle).
3. **Remote room + local `yuzu-agent`** — Spawn `yuzu-agent` locally to play room audio in millisecond-level sync alongside other room speakers.

> Dynamic `playbackSetting` switching, `RemoteState.Track`/`Queue` passive sync, `remoteEnqueue`, and `searchFilters` chips are supported in [Youwenqwq/mygo-music (`custom`)](https://github.com/Youwenqwq/mygo-music/tree/custom). On vanilla MyGo Music, the plugin falls back to local `stream` playback.

## Install

In MyGo Music, open **Plugins → + → Install from folder** and choose this repository folder directly (or install from GitHub: `Youwenqwq/yuzu-mygo-plugins`).

## Build

Requires [Bun](https://bun.sh/) and Node.js:

```bash
node scripts/build.mjs
```
