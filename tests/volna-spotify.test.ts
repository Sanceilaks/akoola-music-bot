import { afterEach, expect, spyOn, test } from "bun:test";
import { createServer } from "node:net";
import {
	defaultConfig, normalizeConfig, publicConfig, resolveInstanceProxy, saveGeneral, saveProvider, upsertProxy, upsertStreamer
} from "../src/server/config/model";
import { checkVolna, readVolnaMetadata } from "../src/server/net/volna";
import { metadataSignal, type ProxyFetch } from "../src/server/net/fetch";
import { openTrackAudio, resolveMusic, searchMusic } from "../src/server/sources/registry";

const direct = { kind: "direct" } as const;
const spotifyUrl = "https://open.spotify.com/track/Track123";
const playlistUrl = "https://open.spotify.com/playlist/List123";
const track = { id: "Track123", title: "Track", source: "spotify" };
const originalFetch = globalThis.fetch;

const stubFetch = (request: ProxyFetch) => {
	globalThis.fetch = Object.assign(request, { preconnect: originalFetch.preconnect });
};

afterEach(() => {
	globalThis.fetch = originalFetch;
});

const configured = (clientId: string, names = ["first"]) => {
	let config = saveProvider(defaultConfig(), {
		id: "spotify", enabled: true, proxy: "direct", clientId, clientSecret: "client-secret", refreshToken: "user-refresh"
	});

	for (const name of names)
		config = upsertStreamer(config, { name, kind: "volna", baseUrl: `https://${name}.example`, trustCredentials: true });

	return saveGeneral(config, {
		bitrate: "128k", globalProxy: "direct", globalMetadataSource: config.streamers.map(({ id }) =>
			id)
	});
};

const token = (access_token: string, expires_in = 3600) =>
	Response.json({ access_token, expires_in });

test("Volna search and parallel metadata requests share a token, and playback renews it for an inherited route", async () => {
	const config = configured("playlist", ["first", "second"]);
	const runtime = { config, bitrate: config.bitrate };
	let now = Date.now();

	const clock = spyOn(Date, "now").mockImplementation(() =>
		now);

	const tokenHeaders: string[] = [];
	const metadataHosts: string[] = [];
	let tokenCalls = 0;
	const metadataStarted = Promise.withResolvers<void>();

	stubFetch(async (input, init) => {
		const url = new URL(String(input));
		const headers = new Headers(init?.headers);

		if (url.hostname === "accounts.spotify.com") {
			expect(init?.redirect).toBe("manual");
			expect(new URLSearchParams(String(init?.body)).get("refresh_token")).toBe("user-refresh");

			return token(`access-${++tokenCalls}`);
		}

		expect(url.hostname === "api.spotify.com").toBe(false);
		expect(headers.get("Authorization")).toBeNull();
		expect(init?.body).toBeUndefined();
		tokenHeaders.push(headers.get("X-Spotify-Token")!);

		if (url.pathname.endsWith("/search")) {
			expect(url.searchParams.get("source")).toBe("spotify");
			expect(url.searchParams.get("query")).toBe("Track");

			return Response.json([{ ...track, url: spotifyUrl }]);
		}

		if (url.pathname.endsWith("/metadata")) {
			expect(url.searchParams.get("url")).toBe(playlistUrl);
			metadataHosts.push(url.hostname);

			if (metadataHosts.length === 2)
				metadataStarted.resolve();

			await metadataStarted.promise;

			return Response.json([track, track]);
		}

		expect(url.searchParams.get("url")).toBe(spotifyUrl);

		return new Response("ID3playable");
	});

	try {
		const [loaded] = await Promise.all([
			resolveMusic(playlistUrl, undefined, runtime),
			searchMusic("Track", "spotify", runtime, new AbortController().signal)
		]);

		expect(metadataHosts).toEqual(["first.example", "second.example"]);
		expect(loaded.tracks.map(({ canonicalUrl, source }) =>
			({ canonicalUrl, source }))).toEqual(Array(2).fill({ canonicalUrl: spotifyUrl, source: "playlist" }));
		expect(tokenCalls).toBe(1);

		now += 3_580_000;

		const audio = await openTrackAudio(loaded.tracks[0]!, runtime);

		await audio.remove?.();
		expect(config.providers.spotify.streaming).toBeNull();
		expect(tokenHeaders.slice(0, 2)).toEqual(["Bearer access-1", "Bearer access-1"]);
		expect(tokenHeaders.slice(2)).toContain("Bearer access-2");
		expect(tokenCalls).toBe(2);
	} finally {
		clock.mockRestore();
	}
});

