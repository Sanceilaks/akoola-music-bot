import { describe, expect, test } from "bun:test";
import { metadataSourceValues, selectMetadataSource } from "../src/metadata";
import {
	defaultConfig, deleteStreamer, normalizeConfig, publicConfig, resolveMetadataStreamerIds,
	saveGeneral, saveProvider, upsertStreamer
} from "../src/server/config/model";

describe("metadata source selection", () => {
	test("Provider Default and Volna servers replace each other when selected", () => {
		expect(selectMetadataSource(["a", "b"], ["a", "b", "provider"])).toBe("provider");
		expect(selectMetadataSource("provider", ["provider", "a"])).toEqual(["a"]);
		expect(selectMetadataSource(["a"], ["a", "b"])).toEqual(["a", "b"]);
		expect(selectMetadataSource(["a", "b"], ["b"])).toEqual(["b"]);
		expect(selectMetadataSource(["a"], [])).toBe("provider");
		expect(selectMetadataSource("provider", [])).toBe("provider");
	});

	test("Inherit excludes every explicit choice and resolves to a checked control", () => {
		expect(selectMetadataSource(["a", "b"], ["a", "b", "inherit"])).toBe("inherit");
		expect(selectMetadataSource("inherit", ["inherit", "a"])).toEqual(["a"]);
		expect(selectMetadataSource("inherit", ["inherit", "provider"])).toBe("provider");
		expect(selectMetadataSource("provider", ["provider", "inherit"])).toBe("inherit");
		expect(selectMetadataSource("inherit", [])).toBe("inherit");
		expect(metadataSourceValues("inherit")).toEqual(["inherit"]);
		expect(metadataSourceValues("provider")).toEqual(["provider"]);
		expect(metadataSourceValues(["a", "b"])).toEqual(["a", "b"]);
	});

	test("preserves legacy explicit server, provider default, and inherited settings", () => {
		const config = normalizeConfig({
			version: 1,
			globalMetadataStreamerId: "global",
			providers: {
				youtube: { metadataStreamerId: "explicit" },
				soundcloud: { metadataStreamerId: null },
				spotify: { metadataStreamerId: "inherit" }
			}
		});

		expect(config.globalMetadataSource).toEqual(["global"]);
		expect(config.providers.youtube.metadataSource).toEqual(["explicit"]);
		expect(config.providers.soundcloud.metadataSource).toBe("provider");
		expect(config.providers.spotify.metadataSource).toBe("inherit");
		expect(resolveMetadataStreamerIds(config, "yandex")).toEqual(["global"]);
		expect(normalizeConfig(config)).toEqual(config);
		expect(config).not.toHaveProperty("globalMetadataStreamerId");
		expect(config.providers.youtube).not.toHaveProperty("metadataStreamerId");
		expect(normalizeConfig({ version: 1, globalMetadataStreamerId: null }).globalMetadataSource).toBe("provider");
	});

	test("saves and inherits every selected server dynamically and protects all references", () => {
		let config = upsertStreamer(defaultConfig(), { kind: "volna", name: "One", baseUrl: "https://one.example" });

		config = upsertStreamer(config, { kind: "volna", name: "Two", baseUrl: "https://two.example" });

		const [one, two] = config.streamers;
		const ids = [one!.id, two!.id];

		config = saveGeneral(config, { bitrate: "128k", globalProxy: "direct", globalMetadataSource: [...ids, one!.id] });
		expect(normalizeConfig(config).globalMetadataSource).toEqual(ids);
		expect(resolveMetadataStreamerIds(config, "youtube")).toEqual(ids);
		expect(publicConfig(config).globalMetadataSource).toEqual(ids);

		for (const id of ids)
			expect(() =>
				deleteStreamer(config, id)).toThrow(/admin\.streamerInUse/);

		config = saveProvider(config, { id: "youtube", enabled: true, proxy: "inherit", metadataSource: ids });
		config = saveProvider(config, { id: "soundcloud", enabled: true, proxy: "inherit", metadataSource: "provider" });
		config = saveGeneral(config, { bitrate: "128k", globalProxy: "direct", globalMetadataSource: "provider" });
		expect(resolveMetadataStreamerIds(config, "youtube")).toEqual(ids);
		expect(resolveMetadataStreamerIds(config, "spotify")).toEqual([]);
		expect(resolveMetadataStreamerIds(config, "soundcloud")).toEqual([]);

		for (const id of ids)
			expect(() =>
				deleteStreamer(config, id)).toThrow(/admin\.streamerInUse/);

		config = saveProvider(config, { id: "youtube", enabled: true, proxy: "inherit", metadataSource: "inherit" });
		config = saveGeneral(config, { bitrate: "128k", globalProxy: "direct", globalMetadataSource: [two!.id] });
		expect(resolveMetadataStreamerIds(config, "youtube")).toEqual([two!.id]);
		expect(() =>
			saveProvider(config, { id: "youtube", enabled: true, proxy: "inherit", metadataSource: [two!.id, "missing"] }))
			.toThrow(/admin\.streamerMissing/);
	});

	test("requires Yandex credential permission on every inherited server that can receive the token", () => {
		let config = upsertStreamer(defaultConfig(), { kind: "volna", name: "Trusted", baseUrl: "https://trusted.example", trustCredentials: true });

		config = upsertStreamer(config, { kind: "volna", name: "Untrusted", baseUrl: "https://untrusted.example" });
		config = saveProvider(config, { id: "yandex", enabled: true, proxy: "inherit", token: "listener-secret" });

		const ids = config.streamers.map(({ id }) =>
			id);

		expect(() =>
			saveGeneral(config, { bitrate: "128k", globalProxy: "direct", globalMetadataSource: ids })).not.toThrow();
		config = saveGeneral(config, { bitrate: "128k", globalProxy: "direct", globalMetadataSource: ids });
		expect(() =>
			saveProvider(config, { id: "yandex", enabled: true, proxy: "inherit" }))
			.toThrow(/admin\.volnaTrustRequired/);
		expect(() =>
			saveProvider(config, { id: "youtube", enabled: true, proxy: "inherit" })).not.toThrow();
		config = saveProvider(config, { id: "yandex", enabled: true, proxy: "inherit", metadataSource: "provider" });
		expect(() =>
			saveGeneral(config, { bitrate: "128k", globalProxy: "direct", globalMetadataSource: ids })).not.toThrow();
	});

	test("requires Spotify credential permission on every inherited server that can receive the token", () => {
		let config = upsertStreamer(defaultConfig(), { kind: "volna", name: "Trusted", baseUrl: "https://trusted.example", trustCredentials: true });

		config = upsertStreamer(config, { kind: "volna", name: "Untrusted", baseUrl: "https://untrusted.example" });
		config = saveProvider(config, {
			id: "spotify", enabled: true, proxy: "inherit", clientId: "spotify-client", clientSecret: "spotify-secret"
		});

		const ids = config.streamers.map(({ id }) =>
			id);

		expect(() =>
			saveGeneral(config, { bitrate: "128k", globalProxy: "direct", globalMetadataSource: ids })).not.toThrow();
		config = saveGeneral(config, { bitrate: "128k", globalProxy: "direct", globalMetadataSource: ids });
		expect(() =>
			saveProvider(config, { id: "spotify", enabled: true, proxy: "inherit" }))
			.toThrow(/admin\.volnaTrustRequired/);
		expect(() =>
			saveProvider(config, { id: "youtube", enabled: true, proxy: "inherit" })).not.toThrow();
		config = saveProvider(config, { id: "spotify", enabled: true, proxy: "inherit", metadataSource: "provider" });
		expect(() =>
			saveGeneral(config, { bitrate: "128k", globalProxy: "direct", globalMetadataSource: ids })).not.toThrow();
		expect(() =>
			saveProvider(config, { id: "spotify", enabled: true, proxy: "inherit", metadataSource: ids }))
			.toThrow(/admin\.volnaTrustRequired/);
	});
});
