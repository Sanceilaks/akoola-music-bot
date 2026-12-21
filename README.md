<p align="center">
  <img src="docs/logo.svg" width="407" alt="Akoola">
</p>

<p align="center">
  <small>Logo icon by <a href="https://github.com/crystal-pitsa">@crystal-pitsa</a></small>
</p>

<p align="center">
  <strong>Multi-source music playback for Sharkord voice channels.</strong>
</p>

<p align="center">
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&amp;logo=typescript&amp;logoColor=white" alt="TypeScript" height="20"></a>
  <a href="https://bun.sh/"><img src="https://img.shields.io/badge/Bun-242424?style=flat-square&amp;logo=bun&amp;logoColor=white" alt="Bun" height="20"></a>
  <a href="https://sharkord.com/"><img src="https://img.shields.io/badge/Sharkord-SDK%20v3-5865F2?style=flat-square" alt="Sharkord SDK v3" height="20"></a>
  <a href="https://ffmpeg.org/"><img src="https://img.shields.io/badge/FFmpeg-007808?style=flat-square&amp;logo=ffmpeg&amp;logoColor=white" alt="FFmpeg" height="20"></a>
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#providers">Providers</a> ·
  <a href="#administration">Administration</a> ·
  <a href="#player">Player</a> ·
  <a href="#development">Development</a>
</p>

> [!WARNING]
> This project is slopware. No line of it, including this warning, was written by a human.

A Sharkord plugin that plays YouTube, Spotify metadata, SoundCloud, and Yandex Music into a voice channel. Plugin SDK v3.

The plugin can use [Volna](docs/volna.md) for search, metadata, and audio across all four providers. Existing installations keep their default routes until an administrator selects Volna.

Configuration lives in Sharkord plugin storage. Administrators edit it from General, Services, Proxies, YDLS, Volna, Backup, and Diagnostic.

## At a glance

| Source | Search and default metadata | Audio options |
| --- | --- | --- |
| YouTube / YouTube Music | youtubei.js | Local yt-dlp, YDLS, Volna |
| Spotify | Spotify Web API | YouTube recording matched by Akoola (local yt-dlp or YDLS) or Volna |
| SoundCloud | Local yt-dlp | Raw link, local yt-dlp, YDLS, Volna |
| Yandex Music | ya-music-api-ts-lib | Native Raw link, trusted Volna |

The plugin includes a per-channel queue, playback controls, independent metadata, artwork, and streaming proxy settings, concurrent streaming candidates, optional Usque/WARP integration, and English/Russian localization.