test("concurrent rejections share one renewal and a cancelled waiter does not abort it", async () => {
	const config = configured("renewal", ["first", "second"]);
	const cancelled = new AbortController();
	const renewalStarted = Promise.withResolvers<void>();
	const finishRenewal = Promise.withResolvers<void>();
	const bothRejected = Promise.withResolvers<void>();
	const requests: { host: string; token: string | null }[] = [];
	let tokenCalls = 0;

	stubFetch(async (input, init) => {
		const url = new URL(String(input));

		if (url.hostname === "accounts.spotify.com") {
			if (++tokenCalls === 2) {
				expect(init?.signal).not.toBe(cancelled.signal);
				renewalStarted.resolve();
				await finishRenewal.promise;
				expect(init?.signal?.aborted).toBe(false);
			}

			return token(`access-${tokenCalls}`);
		}

		const received = new Headers(init?.headers).get("X-Spotify-Token");

		requests.push({ host: url.hostname, token: received });

		if (received === "Bearer access-1") {
			if (requests.length === 2)
				bothRejected.resolve();

			await bothRejected.promise;

			return Response.json({ error: "invalid_spotify_token" }, { status: 401 });
		}

		return Response.json(track);
	});

	const source = { config, provider: "spotify" } as const;

	const first = metadataSignal.run(cancelled.signal, () =>
		readVolnaMetadata(config.streamers[0]!, direct, spotifyUrl, source, cancelled.signal));

	const second = readVolnaMetadata(config.streamers[1]!, direct, spotifyUrl, source);

	await renewalStarted.promise;
	cancelled.abort();
	await expect(first).rejects.toMatchObject({ userKey: "volna.timeout" });
	finishRenewal.resolve();
	await expect(second).resolves.toEqual(track);
	expect(tokenCalls).toBe(2);
	expect(requests).toEqual([
		{ host: "first.example", token: "Bearer access-1" },
		{ host: "second.example", token: "Bearer access-1" },
		{ host: "second.example", token: "Bearer access-2" }
	]);
});

test("retries playback once for token rejection and surfaces other Spotify errors without refreshing", async () => {
	for (const [status, code, key, attempts] of [
		[401, "invalid_spotify_token", "volna.spotifyTokenRejected", 2],
		[401, "spotify_token_required", "volna.spotifyTokenRequired", 1],
		[400, "invalid_spotify_token_header", "volna.spotifyTokenHeaderInvalid", 1],
		[401, "spotify_access_denied", "volna.spotifyAccessDenied", 1]
	] as const) {
		const config = configured(code);
		const runtime = { config, bitrate: config.bitrate };
		let acquisitions = 0;
		const tokens: (string | null)[] = [];
		let rejectMetadata = false;

		stubFetch(async (input, init) => {
			const url = new URL(String(input));

			if (url.hostname === "accounts.spotify.com")
				return token(`access-${++acquisitions}`);

			if (url.pathname.endsWith("/metadata")) {
				if (!rejectMetadata)
					return Response.json(track);
			} else
				tokens.push(new Headers(init?.headers).get("X-Spotify-Token"));

			return Response.json({ error: code, detail: "private-token-response" }, { status });
		});

		const { tracks } = await resolveMusic(spotifyUrl, undefined, runtime);
		const failures: string[] = [];

		await expect(openTrackAudio(tracks[0]!, runtime, undefined, {
			error: (_message, detail) =>
				failures.push(detail ?? "")
		})).rejects.toMatchObject({ userKey: "stream.allFailed" });
		expect(tokens).toEqual(Array.from({ length: attempts }, (_, i) =>
			`Bearer access-${i + 1}`));
		expect(acquisitions).toBe(attempts);
		expect(failures.join(" ")).toContain(`HTTP ${status} (${code})`);
		expect(failures.join(" ")).not.toContain("private-token-response");

		rejectMetadata = true;
		await expect(resolveMusic(spotifyUrl, undefined, runtime)).rejects.toMatchObject(
			{ userKey: key }
		);
	}
});

