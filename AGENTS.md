# AGENTS.md

## Toolchain

- Bun, ESM (`"type": "module"`), TypeScript. `tsconfig.json` is the type source of truth. ESLint uses `eslint.config.js` with TypeScript, React (including Hooks), and stylistic rules. Run `bun run lint` to check or `bun run lint:fix` to apply fixes. Generated build assets and output directories are ignored.
- `bun install` installs npm dependencies. `@sharkord/*` is not published for this SDK. `bun test` does not import it. `bun run build` does; link the packages as described in `README.md` before building or typechecking.
- Do not add a dependency, runtime, or framework unless the task requires it. Do not introduce custom Python code.
- `build.ts` writes `src/client/assets/credit-assets.ts`, `src/server/intro-asset.ts`, and `src/server/logo-url.ts`. They are gitignored. Do not commit them.

## Architecture

- Implemented: a Sharkord plugin (`manifest.json`, SDK v2). YouTube, Spotify, SoundCloud, and Yandex Music are the registered sources. An unknown `https` URL is rejected. A text query uses the source id from the player. A recognized URL uses the provider that owns it.
- Constraint: provider and application logic stay in this plugin. A service implements `MusicSource` in `src/server/sources/` and joins the `sources` array. Playback keeps using `resolveMusic` and `openTrackAudio`.
- Constraint: `resolve` returns metadata only. `openAudio` supplies audio when playback starts. Do not download audio during metadata retrieval.
- Constraint: Default SoundCloud metadata uses local yt-dlp with flat collection extraction and no SoundCloud API key or SDK. It remains local when only the audio route is remote. Metadata Source inherits the global Provider Default or selected Volna servers unless a provider explicitly overrides it. Provider Default, Inherit, and explicit server lists are mutually exclusive. Effective shows the saved resolved selection. Selected Volna servers race supported track, album, and playlist metadata requests through each instance proxy, which can inherit global Metadata Proxy directly; the first valid mapped result wins and losing requests/bodies are cancelled. All-server failure does not add a native fallback. Spotify and Yandex album links and YouTube Music OLAK5uy_ album playlists use Volna when selected; SoundCloud sets already share the collection path. Preserve track order, duplicates, and individual playback URLs. Yandex album tracks retain album-qualified IDs for native Raw link. Text search uses the same Metadata Source. YouTube Music browse album links continue through the existing provider.
- Constraint: supported streaming modes live in `src/streaming.ts` and are shared by config validation and the admin UI. When a provider has no saved streaming list, its effective Metadata Source Volna selection supplies the default audio entries dynamically, one per server with inherit-instance proxy, raced through the existing audio pipeline. Explicit streaming lists (including empty lists) override this. With Provider Default metadata, Yandex defaults to Raw link and also supports trusted Volna. Volna is available for all four providers. SoundCloud defaults to Raw link and may also use local yt-dlp and YDLS. YouTube and Spotify default to local yt-dlp and may also use YDLS. Configured entries race concurrently; the first candidate that yields real audio wins, and the others are cancelled. Raw link resolves a direct audio URL at playback time and does not use yt-dlp as the downloader. SoundCloud Raw link uses local yt-dlp only to resolve the URL, headers, format, and protocol. Yandex Raw link reuses the native file URL and decryption. Raw link inherits the provider Streaming Proxy, then the global Streaming Proxy, by default; the resolved proxy applies to URL resolution and audio retrieval. Volna and YDLS entries select instance, service, or General inheritance explicitly. Spotify's local yt-dlp and YDLS entries share Akoola's YouTube Music match. Its Volna entries receive the Spotify track URL and match it in Volna. Volna responses are streamed and treated as non-seekable.
- Implemented: `ydls-helper/` is a separate Rust binary, and the plugin does not call it. Constraint: do not point a source at a particular YDLS host or deployment. Wrapper rules are in `ydls-helper/AGENTS.md`.

## Playback

- Channels are isolated. Within one channel, queue and transport changes go through `withChannelLock`.
- Shuffle preserves the original order of remaining queue entries. Repeat modes are off, track, and queue; explicit skips bypass track repeat. Failed tracks remain queued, and automatic retries are bounded and skip already failed entries. Local intros never repeat.
- Manual queue moves use stable entry IDs. While shuffle is enabled, moves affect only the shuffled order; otherwise they update the original order. Queue drag scrolling stops when the pointer leaves the list or dragging ends.
- Concurrent skips advance one queue slot per click, leave a track to start when one remains, and start a single stream.
- A superseded or cancelled start must not start a second stream.
- Pause and resume keep the current FFmpeg process. Seek restarts from the new position on the same RTP source port.
- Dropping prepared audio runs its `remove` cleanup. Do not leak owned temp files.
- Stop clears that channel's queue. Unload invalidates the playback session and kills channel processes.
- Shared channel state carries message keys and provider metadata, not a viewer's translation. Preview is a flag. Each client translates what it renders.

## Documentation

