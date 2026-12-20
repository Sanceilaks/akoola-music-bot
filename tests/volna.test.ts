import { afterEach, describe, expect, test } from "bun:test";
import {
	defaultConfig, deleteProxy, deleteStreamer, normalizeConfig, plansFor, publicConfig, saveGeneral, saveProvider, upsertProxy, upsertStreamer
} from "../src/server/config/model";
import { checkVolna, openVolna } from "../src/server/net/volna";
import { openTrackAudio, resolveMusic } from "../src/server/sources/registry";
import { mapVolnaMetadata, volnaMetadataUrl } from "../src/server/sources/volna";
import { type MusicProviderId } from "../src/streaming";

const direct = { kind: "direct" } as const;
const sourceUrl = "https://open.spotify.com/track/Spotify123";
const yandexUrl = "https://music.yandex.ru/album/10/track/20";
const soundcloudUrl = "https://soundcloud.com/artist/sets/mix";
const originalFetch = globalThis.fetch;

const stubFetch = (fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) => {
	globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) =>
		new URL(String(input)).hostname === "accounts.spotify.com"
			? Response.json({ access_token: "fixture-token", expires_in: 3600 })
			: fetchImpl(input, init), { preconnect: originalFetch.preconnect });
};

afterEach(() => {
	globalThis.fetch = originalFetch;
});

const configure = (provider: MusicProviderId, baseUrl = "https://volna.example/akoola") => {
	const config = upsertStreamer(defaultConfig(), {
		name: "Gateway",
		kind: "volna",
		baseUrl,
		trustCredentials: provider === "yandex" || provider === "spotify",
		headers: [{ name: "Authorization", value: "Bearer server-secret" }]
	});

	const server = config.streamers[0]!;

	return saveProvider(config, {
		id: provider,
		enabled: true,
		proxy: "direct",
		token: provider === "yandex" ? "listener-secret" : undefined,
		clientId: "volna-test",
		clientSecret: "client-secret",
		metadataSource: [server.id],
		streaming: [{ mode: "volna", proxy: "direct", streamerId: server.id }]
	});
};

