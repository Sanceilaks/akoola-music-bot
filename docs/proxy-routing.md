# Proxy routing

General has independent Metadata Proxy, Artwork Proxy, and Streaming Proxy settings. All default to Direct except Artwork Proxy, which defaults to Disabled. Native provider requests use the service Metadata Proxy, then General when inherited. This includes Spotify access token requests even when Spotify metadata or playback uses Volna. The service Metadata Proxy does not override the routes for requests to Volna itself.

## Volna and YDLS instances

Each instance has a Proxy selector: Direct (the default), Inherit from General, or a named HTTP/HTTPS proxy. Inherit from General uses global Metadata Proxy for Volna metadata and global Streaming Proxy for audio. YDLS uses global Streaming Proxy. A fixed proxy applies to every request to that instance.

```mermaid
flowchart TD
  M[Metadata source] --> V[Selected Volna instances]
  M --> N[Native provider / local yt-dlp]
  V --> I{Instance Proxy}
  I --> D[Direct]
  I --> P[Named HTTP/HTTPS proxy]
  I -->|From General| G{Global Metadata Proxy}
  N --> S{Source Metadata Proxy}
  S --> D
  S --> P
  S -->|Inherit| G
  G --> D
  G --> P
```

Selected Volna servers race track, album, playlist, and search requests in parallel. Each uses its own instance proxy. The first valid mapped result wins, and losing requests and bodies are cancelled. YDLS does not resolve metadata or search.

## Streaming entries

Without a custom streaming list, a service uses all Volna servers from its effective Metadata Source selection, including inheritance from General. Each generated entry inherits its instance streaming proxy and participates in the existing audio race. The list is resolved dynamically and is not saved as a snapshot. Provider Default uses the native provider streaming default. Explicit streaming lists override the generated defaults.

Playback starts up to four entries at once, giving each configured mode a slot first. A failed entry frees a slot immediately. When more entries are waiting, Akoola divides the remaining startup time into rounds and replaces the oldest attempts as needed. The first validated stream wins. Player actions allow up to 27 seconds for metadata, queue waits and stream selection combined.

Volna and YDLS entries default to Inherit from instance. Local yt-dlp and Raw link entries default to Inherit from service. The selectors offer separate inheritance routes:

- **Inherit from instance:** use the selected Volna/YDLS instance's Proxy. Its Inherit from General resolves to global Streaming Proxy. This option is unavailable for local modes.
- **Inherit from service:** use service Streaming Proxy, then global Streaming Proxy if inherited. The instance setting is bypassed.
- **Inherit from General:** use global Streaming Proxy, bypassing both service and instance settings.
- **Direct or named proxy:** override inheritance entirely.

```mermaid
flowchart TD
  E{Entry Proxy} -->|From instance: Volna/YDLS only| I{Instance Proxy}
  E -->|From service| S{Source Streaming Proxy}
  E -->|From General| G{Global Streaming Proxy}
  E --> D[Direct]
  E --> P[Named proxy]
  I --> D
  I --> P
  I -->|From General| G
  S --> D
  S --> P
  S -->|Inherit| G
  G --> D
  G --> P
```

Direct ends the selected chain. The resolver never switches between inheritance routes or falls back to Direct after a proxy error. Raw link uses the same resolved route for audio URL resolution and audio retrieval. SOCKS5 is supported only by local yt-dlp; Raw link, Volna, YDLS, and their connection checks require HTTP/HTTPS.

## Connection checks

The saved connection's Test button checks instance defaults. YDLS probes its streaming route. Volna checks `/healthz` through both its metadata and streaming routes, with separate results if the effective routes differ. Identical routes share one request labeled for both purposes. A failed route does not hide another route's result. Custom connection headers are sent, but provider tokens are never included in health checks. Proxy endpoints and header values stay server-side.

Streaming entry overrides are evaluated during playback and can be investigated through Diagnostic. Diagnostic follows every saved Volna selection: Metadata Source servers are checked and searched through Volna, streaming Volna entries are checked on their audio routes, and Provider Default still uses the native provider proxy. When Metadata Source is Volna, connection does not probe the native exit IP. Spotify still acquires tokens through its Metadata Proxy on the auth step. A Spotify YouTube Music match runs only when a streaming entry needs that match. Effective labels on saved instances show their metadata and streaming defaults; entries show their resolved audio route. Credential forwarding is described in [Configure Volna](volna.md).
