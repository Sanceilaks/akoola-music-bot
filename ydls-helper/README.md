# yt-dlp wrapper

This binary stands in front of yt-dlp for [YDLS](https://github.com/wader/ydls). YDLS kills the process it spawned when a client disconnects, and that kill does not reach yt-dlp or ffmpeg. The wrapper keeps one shared Netscape cookie jar, gives yt-dlp two seconds to save it, and then reaps that session.

YouTube starts anonymous (`visionos`, no cookies). If that attempt fails before any output, one retry uses `mweb` with the jar. Set `YDLS_YOUTUBE_AUTH=mweb` to skip the anonymous attempt and use the jar immediately. SoundCloud uses the jar on the first attempt. HTTPS and HTTP downloads stay on yt-dlp's native downloader.

Each request keeps its files in a private directory under `/tmp`. The supervisor holds that directory open until the request ends, so a long stream is not cleaned up because of its age. Abandoned directories are removed when a later request can take the lock.

## Build

From this directory:

```sh
cargo test
cargo build --release
```

`target/release/yt-dlp-wrapper` matches the machine that built it. For a container host that is aarch64 and musl, install the target (`rustup target add aarch64-unknown-linux-musl`) and build with `--target aarch64-unknown-linux-musl`. The linker for that target is clang plus lld, set in `.cargo/config.toml`. The binary is `target/aarch64-unknown-linux-musl/release/yt-dlp-wrapper`.

Copy the binary into the Compose directory as `yt-dlp-wrapper` and `chmod 755` it. Replacing the file in place keeps the bind-mount inode. `fake-yt-dlp` is only the test double.

## Compose

YDLS looks up `yt-dlp` on `PATH`. The image's own binary stays at `/usr/local/bin/yt-dlp`. This wrapper is mounted where `PATH` finds it first.

```yaml
services:
  bgutil-provider:
    image: brainicism/bgutil-ytdlp-pot-provider:2.0.2
    container_name: ydls-bgutil
    init: true
    restart: unless-stopped

  ydls:
    image: mwader/ydls:latest
    container_name: ydls
    restart: unless-stopped
    depends_on:
      - bgutil-provider
    ports:
      - "127.0.0.1:8091:8080"
    environment:
      HOME: /var/cache/ydls
      XDG_CACHE_HOME: /var/cache/ydls/xdg
      XDG_CONFIG_HOME: /var/cache/ydls/config
      DENO_DIR: /var/cache/ydls/deno
      PATH: /opt/ytbin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
    volumes:
      - ./yt-dlp-wrapper:/opt/ytbin/yt-dlp:ro
      - ./cookies:/cookies:rw
      - ./plugins:/etc/yt-dlp/plugins:ro
      - ./cache:/var/cache/ydls
```

`bgutil-provider` is the hostname the wrapper passes to yt-dlp (`http://bgutil-provider:4416`). The plugin directory is yt-dlp's plugin dir. The image runs as uid 65534 (`nobody`), so `cookies/` and `cache/` must be writable by that user. The jar is `cookies/cookies.txt`, mode `660`. The wrapper also creates `cookies.txt.lock` and short-lived `.merge.*` files in that directory.

Optional environment:

| Variable | Default | Meaning |
| --- | --- | --- |
| `YDLS_REAL_BIN` | `/usr/local/bin/yt-dlp` | The real yt-dlp inside the image |
| `YDLS_JAR_DIR` | `/cookies` | Directory that contains `cookies.txt` |
| `YDLS_YOUTUBE_AUTH` | unset | `mweb` or `always` forces authenticated YouTube extraction |

Play a file against the published port:

```sh
curl -fsS -o /dev/null "http://127.0.0.1:8091/?format=m4a&url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3DjNQXAC9IVRw"
```
