# AGENTS.md

## Commands

- Install: `bun install`. Test: `bun test`. Lint: `bun run lint` or `bun run lint:fix`. Typecheck: `bunx tsc --noEmit`. Build: `bun run build`.
- `@sharkord/*` is unpublished. Link the packages as in `README.md` before typecheck or build. `bun test` does not import them.
- `build.ts` writes gitignored `src/client/assets/credit-assets.ts`, `src/server/intro-asset.ts`, and `src/server/logo-url.ts`. Do not commit them.
- Do not add a dependency, runtime, or framework unless the task requires it. Do not introduce custom Python code.
- Style is tabs, double quotes, semicolons, and no trailing commas, as in `eslint.config.js`. `tsconfig.json` is the type source of truth.

## Docs

- Setup and usage: `README.md`. Volna: `docs/volna.md`. Proxies: `docs/proxy-routing.md`. Backups: `docs/settings-backup.md`. Wrapper: `ydls-helper/AGENTS.md`.
- Do not change any README unless the task explicitly requires that change.
- Write code comments, commit messages, documentation, developer diagnostics, and generated files in English. Answer the user in the language of their current message.
- User-facing strings go through the localization catalogs. English is the source and the fallback. Message keys stay semantic and stable. When a key or its placeholders change, update every locale catalog. Do not hardcode a translated UI string.
- Keep one owner per fact. Code, tests, and config are ground truth. `AGENTS.md` holds commands, landmines, and boundaries. `README.md` orients a human. `docs/` holds admin and routing detail. Nested `AGENTS.md` files add only local rules.
- Update docs in the same change as the code. Edit the owning file and replace copies elsewhere with a link. Do not paste the same procedure into `AGENTS.md`, `README.md`, and `docs/`.
- Add a line only if an agent or reader cannot get it from the repo and getting it wrong would break a task. Delete restated code, stale claims, task notes, measurements that are not maintained, and rules a lint or test already enforces.
- Prefer a regression test over a prose summary of tricky behavior. If a doc and the code disagree, fix the doc to match the code.

## Landmines

- Provider logic stays in this plugin. A new source implements `MusicSource` in `src/server/sources/` and joins the `sources` array. Playback keeps using `resolveMusic` and `openTrackAudio`.
- `resolve` returns metadata only. `openAudio` supplies audio when playback starts. Do not download audio during metadata retrieval.
- An unknown `https` URL is rejected. A text query uses the player source. A recognized URL uses the provider that owns it.
- Metadata Source, search, albums, and streaming defaults: `docs/volna.md`. Proxy chains: `docs/proxy-routing.md`. Streaming mode lists live in `src/streaming.ts`.
- `ydls-helper/` is a separate binary. The plugin does not call it. Do not point a source at a particular YDLS host or deployment.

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

## Credentials and network

- `trustCredentials` is the single Volna forwarding permission. Read legacy `trustYandex` only when normalizing older settings or importing older backups. Check trust against the actual request proxy. Send only the requested provider's token. Health checks send no provider tokens. Saving Yandex or Spotify Volna metadata or streaming selection requires that permission on every server that can receive the token. A settings save validates only the section being saved; backup import still validates the whole configuration.
- The Yandex OAuth token is one plugin secret. Native requests send it only to `https://api.music.yandex.net`. Send `X-Yandex-Music-Token` only to an explicitly trusted Volna connection over HTTPS or direct loopback HTTP. Spotify sends `X-Spotify-Token: Bearer <access-token>` the same way; the client secret and refresh token go only to Spotify. Volna requests do not follow redirects. Do not log tokens, echo them to the client, or enable the Yandex library's HTTP logging. Redact `OAuth …` in errors.
- Check audio URLs against the Yandex host allowlist (`https` only) before the request and again after a redirect. Do not send the token to the CDN.
- Verify a changing third-party API against its authoritative docs or the actual library source. For `ya-music-api-ts-lib`, that source is the installed `dist`; `tests/library-hosts.test.ts` covers the host and install scripts.
- Proxies are per request through `createFetch`. Direct mode passes `proxy: false`. Never set process-wide proxy environment variables, never change Sharkord's global fetch, and never fall back to Direct when the proxy protocol is unsupported. SOCKS5 is only for local yt-dlp. Details: `docs/proxy-routing.md`.
- Usque Registration Proxy defaults to Direct and may select a saved HTTP/HTTPS/SOCKS5 proxy, excluding its own managed WARP proxy. Only the registration child process receives proxy environment variables; inherited proxy and bypass variables are cleared for this process. Never modify the host environment.

## Scope

- Change only what the task requires. Do not refactor unrelated code, add a speculative abstraction, or keep a redundant compatibility layer.
- Remove a superseded implementation once its replacement is in place. Preserve credentials, cookies, and other user data.
- Do not deploy or edit other infrastructure unless the task says so. When it does, ship the validated build and delete the obsolete artifact. Replacing a bind-mounted wrapper must keep the same inode.

## Verification

- Failure logs must include the operation and available error codes, causes, and channel/provider/route context. Use `logFailure` from `src/server/logging.ts` at action, command, and background-task boundaries. Preserve upstream errors as non-enumerable `userError` causes. Never log payloads, tokens, cookies, passwords, private keys, or authenticated URL parameters. Expected cancellations and parser fallbacks are not operational failures.
- Run the checks that cover the edit. Name any check you did not run, and do not report it as passed.
