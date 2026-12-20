import { describe, expect, test } from "bun:test";
import { access, mkdtemp, readFile, rm, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, normalizeConfig, plansFor, publicConfig, saveGeneral, saveProvider, upsertProxy, upsertStreamer } from "../src/server/config/model";
import { resolveMusic, selectSource } from "../src/server/sources/registry";
import { claimsSoundCloud, expandShortUrl, soundcloudSource, tracksFromMetadata } from "../src/server/sources/soundcloud";

const track = {
	id: "293",
	title: "Flickermood",
	artists: ["Forss"],
	duration: 213.886,
	webpage_url: "https://soundcloud.com/forss/flickermood",
	thumbnail: "https://i1.sndcdn.com/artwork.jpg"
};

describe("SoundCloud source", () => {
	test("local metadata uses supplied cookies and removes its temporary jar", async () => {
		const directory = await mkdtemp(join(tmpdir(), "akoola-sc-cookie-test-"));
		const binary = join(directory, "yt-dlp");
		const marker = join(directory, "cookie-path");
		const oldBin = process.env.YT_DLP_BIN;
		const oldMarker = process.env.YM_COOKIE_TEST_MARKER;

		await writeFile(binary, `#!/bin/sh
cookie=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--cookies" ]; then cookie="$2"; shift; fi
  shift
done
[ -n "$cookie" ] || exit 5
grep -q session "$cookie" || exit 6
printf '%s' "$cookie" > "$YM_COOKIE_TEST_MARKER"
printf '%s' '{"id":"293","title":"Flickermood","webpage_url":"https://soundcloud.com/forss/flickermood"}'
`);
		await chmod(binary, 0o755);
		process.env.YT_DLP_BIN = binary;
		process.env.YM_COOKIE_TEST_MARKER = marker;

		try {
			const config = defaultConfig();

			config.ytDlpCookies = "# Netscape HTTP Cookie File\n.example.test\tTRUE\t/\tFALSE\t0\tsession\tsecret\n";

			const result = await soundcloudSource.resolve(track.webpage_url, { bitrate: "128k", config });

			expect(result.tracks).toHaveLength(1);
			await expect(access(await readFile(marker, "utf8"))).rejects.toThrow();
		} finally {
			if (oldBin === undefined)
				delete process.env.YT_DLP_BIN;
			else
				process.env.YT_DLP_BIN = oldBin;

			if (oldMarker === undefined)
				delete process.env.YM_COOKIE_TEST_MARKER;
			else
				process.env.YM_COOKIE_TEST_MARKER = oldMarker;

			await rm(directory, { recursive: true, force: true });
		}
	});
	test("claims only SoundCloud links and can be selected for text searches", () => {
		expect(claimsSoundCloud(track.webpage_url)).toBe(true);
		expect(claimsSoundCloud("https://on.soundcloud.com/abc")).toBe(true);
		expect(claimsSoundCloud("https://snd.sc/abc")).toBe(true);
		expect(selectSource("https://soundcloud.com/soft-cell-official", "youtube")).toBe("soundcloud");
		expect(selectSource("https://soundcloud.com/soft-cell-official/tracks", "youtube")).toBe("soundcloud");
		expect(selectSource("https://soundcloud.com/clalberg/likes", "youtube")).toBe("soundcloud");
		expect(claimsSoundCloud("https://soundcloud.com.evil.example/track")).toBe(false);
		expect(selectSource(track.webpage_url, "yandex")).toBe("soundcloud");
		expect(selectSource("flickermood", "soundcloud")).toBe("soundcloud");
	});

	test("resolves short links through the metadata proxy and rejects off-site redirects", async () => {
		const calls: string[] = [];

		const request = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			calls.push(String(input));
			expect(init?.method).toBe("HEAD");
			expect(init?.redirect).toBe("manual");

			return new Response(null, { status: 302, headers: { location: track.webpage_url } });
		};

		expect(await expandShortUrl("https://on.soundcloud.com/abc", request)).toBe(track.webpage_url);
		expect(calls).toEqual(["https://on.soundcloud.com/abc"]);
		await expect(expandShortUrl("https://snd.sc/abc", async () =>
			new Response(null, { status: 302, headers: { location: "https://evil.example/track" } })
		)).rejects.toThrow();
	});

	test("maps track and complete flat entries without further requests", async () => {
		const single = await tracksFromMetadata(track, false);
		const playlist = await tracksFromMetadata({ title: "Favorites", entries: [null, track, { title: "bad", webpage_url: "https://evil.example/track" }] }, false);

		expect(single.tracks[0]).toMatchObject({
			sourceId: "soundcloud",
			label: "Forss — Flickermood",
			durationSeconds: 214,
			canonicalUrl: track.webpage_url,
			source: "link"
		});
		expect(playlist.title).toBe("Favorites");
		expect(playlist.tracks).toHaveLength(1);
		expect(playlist.tracks[0]?.source).toBe("playlist");
		expect((await tracksFromMetadata({ title: "Mix", album_type: "playlist", entries: [track] }, false)).tracks[0]?.source).toBe("playlist");
		expect((await tracksFromMetadata({ entries: [track] }, true)).tracks[0]?.source).toBe("search");
		expect((await tracksFromMetadata({ title: "Album", album_type: "album", entries: [track] }, false)).tracks[0]).toMatchObject({
			source: "album",
			album: "Album"
		});
	});

	test("hydrates only entries missing a title and expands liked sets", async () => {
		const missing = "https://soundcloud.com/forss/untitled";
		const set = "https://soundcloud.com/forss/sets/favorites";
		const calls: string[] = [];

		const loader = async (url: string): Promise<unknown> => {
			calls.push(url);

			if (url === missing)
				return { ...track, webpage_url: missing };

			if (url === set)
				return { title: "Favorites", entries: [track] };

			throw new Error("unexpected metadata request");
		};

		const metadata = {
			title: "Public likes",
			entries: [
				{ title: "Ready", url: "https://soundcloud.com/forss/ready" },
				{ url: missing },
				{ title: "Favorites", url: set }
			]
		};

		const result = await tracksFromMetadata(metadata, false, loader);

		expect(calls).toEqual([missing, set]);
		expect(result.tracks.map((entry) =>
			entry.canonicalUrl)).toEqual([
			"https://soundcloud.com/forss/ready",
			missing,
			track.webpage_url
		]);
		expect(result.tracks.every((entry) =>
			entry.source === "playlist")).toBe(true);
	});

	test("imports up to 500 likes from a bare SoundCloud profile or its Likes link", async () => {
		const directory = await mkdtemp(join(tmpdir(), "akoola-sc-likes-test-"));
		const binary = join(directory, "yt-dlp");
		const bareProfile = "https://www.soundcloud.com/listener/?si=tracking";
		const normalizedLikes = "https://www.soundcloud.com/listener/likes?si=tracking";
		const uploadsUrl = "https://soundcloud.com/listener/tracks";
		const likes = "https://m.soundcloud.com/listener/likes/?si=tracking";
		const missing = "https://soundcloud.com/artist/missing-metadata";
		const set = "https://soundcloud.com/artist/sets/liked-set";
		const beyondLimit = "https://soundcloud.com/artist/beyond-limit";
		const originalBinary = process.env.YT_DLP_BIN;

		try {
			await Promise.all([
				writeFile(join(directory, "likes.json"), JSON.stringify({
					title: "Listener (Likes)",
					entries: [
						{ title: "Liked set", url: set },
						{ url: missing },
						track,
						{ url: missing },
						...Array(496).fill(track),
						{ ...track, webpage_url: beyondLimit }
					]
				})),
				writeFile(join(directory, "uploads.json"), JSON.stringify({ title: "Listener (Tracks)", entries: [track] })),
				writeFile(join(directory, "track.json"), JSON.stringify({ title: "Hydrated", webpage_url: missing })),
				writeFile(binary, `#!/bin/sh
dir=$(dirname "$0")
printf '%s\\n' "$*" >> "$dir/calls"
for url in "$@"; do :; done
case "$url" in
  '${likes}'|'${normalizedLikes}') cat "$dir/likes.json" ;;
  '${uploadsUrl}') cat "$dir/uploads.json" ;;
  '${missing}') cat "$dir/track.json" ;;
  *) exit 5 ;;
esac
`, { mode: 0o755 })
			]);
			process.env.YT_DLP_BIN = binary;

			let config = upsertStreamer(defaultConfig(), { kind: "volna", name: "Volna", baseUrl: "https://volna.example" });
			const [server] = config.streamers;

			config = saveGeneral(config, { bitrate: "128k", globalProxy: "direct", globalMetadataSource: [server!.id] });

			const inheritedVolna = { config, bitrate: config.bitrate };

			config = upsertProxy(config, { name: "Metadata", url: "http://proxy.example:8080" });
			config = saveProvider(config, {
				id: "soundcloud", enabled: true, proxy: config.proxies[0]!.id, metadataSource: "provider",
				streaming: [{ mode: "volna", proxy: "inherit-instance", streamerId: server!.id }]
			});

			const runtime = { config, bitrate: config.bitrate };
			const liked = await resolveMusic(bareProfile, undefined, runtime);
			const explicitLikes = await resolveMusic(likes, undefined, runtime);
			const uploads = await resolveMusic(uploadsUrl, undefined, runtime);
			const calls = (await readFile(join(directory, "calls"), "utf8")).trim().split("\n");

			expect(liked.title).toBe("Listener (Likes)");
			expect(liked.tracks).toHaveLength(499);
			expect(explicitLikes).toEqual(liked);
			expect(liked.tracks.slice(0, 3).map(({ canonicalUrl, source }) =>
				[canonicalUrl, source])).toEqual([[missing, "playlist"], [track.webpage_url, "playlist"], [missing, "playlist"]]);
			expect(liked.tracks.some(({ canonicalUrl }) =>
				canonicalUrl === set || canonicalUrl === beyondLimit)).toBe(false);
			expect(uploads.title).toBe("Listener (Tracks)");
			expect(uploads.tracks).toHaveLength(1);
			expect(calls).toHaveLength(5);
			expect(calls[0]).toContain(`--flat-playlist --dump-single-json --playlist-end 500 --proxy http://proxy.example:8080/ -- ${normalizedLikes}`);
			expect(calls[0]).toContain("--skip-download");
			expect(calls[1]).toContain(`--playlist-end 1 --proxy http://proxy.example:8080/ -- ${missing}`);
			expect(calls[2]).toEndWith(`-- ${likes}`);
			expect(calls[4]).toEndWith(`-- ${uploadsUrl}`);

			expect(await resolveMusic(uploadsUrl, undefined, inheritedVolna)).toEqual(uploads);
			expect((await readFile(join(directory, "calls"), "utf8")).trim().split("\n")).toHaveLength(6);
		} finally {
			if (originalBinary === undefined)
				delete process.env.YT_DLP_BIN;
			else
				process.env.YT_DLP_BIN = originalBinary;

			await rm(directory, { recursive: true, force: true });
		}
	});

	test("adds a default streaming plan to old saved configurations", () => {
		const old = structuredClone(defaultConfig()) as unknown as { providers: Record<string, unknown> };

		delete old.providers.soundcloud;

		const config = normalizeConfig(old);
		const url = track.webpage_url;

		expect(publicConfig(config).providers.map((provider) =>
			provider.id)).toContain("soundcloud");
		expect(plansFor(config, "soundcloud", url)).toMatchObject([{ mode: "raw-link", mediaUrl: url }]);
	});

	test("keeps metadata proxy and local or YDLS streaming routes separate", () => {
		const config = defaultConfig();

		config.proxies = [{ id: "metadata", name: "Metadata", url: "http://proxy.example:8080", username: "", password: "" }];
		config.providers.soundcloud.proxy = "metadata";
		config.streamers = [{ id: "remote", name: "Remote", baseUrl: "https://ydls.example/yt", headers: [], kind: "ydls", proxy: "direct", trustCredentials: false }];
		config.providers.soundcloud.streaming = [
			{ id: "local", mode: "yt-dlp", proxy: "inherit", streamerId: null },
			{ id: "remote", mode: "ydls", proxy: "direct", streamerId: "remote" }
		];

		const plans = plansFor(config, "soundcloud", track.webpage_url);

		expect(plans).toHaveLength(2);
		expect(plans[0]).toMatchObject({ mode: "yt-dlp", proxy: { kind: "direct" } });
		expect(plans[1]).toMatchObject({ mode: "ydls", proxy: { kind: "direct" }, streamer: { baseUrl: "https://ydls.example/yt" } });
	});
});
