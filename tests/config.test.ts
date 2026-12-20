import { describe, expect, test } from "bun:test";
import {
	applyLegacy,
	defaultConfig,
	deleteProxy,
	normalizeConfig,
	plansFor,
	publicConfig,
	requireAdmin,
	resolveArtworkProxy,
	resolveMetadataProxy,
	resolveEntryProxy,
	saveGeneral,
	saveProvider,
	upsertProxy,
	upsertStreamer,
	type StoredConfig
} from "../src/server/config/model";

const proxy = (id: string, name: string) =>
	({
		id,
		name,
		url: `http://${name}.example:8080/`,
		username: "",
		password: ""
	});

const withProxies = (): StoredConfig => {
	const config = defaultConfig();

	config.proxies = [proxy("a", "A"), proxy("b", "B")];
	config.globalProxy = "a";
	config.globalStreamingProxy = "a";

	return config;
};

const entry = (mode: "yt-dlp" | "ydls", ref: string, streamerId: string | null = null) =>
	({
		id: `${mode}-${ref}`,
		mode,
		proxy: ref,
		streamerId
	});

describe("proxy inheritance", () => {
	test("artwork defaults are independent from metadata and persist per source", () => {
		const old = structuredClone(defaultConfig()) as unknown as Record<string, unknown>;

		delete old.globalArtworkProxy;

		const providers = old.providers as Record<string, Record<string, unknown>>;

		delete providers.spotify!.artworkProxy;

		const loaded = normalizeConfig(old);

		expect(loaded.globalArtworkProxy).toBe("disabled");
		expect(loaded.providers.spotify.artworkProxy).toBe("inherit");
		expect(resolveArtworkProxy(loaded, "spotify")).toBeNull();
		expect(publicConfig(loaded).globalArtworkEffective).toEqual({ kind: "disabled" });

		const configured = saveGeneral(withProxies(), {
			bitrate: "128k", globalProxy: "a", globalArtworkProxy: "b"
		});

		const spotify = saveProvider(configured, {
			id: "spotify", enabled: true, proxy: "inherit", artworkProxy: "direct"
		});

		expect(resolveMetadataProxy(spotify, "spotify")).toMatchObject({ kind: "proxy", id: "a" });
		expect(resolveArtworkProxy(configured, "spotify")).toMatchObject({ kind: "proxy", id: "b" });
		expect(resolveArtworkProxy(spotify, "spotify")).toEqual({ kind: "direct" });
		expect(publicConfig(spotify).providers.find((provider) =>
			provider.id === "spotify")?.artworkProxy).toBe("direct");
		expect(saveProvider(spotify, { id: "spotify", enabled: true, proxy: "inherit", artworkProxy: "disabled" }).providers.spotify.artworkProxy).toBe("disabled");
	});

	test("artwork proxy references block deletion and SOCKS is rejected", () => {
		const config = withProxies();

		config.globalProxy = "direct";
		config.globalArtworkProxy = "b";
		expect(() =>
			deleteProxy(config, "b")).toThrow(/admin\.proxyInUse/);
		config.globalArtworkProxy = "disabled";
		config.providers.youtube.artworkProxy = "a";
		expect(() =>
			deleteProxy(config, "a")).toThrow(/admin\.proxyInUse/);

		const socks = upsertProxy(defaultConfig(), { name: "socks", url: "socks5://127.0.0.1:1080" });
		const { id } = socks.proxies[0]!;

		expect(() =>
			saveGeneral(socks, { bitrate: "128k", globalProxy: "direct", globalArtworkProxy: id })).toThrow(/admin\.proxyTransport/);
		expect(() =>
			saveProvider(socks, { id: "youtube", enabled: true, proxy: "direct", artworkProxy: id })).toThrow(/admin\.proxyTransport/);
	});
	test("yt-dlp cookies are write-only, retained on blank save, and removable", () => {
		const cookie = "# Netscape HTTP Cookie File\n.example.test\tTRUE\t/\tFALSE\t0\tsession\tsecret\n";
		const first = saveGeneral(defaultConfig(), { bitrate: "128k", globalProxy: "direct", ytDlpCookies: cookie });

		expect(first.ytDlpCookies).toBe(cookie);
		expect(publicConfig(first).ytDlpCookiesConfigured).toBe(true);
		expect(JSON.stringify(publicConfig(first))).not.toContain("session\\tsecret");

		const retained = saveGeneral(first, { bitrate: "128k", globalProxy: "direct", ytDlpCookies: "" });

		expect(retained.ytDlpCookies).toBe(cookie);
		expect(saveGeneral(retained, { bitrate: "128k", globalProxy: "direct", clearYtDlpCookies: true }).ytDlpCookies).toBe("");
		expect(() =>
			saveGeneral(first, { bitrate: "128k", globalProxy: "direct", ytDlpCookies: "bad" })).toThrow(/admin\.invalidYtDlpCookies/);
	});
	test("uses the global streaming proxy when the provider and yt-dlp inherit", () => {
		const config = withProxies();

		config.providers.youtube.streaming = [entry("yt-dlp", "inherit")];

		const resolved = resolveEntryProxy(config, "youtube", config.providers.youtube.streaming[0]!);

		expect(resolved.kind).toBe("proxy");

		if (resolved.kind === "proxy")
			expect(resolved.name).toBe("A");
	});

	test("provider streaming proxy overrides the global streaming proxy", () => {
		const config = withProxies();

		config.providers.youtube.streamingProxy = "b";
		config.providers.youtube.streaming = [entry("yt-dlp", "inherit")];

		const resolved = resolveEntryProxy(config, "youtube", config.providers.youtube.streaming[0]!);

		expect(resolved.kind).toBe("proxy");

		if (resolved.kind === "proxy")
			expect(resolved.name).toBe("B");
	});

	test("an entry proxy overrides the provider streaming proxy", () => {
		const config = withProxies();

		config.providers.youtube.streamingProxy = "b";
		config.providers.youtube.streaming = [entry("yt-dlp", "a")];

		const resolved = resolveEntryProxy(config, "youtube", config.providers.youtube.streaming[0]!);

		expect(resolved.kind).toBe("proxy");

		if (resolved.kind === "proxy")
			expect(resolved.id).toBe("a");
	});

	test("explicit direct overrides inheritance", () => {
		const config = withProxies();

		config.providers.youtube.streamingProxy = "b";
		config.providers.youtube.streaming = [entry("yt-dlp", "direct")];

		expect(resolveEntryProxy(config, "youtube", config.providers.youtube.streaming[0]!).kind).toBe("direct");
	});

	test("Raw link inherits dynamically and explicit choices override it", () => {
		const config = withProxies();
		const loaded = normalizeConfig(config);

		expect(loaded.providers.yandex.streaming).toBeNull();
		expect(plansFor(loaded, "yandex", "")[0]?.proxy).toMatchObject({ kind: "proxy", id: "a" });

		const saved = saveProvider(loaded, {
			id: "yandex", enabled: true, proxy: "b", streamingProxy: "b",
			streaming: [
				{ mode: "raw-link", proxy: "inherit" },
				{ mode: "raw-link", proxy: "direct" },
				{ mode: "raw-link", proxy: "a" }
			]
		});

		expect(saved.providers.yandex.streaming?.map((item) =>
			item.proxy)).toEqual(["inherit-service", "direct", "a"]);
		expect(plansFor(saved, "yandex", "").map((plan) =>
			plan.proxy.kind === "proxy" ? plan.proxy.id : "direct"))
			.toEqual(["b", "direct", "a"]);

		saved.providers.yandex.streamingProxy = "inherit";
		expect(plansFor(saved, "yandex", "")[0]?.proxy).toMatchObject({ kind: "proxy", id: "a" });
		saved.globalStreamingProxy = "direct";
		expect(plansFor(saved, "yandex", "")[0]?.proxy).toEqual({ kind: "direct" });
	});

	test("legacy YDLS inheritance remains direct and named entry proxies still override it", () => {
		const config = withProxies();

		config.providers.youtube.proxy = "b";
		config.streamers = [{ id: "s", name: "S", baseUrl: "https://ydls.example/prefix", headers: [], kind: "ydls", proxy: "direct", trustCredentials: false }];
		config.providers.youtube.streaming = [entry("ydls", "inherit", "s")];

		expect(resolveEntryProxy(config, "youtube", config.providers.youtube.streaming[0]!).kind).toBe("direct");

		config.providers.youtube.streaming = [entry("ydls", "a", "s")];

		const resolved = resolveEntryProxy(config, "youtube", config.providers.youtube.streaming[0]!);

		expect(resolved.kind).toBe("proxy");

		if (resolved.kind === "proxy")
			expect(resolved.name).toBe("A");
	});

	test("Yandex direct ignores the global proxy", () => {
		const config = withProxies();

		config.providers.yandex.proxy = "direct";

		expect(resolveMetadataProxy(config, "yandex").kind).toBe("direct");
	});

	test("an explicit list replaces the default and can contain two modes", () => {
		const config = withProxies();

		config.streamers = [{ id: "s", name: "S", baseUrl: "https://ydls.example/", headers: [], kind: "ydls", proxy: "direct", trustCredentials: false }];

		const saved = saveProvider(config, {
			id: "youtube",
			enabled: true,
			proxy: "inherit",
			streaming: [entry("yt-dlp", "a"), entry("ydls", "b", "s")]
		});

		expect(plansFor(saved, "youtube", "https://www.youtube.com/watch?v=abc")).toHaveLength(2);
		expect(publicConfig(saved).providers.find((provider) =>
			provider.id === "youtube")?.defaultStreaming).toBe(false);
	});

	test("a missing proxy is rejected", () => {
		const config = withProxies();

		expect(() =>
			saveProvider(config, { id: "youtube", enabled: true, proxy: "missing", streaming: null })
		).toThrow(/admin\.proxyMissing/);
	});

	test("a referenced proxy cannot be deleted", () => {
		const config = withProxies();

		expect(() =>
			deleteProxy(config, "a")).toThrow(/admin\.proxyInUse/);
	});
});