test("Spotify requires explicit trust on the actual route and isolates generated credentials from other requests", async () => {
	let config = configured("isolation");
	const server = config.streamers[0]!;
	const calls: { host: string; path: string; header: string | null }[] = [];

	server.headers.push({ name: "x-SPOTIFY-token", value: "saved-conflict" });
	server.headers.push({ name: "X-Yandex-Music-Token", value: "saved-yandex" });
	stubFetch(async (input, init) => {
		const url = new URL(String(input));
		const headers = new Headers(init?.headers);

		calls.push({ host: url.hostname, path: url.pathname, header: headers.get("X-Spotify-Token") });
		expect(headers.has("X-Yandex-Music-Token")).toBe(false);
		expect(init?.redirect).toBe("manual");

		if (url.hostname === "accounts.spotify.com")
			return token("generated");

		if (url.pathname.endsWith("/healthz"))
			return new Response("ok");

		return new Response(null, { status: 302, headers: { Location: "https://media.example/audio" } });
	});

	const missing = saveProvider(config, { id: "spotify", enabled: true, proxy: "direct", clearClientSecret: true });

	await expect(resolveMusic(spotifyUrl, undefined, { config: missing, bitrate: missing.bitrate }))
		.rejects.toMatchObject({ userKey: "spotify.credentials" });

	const source = { config, provider: "spotify" } as const;

	await expect(readVolnaMetadata({ ...server, trustCredentials: false }, direct, spotifyUrl, source))
		.rejects.toMatchObject({ userKey: "admin.volnaTrustRequired" });
	config = upsertProxy(config, { name: "Remote proxy", url: "http://proxy.example:8080" });
	config = saveGeneral(config, { bitrate: "128k", globalProxy: config.proxies[0]!.id });

	const loopback = { ...server, baseUrl: "http://127.0.0.1:8080", proxy: "inherit" };

	await expect(readVolnaMetadata(loopback, resolveInstanceProxy(config, loopback, "metadata"), spotifyUrl, source))
		.rejects.toMatchObject({ userKey: "admin.volnaTrustRequired" });
	expect(calls).toEqual([]);
	await expect(readVolnaMetadata(server, direct, spotifyUrl, source)).rejects.toMatchObject({ userKey: "volna.http" });
	await expect(checkVolna(server, direct)).resolves.toMatchObject({ ok: true });
	await expect(readVolnaMetadata(server, direct, "https://youtu.be/Video", { config, provider: "youtube" })).rejects.toMatchObject({ userKey: "volna.http" });
	expect(calls).toEqual([
		{ host: "accounts.spotify.com", path: "/api/token", header: null },
		{ host: "first.example", path: "/api/v1/metadata", header: "Bearer generated" },
		{ host: "first.example", path: "/healthz", header: null },
		{ host: "first.example", path: "/api/v1/metadata", header: null }
	]);
	expect(JSON.stringify(publicConfig(normalizeConfig(config)))).not.toMatch(/saved-conflict|generated|user-refresh|client-secret/i);
	expect(() =>
		upsertStreamer(config, { name: "Custom", kind: "volna", baseUrl: "https://volna.example", headers: [{ name: "X-Spotify-Token", value: "manual" }] }))
		.toThrow(/admin\.volnaSpotifyTokenHeader/);
});

test("a playback request can renew before audio starts but cannot retry after audio is handed off", async () => {
	const config = configured("handoff");
	const runtime = { config, bitrate: config.bitrate };
	let acquisitions = 0;
	let streamRequests = 0;
	let streamController!: ReadableStreamDefaultController<Uint8Array>;

	stubFetch(async (input, init) => {
		const url = new URL(String(input));

		if (url.hostname === "accounts.spotify.com")
			return token(`access-${++acquisitions}`);

		if (url.pathname.endsWith("/metadata"))
			return Response.json(track);

		streamRequests += 1;
		expect(new Headers(init?.headers).get("X-Spotify-Token")).toBe(`Bearer access-${streamRequests}`);

		if (streamRequests === 1)
			return Response.json({ error: "invalid_spotify_token" }, { status: 401 });

		return new Response(new ReadableStream<Uint8Array>({
			start(controller) {
				streamController = controller;
				controller.enqueue(new TextEncoder().encode("ID3playable"));
			}
		}));
	});

	const result = await resolveMusic(spotifyUrl, undefined, runtime);
	const audio = await openTrackAudio(result.tracks[0]!, runtime);
	const reader = audio.body!.stream.getReader();

	try {
		expect((await reader.read()).done).toBe(false);
		streamController.error(new Error("Stream interrupted"));
		await expect(reader.read()).rejects.toThrow("Stream interrupted");
		expect(acquisitions).toBe(2);
		expect(streamRequests).toBe(2);
	} finally {
		reader.releaseLock();
		await audio.remove?.();
	}
});