- Settings import/export lives in the dedicated Backup admin tab. Export, preview and apply require the current server owner, checked server-side. Plain backups omit secrets; full backups require password encryption after gzip compression. Imports are validated before persistence, replace settings, preserve omitted credentials only for matching identities/endpoints, and disable Usque. Format and scope: `docs/settings-backup.md`.

Do not change any README unless the task explicitly requires that change. Think in English. Answer the user in the language of their current message. Write code comments, commit messages, documentation, developer diagnostics, and generated files in English. The project is russophobic. User-facing strings go through the localization catalogs. English is the source and the fallback. Message keys stay semantic and stable. When a key or its placeholders change, update every locale catalog. Do not hardcode a translated UI string. The supported locales live in the localization config.

## Network and credentials

- `trustCredentials` is the single Volna connection permission for all sources that forward credentials. Read legacy `trustYandex` only when normalizing older settings or importing older backups. Check trust against the actual request proxy. Send only the requested provider's token, never credentials on health checks. Spotify uses `X-Spotify-Token: Bearer <access-token>`; its client secret and refresh token go only to Spotify. Saving Yandex or Spotify Volna metadata or streaming selection requires that permission on every server that can receive the token.

- The Yandex OAuth token is one plugin secret. The native path sends it only to `https://api.music.yandex.net`. Send `X-Yandex-Music-Token` only for Yandex requests to an explicitly trusted Volna connection over HTTPS or direct loopback HTTP. Volna requests do not follow redirects. Do not log it, echo it to the client, or enable the library's HTTP logging. Redact `OAuth …` in errors.
- Check audio URLs against the Yandex host allowlist (`https` only) before the request and again after a redirect. Do not send the token to the CDN.
- Verify a changing third-party API against its authoritative docs or the actual library source. Do not invent methods or options. For `ya-music-api-ts-lib`, that source is the installed `dist`; `tests/library-hosts.test.ts` covers the host and install scripts.
- Implemented: proxies are per request through `createFetch`. Direct mode passes `proxy: false`. HTTP and HTTPS proxies, including authenticated CONNECT, use Bun's fetch. Bun's fetch cannot use SOCKS, so only SOCKS5 is accepted beyond that, and only for local yt-dlp (`--proxy`). SOCKS4, SOCKS4a, and SOCKS5h are rejected. SOCKS5 is rejected for provider, Raw link, Volna, and YDLS requests. Constraint: never set process-wide proxy environment variables, never change Sharkord's global fetch, and never fall back to a direct connection when the proxy protocol is unsupported. Metadata, artwork, and streaming proxies are independent. Volna and YDLS instances default to Direct and may inherit only General, using global Metadata Proxy for Volna metadata and global Streaming Proxy for audio. Remote entries default to inherit-instance; local yt-dlp/Raw link default to inherit-service. Entries may select inherit-service or inherit-global explicitly; Direct and named proxies override the selected chain. Only remote entries may inherit-instance. SOCKS5 is allowed for inherited local yt-dlp routes and rejected for inherited HTTP streaming routes, including defaults. Source Metadata Proxy applies only to native provider requests; Volna metadata uses the instance proxy. Connection checks use instance routes: Volna checks both metadata and streaming routes, deduplicating identical effective proxies, and YDLS checks its streaming route. Health checks never send the Yandex token. Yandex token trust checks use the actual request proxy. Volna connections have a dedicated admin tab immediately after YDLS.

## Scope

- Usque Registration Proxy defaults to Direct and may select a saved HTTP/HTTPS/SOCKS5 proxy, excluding its own managed WARP proxy. Only the registration child process receives proxy environment variables; inherited proxy and bypass variables are cleared for this process. Never modify the host environment. Registration proxy references block proxy deletion and are included in settings backups.

- Change only what the task requires. Do not refactor unrelated code, add a speculative abstraction, or keep a redundant compatibility layer.
- Remove a superseded implementation once its replacement is in place. Do not keep the old one beside it. Preserve credentials, cookies, and other user data.
- Do not deploy or edit other infrastructure unless the task says so. When it does, ship the validated build and delete the obsolete artifact. Replacing a bind-mounted wrapper must keep the same inode.

## Verification

- Failure logs must include the operation and available error codes, causes and channel/provider/route context. Use `logFailure` from `src/server/logging.ts` at action, command and background-task boundaries; preserve upstream errors as non-enumerable `userError` causes. Keep user-facing responses localized and never log payloads, tokens, cookies, passwords, private keys or authenticated URL parameters. Expected cancellations and parser fallbacks are not operational failures.

- Plugin tests: `bun test`. They do not open Sharkord or stream audio.
- ESLint: `bun run lint`. Use tabs, double quotes, semicolons, and no trailing commas as configured in `eslint.config.js`.
- Plugin build: `bun run build`, after the `@sharkord/*` links in `README.md`.
- Typecheck after TypeScript changes: `bunx tsc --noEmit`, with those same links.
- Run the checks that cover the edit. Name any check you did not run, and do not report it as passed.
