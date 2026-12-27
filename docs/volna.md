# Configure Volna

Akoola can use the [Volna native API](https://github.com/Sanceilaks/volna/blob/main/docs/api.md) for search, track, album, and playlist metadata, and for audio. Set up a reachable Volna instance before configuring the plugin.

1. Open **Server Settings → Akoola Music Bot → Volna**, immediately after the **YDLS** tab. Add a server and enter its base address, for example `https://volna.example` or `http://127.0.0.1:8080` for a gateway on the same host. Include a reverse-proxy path prefix if needed. Akoola appends `/healthz` or `/api/v1/…` to that prefix.
2. Add any custom headers required by the deployment. The plugin stores their values on the server and shows only their names after saving. **Test Connection** expects `/healthz` to return `ok`. Instance proxy and health-check routes are in [Proxy routing](proxy-routing.md).
3. In **General → Proxy → Metadata Source**, select **Provider Default** or one or more saved Volna servers. Selecting **Provider Default** clears the Volna checkboxes; selecting any Volna server clears **Provider Default**. In **Services**, the same selector also offers **Inherit**, which is exclusive with explicit selections and follows the entire current global selection. **Effective** below each selector shows the saved provider default or the names of all effective Volna servers. Existing single-server, provider-default, and inherited settings are preserved when configuration is normalized.

Supported track, album, playlist, and search requests use the selected Volna servers. Proxy chains are in [Proxy routing](proxy-routing.md). If every selected server fails, Akoola reports a Volna error without a native fallback. A Volna stream plays from the beginning and cannot be seeked.

Album support includes Spotify `/album/<id>` (also localized, embed, and URI forms), Yandex Music `/album/<numeric-id>`, YouTube/YouTube Music album playlists with `OLAK5uy_` IDs, YouTube Music `/browse/MPREb_…` album pages, and SoundCloud sets. `/browse/OLAK5uy_…` and `/browse/VLOLAK5uy_…` are the same albums. These browse forms need [Volna 1.4](https://github.com/Sanceilaks/volna/releases/tag/1.4) or later. Akoola preserves the returned track order and repetitions and queues individual track URLs for playback. Yandex album tracks retain their album ID for native Raw link playback as well as Volna streaming. An empty recognized album produces an album-empty error; malformed or explicitly incomplete responses are rejected. The native API does not include an album title, so Akoola does not perform an extra provider lookup to obtain one. SoundCloud sets remain ordinary collections because the response does not distinguish an album set from a playlist.

SoundCloud profile links such as `https://soundcloud.com/<profile>` and explicit `/likes` links import liked tracks. `/tracks`, `/albums`, `/reposts`, and `/spotlight` import those profile feeds. `snd.sc` short links are accepted. With **Provider Default**, the native importer considers the first 500 likes. With Volna selected, these links need [Volna 1.5](https://github.com/Sanceilaks/volna/releases/tag/1.5) or later. Nested sets are skipped except on `/albums`, where Volna expands each album into tracks. Unplayable entries are skipped; playable tracks retain their order and repetitions.

Yandex Music `/playlists/<uuid>` and `/playlist/<uuid>` share links also need Volna 1.5 or later.

## Credential forwarding

**Allow credential forwarding** applies to all services using this Volna connection. Each request carries only the token for its service. Health checks carry no provider tokens. Forwarding requires HTTPS or direct HTTP loopback. New connections default to off. On upgrade, the previous `trustYandex` setting becomes `trustCredentials`, so previously trusted servers can also receive Spotify access tokens when selected for Spotify.

## Yandex Music

Set the OAuth token under **Services → Yandex** and enable **Allow credential forwarding** on the Volna connection. Select the connection for Yandex metadata, streaming, or both. Akoola adds `X-Yandex-Music-Token` only on Yandex search, metadata, and stream requests to that connection. Native Yandex requests continue to use `Authorization: OAuth …` at `https://api.music.yandex.net`.

Keep the token on the Yandex provider. HTTP loopback is allowed only when the actual request is direct. Saving a Yandex or Spotify Volna metadata or streaming selection requires credential forwarding on every server that can receive the token. Saving another settings section does not recheck those routes. An inherited global selection requires it when that service is enabled and configured. Choose **Provider Default** for that service to keep its native route. To move a connection to another host or port, create a new connection and reselect it.

## Spotify

Use [Volna 1.3](https://github.com/Sanceilaks/volna/releases/tag/1.3) or later for Spotify. Under **Services → Spotify**, set the client ID and secret and optionally a user refresh token. Under **Volna**, enable **Allow credential forwarding** on every connection you want Spotify to use, including those inherited from General. If a global selection includes servers that should not receive Spotify tokens, override it under Spotify.

Akoola obtains access tokens from `accounts.spotify.com` through the Spotify **Metadata Proxy**. It shares the in-memory token cache with native Spotify requests, renews before expiry, and shares in-flight renewal across parallel requests. Changes to Spotify credentials or the effective token proxy replace the cache. Volna receives only `X-Spotify-Token: Bearer <access-token>` on Spotify search, metadata, and playback requests. Akoola resolves a current token when playback starts, including for tracks queued from albums and playlists. Do not configure this header yourself. Access tokens are not stored in settings or backups, sent on health checks or other providers' requests, or followed through redirects. The client secret and refresh token stay in Akoola and go only to Spotify for token acquisition.

After a plugin restart the first Spotify request obtains a fresh token before contacting Volna. If the token request stalls for five seconds, encounters a transport error or receives a transient gateway error, all callers share one retry through the same Metadata Proxy within the original 15-second budget. Credential rejections, rate limits and responses with Retry-After are not retried.

Akoola renews and retries a rejected access token once before playback begins. Permission failures are not retried. Token scopes, the account country, and Spotify's application access rules can still restrict catalog access.

A Volna streaming entry receives the Spotify track URL. Volna matches it against SoundCloud first, then YouTube. **Match on YouTube before Volna** instead runs Akoola's YouTube Music match and sends the accepted YouTube URL to Volna without a Spotify token. If that match finds nothing, playback fails. Akoola retains the Spotify identity and display metadata. Local yt-dlp and YDLS entries still use Akoola's YouTube Music matching. If both types of entries are configured, their work can overlap during the race.

Entries that need a local match share one search. YouTube Music gets a 1.5-second head start. Regular YouTube search starts sooner if Music fails or returns no acceptable recording. The first acceptable result list wins and the other search is cancelled. When several recordings qualify, a route can move on after 10 seconds without audio. All attempts share the [streaming startup budget](proxy-routing.md#streaming-entries).
