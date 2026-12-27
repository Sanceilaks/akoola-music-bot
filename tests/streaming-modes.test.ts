import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
	defaultConfig,
	normalizeConfig,
	plansFor,
	publicConfig,
	saveProvider,
	upsertProxy
} from "../src/server/config/model";
import { defaultStreamingMode, streamingModes } from "../src/streaming";
import { openProviderAudio } from "../src/server/stream/deliver";
import { createFetch } from "../src/server/net/fetch";
import { resolveYtDlpAudio } from "../src/server/stream/ytdlp";

const proxy = (id: string, name: string) =>
	({
		id,
		name,
		url: `http://${name}.example:8080`,
		username: "",
		password: ""
	});

const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
});

describe("provider streaming capabilities", () => {
	test("define one centralized mode list and default for every provider", () => {
		expect(streamingModes("youtube")).toEqual(["yt-dlp", "ydls", "volna"]);
		expect(streamingModes("spotify")).toEqual(["yt-dlp", "ydls", "volna"]);
		expect(streamingModes("soundcloud")).toEqual(["raw-link", "yt-dlp", "ydls", "volna"]);
		expect(streamingModes("yandex")).toEqual(["raw-link", "volna"]);
		expect(defaultStreamingMode("youtube")).toBe("yt-dlp");
		expect(defaultStreamingMode("soundcloud")).toBe("raw-link");
		expect(defaultStreamingMode("yandex")).toBe("raw-link");
	});

	test("public configuration exposes capabilities and provider-specific defaults", () => {
		const view = publicConfig(defaultConfig()).providers;

		const byId = Object.fromEntries(view.map((provider) =>
			[provider.id, provider]));

		expect(byId.youtube?.streamingModes).toEqual(["yt-dlp", "ydls", "volna"]);
		expect(byId.youtube?.defaultStreamingMode).toBe("yt-dlp");
		expect(byId.soundcloud?.defaultStreamingMode).toBe("raw-link");
		expect(byId.yandex?.streamingModes).toEqual(["raw-link", "volna"]);
		expect(byId.youtube?.defaultStreaming).toBe(true);
		expect(byId.soundcloud?.defaultStreaming).toBe(true);
		expect(byId.yandex?.defaultStreaming).toBe(true);
		expect(plansFor(defaultConfig(), "soundcloud", "https://soundcloud.com/a/b")).toMatchObject([
			{ mode: "raw-link", proxy: { kind: "direct" } }
		]);
		expect(plansFor(defaultConfig(), "youtube", "https://www.youtube.com/watch?v=abc")).toMatchObject([
			{ mode: "yt-dlp" }
		]);
	});

	test("migrate Yandex modes without snapshotting or replacing saved proxy choices", () => {
		let config = upsertProxy(defaultConfig(), { name: "Legacy", url: "http://Legacy.example:8080" });

		config.globalStreamingProxy = config.proxies[0]!.id;
		config.providers.yandex.proxy = "inherit";
		config.providers.yandex.streaming = [
			{ id: "one", mode: "yt-dlp", proxy: "inherit", streamerId: null },
			{ id: "two", mode: "ydls", proxy: "direct", streamerId: null }
		];

		config = normalizeConfig(config);
		expect(config.providers.yandex.streaming).toEqual([
			{ id: "one", mode: "raw-link", proxy: "inherit-service", streamerId: null },
			{ id: "two", mode: "raw-link", proxy: "direct", streamerId: null }
		]);
		expect(plansFor(config, "yandex", "").map((plan) =>
			plan.proxy)).toEqual([
			{ kind: "proxy", id: config.proxies[0]!.id, name: "Legacy", endpoint: "http://legacy.example:8080/", protocol: "http" },
			{ kind: "direct" }
		]);
		config.globalStreamingProxy = "direct";
		expect(plansFor(config, "yandex", "").map((plan) =>
			plan.proxy.kind)).toEqual(["direct", "direct"]);
	});

	test("save and race multiple raw-link entries with independent proxies", () => {
		let config = upsertProxy(defaultConfig(), { name: "Audio", url: "http://Audio.example:8080" });
		const audioProxyId = config.proxies[0]!.id;

		config = saveProvider(config, {
			id: "soundcloud",
			enabled: true,
			proxy: "inherit",
			streaming: [
				{ id: "first", mode: "raw-link", proxy: "direct", streamerId: null },
				{ id: "second", mode: "raw-link", proxy: audioProxyId, streamerId: null }
			]
		});

		const plans = plansFor(config, "soundcloud", "https://soundcloud.com/a/b");

		expect(plans).toHaveLength(2);
		expect(plans[0]?.proxy.kind).toBe("direct");
		expect(plans[1]?.proxy).toMatchObject({ kind: "proxy", id: audioProxyId, name: "Audio" });
		expect(() =>
			saveProvider(config, {
				id: "yandex",
				enabled: true,
				proxy: "inherit",
				streaming: [{ mode: "yt-dlp", proxy: "direct", streamerId: null }]
			})).toThrow(/admin\.modeUnsupported/);
	});
});