describe("Volna", () => {
	test("migrates saved credential forwarding and respects an explicit opt-out", () => {
		const legacy = { id: "server", kind: "volna", baseUrl: "https://volna.example", trustYandex: true };

		const config = normalizeConfig({ version: 1, streamers: [
			legacy,
			{ ...legacy, id: "revoked", trustCredentials: false },
			{ ...legacy, id: "other", kind: "ydls" }
		] });

		expect(config.streamers[0]?.trustCredentials).toBe(true);
		expect(config.streamers[0]).not.toHaveProperty("trustYandex");
		expect(config.streamers[1]?.trustCredentials).toBe(false);
		expect(config.streamers[2]?.trustCredentials).toBe(false);
	});

	test("default streaming follows effective metadata servers dynamically for every provider", () => {
		let config = upsertStreamer(defaultConfig(), { kind: "volna", name: "One", baseUrl: "https://one.example", trustCredentials: true });

		config = upsertStreamer(config, { kind: "volna", name: "Two", baseUrl: "https://two.example", trustCredentials: true });

		const [one, two] = config.streamers;

		config = saveGeneral(config, { bitrate: "128k", globalProxy: "direct", globalMetadataSource: [one!.id, two!.id] });

		for (const provider of ["youtube", "spotify", "soundcloud", "yandex"] as const) {
			const plans = plansFor(config, provider, "https://media.example/track");

			const view = publicConfig(config).providers.find(({ id }) =>
				id === provider)!;

			expect(plans.map((plan) =>
				({ mode: plan.mode, server: plan.streamer?.id, proxy: plan.proxy.kind }))).toEqual([
				{ mode: "volna", server: one!.id, proxy: "direct" },
				{ mode: "volna", server: two!.id, proxy: "direct" }
			]);
			expect(new Set(plans.map((plan) =>
				plan.id)).size).toBe(2);
			expect(view).toMatchObject({ defaultStreaming: true, streaming: null, defaultStreamingMode: "volna" });
			expect(normalizeConfig(config).providers[provider].streaming).toBeNull();
		}

		config = saveProvider(config, { id: "youtube", enabled: true, proxy: "inherit", metadataSource: "provider" });
		config = saveProvider(config, { id: "spotify", enabled: true, proxy: "inherit", metadataSource: [one!.id] });
		config = saveProvider(config, { id: "soundcloud", enabled: true, proxy: "inherit", streaming: [{ mode: "raw-link", proxy: "direct" }] });
		config = saveGeneral(config, { bitrate: "128k", globalProxy: "direct", globalMetadataSource: [two!.id] });
		expect(plansFor(config, "youtube", "")[0]!.mode).toBe("yt-dlp");
		expect(plansFor(config, "spotify", "").map((plan) =>
			plan.streamer?.id)).toEqual([one!.id]);
		expect(plansFor(config, "yandex", "").map((plan) =>
			plan.streamer?.id)).toEqual([two!.id]);
		expect(plansFor(config, "soundcloud", "")[0]!.mode).toBe("raw-link");
		config = saveGeneral(config, { bitrate: "128k", globalProxy: "direct", globalMetadataSource: "provider" });
		expect(plansFor(config, "yandex", "")[0]!.mode).toBe("raw-link");
		config = saveProvider(config, { id: "soundcloud", enabled: true, proxy: "inherit", streaming: [] });
		expect(plansFor(config, "soundcloud", "")).toEqual([]);
	});

	test("default Volna entries inherit each instance streaming route and enforce Yandex trust on that route", () => {
		let config = upsertProxy(defaultConfig(), { name: "Audio", url: "http://proxy.example:8080" });

		config = upsertStreamer(config, { kind: "volna", name: "Loopback", baseUrl: "http://127.0.0.1:8081", proxy: "inherit", trustCredentials: true });

		const proxy = config.proxies[0]!;
		const server = config.streamers[0]!;

		config = saveGeneral(config, { bitrate: "128k", globalProxy: "direct", globalMetadataSource: [server.id], globalStreamingProxy: proxy.id });
		expect(plansFor(config, "spotify", "")[0]!.proxy).toMatchObject({ kind: "proxy", id: proxy.id });
		expect(() =>
			saveProvider(config, { id: "yandex", enabled: true, proxy: "direct", token: "test-token" })).toThrow(/admin.volnaTrustRequired/);
		config = saveGeneral(config, { bitrate: "128k", globalProxy: "direct", globalStreamingProxy: "direct" });
		expect(() =>
			saveProvider(config, { id: "yandex", enabled: true, proxy: "direct", token: "test-token" })).not.toThrow();
	});

	test("races default metadata-selected Volna audio requests and cancels the loser", async () => {
		let config = saveProvider(defaultConfig(), {
			id: "spotify", enabled: true, proxy: "direct", clientId: "volna-test", clientSecret: "client-secret"
		});

		config = upsertStreamer(config, { kind: "volna", name: "Slow", baseUrl: "https://slow.example", trustCredentials: true });

		config = upsertStreamer(config, { kind: "volna", name: "Fast", baseUrl: "https://fast.example", trustCredentials: true });
		config = saveGeneral(config, { bitrate: "128k", globalProxy: "direct", globalMetadataSource: config.streamers.map(({ id }) =>
			id) });

		const started = Promise.withResolvers<void>();
		const calls: string[] = [];
		let cancelled = false;

		stubFetch(async (input, init) => {
			const host = new URL(String(input)).hostname;

			calls.push(host);

			if (host === "slow.example") {
				started.resolve();

				return new Promise((_resolve, reject) => {
					init!.signal!.addEventListener("abort", () => {
						cancelled = true;
						reject(init!.signal!.reason);
					}, { once: true });
				});
			}

			await started.promise;

			return new Response("ID3playable-audio");
		});

		const track = mapVolnaMetadata({ id: "Spotify123", source: "spotify", title: "Track" }, "spotify", sourceUrl).tracks[0]!;
		const audio = await openTrackAudio(track, { config, bitrate: config.bitrate });

		try {
			expect(calls).toEqual(["slow.example", "fast.example"]);
			expect(audio.route).toContain("Volna Fast");
			expect(cancelled).toBe(true);
			expect(config.providers.spotify.streaming).toBeNull();
		} finally {
			await audio.remove?.();
		}
	});

	test("races all selected metadata servers and cancels losers after the first valid result", async () => {
		let config = saveProvider(defaultConfig(), {
			id: "spotify", enabled: true, proxy: "direct", clientId: "volna-test", clientSecret: "client-secret"
		});

		for (const name of ["slow", "invalid", "error", "fast"])
			config = upsertStreamer(config, { kind: "volna", name, baseUrl: `https://${name}.example`, trustCredentials: true });

		config = saveGeneral(config, {
			bitrate: "128k", globalProxy: "direct", globalMetadataSource: config.streamers.map(({ id }) =>
				id)
		});

		const started = Promise.withResolvers<void>();
		const calls: string[] = [];
		let cancelled = false;

		stubFetch(async (input, init) => {
			const url = new URL(String(input));

			expect(url.pathname).toBe("/api/v1/metadata");
			calls.push(url.hostname);

			if (calls.length === 4)
				started.resolve();

			if (url.hostname === "slow.example")
				return new Promise<Response>((_, reject) => {
					init?.signal?.addEventListener("abort", () => {
						cancelled = true;
						reject(new DOMException("Cancelled", "AbortError"));
					}, { once: true });
				});

			if (url.hostname === "invalid.example")
				return Response.json({ id: null });

			if (url.hostname === "error.example")
				return Response.json({ error: "spotify_not_found" }, { status: 404 });

			await started.promise;

			return Response.json({ id: "Spotify123", source: "spotify", title: "Winner" });
		});

		const { tracks } = await resolveMusic(sourceUrl, undefined, { config, bitrate: config.bitrate });

		expect(tracks[0]).toMatchObject({ label: "Winner", sourceId: "spotify", trackId: "Spotify123" });
		expect(calls).toEqual(["slow.example", "invalid.example", "error.example", "fast.example"]);
		expect(cancelled).toBe(true);
	});

	test("reports metadata failure when every selected Volna server fails without a provider fallback", async () => {
		let config = configure("spotify");

		config = upsertStreamer(config, { name: "Second", kind: "volna", baseUrl: "https://second.example", trustCredentials: true });
		config = saveProvider(config, {
			id: "spotify", enabled: true, proxy: "direct", metadataSource: config.streamers.map(({ id }) =>
				id)
		});

		let calls = 0;

		stubFetch(async () => {
			calls++;

			return Response.json({ error: "spotify_not_found" }, { status: 404 });
		});
		await expect(resolveMusic(sourceUrl, undefined, { config, bitrate: config.bitrate }))
			.rejects.toMatchObject({ userKey: "volna.http", userParams: { status: 404, code: "spotify_not_found" } });
		expect(calls).toBe(2);
	});
	test("normalizes connection settings, protects write-only credentials, and checks references", () => {
		let config = configure("yandex");
		const { id } = config.streamers[0]!;
		const visible = publicConfig(normalizeConfig(config));

		expect(visible.providers.find(({ id }) =>
			id === "yandex")).toMatchObject({
			metadataSource: [id],
			streaming: [{ mode: "volna", streamerId: id }]
		});
		expect(JSON.stringify(visible)).not.toContain("listener-secret");
		expect(JSON.stringify(visible)).not.toContain("server-secret");
		expect(() =>
			deleteStreamer(config, id)).toThrow(/admin\.streamerInUse/);
		expect(() =>
			upsertStreamer(config, { id, name: "Gateway", baseUrl: "https://other.example" })).toThrow(/admin\.volnaOrigin/);
		expect(() =>
			configure("yandex", "http://volna.example")).toThrow(/admin\.volnaTrustRequired/);

		config = upsertProxy(config, { url: "http://proxy.example:8080", name: "proxy" });

		const proxy = config.proxies[0]!.id;

		config = normalizeConfig({ ...config, streamers: config.streamers.map((server) =>
			({ ...server, proxy })) });
		expect(config.streamers[0]?.proxy).toBe(proxy);
		expect(publicConfig(config).streamers[0]?.proxy).toBe(proxy);
		expect(() =>
			deleteProxy(config, proxy)).toThrow(/admin\.proxyInUse/);
		expect(plansFor(config, "yandex", yandexUrl)[0]?.proxy).toEqual(direct);
		config = saveProvider(config, {
			id: "yandex", enabled: true, proxy: "direct",
			streaming: [{ mode: "volna", proxy, streamerId: id }]
		});
		expect(plansFor(normalizeConfig(config), "yandex", yandexUrl)[0]?.proxy).toMatchObject({ kind: "proxy", id: proxy });
		expect(() =>
			deleteProxy(config, proxy)).toThrow(/admin\.proxyInUse/);

		const untrusted = configure("youtube");

		expect(() =>
			saveProvider(untrusted, {
				id: "yandex", enabled: true, proxy: "direct", metadataSource: [untrusted.streamers[0]!.id]
			})).toThrow(/admin\.volnaTrustRequired/);
	});

	test("maps playlist entries in source order, including duplicates and missing optional fields", () => {
		const embed = new URL("https://w.soundcloud.com/player/");

		embed.searchParams.set("url", `${soundcloudUrl}/s-fixture`);

		const metadata = mapVolnaMetadata([
			{ id: "20", source: "soundcloud", artist: "Harbor", title: "Night Tide", duration_ms: 185500, artwork_url: "https://cdn.example/cover.jpg" },
			{ id: "soundcloud:tracks:10", source: "soundcloud", duration_ms: null, artwork_url: null, title: null },
			{ id: "20", source: "soundcloud", title: "Night Tide" }
		], "soundcloud", embed.href);

		expect(metadata.tracks.map(({ trackId }) =>
			trackId)).toEqual(["20", "soundcloud:tracks:10", "20"]);
		expect(metadata.tracks[0]).toMatchObject({
			canonicalUrl: "https://api.soundcloud.com/tracks/20?secret_token=s-fixture",
			source: "playlist",
			sourceId: "soundcloud",
			label: "Harbor — Night Tide",
			artists: ["Harbor"],
			coverUrl: "https://cdn.example/cover.jpg",
			durationSeconds: 185.5
		});
		expect(metadata.tracks[1]).toMatchObject({
			canonicalUrl: "https://api.soundcloud.com/tracks/10?secret_token=s-fixture",
			label: "soundcloud:tracks:10",
			coverUrl: null,
			durationSeconds: null
		});
		expect(() =>
			mapVolnaMetadata([], "soundcloud", soundcloudUrl)).toThrow(/playlist\.empty/);
		expect(() =>
			mapVolnaMetadata({ id: "10", source: "youtube" }, "soundcloud", soundcloudUrl)).toThrow(/volna\.metadataInvalid/);
	});

	test("routes supported album URLs while leaving text queries and unsupported collections off the metadata path", () => {
		expect(volnaMetadataUrl("youtube", "https://youtu.be/Video?list=PLabc")).toBe("https://www.youtube.com/playlist?list=PLabc");
		expect(volnaMetadataUrl("youtube", "https://music.youtube.com/playlist?list=OLAK5uy_album")).toBe("https://www.youtube.com/playlist?list=OLAK5uy_album");
		expect(volnaMetadataUrl("youtube", "https://music.youtube.com/browse/MPREb_album")).toBe("https://music.youtube.com/browse/MPREb_album");
		expect(volnaMetadataUrl("youtube", "https://www.youtube.com/browse/VLOLAK5uy_album")).toBe("https://www.youtube.com/browse/VLOLAK5uy_album");
		expect(volnaMetadataUrl("youtube", "https://music.youtube.com/browse/MPRE_album")).toBeNull();
		expect(volnaMetadataUrl("youtube", "https://music.youtube.com/browse/UC1a8OFewdjuLq6KlF8M_8Ng")).toBeNull();
		expect(volnaMetadataUrl("yandex", "https://music.yandex.ru/users/test/playlists/300")).toEndWith("/users/test/playlists/300");
		expect(volnaMetadataUrl("yandex", "https://music.yandex.ru/album/11")).toBe("https://music.yandex.ru/album/11");
		expect(volnaMetadataUrl("yandex", "https://music.yandex.ru/playlists/lk.abc-def")).toBe("https://music.yandex.ru/playlists/lk.abc-def");
		expect(volnaMetadataUrl("yandex", "https://music.yandex.com/playlist/3b5e0c8e-1111-2222-3333-444444444444"))
			.toBe("https://music.yandex.ru/playlists/3b5e0c8e-1111-2222-3333-444444444444");
		expect(volnaMetadataUrl("soundcloud", "https://soundcloud.com/artist/likes")).toBe("https://soundcloud.com/artist/likes");
		expect(volnaMetadataUrl("soundcloud", "https://soundcloud.com/artist")).toBe("https://soundcloud.com/artist/likes");
		expect(volnaMetadataUrl("soundcloud", "https://soundcloud.com/artist/tracks")).toBe("https://soundcloud.com/artist/tracks");
		expect(volnaMetadataUrl("soundcloud", "https://soundcloud.com/artist/albums")).toBe("https://soundcloud.com/artist/albums");
		expect(volnaMetadataUrl("soundcloud", "https://soundcloud.com/artist/reposts")).toBe("https://soundcloud.com/artist/reposts");
		expect(volnaMetadataUrl("soundcloud", "https://soundcloud.com/artist/spotlight")).toBe("https://soundcloud.com/artist/spotlight");
		expect(volnaMetadataUrl("soundcloud", "https://snd.sc/abc")).toBe("https://snd.sc/abc");
		expect(volnaMetadataUrl("soundcloud", "https://soundcloud.com/artist/comments")).toBeNull();
		expect(volnaMetadataUrl("spotify", "text search")).toBeNull();
		expect(volnaMetadataUrl("spotify", "spotify:album:Album123")).toBe("https://open.spotify.com/album/Album123");
		expect(volnaMetadataUrl("spotify", "spotify:track:Spotify123")).toBe(sourceUrl);
	});

	test("resolves and streams Spotify with a bearer token and without a local matching request", async () => {
		const config = configure("spotify");
		const calls: string[] = [];
		let cancelled = false;

		stubFetch(async (input, init) => {
			const url = new URL(String(input));

			expect(url.origin).toBe("https://volna.example");
			expect(url.searchParams.get("url")).toBe(sourceUrl);
			expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer server-secret");
			expect(new Headers(init?.headers).get("X-Spotify-Token")).toBe("Bearer fixture-token");
			expect(new Headers(init?.headers).has("X-Yandex-Music-Token")).toBe(false);
			calls.push(url.pathname);

			if (url.pathname.endsWith("/metadata"))
				return Response.json({ id: "Spotify123", source: "spotify", artist: "Artist", title: "Title" });

			return new Response(new ReadableStream({
				start: (controller) =>
					controller.enqueue(new TextEncoder().encode("ID3audio")),
				cancel: () => {
					cancelled = true;
				}
			}));
		});

		const runtime = { config, bitrate: config.bitrate };
		const { tracks } = await resolveMusic(sourceUrl, "youtube", runtime);

		expect(tracks[0]).toMatchObject({ sourceId: "spotify", trackId: "Spotify123", canonicalUrl: sourceUrl, label: "Artist — Title" });
		expect(calls).toEqual(["/akoola/api/v1/metadata"]);

		const audio = await openTrackAudio(tracks[0]!, runtime);

		expect(audio.reopen).toBeNull();
		expect(calls).toEqual(["/akoola/api/v1/metadata", "/akoola/api/v1/stream"]);
		expect(await audio.body!.stream.getReader().read()).toMatchObject({ done: false, value: new TextEncoder().encode("ID3audio") });
		await audio.remove?.();
		expect(cancelled).toBe(true);
	});

	test("uses each playlist row's canonical link for playback", async () => {
		const config = configure("soundcloud");
		const runtime = { config, bitrate: config.bitrate };
		const calls: (string | null)[] = [];

		stubFetch(async (input) => {
			const url = new URL(String(input));

			calls.push(url.searchParams.get("url"));

			if (url.pathname.endsWith("/metadata"))
				return Response.json([{ id: "20" }, { id: "10" }, { id: "20" }]);

			return new Response("ID3audio");
		});

		const result = await resolveMusic(soundcloudUrl, undefined, runtime);

		for (const track of result.tracks) {
			const opened = await openTrackAudio(track, runtime);

			await opened.remove?.();
		}

		expect(calls).toEqual([
			soundcloudUrl,
			"https://api.soundcloud.com/tracks/20",
			"https://api.soundcloud.com/tracks/10",
			"https://api.soundcloud.com/tracks/20"
		]);
	});

	test("sends the Yandex token only on native Yandex requests to the configured Volna origin", async () => {
		const config = configure("yandex");
		const server = config.streamers[0]!;
		const seen: [string, string | null, string | undefined][] = [];

		stubFetch(async (input, init) => {
			const url = new URL(String(input));
			const token = new Headers(init?.headers).get("X-Yandex-Music-Token");

			seen.push([url.pathname, token, init?.redirect]);
			expect(url.origin).toBe("https://volna.example");

			if (url.pathname.endsWith("/healthz"))
				return new Response("ok");

			if (url.pathname.endsWith("/metadata"))
				return Response.json({ id: "20", source: "yandex-music" });

			return Response.redirect("https://unintended.example/audio");
		});
		expect((await checkVolna(server, direct)).ok).toBe(true);

		const runtime = { config, bitrate: config.bitrate };
		const result = await resolveMusic(yandexUrl, undefined, runtime);

		expect(result.tracks[0]?.canonicalUrl).toBe(yandexUrl);
		await expect(openTrackAudio(result.tracks[0]!, runtime)).rejects.toThrow(/stream\.allFailed/);
		expect(seen).toEqual([
			["/akoola/healthz", null, "manual"],
			["/akoola/api/v1/metadata", "listener-secret", "manual"],
			["/akoola/api/v1/stream", "listener-secret", "manual"]
		]);
	});

	test("handles known error codes without exposing unknown response content or trying a fallback", async () => {
		const config = configure("spotify");
		const runtime = { config, bitrate: config.bitrate };
		let calls = 0;

		stubFetch(async () => {
			calls += 1;

			return Response.json({ error: "spotify_not_found", detail: "server-secret" }, { status: 404 });
		});
		await expect(resolveMusic(sourceUrl, undefined, runtime)).rejects.toMatchObject({
			userKey: "volna.http",
			userParams: { status: 404, code: "spotify_not_found" }
		});

		const track = mapVolnaMetadata({ id: "Spotify123" }, "spotify", sourceUrl).tracks[0]!;

		await expect(openTrackAudio(track, runtime)).rejects.toMatchObject({
			userKey: "stream.allFailed",
			userParams: { details: "HTTP 404 (spotify_not_found)" }
		});
		expect(calls).toBe(2);

		stubFetch(async () =>
			Response.json({ error: "server-secret" }, { status: 502 }));
		await expect(resolveMusic(sourceUrl, undefined, runtime)).rejects.toMatchObject({
			userKey: "volna.http",
			userParams: { status: 502, code: "—" }
		});
	});

	test("cancels the losing HTTP request and keeps the winning stream past its start deadline", async () => {
		let config = configure("youtube");

		config = upsertStreamer(config, { kind: "ydls", name: "Fast", baseUrl: "https://fast.example" });
		config.providers.youtube.streaming?.push({
			id: "fast", mode: "ydls", proxy: "direct", streamerId: config.streamers[1]!.id
		});

		let loserStopped = false;

		stubFetch(async (input, init) => {
			if (new URL(String(input)).hostname === "fast.example")
				return new Response("ID3fast");

			return new Promise<Response>((_, reject) => {
				init!.signal!.addEventListener("abort", () => {
					loserStopped = true;
					reject(init!.signal!.reason);
				});
			});
		});

		const url = "https://www.youtube.com/watch?v=Video123";
		const track = mapVolnaMetadata({ id: "Video123" }, "youtube", url).tracks[0]!;
		const opened = await openTrackAudio(track, { config, bitrate: config.bitrate });

		expect(loserStopped).toBe(true);
		expect(opened.route).toContain("Fast");
		await opened.remove?.();

		const deadline = new AbortController();
		const handoff = new AbortController();
		let requestSignal: AbortSignal | undefined;

		stubFetch(async (_, init) => {
			requestSignal = init?.signal ?? undefined;

			return new Response("ID3audio");
		});

		const body = await openVolna(config.streamers[0]!, direct, url, handoff.signal, deadline.signal, { config, provider: "youtube" });

		deadline.abort();
		expect(requestSignal?.aborted).toBe(false);
		handoff.abort();
		expect(requestSignal?.aborted).toBe(true);
		body.cancel();
	});

	test("applies the deadline while waiting for the first audio bytes", async () => {
		const config = configure("spotify");
		const deadline = new AbortController();

		stubFetch(async (_, init) =>
			new Response(new ReadableStream({
				start(controller) {
					init?.signal?.addEventListener("abort", () =>
						controller.error(init.signal?.reason));
					queueMicrotask(() =>
						deadline.abort(new DOMException("Test deadline", "TimeoutError")));
				}
			})));
		await expect(openVolna(config.streamers[0]!, direct, sourceUrl, new AbortController().signal, deadline.signal, { config, provider: "spotify" }))
			.rejects.toMatchObject({ userKey: "stream.timeout" });
	});
});
