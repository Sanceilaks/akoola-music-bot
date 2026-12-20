import { describe, expect, test } from "bun:test";
import {
	defaultConfig, deleteProxy, normalizeConfig, plansFor, publicConfig, resolveInstanceProxy,
	saveGeneral, saveProvider, upsertProxy, upsertStreamer
} from "../src/server/config/model";
import { checkStreamerConnection } from "../src/server/admin/streamer-checks";
import { defaultStreamingProxy, type MusicProviderId, type StreamMode } from "../src/streaming";

const configured = () => {
	const config = defaultConfig();

	config.proxies = ["metadata", "global", "service", "instance", "entry"].map((id) =>
		({
			id, name: id, url: `http://${id}.example:8080`, username: "", password: ""
		}));

	return saveGeneral(config, { bitrate: "128k", globalProxy: "metadata", globalStreamingProxy: "global" });
};

describe("instance proxy inheritance", () => {
	test("instances default to Direct and inherit only their corresponding General settings", () => {
		for (const kind of ["volna", "ydls"] as const) {
			let config = upsertStreamer(configured(), { kind, name: "Server", baseUrl: "https://server.example" });
			const { id } = config.streamers[0]!;

			expect(config.streamers[0]!.proxy).toBe("direct");
			expect(resolveInstanceProxy(config, config.streamers[0]!, "streaming")).toEqual({ kind: "direct" });
			config = upsertStreamer(config, { id, name: "Server", baseUrl: "https://server.example", proxy: "inherit" });
			expect(resolveInstanceProxy(config, config.streamers[0]!, "metadata")).toMatchObject({ kind: "proxy", id: "metadata" });
			expect(resolveInstanceProxy(config, config.streamers[0]!, "streaming")).toMatchObject({ kind: "proxy", id: "global" });

			const visible = publicConfig(config).streamers[0]!;

			expect(visible.streamingEffective).toEqual({ kind: "proxy", id: "global", name: "global" });
			expect(visible.metadataEffective).toEqual(kind === "volna" ? { kind: "proxy", id: "metadata", name: "metadata" } : null);
			config = upsertStreamer(config, { id, name: "Server", baseUrl: "https://server.example", proxy: "instance" });
			expect(() =>
				deleteProxy(config, "instance")).toThrow(/admin\.proxyInUse/);
			expect(resolveInstanceProxy(config, config.streamers[0]!, "metadata")).toMatchObject({ kind: "proxy", id: "instance" });
			expect(resolveInstanceProxy(config, config.streamers[0]!, "streaming")).toMatchObject({ kind: "proxy", id: "instance" });
		}
	});

	test("each entry inheritance option chooses its own chain without implicit fallthrough", () => {
		for (const [provider, mode] of [["youtube", "yt-dlp"], ["soundcloud", "raw-link"], ["youtube", "volna"], ["youtube", "ydls"]] as [MusicProviderId, StreamMode][]) {
			let config = configured();
			const remote = mode === "volna" || mode === "ydls";

			if (remote)
				config = upsertStreamer(config, { kind: mode as "volna" | "ydls", name: "Server", baseUrl: "https://server.example", proxy: "instance" });

			const streamerId = remote ? config.streamers[0]!.id : null;
			const choices = ["inherit-service", "inherit-global", "direct", "entry", ...(remote ? ["inherit-instance"] : [])];

			config = saveProvider(config, {
				id: provider, enabled: true, proxy: "metadata", streamingProxy: "service",
				streaming: choices.map((proxy) =>
					({ mode, proxy, streamerId }))
			});

			const ids = () =>
				plansFor(normalizeConfig(config), provider, "").map(({ proxy }) =>
					proxy.kind === "proxy" ? proxy.id : "direct");

			expect(ids()).toEqual(["service", "global", "direct", "entry", ...(remote ? ["instance"] : [])]);
			config = saveProvider(config, { id: provider, enabled: true, proxy: "metadata", streamingProxy: "direct" });
			expect(ids()).toEqual(["direct", "global", "direct", "entry", ...(remote ? ["instance"] : [])]);

			if (remote) {
				config = upsertStreamer(config, { id: streamerId!, name: "Server", baseUrl: "https://server.example", proxy: "inherit" });
				expect(ids()).toEqual(["direct", "global", "direct", "entry", "global"]);
				config = upsertStreamer(config, { id: streamerId!, name: "Server", baseUrl: "https://server.example", proxy: "direct" });
				expect(ids()).toEqual(["direct", "global", "direct", "entry", "direct"]);
			}

			expect(defaultStreamingProxy(mode)).toBe(remote ? "inherit-instance" : "inherit-service");
		}
	});

	test("preserves old saved routes and normalizes new inheritance references", () => {
		const config = normalizeConfig({ ...configured(), streamers: [{ id: "server", name: "Server", kind: "ydls", baseUrl: "https://server.example" }],
			providers: { youtube: { streaming: [
				{ id: "local", mode: "yt-dlp", proxy: "inherit" },
				{ id: "volna", mode: "volna", proxy: "inherit", streamerId: "volna" },
				{ id: "ydls", mode: "ydls", proxy: "inherit", streamerId: "server" },
				{ id: "direct", mode: "ydls", proxy: "direct", streamerId: "server" },
				{ id: "named", mode: "ydls", proxy: "entry", streamerId: "server" },
				{ id: "new", mode: "ydls", streamerId: "server" }
			] } }
		});

		expect(config.streamers[0]!.proxy).toBe("direct");
		expect(config.providers.youtube.streaming?.map(({ proxy }) =>
			proxy))
			.toEqual(["inherit-service", "inherit-service", "direct", "direct", "entry", "inherit-instance"]);
		expect(normalizeConfig(config)).toEqual(config);

		const yandex = normalizeConfig({ ...config, providers: { yandex: {
			streaming: [{ id: "legacy", mode: "ydls" }]
		} } });

		expect(yandex.providers.yandex.streaming?.[0]).toMatchObject({ mode: "raw-link", proxy: "direct" });
	});

	test("rejects instance inheritance for local modes and unsupported inherited SOCKS routes", () => {
		let config = configured();

		expect(() =>
			saveProvider(config, {
				id: "youtube", enabled: true, proxy: "direct", streaming: [{ mode: "yt-dlp", proxy: "inherit-instance" }]
			})).toThrow(/admin\.proxyInheritance/);
		config = upsertProxy(config, { name: "SOCKS", url: "socks5://socks.example:1080" });

		const socks = config.proxies.at(-1)!.id;

		expect(() =>
			upsertStreamer(config, { kind: "ydls", name: "Server", baseUrl: "https://server.example", proxy: socks }))
			.toThrow(/admin\.proxyTransport/);
		config = upsertStreamer(config, { kind: "ydls", name: "Server", baseUrl: "https://server.example" });
		expect(() =>
			saveProvider(config, {
				id: "youtube", enabled: true, proxy: "direct", streamingProxy: socks,
				streaming: [{ mode: "ydls", proxy: "inherit-service", streamerId: config.streamers[0]!.id }]
			})).toThrow(/admin\.proxyTransport/);
	});

	test("Yandex trust checks use the instance metadata route and the selected audio inheritance route", () => {
		let config = upsertStreamer(configured(), {
			kind: "volna", name: "Volna", baseUrl: "http://127.0.0.1:8080", trustCredentials: true
		});

		const { id } = config.streamers[0]!;

		config = saveProvider(config, {
			id: "yandex", enabled: true, proxy: "service", token: "listener-secret", metadataSource: [id],
			streaming: [{ mode: "volna", proxy: "inherit-instance", streamerId: id }]
		});
		expect(() =>
			upsertStreamer(config, { id, name: "Volna", baseUrl: "http://127.0.0.1:8080", proxy: "inherit" })).not.toThrow();
		config = upsertStreamer(config, { id, name: "Volna", baseUrl: "http://127.0.0.1:8080", proxy: "inherit" });
		expect(() =>
			saveProvider(config, { id: "yandex", enabled: true, proxy: "service", token: "listener-secret" }))
			.toThrow(/admin\.volnaTrustRequired/);
		config = upsertStreamer(config, { id, name: "Volna", baseUrl: "http://127.0.0.1:8080", proxy: "direct" });

		for (const proxy of ["inherit-service", "inherit-global"])
			expect(() =>
				saveProvider(config, {
					id: "yandex", enabled: true, proxy: "service", streamingProxy: "service",
					streaming: [{ mode: "volna", proxy, streamerId: id }]
				})).toThrow(/admin\.volnaTrustRequired/);

		expect(plansFor(config, "yandex", "")[0]?.proxy).toEqual({ kind: "direct" });
	});

	test("connection checks use actual instance routes and report both Volna routes independently", async () => {
		let targetHits = 0;

		const target = Bun.serve({ port: 0, fetch(request) {
			targetHits++;
			expect(request.headers.get("Authorization")).toBe("Bearer health-secret");
			expect(request.headers.has("X-Yandex-Music-Token")).toBe(false);

			return new Response(new URL(request.url).pathname.endsWith("/healthz") ? "ok" : "probe");
		} });

		const hits = [0, 0];
		let failStreaming = false;

		const proxies = hits.map((_, index) =>
			Bun.serve({ port: 0, async fetch(request) {
				hits[index] = hits[index]! + 1;

				if (index === 1 && failStreaming)
					return new Response("health-secret", { status: 502 });

				return fetch(request.url, { headers: request.headers, proxy: false } as RequestInit);
			} }));

		try {
			let config = defaultConfig();

			for (const [index, proxy] of proxies.entries())
				config = upsertProxy(config, { name: `Proxy ${index}`, url: `http://127.0.0.1:${proxy.port}` });

			const [metadata, streaming] = config.proxies;

			config = saveGeneral(config, { bitrate: "128k", globalProxy: metadata!.id, globalStreamingProxy: streaming!.id });
			config = upsertStreamer(config, {
				kind: "volna", name: "Volna", baseUrl: `http://127.0.0.1:${target.port}/prefix`, proxy: "inherit",
				headers: [{ name: "Authorization", value: "Bearer health-secret" }]
			});

			const server = config.streamers[0]!;
			const result = await checkStreamerConnection(config, server);

			expect(result.ok).toBe(true);
			expect(result.checks.map(({ route, proxy }) =>
				[route, proxy.kind === "proxy" ? proxy.id : "direct"]))
				.toEqual([["metadata", metadata!.id], ["streaming", streaming!.id]]);
			expect(hits).toEqual([1, 1]);
			expect(JSON.stringify(result)).not.toContain("health-secret");
			expect(JSON.stringify(result)).not.toContain("127.0.0.1");
			failStreaming = true;

			const failed = await checkStreamerConnection(config, server);

			expect(failed.ok).toBe(false);
			expect(failed.checks.map(({ ok }) =>
				ok)).toEqual([true, false]);
			expect(targetHits).toBe(3);
			expect(hits).toEqual([2, 2]);
			expect(JSON.stringify(failed)).not.toContain("health-secret");

			const fixed = await checkStreamerConnection(config, { ...server, proxy: metadata!.id });

			expect(fixed.checks).toHaveLength(1);
			expect(fixed.checks[0]?.route).toBe("both");
			expect(hits).toEqual([3, 2]);
			failStreaming = false;

			const ydls = await checkStreamerConnection(config, { ...server, kind: "ydls", proxy: "inherit" });

			expect(ydls.ok).toBe(true);
			expect(ydls.checks).toHaveLength(1);
			expect(ydls.checks[0]?.route).toBe("streaming");
			expect(hits).toEqual([3, 3]);

			const direct = await checkStreamerConnection(config, { ...server, proxy: "direct" });

			expect(direct.ok).toBe(true);
			expect(direct.checks[0]?.proxy).toEqual({ kind: "direct" });
			expect(hits).toEqual([3, 3]);
		} finally {
			target.stop(true);
			proxies.forEach((proxy) =>
				proxy.stop(true));
		}
	});
});
