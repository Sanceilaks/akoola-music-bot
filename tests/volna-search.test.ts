import { afterEach, describe, expect, test } from "bun:test";
import {
	defaultConfig, resolveMetadataStreamerIds, saveGeneral, saveProvider, upsertStreamer
} from "../src/server/config/model";
import { searchMusic } from "../src/server/sources/registry";
import { youtubeSource } from "../src/server/sources/youtube";
import { mapVolnaSearch } from "../src/server/sources/volna";
import { blankTrack } from "../src/server/sources/types";
import type { MusicSourceId } from "../src/server/sources/types";

const originalFetch = globalThis.fetch;

const stubFetch = (request: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) => {
	globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) =>
		new URL(String(input)).hostname === "accounts.spotify.com"
			? Response.json({ access_token: "search-token", expires_in: 3600 })
			: request(input, init), { preconnect: originalFetch.preconnect });
};

afterEach(() => {
	globalThis.fetch = originalFetch;
});

const configured = (provider: MusicSourceId, names = ["volna"]) => {
	let config = defaultConfig();

	for (const name of names)
		config = upsertStreamer(config, {
			kind: "volna", name, baseUrl: `https://${name}.example/prefix`, trustCredentials: provider === "yandex" || provider === "spotify",
			headers: [{ name: "Authorization", value: "Bearer gateway-secret" }]
		});

	config = saveProvider(config, {
		id: provider, enabled: true, proxy: "direct",
		token: provider === "yandex" ? "listener-secret" : undefined,
		clientId: "search-test", clientSecret: "client-secret"
	});

	return saveGeneral(config, {
		bitrate: "128k", globalProxy: "direct", searchResultLimit: 5,
		globalMetadataSource: config.streamers.map(({ id }) =>
			id)
	});
};

