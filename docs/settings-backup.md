# Settings backups

Open the plugin's **Backup** tab in the server administration interface. Only the
current server owner can export, preview or apply a backup. The server checks the
owner role for each operation; permission to manage plugins alone is insufficient.

## Export

The default download is `akoola-settings-YYYY-MM-DD.json.gz`: versioned JSON
compressed with gzip. It includes General and Search settings, proxy and server
connections, provider settings, metadata selections, streaming entries and Usque
settings. It excludes tokens, cookies, passwords, proxy usernames, connection
headers, and query strings/fragments in connection URLs.

Enable **Include secrets** to download a `.json.gz.enc` file. Enter and confirm a
password of at least eight characters. Keep the password separately: neither the
plugin nor the destination server can recover it. The entire gzip payload is
encrypted, including settings and secrets. No destination-specific key is needed.

## Import

1. Select the backup file in **Backup → Import settings**. Enter its password if
   encrypted.
2. Select **Preview import**. The server decrypts, decompresses and validates the
   complete configuration without changing the saved settings. The preview shows
   the export date, plugin version, connection counts and whether secrets are
   included; it never returns secret values to the browser.
3. Select **Replace settings with this backup** to apply it. This replaces the
   configuration; it does not merge connection lists. If settings change after
   previewing, preview the file again. Previews expire after five minutes.

For a backup without secrets, existing provider tokens and cookies are retained.
Spotify secrets are retained only if its client ID matches. Proxy credentials and
server headers/URL credentials are retained only for matching connection IDs and
endpoints (and matching server kinds). Usque credentials are retained only if its
proxy type and listening port match. Other credentials must be entered again on
the destination. An encrypted backup replaces secrets with those in the file,
including empty values.

Usque's registration proxy selection, proxy type, modes, transport, ports, SNI, endpoint and local proxy
credentials are settings and can be transferred. Usque is disabled after every
import. Installed binaries and WARP registration files are not included: check
the destination installation and registration before enabling Usque. Queues,
playback sessions, user preferences, caches and downloaded audio are not exported.

Invalid files and persistence failures leave the active configuration unchanged.
File size is limited to 256 KiB, expanded JSON to 1 MiB, and the final stored
configuration to Sharkord's 64 KiB storage limit.

## Format version 1

The JSON envelope has `format: "akoola-settings"`, `version: 1`, `createdAt`,
`pluginVersion`, `includesSecrets` and a `config` object with configuration version
1. Missing known configuration fields receive current defaults. Older backups that
still store Volna `trustYandex` import that flag as `trustCredentials`. Unsupported
format/configuration versions, unknown configuration fields, malformed entries,
duplicate proxy/server IDs, invalid URLs/headers, unsupported streaming modes and unresolved
references are rejected rather than silently removed. Duplicate streaming row IDs
from older clients receive new IDs; all routes and their order are preserved. Plugin version is
informational; there is no version conversion for future formats yet.

Encrypted files use this binary layout:

| Field | Bytes |
| --- | ---: |
| ASCII `AKOOLABK` | 8 |
| Container version (`1`) | 1 |
| Random scrypt salt | 16 |
| Random AES-GCM IV | 12 |
| Encrypted gzip payload | variable |
| AES-GCM authentication tag | 16 |

The key is derived with scrypt (`N=32768`, `r=8`, `p=1`, 32-byte output). Encryption
uses AES-256-GCM; the complete 37-byte header is authenticated as additional data.
Compression happens before encryption. Altered encrypted files fail authentication.
Parameters are fixed by container version 1, so file contents cannot increase KDF
cost or change the algorithm. The implementation uses the runtime's crypto and
gzip APIs without an additional dependency.
