import { describe, expect, spyOn, test } from "bun:test";
import {
	availability, defaultConfig, deleteStreamer, normalizeConfig, plansFor, publicConfig,
	resolveMetadataStreamerIds, resolveInstanceProxy, saveGeneral, saveProvider, upsertProxy, upsertStreamer
} from "../src/server/config/model";
import { checkVolna, openVolna } from "../src/server/net/volna";
import { openTrackAudio, resolveMusic } from "../src/server/sources/registry";

const sourceUrl = "https://open.spotify.com/track/Spotify123";
const youtubeUrl = "https://www.youtube.com/watch?v=Video123";
const yandexUrl = "https://music.yandex.ru/album/10/track/20";

describe("Volna metadata and audio routing", () => {
	test("cancels a losing HTTP metadata body after another server returns a complete result", async () => {
		const reading = Promise.withResolvers<void>();
		const cancelled = Promise.withResolvers<void>();

		const gateway = Bun.serve({ port: 0, async fetch(request) {
			const path = new URL(request.url).pathname;

			if (path.startsWith("/slow/"))
				return new Response(new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode("{\"id\":"));
						reading.resolve();
					},
					cancel() {
						cancelled.resolve();
					}
				}), { headers: { "content-type": "application/json" } });

			await reading.promise;

			return Response.json({ id: "Video123", source: "youtube", title: "Complete result" });
		} });

		try {
			let config = defaultConfig();

			for (const name of ["slow", "fast"])
				config = upsertStreamer(config, { name, kind: "volna", baseUrl: `http://127.0.0.1:${gateway.port}/${name}` });

			config = saveGeneral(config, {
				bitrate: "128k", globalProxy: "direct", globalMetadataSource: config.streamers.map(({ id }) =>
					id)
			});

			const result = await resolveMusic(youtubeUrl, undefined, { config, bitrate: config.bitrate });

			expect(result.tracks[0]?.label).toBe("Complete result");
			await cancelled.promise;
		} finally {
			gateway.stop(true);
		}
	});
	test("inherits the global metadata source dynamically and preserves explicit provider choices", () => {
		let config = upsertStreamer(defaultConfig(), { name: "One", kind: "volna", baseUrl: "https://one.example" });

		config = upsertStreamer(config, { name: "Two", kind: "volna", baseUrl: "https://two.example" });

		const [one, two] = config.streamers;

		config = saveGeneral(config, { bitrate: "128k", globalProxy: "direct", globalMetadataSource: [one!.id] });
		expect(resolveMetadataStreamerIds(config, "spotify")).toEqual([one!.id]);
		expect(availability(config).spotify).toBe(false);
		expect(publicConfig(config).providers.find(({ id }) =>
			id === "spotify")?.available).toBe(false);
		expect(() =>
			deleteStreamer(config, one!.id)).toThrow(/admin\.streamerInUse/);
		config = saveProvider(config, { id: "youtube", enabled: true, proxy: "inherit", metadataSource: "provider" });
		config = saveProvider(config, { id: "soundcloud", enabled: true, proxy: "inherit", metadataSource: [one!.id] });
		config = saveGeneral(config, { bitrate: "128k", globalProxy: "direct", globalMetadataSource: [two!.id] });
		config = normalizeConfig(config);
		expect(resolveMetadataStreamerIds(config, "spotify")).toEqual([two!.id]);
		expect(resolveMetadataStreamerIds(config, "youtube")).toEqual([]);
		expect(resolveMetadataStreamerIds(config, "soundcloud")).toEqual([one!.id]);
		expect(publicConfig(config).globalMetadataSource).toEqual([two!.id]);
		expect(publicConfig(config).providers.find(({ id }) =>
			id === "spotify")?.metadataSource).toBe("inherit");
		expect(normalizeConfig({ version: 1, providers: { spotify: { metadataSource: "provider" } } }).providers.spotify.metadataSource).toBe("provider");
		expect(normalizeConfig({ version: 1 }).providers.spotify.metadataSource).toBe("inherit");
		config = saveProvider(config, { id: "youtube", enabled: true, proxy: "inherit", metadataSource: "inherit" });
		expect(resolveMetadataStreamerIds(normalizeConfig(config), "youtube")).toEqual([two!.id]);
		config = saveGeneral(config, { bitrate: "128k", globalProxy: "direct", globalMetadataSource: "provider" });
		expect(availability(config).spotify).toBe(false);
		expect(() =>
			saveGeneral(config, { bitrate: "128k", globalProxy: "direct", globalMetadataSource: ["missing"] }))
			.toThrow(/admin\.streamerMissing/);
	});

	test("resolves metadata through the global Volna selection for all four providers", async () => {
		let calls = 0;
		const originalFetch = globalThis.fetch;

		const stub: typeof fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) =>
			String(input) === "https://accounts.spotify.com/api/token"
				? Response.json({ access_token: "routing-token", expires_in: 3600 })
				: originalFetch(input, init), { preconnect: originalFetch.preconnect });

		const mock = spyOn(globalThis, "fetch").mockImplementation(stub);

		const gateway = Bun.serve({ port: 0, fetch(request) {
			const url = new URL(request.url);
			const mediaUrl = new URL(url.searchParams.get("url")!);

			expect(url.pathname).toBe("/api/v1/metadata");
			calls++;

			const source = mediaUrl.hostname.includes("spotify")
				? "spotify"
				: mediaUrl.hostname.includes("soundcloud")
					? "soundcloud"
					: mediaUrl.hostname.includes("yandex") ? "yandex-music" : "youtube";

			expect(request.headers.get("X-Yandex-Music-Token")).toBe(source === "yandex-music" ? "listener-secret" : null);
			expect(request.headers.get("X-Spotify-Token")).toBe(source === "spotify" ? "Bearer routing-token" : null);

			const id = source === "spotify" ? "Spotify123" : source === "youtube" ? "Video123" : "20";

			return Response.json({ id, source, title: "Title", artist: "Artist", duration_ms: 123000 });
		} });

		try {
			let config = upsertStreamer(defaultConfig(), {
				name: "Gateway", kind: "volna", baseUrl: `http://127.0.0.1:${gateway.port}`, trustCredentials: true
			});

			config = saveProvider(config, { id: "yandex", enabled: true, proxy: "inherit", token: "listener-secret" });
			config = saveProvider(config, { id: "spotify", enabled: true, proxy: "direct", clientId: "routing-test", clientSecret: "client-secret" });
			config = saveGeneral(config, {
				bitrate: "128k", globalProxy: "direct", globalMetadataSource: [config.streamers[0]!.id]
			});

			const rows = [
				{ provider: "youtube", url: "https://www.youtube.com/watch?v=Video123", id: "Video123" },
				{ provider: "youtube", url: "https://music.youtube.com/watch?v=Video123", id: "Video123" },
				{ provider: "soundcloud", url: "https://soundcloud.com/artist/track", id: "20" },
				{ provider: "spotify", url: sourceUrl, id: "Spotify123" },
				{ provider: "yandex", url: yandexUrl, id: "20" }
			] as const;

			for (const row of rows) {
				const { tracks } = await resolveMusic(row.url, undefined, { config, bitrate: config.bitrate });

				expect(tracks[0]).toMatchObject({ sourceId: row.provider, trackId: row.id, durationSeconds: 123, label: "Artist — Title" });

				if (row.provider === "youtube")
					expect(tracks[0]?.youtubeMusic).toBe(row.url.includes("music.youtube.com"));
			}

			expect(calls).toBe(5);
		} finally {
			gateway.stop(true);
			mock.mockRestore();
		}
	});

	test("routes real metadata and audio HTTP requests through independent proxies", async () => {
		const paths: string[] = [];

		const gateway = Bun.serve({ port: 0, fetch(request) {
			const path = new URL(request.url).pathname;

			paths.push(path);

			if (path === "/healthz")
				return new Response("ok");

			return path.endsWith("/metadata")
				? Response.json({ id: "Video123", source: "youtube", title: "Title" })
				: new Response("ID3audio");
		} });

		const proxyCalls = [0, 0];

		const proxies = proxyCalls.map((_, index) =>
			Bun.serve({ port: 0, async fetch(request) {
				proxyCalls[index] = proxyCalls[index]! + 1;

				return fetch(request.url, { headers: request.headers, proxy: false } as RequestInit);
			} }));

		try {
			let config = upsertStreamer(defaultConfig(), {
				name: "Gateway", kind: "volna", baseUrl: `http://127.0.0.1:${gateway.port}`
			});

			for (const [index, proxy] of proxies.entries())
				config = upsertProxy(config, { name: `Proxy ${index}`, url: `http://127.0.0.1:${proxy.port}` });

			const [metadataProxy, audioProxy] = config.proxies;
			const streamerId = config.streamers[0]!.id;

			config = upsertStreamer(config, { id: streamerId, name: "Gateway", baseUrl: config.streamers[0]!.baseUrl, proxy: "inherit" });
			config = saveGeneral(config, {
				bitrate: "128k", globalProxy: metadataProxy!.id, globalMetadataSource: [streamerId], globalStreamingProxy: audioProxy!.id
			});
			config = saveProvider(config, {
				id: "youtube", enabled: true, proxy: "inherit",
				streaming: [{ mode: "volna", proxy: "inherit", streamerId }]
			});

			const play = async () => {
				const runtime = { config, bitrate: config.bitrate };
				const { tracks } = await resolveMusic(youtubeUrl, undefined, runtime);
				const audio = await openTrackAudio(tracks[0]!, runtime);

				await audio.remove?.();
			};

			await play();
			expect(proxyCalls).toEqual([1, 1]);
			config = saveProvider(config, {
				id: "youtube", enabled: true, proxy: "direct",
				streaming: [{ mode: "volna", proxy: "direct", streamerId }]
			});
			await play();
			expect(proxyCalls).toEqual([2, 1]);
			config = saveProvider(config, { id: "youtube", enabled: true, proxy: audioProxy!.id });
			await play();
			expect(proxyCalls).toEqual([3, 1]);
			expect(paths).toEqual(Array.from({ length: 3 }, () =>
				["/api/v1/metadata", "/api/v1/stream"]).flat());
			expect(plansFor(normalizeConfig(config), "youtube", youtubeUrl)[0]?.proxy).toEqual({ kind: "direct" });

			const connection = config.streamers[0]!;

			expect((await checkVolna(connection, resolveInstanceProxy(config, connection, "metadata"))).ok).toBe(true);
			expect(proxyCalls).toEqual([4, 1]);
			config = saveProvider(config, {
				id: "youtube", enabled: true, proxy: audioProxy!.id, streamingProxy: metadataProxy!.id,
				streaming: [{ mode: "volna", proxy: "inherit", streamerId }]
			});
			await play();
			expect(proxyCalls).toEqual([6, 1]);
		} finally {
			gateway.stop(true);
			proxies.forEach((proxy) =>
				proxy.stop(true));
		}
	});

	test("rejects SOCKS streaming proxies and protects loopback Yandex tokens on the actual request route", async () => {
		let config = upsertStreamer(defaultConfig(), {
			name: "Gateway", kind: "volna", baseUrl: "http://127.0.0.1:8080", trustCredentials: true
		});

		const streamerId = config.streamers[0]!.id;

		config = saveProvider(config, {
			id: "yandex", enabled: true, proxy: "direct", token: "listener-secret", metadataSource: [streamerId]
		});
		config = upsertProxy(config, { name: "HTTP", url: "http://proxy.example:8080" });

		const proxy = config.proxies[0]!.id;

		expect(() =>
			saveProvider(config, { id: "yandex", enabled: true, proxy }))
			.not.toThrow();
		expect(() =>
			upsertStreamer(config, { id: streamerId, name: "Gateway", baseUrl: config.streamers[0]!.baseUrl, proxy })).not.toThrow();
		expect(() =>
			saveProvider(upsertStreamer(config, { id: streamerId, name: "Gateway", baseUrl: config.streamers[0]!.baseUrl, proxy }), {
				id: "yandex", enabled: true, proxy: "direct", token: "listener-secret", metadataSource: [streamerId]
			})).toThrow(/admin\.volnaTrustRequired/);
		expect(() =>
			saveProvider(config, {
				id: "yandex", enabled: true, proxy: "direct",
				streaming: [{ mode: "volna", proxy, streamerId }]
			})).toThrow(/admin\.volnaTrustRequired/);
		expect(() =>
			saveProvider(config, {
				id: "yandex", enabled: true, proxy: "direct", streamingProxy: proxy,
				streaming: [{ mode: "volna", proxy: "inherit", streamerId }]
			})).toThrow(/admin\.volnaTrustRequired/);
		await expect(openVolna(config.streamers[0]!, {
			kind: "proxy", id: proxy, name: "HTTP", endpoint: "http://proxy.example:8080", protocol: "http"
		}, yandexUrl, new AbortController().signal, new AbortController().signal, { config, provider: "yandex" }))
			.rejects.toMatchObject({ userKey: "admin.volnaTrustRequired" });
		config = upsertProxy(config, { name: "SOCKS", url: "socks5://proxy.example:1080" });
		expect(() =>
			saveProvider(config, {
				id: "youtube", enabled: true, proxy: "direct",
				streaming: [{ mode: "volna", proxy: config.proxies[1]!.id, streamerId }]
			})).toThrow(/admin\.proxyTransport/);
	});
});