For a new installation, start with [Install](#install) and [Development](#development) for the Sharkord SDK links, then configure the services you want to enable in the plugin settings.

## Providers

- **YouTube / YouTube Music.** Text search, video and song links, playlists, YouTube Music albums and playlists, and `youtu.be` links. Metadata does not request download formats.
- **Spotify.** Text search and track, album, and playlist URLs when the application can read them. Local yt-dlp and YDLS play Akoola's YouTube Music match. Volna receives the Spotify URL and matches the recording itself. Spotify's developer policy does not allow mixing Spotify content with another service's streams.
- **SoundCloud.** Text search, track links, albums and playlists, user profiles and uploads, public likes, and `on.soundcloud.com` or `snd.sc` short links. The default metadata backend uses local yt-dlp. Volna can resolve supported links when selected in Services. Flat collection entries with a title and SoundCloud URL need no further request; entries missing that information are resolved individually. Flat profile and likes entries may omit artwork and duration. Native collections are capped at 500 tracks.
- **Yandex Music.** Search, track, album, and playlist links. The OAuth token goes to `https://api.music.yandex.net` for native requests. Using Volna with Yandex requires explicit trust on the selected connection.

A text query uses the provider selected in the player. A recognized URL uses the provider that owns it. The choice is per viewer. There is no server-wide default provider.

## Administration

Open the plugin in server settings. The tabs are General, Services, Proxies, YDLS, Volna, Backup, and Diagnostic. They are visible to people who can manage plugins, and every change is checked again on the server with `MANAGE_PLUGINS`.

- **General.** Opus bitrate, default `128k`. Metadata Source, Metadata Proxy, Artwork Proxy, and Streaming Proxy live here. The optional Usque section appears after it is installed. Settings import and export are on **Backup**. See [Settings backups](docs/settings-backup.md).
- **Proxies.** Named HTTP, HTTPS, and SOCKS5 proxies. SOCKS5 is only for local yt-dlp. See [Proxy routing](docs/proxy-routing.md).
- **YDLS and Volna.** Named server connections with optional path prefixes and write-only custom headers. The Volna tab follows YDLS. See [Configure Volna](docs/volna.md).
- **Services.** Enable a provider, choose Metadata Source, pick proxies, and set credentials. YouTube and SoundCloud need no API key. Spotify needs a client ID and client secret. Yandex needs the OAuth token.

Secrets stay on the server. Ordinary users only learn which providers are available.

## Optional Usque (Cloudflare WARP)

The optional Usque section is in **General**. Before installation it shows the current status and points to the native `update-usque` command in Commands.

The Commands button downloads an architecture-specific release ZIP from [usque](https://github.com/Diniboy1123/usque), verifies its SHA-256 checksum, and replaces the binary under plugin data. **Register** runs Usque's `register --accept-tos`; this accepts Cloudflare's terms and creates a local WARP device. The private key and access token stay in plugin data and are never sent to the admin client. **Unregister** removes only those local credentials. Usque 5.0 has no plugin-accessible command that revokes the remote WARP device; remove it separately if device revocation is required.

The section shows installed version, local registration, process state, and the latest connection state. Settings include enable, HTTP or SOCKS5 local proxy, Standard or optimized L4 mode, HTTP/3 or HTTP/2 transport, custom SNI, custom endpoint address and port, local port, and optional proxy authentication. L4 supports HTTP/3 only. Unsupported controls are disabled based on mode and the installed CLI's help output; blank values use upstream defaults. The local listener always binds to `127.0.0.1`. Settings are saved only after validation and restart the enabled process with exponential restart backoff.

**Test Connection** makes a Cloudflare trace request through the configured local proxy and requires `warp=on`. HTTP authentication uses Bun's proxy fetch. SOCKS5 uses a direct local SOCKS/TLS probe because Bun's fetch cannot use SOCKS. A SOCKS5 WARP proxy therefore can be selected only by local yt-dlp, not provider, YDLS, artwork, or metadata requests. Proxy authentication credentials are passed on the Usque command line because its current CLI accepts them only as flags; avoid process-list exposure where that matters.

**Add WARP to Proxies** creates or synchronizes one managed entry named `WARP` using the local endpoint and authentication; duplicate names are rejected case-insensitively. Ordinary proxy-reference rules still protect it. **Uninstall** first removes the managed WARP proxy through those same safeguards, stops the process, and deletes the binary. It keeps the local WARP registration and its credentials unless Unregister was used separately.

## Proxy inheritance

Metadata, artwork, and streaming proxies are independent. Chains, Volna instance routes, and SOCKS5 limits are in [Proxy routing](docs/proxy-routing.md).

## Yandex token and hosts

The client is [`ya-music-api-ts-lib`](https://github.com/Stmol/yandex-music-api-ts-lib) 1.2.0. Native requests go only to `https://api.music.yandex.net`. Track files must be `https` on a Yandex host; the token is not sent to the CDN. Volna token rules are in [Configure Volna](docs/volna.md).

Create a token with the public Yandex Music client (there is no separate client secret):

`https://oauth.yandex.ru/authorize?response_type=token&client_id=23cabbbdc6cd418abb4b39c32c41195d`

Paste the `access_token` value only. Without Yandex Plus the API often returns a 30 second preview. The player marks that preview.

## Install

This repository provides source code. Install Bun, run `bun install`, and link the Sharkord SDK packages as described in [Development](#development). Run `bun run build` after linking them.

Build the plugin and put the `akoola-music-bot` directory in Sharkord's plugin directory, usually `~/.config/sharkord/plugins`. See [Data Dir](https://sharkord.com/docs/data-dir).

`SHARKORD_PLUGINS_PATH` in `.env` makes `bun run build` copy the build there.

On first launch the plugin downloads ffmpeg into its data directory (`plugin-data/akoola-music-bot/bin`) from [plugin-binaries](https://github.com/diogomartino/plugin-binaries/releases/latest). YouTube and Spotify local streaming, and SoundCloud's default metadata backend, need `yt-dlp`. The plugin uses a copy in that same `bin` directory when present, otherwise `yt-dlp` on `PATH`. `/update-yt-dlp` downloads a copy into `bin`. Remote streaming requires a configured Volna or YDLS connection. Usque is optional and is downloaded only from its Commands button. The Rust helper in `ydls-helper/` is not called by the plugin.

## Player

The note button is in the top bar while you are in a voice channel.

YouTube, Spotify, SoundCloud, and Yandex are tabs above the search field. YouTube is red (`#FF0033`), Spotify is green (`#1ED760`), SoundCloud is orange (`#FF5500`), and Yandex is yellow (`#FFDB4D`). The tab colors the search controls. The track that is actually playing colors the indicator and the progress bar. Switching tabs does not recolor the current track. A Spotify item that is played through YouTube Music stays green.

The first available provider is Yandex when Yandex is configured, otherwise the first provider that is available. A disabled or unconfigured provider does not accept a request.

Stop clears that channel's queue. Skip moves forward. Seek restarts ffmpeg on the same RTP port. Encrypted Yandex audio is written to a temp file before a seek. A pipe that cannot be reopened is not presented as seekable.

## Permissions

Player actions require `JOIN_VOICE_CHANNELS`. The server checks that on every call. Administration requires `MANAGE_PLUGINS` on the action and a second `userCan` check. Backup export, preview, and import also require the current server owner. See [Settings backups](docs/settings-backup.md).

`/update-ffmpeg`, `/update-yt-dlp`, and `/update-usque` require `MANAGE_PLUGINS`.

## Localization

English catalog: `src/i18n/locales/en/plugin.json`. It is the source and the fallback. The other catalog is `src/i18n/locales/ru/plugin.json`. Player text follows the viewer's language. Shared playback state stores message keys, not translated sentences.

## Development

`@sharkord/*` is not published for this SDK. After `bun install`, link it from a Sharkord checkout:

```sh
mkdir -p node_modules/@sharkord
ln -sfn ../../../music-bot/.repos/plugin-builder node_modules/@sharkord/plugin-builder
ln -sfn ../../../music-bot/.repos/sharkord/packages/plugin-sdk node_modules/@sharkord/plugin-sdk
ln -sfn ../../../music-bot/.repos/sharkord/packages/shared node_modules/@sharkord/shared
ln -sfn ../../../music-bot/.repos/sharkord/packages/ui node_modules/@sharkord/ui
```

`bun test` covers routing, proxy inheritance, matching, the streaming race, and the Yandex host checks. It does not open Sharkord or play audio. `bunx tsc --noEmit` typechecks. `bun run build` builds the plugin.

## Related project

[Volna](https://github.com/Sanceilaks/volna) is a standalone Rust music gateway with a native HTTP API and YDLS-compatible endpoints.
