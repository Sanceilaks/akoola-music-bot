import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, normalizeConfig, publicConfig, saveProvider, upsertStreamer } from "../src/server/config/model";
import {
	cachedMatch,
	clearSpotifyMatchCache,
	fromTrack,
	matchQuery,
	recordingOf,
	rememberMatch,
	spotifySource
} from "../src/server/sources/spotify";
import * as youtube from "../src/server/sources/youtube";
import { metadataSignal } from "../src/server/net/fetch";
import { blankTrack } from "../src/server/sources/types";
import { openProviderAudio } from "../src/server/stream/deliver";

afterEach(() => {
	clearSpotifyMatchCache();
});

describe("Spotify match inputs", () => {
	test("keeps the Spotify title when an artist name contains an em dash", () => {
		const track = fromTrack(
			{
				id: "abc",
				name: "Nightcall",
				duration_ms: 258000,
				artists: [{ name: "Kavinsky — Live Band" }],
				album: { name: "OutRun" }
			},
			"link"
		);

		expect(track).not.toBeNull();

		if (!track)
			return;

		expect(track.title).toBe("Nightcall");
		expect(recordingOf(track).title).toBe("Nightcall");
		expect(matchQuery(track)).toBe("Kavinsky — Live Band Nightcall");
	});

	test("searches with the primary artist and a cleaned title", () => {
		const track = blankTrack({
			sourceId: "spotify",
			trackId: "abc",
			label: "Kavinsky — Nightcall (feat. Lovefoxxx) - Remastered 2011",
			title: "Nightcall (feat. Lovefoxxx) - Remastered 2011",
			coverUrl: null,
			durationSeconds: 258,
			source: "link",
			artists: ["Kavinsky", "Lovefoxxx"]
		});

		expect(matchQuery(track)).toBe("Kavinsky Nightcall");
	});

	test("reuses a cached match list for the same Spotify track", () => {
		rememberMatch("abc", [
			"https://www.youtube.com/watch?v=first",
			"https://www.youtube.com/watch?v=second"
		]);

		expect(cachedMatch("abc")).toEqual([
			"https://www.youtube.com/watch?v=first",
			"https://www.youtube.com/watch?v=second"
		]);
		expect(cachedMatch("other")).toBeNull();
	});
});