describe("Volna search", () => {
	test("maps search rows to provider tracks with playback URLs", () => {
		expect(mapVolnaSearch([{
			id: "Video123", source: "youtube", title: "Night Tide", artist: "Harbor",
			duration_ms: 185000, artwork_url: "https://cdn.example/cover.jpg",
			url: "https://www.youtube.com/watch?v=Video123"
		}], "youtube")[0]).toMatchObject({
			sourceId: "youtube", trackId: "Video123", source: "search",
			label: "Harbor — Night Tide", canonicalUrl: "https://www.youtube.com/watch?v=Video123",
			durationSeconds: 185, coverUrl: "https://cdn.example/cover.jpg"
		});
		expect(mapVolnaSearch([{ id: "20", source: "soundcloud", title: "Mix" }], "soundcloud")[0]?.canonicalUrl)
			.toBe("https://api.soundcloud.com/tracks/20");
		expect(() =>
			mapVolnaSearch({ id: "20" }, "soundcloud")).toThrow(/volna\.metadataInvalid/);
		expect(() =>
			mapVolnaSearch([{ id: "20", source: "youtube" }], "soundcloud")).toThrow(/volna\.metadataInvalid/);
	});

	test("keeps native search on Provider Default and searches only the selected Volna provider", async () => {
		const native = saveProvider(defaultConfig(), { id: "youtube", enabled: true, proxy: "inherit", metadataSource: "provider" });
		const original = youtubeSource.resolve;
		let nativeCalls = 0;

		expect(resolveMetadataStreamerIds(native, "youtube")).toEqual([]);
		youtubeSource.resolve = async () => {
			nativeCalls += 1;

			return { title: null, tracks: [blankTrack({
				sourceId: "youtube", trackId: "native", label: "Native", coverUrl: null,
				durationSeconds: 1, source: "search"
			})] };
		};

		try {
			expect((await searchMusic("song", "youtube", { config: native, bitrate: "128k" }, new AbortController().signal))[0]?.trackId)
				.toBe("native");
			expect(nativeCalls).toBe(1);
		} finally {
			youtubeSource.resolve = original;
		}

		const config = configured("youtube");
		const calls: { path: string; source: string | null; query: string | null; limit: string | null }[] = [];

		stubFetch(async (input, init) => {
			const url = new URL(String(input));

			expect(url.origin).toBe("https://volna.example");
			expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer gateway-secret");
			expect(new Headers(init?.headers).has("X-Yandex-Music-Token")).toBe(false);
			expect(new Headers(init?.headers).has("X-Spotify-Token")).toBe(false);
			expect(init?.redirect).toBe("manual");
			calls.push({
				path: url.pathname, source: url.searchParams.get("source"),
				query: url.searchParams.get("query"), limit: url.searchParams.get("limit")
			});

			return Response.json([{
				id: "Video123", source: "youtube", title: "Song", artist: "Artist",
				url: "https://www.youtube.com/watch?v=Video123"
			}]);
		});

		const found = await searchMusic(" song ", "youtube", { config, bitrate: config.bitrate }, new AbortController().signal);

		expect(calls).toEqual([{ path: "/prefix/api/v1/search", source: "youtube", query: "song", limit: "5" }]);
		expect(found).toMatchObject([{ sourceId: "youtube", trackId: "Video123", youtubeMusic: true, source: "search" }]);
	});

	test("forwards Yandex and Spotify credentials only on trusted search requests", async () => {
		for (const provider of ["yandex", "spotify"] as const) {
			const config = configured(provider);
			const source = provider === "yandex" ? "yandex-music" : "spotify";

			stubFetch(async (input, init) => {
				const url = new URL(String(input));
				const headers = new Headers(init?.headers);

				expect(url.pathname).toBe("/prefix/api/v1/search");
				expect(url.searchParams.get("source")).toBe(source);
				expect(headers.get("X-Yandex-Music-Token")).toBe(provider === "yandex" ? "listener-secret" : null);
				expect(headers.get("X-Spotify-Token")).toBe(provider === "spotify" ? "Bearer search-token" : null);

				return Response.json([{
					id: provider === "yandex" ? "20" : "Track123", source, title: "Song",
					url: provider === "yandex" ? "https://music.yandex.ru/track/20" : "https://open.spotify.com/track/Track123"
				}]);
			});

			const found = await searchMusic("song", provider, { config, bitrate: config.bitrate }, new AbortController().signal);

			expect(found[0]).toMatchObject({ sourceId: provider, source: "search" });
		}
	});

	test("uses the first non-empty result, cancels losers, and treats empty or failed races as defined", async () => {
		const reading = Promise.withResolvers<void>();
		const cancelled = Promise.withResolvers<void>();

		const gateway = Bun.serve({ port: 0, async fetch(request) {
			const path = new URL(request.url).pathname;

			if (path.startsWith("/slow/"))
				return new Response(new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode("["));
						reading.resolve();
					},
					cancel() {
						cancelled.resolve();
					}
				}), { headers: { "content-type": "application/json" } });

			if (path.startsWith("/empty/"))
				return Response.json([]);

			await reading.promise;

			return Response.json([{
				id: "Video123", source: "youtube", title: "Winner",
				url: "https://www.youtube.com/watch?v=Video123"
			}]);
		} });

		try {
			let config = defaultConfig();

			for (const name of ["slow", "empty", "fast"])
				config = upsertStreamer(config, { name, kind: "volna", baseUrl: `http://127.0.0.1:${gateway.port}/${name}` });

			config = saveGeneral(config, {
				bitrate: "128k", globalProxy: "direct",
				globalMetadataSource: config.streamers.map(({ id }) =>
					id)
			});

			const found = await searchMusic("song", "youtube", { config, bitrate: config.bitrate }, new AbortController().signal);

			expect(found[0]?.label).toBe("Winner");
			await cancelled.promise;

			config = saveGeneral(config, {
				bitrate: "128k", globalProxy: "direct",
				globalMetadataSource: [config.streamers[1]!.id]
			});
			await expect(searchMusic("missing", "youtube", { config, bitrate: config.bitrate }, new AbortController().signal))
				.rejects.toThrow(/search\.empty/);
		} finally {
			gateway.stop(true);
		}
	});

	test("does not fall back to the native provider when every Volna search server fails", async () => {
		const config = configured("youtube", ["first", "second"]);
		let native = 0;

		stubFetch(async (input) => {
			const url = new URL(String(input));

			if (url.hostname !== "first.example" && url.hostname !== "second.example") {
				native += 1;

				throw new Error("Native search fallback");
			}

			return Response.json({ error: "youtube_search_unavailable" }, { status: 502 });
		});

		await expect(searchMusic("song", "youtube", { config, bitrate: config.bitrate }, new AbortController().signal))
			.rejects.toThrow(/volna\.http/);
		expect(native).toBe(0);
	});

	test("cancels an in-flight Volna search and rejects oversized queries", async () => {
		const started = Promise.withResolvers<void>();
		const aborted = Promise.withResolvers<void>();
		const config = configured("soundcloud");
		const controller = new AbortController();

		stubFetch(async (_input, init) => {
			started.resolve();

			return new Promise((_resolve, reject) => {
				init!.signal!.addEventListener("abort", () => {
					aborted.resolve();
					reject(init!.signal!.reason);
				}, { once: true });
			});
		});

		const pending = searchMusic("song", "soundcloud", { config, bitrate: config.bitrate }, controller.signal);

		await started.promise;
		controller.abort();
		await aborted.promise;
		await expect(pending).rejects.toThrow();

		await expect(searchMusic("я".repeat(257), "soundcloud", { config, bitrate: config.bitrate }, new AbortController().signal))
			.rejects.toThrow(/query\.tooLong/);
	});

	test("inherits the global Volna selection for search", async () => {
		let config = upsertStreamer(defaultConfig(), {
			kind: "volna", name: "Gateway", baseUrl: "https://volna.example"
		});

		config = saveProvider(config, { id: "youtube", enabled: true, proxy: "inherit", metadataSource: "inherit" });
		config = saveGeneral(config, {
			bitrate: "128k", globalProxy: "direct",
			globalMetadataSource: [config.streamers[0]!.id]
		});

		stubFetch(async (input) => {
			expect(new URL(String(input)).pathname).toBe("/api/v1/search");

			return Response.json([{ id: "Video123", source: "youtube", title: "Song" }]);
		});

		expect(resolveMetadataStreamerIds(config, "youtube")).toEqual([config.streamers[0]!.id]);
		expect((await searchMusic("song", "youtube", { config, bitrate: config.bitrate }, new AbortController().signal))[0]?.trackId)
			.toBe("Video123");
	});
});