describe("raw link streaming", () => {
	test("use the inherited proxy for URL resolution and audio retrieval", async () => {
		const config = defaultConfig();
		let fetched = 0;

		const server = Bun.serve({
			port: 0,
			fetch() {
				fetched += 1;

				return new Response("ID3audio", { headers: { "Content-Type": "audio/mpeg" } });
			}
		});

		config.proxies = [{ ...proxy("audio", "audio"), url: `http://127.0.0.1:${server.port}` }];
		config.globalStreamingProxy = "audio";

		let resolvedProxy: unknown;

		try {
			const audio = await openProviderAudio(config, "soundcloud", "", new AbortController().signal, undefined, {
				resolveRaw: async (selected) => {
					resolvedProxy = selected;
					await createFetch(selected)("http://resolve.example/url");

					return { url: "http://audio.example/audio.mp3", protocol: "http" };
				}
			});

			expect(resolvedProxy).toMatchObject({ kind: "proxy", id: "audio" });
			expect(fetched).toBe(2);
			await audio.remove?.();
		} finally {
			server.stop(true);
		}
	});

	test("stream a direct URL through the selected proxy without re-downloading twice", async () => {
		const config = defaultConfig();

		config.providers.soundcloud.streaming = [{ id: "raw", mode: "raw-link", proxy: "direct", streamerId: null }];

		const calls: { url: string; proxy: unknown; headers: Record<string, string> }[] = [];

		globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
			calls.push({
				url: String(input),
				proxy: (init as RequestInit & { proxy?: unknown })?.proxy,
				headers: Object.fromEntries(new Headers(init?.headers).entries())
			});

			return new Response("ID3audio", { headers: { "Content-Type": "audio/mpeg" } });
		}, { preconnect: originalFetch.preconnect });

		const audio = await openProviderAudio(
			config,
			"soundcloud",
			"",
			new AbortController().signal,
			undefined,
			{
				resolveRaw: async () =>
					({
						url: "https://cdn.sndcdn.example/audio.mp3",
						protocol: "http",
						headers: { "User-Agent": "test-agent" }
					})
			}
		);

		const reader = audio.body!.stream.getReader();
		const first = await reader.read();

		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toBe("https://cdn.sndcdn.example/audio.mp3");
		expect(calls[0]?.proxy).toBe(false);
		expect(calls[0]?.headers["accept"]).toBe("*/*");
		expect(new TextDecoder().decode(first.value)).toContain("ID3");
		await audio.remove?.();
	});

	test("validate HLS through the selected proxy and hand the manifest to FFmpeg", async () => {
		const config = defaultConfig();

		config.providers.soundcloud.streaming = [{ id: "raw", mode: "raw-link", proxy: "direct", streamerId: null }];

		const calls: { url: string; proxy: unknown }[] = [];

		globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
			calls.push({ url: String(input), proxy: (init as RequestInit & { proxy?: unknown })?.proxy });

			return new Response("#EXTM3U\nsegment.ts", { headers: { "Content-Type": "application/vnd.apple.mpegurl" } });
		}, { preconnect: originalFetch.preconnect });

		const audio = await openProviderAudio(
			config,
			"soundcloud",
			"",
			new AbortController().signal,
			undefined,
			{
				resolveRaw: async () =>
					({
						url: "https://playlist.sndcdn.example/hls.m3u8",
						protocol: "hls",
						headers: { Referer: "https://soundcloud.com/" }
					})
			}
		);

		expect(calls).toEqual([{ url: "https://playlist.sndcdn.example/hls.m3u8", proxy: false }]);
		expect(audio.streamInput).toEqual({
			kind: "hls",
			headers: { Referer: "https://soundcloud.com/" },
			proxy: { kind: "direct" }
		});
		expect(audio.body).toBeNull();
	});
});

describe("SoundCloud raw resolution", () => {
	test("use yt-dlp only for the URL, protocol, format, and headers", async () => {
		const directory = await mkdtemp(`${tmpdir()}/akoola-raw-resolver-`);
		const binary = `${directory}/yt-dlp`;
		const previous = process.env.YT_DLP_BIN;

		await Bun.write(binary, `#!/bin/sh
printf '%s' '{"url":"https://playlist.example/hls.m3u8","protocol":"m3u8_native","ext":"m3u8","http_headers":{"User-Agent":"raw-agent"}}'
`);
		await Bun.spawn(["chmod", "+x", binary]).exited;
		process.env.YT_DLP_BIN = binary;

		try {
			const resolved = await resolveYtDlpAudio(
				"https://soundcloud.com/a/b",
				{ kind: "direct" },
				new AbortController().signal
			);

			expect(resolved).toEqual({
				url: "https://playlist.example/hls.m3u8",
				protocol: "hls",
				format: "m3u8",
				headers: { "User-Agent": "raw-agent" }
			});
		} finally {
			process.env.YT_DLP_BIN = previous;
		}
	});
});

test("a different mode starts alongside the first instances and survives the startup deadline", async () => {
	const config = defaultConfig();

	config.streamers = ["a", "b", "c", "d"].map((id) =>
		({ id, name: id, baseUrl: `https://${id}.example`, headers: [], kind: "volna", proxy: "direct", trustCredentials: false }));
	config.providers.soundcloud.streaming = config.streamers.map(({ id }) =>
		({ id, mode: "volna", streamerId: id, proxy: "direct" }));
	config.providers.soundcloud.streaming.push({ id: "raw", mode: "raw-link", streamerId: null, proxy: "direct" });

	let stalled = 0;
	let cancelled = 0;

	globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
		if (String(input).includes("raw.example"))
			return new Response("ID3audio");

		stalled += 1;

		return new Promise<Response>((_, reject) => {
			init?.signal?.addEventListener("abort", () => {
				cancelled += 1;
				reject(new Error("cancelled"));
			});
		});
	}, { preconnect: originalFetch.preconnect });

	const audio = await openProviderAudio(config, "soundcloud", "https://soundcloud.com/a/b", new AbortController().signal, undefined, {
		startDeadline: performance.now() + 150,
		resolveRaw: async () =>
			({ url: "https://raw.example/file.mp3", protocol: "http" })
	});

	expect(stalled).toBe(3);
	expect(cancelled).toBe(3);
	await Bun.sleep(200);
	expect(await new Response(audio.body?.stream).text()).toBe("ID3audio");
	await audio.remove?.();
});