describe("Spotify match playback", () => {
	test("opens the next accepted candidate when the first recording cannot start", async () => {
		const directory = await mkdtemp(join(tmpdir(), "akoola-spotify-match-"));
		const binary = join(directory, "yt-dlp");
		const calls = join(directory, "calls");
		const previous = process.env.YT_DLP_BIN;

		await Bun.write(binary, `#!/bin/sh
url=""
for arg in "$@"; do
  url="$arg"
done
printf '%s\\n' "$url" >> "${calls}"
case "$url" in
  *first*) exit 1 ;;
esac
printf 'ID3'
dd if=/dev/zero bs=1024 count=1 2>/dev/null
`);
		await Bun.spawn(["chmod", "+x", binary]).exited;
		process.env.YT_DLP_BIN = binary;

		const config = defaultConfig();

		config.providers.spotify.streaming = [{ id: "local", mode: "yt-dlp", proxy: "direct", streamerId: null }];

		try {
			const audio = await openProviderAudio(
				config,
				"spotify",
				"https://open.spotify.com/track/abc",
				new AbortController().signal,
				undefined,
				{
					matchLegacyUrl: async () =>
						[
							"https://www.youtube.com/watch?v=first",
							"https://www.youtube.com/watch?v=second"
						]
				}
			);

			expect((await readFile(calls, "utf8")).trim().split("\n")).toEqual([
				"https://www.youtube.com/watch?v=first",
				"https://www.youtube.com/watch?v=second"
			]);

			audio.body?.cancel();
			await audio.remove?.();
		} finally {
			if (previous === undefined)
				delete process.env.YT_DLP_BIN;
			else
				process.env.YT_DLP_BIN = previous;

			await rm(directory, { recursive: true, force: true });
		}
	});

	test("sends a locally matched YouTube URL to Volna and retries the next candidate", async () => {
		const originalFetch = globalThis.fetch;
		const calls: { url: string | null; spotifyToken: string | null }[] = [];

		globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(String(input));

			calls.push({
				url: url.searchParams.get("url"),
				spotifyToken: new Headers(init?.headers).get("X-Spotify-Token")
			});

			if (url.searchParams.get("url")?.includes("first"))
				return new Response("nope", { status: 502 });

			return new Response(new ReadableStream({
				start: (controller) =>
					controller.enqueue(new TextEncoder().encode("ID3audio"))
			}));
		}, { preconnect: originalFetch.preconnect });

		let config = upsertStreamer(defaultConfig(), {
			name: "Gateway",
			kind: "volna",
			baseUrl: "https://volna.example",
			trustCredentials: true
		});

		config = saveProvider(config, {
			id: "spotify",
			enabled: true,
			proxy: "direct",
			clientId: "volna-test",
			clientSecret: "client-secret",
			localVolnaMatch: true,
			streaming: [{ mode: "volna", proxy: "direct", streamerId: config.streamers[0]!.id }]
		});

		try {
			const audio = await openProviderAudio(
				config,
				"spotify",
				"https://open.spotify.com/track/abc",
				new AbortController().signal,
				undefined,
				{
					matchLegacyUrl: async () =>
						[
							"https://www.youtube.com/watch?v=first",
							"https://www.youtube.com/watch?v=second"
						]
				}
			);

			expect(calls).toEqual([
				{ url: "https://www.youtube.com/watch?v=first", spotifyToken: null },
				{ url: "https://www.youtube.com/watch?v=second", spotifyToken: null }
			]);

			audio.body?.cancel();
			await audio.remove?.();
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test("does not send the Spotify URL to Volna when local matching finds nothing", async () => {
		const originalFetch = globalThis.fetch;
		let streamed = false;

		globalThis.fetch = Object.assign(async () => {
			streamed = true;

			return new Response("unexpected", { status: 500 });
		}, { preconnect: originalFetch.preconnect });

		let config = upsertStreamer(defaultConfig(), {
			name: "Gateway",
			kind: "volna",
			baseUrl: "https://volna.example",
			trustCredentials: true
		});

		config = saveProvider(config, {
			id: "spotify",
			enabled: true,
			proxy: "direct",
			clientId: "volna-test",
			clientSecret: "client-secret",
			localVolnaMatch: true,
			streaming: [{ mode: "volna", proxy: "direct", streamerId: config.streamers[0]!.id }]
		});

		try {
			await expect(openProviderAudio(
				config,
				"spotify",
				"https://open.spotify.com/track/abc",
				new AbortController().signal,
				undefined,
				{
					matchLegacyUrl: async () =>
						[]
				}
			)).rejects.toMatchObject({ userKey: "stream.allFailed", userParams: { reasons: "spotify.noMatch" } });
			expect(streamed).toBe(false);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});

describe("Spotify local Volna match setting", () => {
	test("defaults off and stays on Spotify only", () => {
		expect(defaultConfig().providers.spotify.localVolnaMatch).toBe(false);
		expect(normalizeConfig({ version: 1, providers: { spotify: {} } }).providers.spotify.localVolnaMatch).toBe(false);
		expect(normalizeConfig({
			version: 1,
			providers: { spotify: { localVolnaMatch: true }, youtube: { localVolnaMatch: true } }
		}).providers).toMatchObject({
			spotify: { localVolnaMatch: true },
			youtube: { localVolnaMatch: false }
		});

		const saved = saveProvider(defaultConfig(), {
			id: "spotify", enabled: true, proxy: "inherit", localVolnaMatch: true
		});

		expect(saved.providers.spotify.localVolnaMatch).toBe(true);
		expect(publicConfig(saved).providers.find((provider) =>
			provider.id === "spotify")?.localVolnaMatch).toBe(true);
		expect(saveProvider(saved, { id: "spotify", enabled: true, proxy: "inherit" }).providers.spotify.localVolnaMatch).toBe(true);
	});
});

test("slow Music search does not block a shared Spotify match and is cancelled after video wins", async () => {
	const track = blankTrack({
		sourceId: "spotify", trackId: "hedge", title: "Test Song", label: "Test Artist — Test Song",
		artists: ["Test Artist"], durationSeconds: 180, coverUrl: null, source: "link"
	});

	let config = defaultConfig();

	config.providers.spotify.enabled = true;
	config.providers.spotify.localVolnaMatch = true;

	for (const name of ["one", "two"])
		config = upsertStreamer(config, { name, kind: "volna", baseUrl: `https://${name}.example` });

	config.providers.spotify.streaming = config.streamers.map(({ id }) =>
		({ id, mode: "volna", proxy: "direct", streamerId: id }));

	let aborted = false;

	const music = spyOn(youtube, "searchSongItems").mockImplementation(() =>
		new Promise((_, reject) => {
			metadataSignal.getStore()?.addEventListener("abort", () => {
				aborted = true;
				reject(new Error("cancelled"));
			});
		}));

	const video = spyOn(youtube, "searchVideoItems").mockResolvedValue([{ id: "video", recording: recordingOf(track) }]);

	const request = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () =>
		new Response("ID3audio"), { preconnect: globalThis.fetch.preconnect }));

	try {
		const audio = await spotifySource.openAudio(track, { config, bitrate: "128k" }, new AbortController().signal);

		expect(music).toHaveBeenCalledTimes(1);
		expect(video).toHaveBeenCalledTimes(1);
		expect(request).toHaveBeenCalledTimes(2);
		expect(aborted).toBe(true);
		expect(cachedMatch("hedge")).toEqual(["https://www.youtube.com/watch?v=video"]);
		await audio.remove?.();
	} finally {
		music.mockRestore();
		video.mockRestore();
		request.mockRestore();
	}
});