test("the Spotify token endpoint uses the source Metadata Proxy even when Volna is direct", async () => {
	const requests: string[] = [];

	const proxy = createServer((socket) => {
		let head = "";

		socket.on("data", (chunk: Buffer) => {
			head += chunk.toString("latin1");

			if (head.includes("\r\n\r\n")) {
				requests.push(head.split("\r\n")[0]!);
				socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
			}
		});
	});

	try {
		const port = await new Promise<number>((resolve) => {
			proxy.listen(0, "127.0.0.1", () => {
				const address = proxy.address();

				resolve(typeof address === "object" && address ? address.port : 0);
			});
		});

		let config = configured("proxied");

		const runtime = () =>
			({ config, bitrate: config.bitrate });

		stubFetch(async (input, init) => {
			const url = new URL(String(input));

			if (url.hostname === "accounts.spotify.com")
				return token("direct-token");

			expect(new Headers(init?.headers).get("X-Spotify-Token")).toBe("Bearer direct-token");

			return Response.json(track);
		});

		await resolveMusic(spotifyUrl, undefined, runtime());
		config = upsertProxy(config, { name: "Spotify proxy", url: `http://127.0.0.1:${port}` });
		config = saveProvider(config, { id: "spotify", enabled: true, proxy: config.proxies[0]!.id });
		await expect(resolveMusic(spotifyUrl, undefined, runtime())).rejects.toMatchObject({ userKey: "spotify.tokenUnavailable" });
		expect(requests).toEqual(Array(2).fill("CONNECT accounts.spotify.com:443 HTTP/1.1"));
	} finally {
		proxy.close();
	}
});

test("Spotify and Yandex can keep YDLS or raw-link rows beside a trusted Volna stream", () => {
	let config = upsertStreamer(defaultConfig(), {
		kind: "volna", name: "Trusted", baseUrl: "https://volna.example", trustCredentials: true
	});

	config = upsertStreamer(config, { kind: "ydls", name: "YDLS", baseUrl: "https://ydls.example" });

	const volna = config.streamers.find((streamer) =>
		streamer.kind === "volna")!;

	const ydls = config.streamers.find((streamer) =>
		streamer.kind === "ydls")!;

	config = saveGeneral(config, { bitrate: "128k", globalProxy: "direct", globalMetadataSource: [volna.id] });
	config = saveProvider(config, {
		id: "spotify", enabled: true, proxy: "direct", clientId: "spotify-client", clientSecret: "spotify-secret",
		streaming: [
			{ id: "spotify-volna", mode: "volna", proxy: "inherit-instance", streamerId: volna.id },
			{ id: "spotify-ydls", mode: "ydls", proxy: "inherit-instance", streamerId: ydls.id }
		]
	});
	config = saveProvider(config, {
		id: "yandex", enabled: true, proxy: "direct", token: "yandex-token",
		streaming: [
			{ id: "yandex-volna", mode: "volna", proxy: "inherit-instance", streamerId: volna.id },
			{ id: "yandex-raw", mode: "raw-link", proxy: "inherit-service", streamerId: null }
		]
	});

	expect(() =>
		saveProvider(config, { id: "youtube", enabled: true, proxy: "inherit" })).not.toThrow();
	expect(() =>
		saveProvider(config, {
			id: "spotify", enabled: true, proxy: "direct",
			streaming: [{ id: "spotify-ydls", mode: "ydls", proxy: "inherit-instance", streamerId: ydls.id }]
		})).not.toThrow();

	config.streamers.find((streamer) =>
		streamer.id === volna.id)!.trustCredentials = false;
	expect(() =>
		saveProvider(config, {
			id: "spotify", enabled: true, proxy: "direct",
			streaming: [
				{ id: "spotify-volna", mode: "volna", proxy: "inherit-instance", streamerId: volna.id },
				{ id: "spotify-ydls", mode: "ydls", proxy: "inherit-instance", streamerId: ydls.id }
			]
		})).toThrow(/admin\.volnaTrustRequired/);
});

test("a cold Spotify token timeout retries once for all Volna servers before metadata is sent", async () => {
	const config = configured("cold-start", ["first", "second", "third"]);
	const runtime = { config, bitrate: config.bitrate };
	const attempts: AbortSignal[] = [];
	const metadata: string[] = [];

	stubFetch(async (input, init) => {
		const url = new URL(String(input));

		if (url.hostname === "accounts.spotify.com") {
			const signal = init!.signal!;

			attempts.push(signal);

			if (attempts.length === 1)
				return new Promise<Response>((_, reject) => {
					signal.addEventListener("abort", () =>
						reject(signal.reason), { once: true });
				});

			expect(signal.aborted).toBe(false);
			expect(new URLSearchParams(String(init?.body)).get("refresh_token")).toBe("user-refresh");

			return token("recovered");
		}

		metadata.push(new Headers(init?.headers).get("X-Spotify-Token")!);

		return Response.json(track);
	});

	await resolveMusic(spotifyUrl, undefined, runtime);
	expect(attempts[0]?.aborted).toBe(true);
	expect(metadata).toEqual(Array(3).fill("Bearer recovered"));
	await resolveMusic(spotifyUrl, undefined, runtime);
	expect(attempts).toHaveLength(2);
}, 9000);