describe("config migration and secrets", () => {
	test("legacy settings are copied once", () => {
		const first = applyLegacy(defaultConfig(), { token: "oauth-token", bitrate: "160k" });
		const second = applyLegacy(first, { token: "other-token", bitrate: "96k" });

		expect(first.providers.yandex.token).toBe("oauth-token");
		expect(first.bitrate).toBe("160k");
		expect(first.migrated).toBe(true);
		expect(second.providers.yandex.token).toBe("oauth-token");
		expect(second.bitrate).toBe("160k");
	});

	test("an empty password keeps the saved secret and the public view hides it", () => {
		expect(() =>
			upsertProxy(defaultConfig(), {
				name: "A",
				url: "http://user:pass@proxy.example:8080"
			})
		).toThrow(/admin\.proxyCredentials/);

		const config = upsertProxy(defaultConfig(), {
			name: "A",
			url: "https://proxy.example:8080",
			username: "user",
			password: "secret"
		});

		const { id } = config.proxies[0]!;
		const kept = upsertProxy(config, { id, name: "A", url: "https://proxy.example:8080", password: "" });

		expect(kept.proxies[0]!.password).toBe("secret");

		const cleared = upsertProxy(config, {
			id,
			name: "A",
			url: "https://proxy.example:8080",
			clearPassword: true
		});

		const view = JSON.stringify(publicConfig(cleared));

		expect(cleared.proxies[0]!.password).toBe("");
		expect(view).not.toContain("\"password\"");
		expect(view).not.toContain("proxy.example");
		expect(view).not.toContain("\"username\"");
		expect(publicConfig(kept).proxies[0]!.passwordConfigured).toBe(true);
	});

	test("admin actions require the server-side permission", () => {
		expect(() =>
			requireAdmin(false)).toThrow(/admin\.forbidden/);
		expect(() =>
			requireAdmin(true)).not.toThrow();
	});

	test("a saved YDLS token becomes one header and the value stays off the client", () => {
		const loaded = normalizeConfig({
			version: 1,
			migrated: true,
			streamers: [{ id: "s", name: "S", baseUrl: "https://ydls.example/prefix", token: "abc" }]
		});

		expect(loaded.streamers[0]?.headers).toEqual([{ name: "Authorization", value: "Bearer abc" }]);
		expect(JSON.stringify(publicConfig(loaded))).not.toContain("abc");

		const saved = upsertStreamer(loaded, {
			id: "s",
			name: "S",
			baseUrl: "https://ydls.example/prefix",
			headers: [
				{ name: "Authorization" },
				{ name: "X-Gate", value: "gate-secret" }
			]
		});

		expect(saved.streamers[0]?.headers).toEqual([
			{ name: "Authorization", value: "Bearer abc" },
			{ name: "X-Gate", value: "gate-secret" }
		]);
		expect(JSON.stringify(publicConfig(saved))).not.toContain("gate-secret");
		expect(() =>
			upsertStreamer(saved, {
				id: "s",
				name: "S",
				baseUrl: "https://ydls.example/prefix",
				headers: [{ name: "Host", value: "evil.example" }]
			})
		).toThrow(/admin\.headerName/);
	});

	test("socks is stored for local yt-dlp and rejected for metadata, Raw link, and YDLS", () => {
		const stored = upsertProxy(defaultConfig(), { name: "socks", url: "socks5://127.0.0.1:1080" });
		const { id } = stored.proxies[0]!;

		expect(() =>
			saveGeneral(stored, { bitrate: "128k", globalProxy: id })).toThrow(/admin\.proxyTransport/);
		expect(() =>
			saveProvider(stored, { id: "youtube", enabled: true, proxy: id })).toThrow(/admin\.proxyTransport/);
		expect(() =>
			upsertProxy(defaultConfig(), { name: "bad", url: "ftp://127.0.0.1:21" })).toThrow(/admin\.proxyScheme/);
		expect(() =>
			upsertProxy(defaultConfig(), { name: "bad", url: "socks4://127.0.0.1:1080" })).toThrow(/admin\.proxyScheme/);
		expect(() =>
			upsertProxy(defaultConfig(), { name: "bad", url: "socks5h://127.0.0.1:1080" })).toThrow(/admin\.proxyScheme/);

		const ytdlp = saveProvider(stored, {
			id: "youtube",
			enabled: true,
			proxy: "direct",
			streaming: [{ mode: "yt-dlp", proxy: id, streamerId: null }]
		});

		const [plan] = plansFor(ytdlp, "youtube", "https://www.youtube.com/watch?v=abc");

		expect(plan?.proxy).toMatchObject({ kind: "proxy", protocol: "socks5" });
		expect(JSON.stringify(publicConfig(ytdlp))).not.toContain("socks5://user");

		const withServer = upsertStreamer(stored, { name: "Y", baseUrl: "https://ydls.example/" });
		const streamerId = withServer.streamers[0]!.id;

		expect(() =>
			saveProvider(withServer, {
				id: "youtube",
				enabled: true,
				proxy: "direct",
				streaming: [{ mode: "ydls", proxy: id, streamerId }]
			})
		).toThrow(/admin\.proxyTransport/);
		expect(() =>
			saveProvider(stored, {
				id: "yandex", enabled: true, proxy: "direct",
				streaming: [{ mode: "raw-link", proxy: id }]
			})).toThrow(/admin\.proxyTransport/);

		let http = upsertProxy(defaultConfig(), { name: "http", url: "http://127.0.0.1:8080" });
		const httpId = http.proxies[0]!.id;

		http = saveGeneral(http, { bitrate: "128k", globalProxy: httpId });

		http = upsertProxy(http, { id: httpId, name: "http", url: "socks5://127.0.0.1:1080" });
		expect(() =>
			saveGeneral(http, { bitrate: "128k", globalProxy: httpId })
		).toThrow(/admin\.proxyTransport/);
		expect(() =>
			resolveMetadataProxy(http, "youtube")).toThrow(/admin\.proxyTransport/);
		expect(resolveEntryProxy(ytdlp, "youtube", { id: "e", mode: "ydls", proxy: "direct", streamerId: null }).kind).toBe(
			"direct"
		);
	});
});
