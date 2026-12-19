# Configure Volna

Akoola can use the [Volna native API](https://github.com/Sanceilaks/volna/blob/main/docs/api.md) for track, album, and playlist metadata and audio. Set up a reachable Volna instance before configuring the plugin.

1. Open **Server Settings → Akoola Music Bot → Volna**, immediately after the **YDLS** tab. Add a server and enter its base address, for example `https://volna.example` or `http://127.0.0.1:8080` for a gateway on the same host. Include a reverse-proxy path prefix if needed. Akoola appends `/healthz` or `/api/v1/…` to that prefix.
2. Add any custom headers required by the deployment. The plugin stores their values on the server and shows only their names after saving. **Test Connection** expects a successful `/healthz` response containing `ok`. Set the instance Proxy to Direct (the default), Inherit from General, or a named HTTP/HTTPS proxy. Inherit from General uses global Metadata Proxy for metadata and global Streaming Proxy for audio. Test Connection checks both routes and reports them separately when they differ; identical routes share one request. Use Diagnostic to investigate streaming entry overrides.
3. In **General → Proxy → Metadata Source**, select **Provider Default** or one or more saved Volna servers. Selecting **Provider Default** clears the Volna checkboxes; selecting any Volna server clears **Provider Default**. In **Sources**, the same selector also offers **Inherit**, which is exclusive with explicit selections and follows the entire current global selection. **Effective** below each selector shows the saved provider default or the names of all effective Volna servers. Existing single-server, provider-default, and inherited settings are preserved when configuration is normalized.
4. The source **Metadata Proxy** applies to native provider requests, including Spotify access token requests even when Spotify uses Volna. Volna uses each selected instance's Proxy; an instance set to **Inherit from General** uses global Metadata Proxy for metadata, bypassing the source setting. A proxy may be unnecessary if the Volna server is reachable directly. Audio uses its independently selected streaming route.
5. When a source has no custom **Streaming** list, playback uses every server in its effective **Metadata Source** selection, including inheritance from General. These default audio routes follow metadata selection changes dynamically and race for the first playable response. **Provider Default** keeps the source's native streaming default. A saved streaming list, including an empty list, overrides this behavior; use **Use default** to restore it. To customize routes, add **Volna** entries and select their connections. Each entry defaults to **Inherit from instance**. Both Volna and YDLS offer **Inherit from instance**, **Inherit from service**, **Inherit from General**, Direct, and named HTTP/HTTPS proxies. These are separate routes with no implicit fallthrough. See [Proxy routing](proxy-routing.md) for all chains and defaults. To use Volna for every playback attempt, save only Volna entries. To race it against local yt-dlp, Raw link, or YDLS where offered, add those entries explicitly. The first entry that returns usable audio wins. A Volna stream plays from the beginning and cannot be seeked.

Supported track, album, and playlist links use Volna exclusively for metadata when selected. All selected servers receive metadata requests in parallel through their own instance proxies. The first valid metadata result wins; errors or malformed responses from other servers do not end the race. Losing requests and their response bodies are cancelled. If every server fails, Akoola reports a Volna error without an unconfigured provider fallback.

Album support includes Spotify `/album/<id>` (also localized, embed, and URI forms), Yandex Music `/album/<numeric-id>`, YouTube/YouTube Music album playlists with `OLAK5uy_` IDs, and SoundCloud sets. Akoola preserves the returned track order and repetitions and queues individual track URLs for playback. Yandex album tracks retain their album ID for native Raw link playback as well as Volna streaming. An empty recognized album produces an album-empty error; malformed or explicitly incomplete responses are rejected. The native API does not include an album title, so Akoola does not perform an extra provider lookup to obtain one. SoundCloud sets remain ordinary collections because the response does not distinguish an album set from a playlist.

Text search and YouTube Music `/browse/…` album links still use the original provider. Search is not sent to Volna, even though its API offers search for some providers.

SoundCloud profile links such as `https://soundcloud.com/<profile>` and explicit `/likes` links import liked tracks through the native provider regardless of **Metadata Source**. To import the profile's uploads instead, use `https://soundcloud.com/<profile>/tracks`. The first 500 entries in the likes feed are considered per import. Liked sets and unplayable entries are skipped; playable tracks retain their order and repetitions. Volna support is tracked in [Volna #24](https://github.com/Sanceilaks/volna/issues/24).

## Credential forwarding

**Allow credential forwarding** applies to all sources using this Volna connection. Each request carries only the token for its source. Health checks carry no provider tokens. Forwarding requires HTTPS or direct HTTP loopback. New connections default to off. On upgrade, the previous `trustYandex` setting becomes `trustCredentials`, so previously trusted servers can also receive Spotify access tokens when selected for Spotify.

## Yandex Music

Set the OAuth token under **Sources → Yandex** and enable **Allow credential forwarding** on the Volna connection. Select the connection for Yandex metadata, streaming, or both. Akoola adds `X-Yandex-Music-Token` only on Yandex metadata and stream requests to that connection. Native Yandex requests continue to use `Authorization: OAuth …` at `https://api.music.yandex.net`.

Keep the token on the Yandex provider. The health check does not send it, and Akoola does not follow Volna redirects. HTTP loopback is allowed only when the actual metadata or streaming request is direct. A named proxy on either request, including an inherited Streaming Proxy, requires HTTPS. Every selected Volna server needs credential forwarding permission when an enabled Yandex source with a saved token, or an enabled Spotify source with a client ID and secret, inherits the selection; choose **Provider Default** for that source to keep its native route. To move a connection to another host or port, create a new connection and reselect it in General or Sources.

## Spotify

Use [Volna 1.3](https://github.com/Sanceilaks/volna/releases/tag/1.3) or later for Spotify. Under **Sources → Spotify**, set the client ID and secret and optionally a user refresh token. Under **Volna**, enable **Allow credential forwarding** on every connection you want Spotify to use, including those inherited from General. If a global selection includes servers that should not receive Spotify tokens, override it under Spotify.

Akoola obtains access tokens from `accounts.spotify.com` through the Spotify **Metadata Proxy**. It shares the in-memory token cache with native Spotify requests, renews before expiry, and shares in-flight renewal across parallel requests. Changes to Spotify credentials or the effective token proxy replace the cache. Volna receives only `X-Spotify-Token: Bearer <access-token>` on Spotify metadata and playback requests. Akoola resolves a current token when playback starts, including for tracks queued from albums and playlists. Do not configure this header yourself. Access tokens are not stored in settings or backups, sent on health checks or other providers' requests, or followed through redirects. The client secret and refresh token stay in Akoola and go only to Spotify for token acquisition.

Akoola renews and retries a rejected access token once before playback begins. Permission failures are not retried. Token scopes, the account country, and Spotify's application access rules can still restrict catalog access.

A Volna streaming entry receives the Spotify track URL. Volna matches it against SoundCloud first, then YouTube. Akoola retains the Spotify identity and display metadata. Local yt-dlp and YDLS entries still use Akoola's YouTube Music matching. If both types of entries are configured, their work can overlap during the race.

## Startup measurements

Measured on one host on 2026-12-15 with a local Volna debug build at `5abeade`, Bun 1.3.9 for direct connections, yt-dlp 2026.08.19, and FFmpeg 9.1. Each row uses the same public track for a first request and two immediate repeats. Volna started in a fresh process for each row that used it, with Redis disabled. The YDLS rows use the same Volna build in YDLS-compatibility mode. The upstream CDN cache state was uncontrolled.

Metadata timing ends when Akoola resolves the track. Audio timing starts with the track already resolved and ends at the first decoded PCM output from FFmpeg. These trials exclude Sharkord and RTP setup.

| Track | Operation | Route | First | Repeat 1 | Repeat 2 |
| --- | --- | --- | ---: | ---: | ---: |
| SoundCloud | Metadata | Volna | 2,473 ms | 193 ms | 181 ms |
| SoundCloud | Metadata | Local yt-dlp | 2,144 ms | 2,106 ms | 2,070 ms |
| SoundCloud | Audio | Volna | 3,279 ms | 1,336 ms | 1,441 ms |
| SoundCloud | Audio | Raw link | 4,757 ms | 4,617 ms | 4,840 ms |
| SoundCloud | Audio | Local yt-dlp | 4,383 ms | 4,605 ms | 4,194 ms |
| SoundCloud | Audio | YDLS | 3,499 ms | 1,448 ms | 1,361 ms |
| YouTube | Metadata | Volna | Restricted | 1,219 ms | Restricted |
| YouTube | Metadata | Innertube | 1,056 ms | 598 ms | 189 ms |
| YouTube | Audio | Volna | Restricted | 3,628 ms | Restricted |
| YouTube | Audio | Local yt-dlp | 3,579 ms | 3,123 ms | No playable audio |
| YouTube | Audio | YDLS | Restricted | 2,532 ms | Restricted |

Track URLs were `https://soundcloud.com/forss/flickermood` and `https://www.youtube.com/watch?v=aqz-KE-bpKQ`. “Restricted” records Volna's `youtube_playback_restricted` response. On this SoundCloud track, Volna audio started sooner than the two local modes and finished in a similar range to YDLS served by Volna. The first Volna metadata call took longer than the local call. Its repeats took about 0.19 seconds. The YouTube samples were too inconsistent to establish a startup advantage. Automated fixtures cover Spotify and Yandex routing and credential handling.
