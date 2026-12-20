import { describe, expect, test } from "bun:test";
import {
	defaultConfig, deleteProxy, normalizeConfig, plansFor, publicConfig, resolveMetadataProxy,
	saveGeneral, saveProvider, upsertProxy, upsertStreamer
} from "../src/server/config/model";
import type { MusicProviderId, StreamMode } from "../src/streaming";

const configured = () => {
	const config = defaultConfig();

	config.proxies = ["metadata", "global", "source", "entry"].map((id) =>
		({
			id, name: id, url: `http://${id}.example:8080`, username: "", password: ""
		}));

	return upsertStreamer(config, { name: "Volna", kind: "volna", baseUrl: "https://volna.example" });
};

describe("independent streaming proxies", () => {
	test("new settings default to direct and inherit without copying metadata proxies or changing saved entries", () => {
		const config = configured();

		const loaded = normalizeConfig({ ...config, globalProxy: "metadata", providers: {
			...config.providers,
			youtube: { ...config.providers.youtube, proxy: "metadata", streaming: [
				{ id: "local", mode: "yt-dlp", proxy: "inherit", streamerId: null },
				{ id: "named", mode: "yt-dlp", proxy: "entry", streamerId: null }
			] }
		} });

		expect(loaded.globalStreamingProxy).toBe("direct");
		expect(loaded.providers.youtube.streamingProxy).toBe("inherit");
		expect(plansFor(loaded, "youtube", "").map(({ proxy }) =>
			proxy.kind === "proxy" ? proxy.id : "direct"))
			.toEqual(["direct", "entry"]);
		expect(resolveMetadataProxy(loaded, "youtube")).toMatchObject({ kind: "proxy", id: "metadata" });
		expect(loaded.providers.youtube.streaming?.map(({ proxy }) =>
			proxy)).toEqual(["inherit-service", "entry"]);
	});

	test("yt-dlp, Raw link, and Volna inherit the streaming chain with direct and named overrides", () => {
		for (const [provider, mode] of [["youtube", "yt-dlp"], ["soundcloud", "raw-link"], ["youtube", "volna"]] as [MusicProviderId, StreamMode][]) {
			let config = configured();

			config = saveGeneral(config, { bitrate: "128k", globalProxy: "metadata", globalStreamingProxy: "global" });

			const streamerId = mode === "volna" ? config.streamers[0]!.id : null;

			config = saveProvider(config, {
				id: provider, enabled: true, proxy: "inherit", streamingProxy: "inherit",
				streaming: [{ mode, proxy: "inherit", streamerId }]
			});

			const route = () =>
				plansFor(normalizeConfig(config), provider, "")[0]!.proxy;

			expect(route()).toMatchObject({ kind: "proxy", id: "global" });
			config = saveProvider(config, { id: provider, enabled: true, proxy: "metadata", streamingProxy: "source" });
			expect(route()).toMatchObject({ kind: "proxy", id: "source" });
			expect(publicConfig(config).providers.find(({ id }) =>
				id === provider)?.streamingEffective)
				.toEqual({ kind: "proxy", id: "source", name: "source" });
			config = saveProvider(config, { id: provider, enabled: true, proxy: "metadata", streamingProxy: "direct" });
			expect(route()).toEqual({ kind: "direct" });
			config = saveProvider(config, {
				id: provider, enabled: true, proxy: "metadata", streamingProxy: "source",
				streaming: [{ mode, proxy: "direct", streamerId }, { mode, proxy: "entry", streamerId }]
			});
			expect(plansFor(config, provider, "").map(({ proxy }) =>
				proxy.kind === "proxy" ? proxy.id : "direct"))
				.toEqual(["direct", "entry"]);
			config = saveProvider(config, {
				id: provider, enabled: true, proxy: "metadata", streamingProxy: "inherit",
				streaming: [{ mode, proxy: "inherit", streamerId }]
			});
			config = saveGeneral(config, { bitrate: "128k", globalProxy: "metadata", globalStreamingProxy: "direct" });
			expect(route()).toEqual({ kind: "direct" });
		}
	});

	test("remote entries preserve explicit Direct and normalize legacy inheritance choices", () => {
		let config = upsertStreamer(configured(), { name: "YDLS", kind: "ydls", baseUrl: "https://ydls.example" });
		const [volna, ydls] = config.streamers;

		config = saveGeneral(config, { bitrate: "128k", globalProxy: "metadata", globalStreamingProxy: "global" });
		config = saveProvider(config, {
			id: "youtube", enabled: true, proxy: "metadata", streamingProxy: "source",
			streaming: [
				{ mode: "volna", proxy: "direct", streamerId: volna!.id },
				{ mode: "ydls", proxy: "inherit", streamerId: ydls!.id }
			]
		});
		expect(plansFor(config, "youtube", "").map(({ proxy }) =>
			proxy.kind)).toEqual(["direct", "direct"]);

		const legacy = normalizeConfig({ ...config, providers: { ...config.providers, youtube: {
			...config.providers.youtube, streaming: [{ id: "volna", mode: "volna", streamerId: volna!.id }]
		} } });

		expect(legacy.providers.youtube.streaming?.[0]?.proxy).toBe("inherit-instance");
		config = saveProvider(config, {
			id: "youtube", enabled: true, proxy: "metadata", streamingProxy: "source",
			streaming: [{ mode: "volna", proxy: "inherit", streamerId: volna!.id }]
		});
		expect(normalizeConfig(config).providers.youtube.streaming?.[0]?.proxy).toBe("inherit-service");
		expect(plansFor(config, "youtube", "")[0]?.proxy).toMatchObject({ kind: "proxy", id: "source" });
	});

	test("validates inherited protocols and keeps referenced streaming proxies protected", () => {
		let config = configured();

		config = saveGeneral(config, { bitrate: "128k", globalProxy: "direct", globalStreamingProxy: "global" });
		expect(publicConfig(config).globalStreamingEffective).toEqual({ kind: "proxy", id: "global", name: "global" });
		expect(() =>
			deleteProxy(config, "global")).toThrow(/admin\.proxyInUse/);
		config = saveProvider(config, { id: "youtube", enabled: true, proxy: "direct", streamingProxy: "source" });
		expect(() =>
			deleteProxy(config, "source")).toThrow(/admin\.proxyInUse/);
		expect(() =>
			saveGeneral(config, { bitrate: "128k", globalProxy: "direct", globalStreamingProxy: "missing" }))
			.toThrow(/admin\.proxyMissing/);
		expect(() =>
			saveProvider(config, { id: "youtube", enabled: true, proxy: "direct", streamingProxy: "missing" }))
			.toThrow(/admin\.proxyMissing/);
		config = upsertProxy(config, { name: "SOCKS", url: "socks5://socks.example:1080" });

		const socks = config.proxies.at(-1)!.id;

		config = saveGeneral(config, { bitrate: "128k", globalProxy: "direct", globalStreamingProxy: socks });
		expect(config.globalStreamingProxy).toBe(socks);
		expect(() =>
			saveProvider(config, { id: "soundcloud", enabled: true, proxy: "direct" }))
			.toThrow(/admin\.proxyTransport/);
		config = saveProvider(config, { id: "youtube", enabled: true, proxy: "direct", streamingProxy: socks });
		expect(plansFor(config, "youtube", "")[0]?.proxy).toMatchObject({ kind: "proxy", protocol: "socks5" });
		expect(() =>
			saveProvider(config, { id: "soundcloud", enabled: true, proxy: "direct", streamingProxy: socks }))
			.toThrow(/admin\.proxyTransport/);
		expect(() =>
			saveProvider(config, {
				id: "youtube", enabled: true, proxy: "direct", streamingProxy: socks,
				streaming: [{ mode: "volna", proxy: "inherit", streamerId: config.streamers[0]!.id }]
			})).toThrow(/admin\.proxyTransport/);
	});
});
