import { describe, expect, spyOn, test } from "bun:test";
import { gzipSync, gunzipSync } from "node:zlib";
import { createBackups } from "../src/server/admin/backups";
import { exportSettings, prepareSettingsImport, readSettingsBackup, MAX_BACKUP_BYTES } from "../src/server/config/backup";
import { defaultConfig, saveProvider, type StoredConfig } from "../src/server/config/model";
import { getConfig, replaceConfig, updateConfig } from "../src/server/config/runtime";

const password = "a portable backup password";

const configured = (): StoredConfig => {
	const config = defaultConfig();

	config.migrated = true;
	config.bitrate = "96k";
	config.searchResultLimit = 7;
	config.providers.yandex.token = "private-yandex-token";
	config.providers.spotify.clientId = "spotify-client";
	config.providers.spotify.clientSecret = "private-spotify-secret";
	config.providers.spotify.refreshToken = "private-refresh-token";
	config.ytDlpCookies = "# Netscape HTTP Cookie File\n.example.test\tTRUE\t/\tTRUE\t0\tsession\tprivate-cookie\n";
	config.proxies = [{ id: "proxy", name: "Proxy", url: "http://proxy.example:8080/", username: "private-proxy-user", password: "private-proxy-password" }];
	config.globalProxy = "proxy";
	config.streamers = [{ id: "volna", name: "Volna", baseUrl: "https://volna.example/", headers: [{ name: "Authorization", value: "private-header-value" }], kind: "volna", proxy: "inherit", trustCredentials: true }];
	config.globalMetadataSource = ["volna"];
	config.providers.youtube.streaming = [{ id: "route", mode: "volna", streamerId: "volna", proxy: "inherit-instance" }];
	config.usque.username = "private-usque-user";
	config.usque.registrationProxy = "proxy";
	config.usque.password = "private-usque-password";
	config.usque.proxyType = "socks5";
	config.usque.mode = "l4";
	config.usque.transport = "h3";
	config.usque.listenPort = 1081;
	config.usque.enabled = true;

	return config;
};

const editArchive = (data: string, change: (value: Record<string, unknown>) => void): string => {
	const value = JSON.parse(gunzipSync(Buffer.from(data, "base64")).toString());

	change(value);

	return gzipSync(JSON.stringify(value)).toString("base64");
};

describe("settings backup files", () => {
	test("imports duplicate streaming row IDs from older clients without losing routes", async () => {
		const config = configured();

		config.providers.youtube.streaming = [
			{ id: "new-2", mode: "yt-dlp", proxy: "direct", streamerId: null },
			{ id: "new-3", mode: "volna", proxy: "inherit-instance", streamerId: "volna" },
			{ id: "new-2", mode: "yt-dlp", proxy: "inherit-service", streamerId: null }
		];

		for (const includeSecrets of [false, true]) {
			const exported = await exportSettings(config, includeSecrets, password);
			const backup = await readSettingsBackup(exported.data, password);
			const restored = prepareSettingsImport(backup, defaultConfig());
			const entries = restored.providers.youtube.streaming!;

			expect(entries).toHaveLength(3);
			expect(new Set(entries.map((entry) =>
				entry.id)).size).toBe(3);
			expect(entries.slice(0, 2)).toEqual(config.providers.youtube.streaming.slice(0, 2));
			expect(entries.map(({ mode, proxy, streamerId }) =>
				({ mode, proxy, streamerId }))).toEqual(config.providers.youtube.streaming.map(({ mode, proxy, streamerId }) =>
				({ mode, proxy, streamerId })));
			expect(restored.providers.yandex.token).toBe(includeSecrets ? config.providers.yandex.token : "");
		}
	});

	test("saving streaming entries repairs duplicate IDs and keeps existing IDs stable", () => {
		const config = configured();

		const streaming = [
			{ id: "new-1", mode: "yt-dlp" as const, proxy: "direct", streamerId: null },
			{ id: "new-1", mode: "yt-dlp" as const, proxy: "inherit-service", streamerId: null }
		];

		const input = { id: "youtube" as const, enabled: true, proxy: "inherit", streaming };
		const saved = saveProvider(config, input);
		const entries = saved.providers.youtube.streaming!;

		expect(entries[0]).toEqual(streaming[0]);
		expect(entries[1]!.id).not.toBe(entries[0]!.id);
		expect(entries[1]).toMatchObject({ mode: "yt-dlp", proxy: "inherit-service", streamerId: null });
		expect(saveProvider(saved, { ...input, streaming: entries }).providers.youtube.streaming).toEqual(entries);
		expect(config.providers.youtube.streaming).toHaveLength(1);
	});

	test("plain gzip export excludes every secret category and preserves routing and Usque options", async () => {
		const config = configured();
		const exported = await exportSettings(config, false);
		const json = gunzipSync(Buffer.from(exported.data, "base64")).toString();
		const backup = await readSettingsBackup(exported.data);

		expect(exported.filename).toEndWith(".json.gz");
		expect(json).not.toContain("private-");
		expect(backup.config.globalMetadataSource).toEqual(["volna"]);
		expect(backup.config.providers.youtube.streaming).toEqual(config.providers.youtube.streaming);
		expect(backup.config.usque).toMatchObject({ proxyType: "socks5", mode: "l4", transport: "h3", listenPort: 1081, username: "", password: "" });
		expect(backup.config.usque.registrationProxy).toBe("proxy");
		expect(config.providers.yandex.token).toBe("private-yandex-token");
	});

	test("secret backups require a password and round-trip all secrets independently of the server", async () => {
		await expect(exportSettings(configured(), true)).rejects.toThrow(/backup.passwordRequired/);

		const config = configured();
		const exported = await exportSettings(config, true, password);
		const otherExport = await exportSettings(config, true, password);

		expect(exported.filename).toEndWith(".json.gz.enc");
		expect(exported.data).not.toBe(otherExport.data);
		expect((await readSettingsBackup(exported.data, password)).config).toEqual(config);
		await expect(readSettingsBackup(exported.data, "wrong password")).rejects.toThrow(/backup.decryptFailed/);
		await expect(readSettingsBackup(exported.data)).rejects.toThrow(/backup.passwordRequired/);

		const damaged = Buffer.from(exported.data, "base64");

		damaged[damaged.length - 1]! ^= 1;
		await expect(readSettingsBackup(damaged.toString("base64"), password)).rejects.toThrow(/backup.decryptFailed/);
	});

	test("plain backups preserve only matching destination credentials and never copy them to changed endpoints", async () => {
		const source = configured();
		const backup = await readSettingsBackup((await exportSettings(source, false)).data);
		const current = configured();

		current.providers.yandex.token = "destination-token";
		current.proxies[0]!.password = "destination-password";

		const restored = prepareSettingsImport(backup, current);

		expect(restored.providers.yandex.token).toBe("destination-token");
		expect(restored.proxies[0]!.password).toBe("destination-password");
		expect(restored.streamers[0]!.headers).toEqual(current.streamers[0]!.headers);
		expect(restored.usque.enabled).toBe(false);
		expect(restored.usque.password).toBe(current.usque.password);

		current.proxies[0]!.url = "http://another.example/";
		current.streamers[0]!.baseUrl = "https://another.example/";
		current.providers.spotify.clientId = "another-client";

		const different = prepareSettingsImport(backup, current);

		expect(different.proxies[0]!.password).toBe("");
		expect(different.streamers[0]!.headers).toEqual([]);
		expect(different.providers.spotify.clientSecret).toBe("");
	});

	test("URL query credentials are encrypted or omitted along with other secrets", async () => {
		const config = configured();

		config.streamers.push({ id: "ydls", name: "YDLS", baseUrl: "https://ydls.example/stream?key=private-url-key#private-fragment", headers: [], kind: "ydls", proxy: "direct", trustCredentials: false });

		const exported = await exportSettings(config, false);

		expect(gunzipSync(Buffer.from(exported.data, "base64")).toString()).not.toContain("private-");
		expect(prepareSettingsImport(await readSettingsBackup(exported.data), config).streamers[1]!.baseUrl).toBe(config.streamers[1]!.baseUrl);
	});

	test("rejects malformed configuration, unsupported versions, unknown fields and unresolved references", async () => {
		const exported = await exportSettings(defaultConfig(), false);

		const changes: ((value: Record<string, unknown>) => void)[] = [
			(value) => {
				value.version = 2;
			},
			(value) => {
				(value.config as StoredConfig).version = 2 as 1;
			},
			(value) => {
				(value.config as StoredConfig).globalProxy = "missing-proxy";
			},
			(value) => {
				(value.config as StoredConfig).bitrate = "invalid";
			},
			(value) => {
				(value.config as StoredConfig).searchResultLimit = -1;
			},
			(value) => {
				(value.config as StoredConfig).providers.yandex.token = "unencrypted-secret";
			},
			(value) => {
				(value.config as Record<string, unknown>).futureField = true;
			},
			(value) => {
				(value.config as StoredConfig).providers.youtube.streaming = [{ id: "bad", mode: "raw-link" as "yt-dlp", proxy: "direct", streamerId: null }];
			}
		];

		for (const change of changes)
			await expect(readSettingsBackup(editArchive(exported.data, change))).rejects.toThrow();

		await expect(readSettingsBackup("not a file")).rejects.toThrow(/backup.invalid/);
		await expect(readSettingsBackup(Buffer.alloc(MAX_BACKUP_BYTES + 1).toString("base64"))).rejects.toThrow(/backup.tooLarge/);
		await expect(readSettingsBackup(gzipSync(Buffer.alloc(2 * 1024 * 1024, 65)).toString("base64"))).rejects.toThrow(/backup.invalid/);
	});

	test("legacy trustYandex backups with mixed Spotify Volna and YDLS routes still import", async () => {
		const config = configured();

		config.streamers.push({
			id: "ydls", name: "YDLS", baseUrl: "https://ydls.example/", headers: [], kind: "ydls", proxy: "direct", trustCredentials: false
		});
		config.providers.spotify.streaming = [
			{ id: "spotify-volna", mode: "volna", proxy: "inherit-instance", streamerId: "volna" },
			{ id: "spotify-ydls", mode: "ydls", proxy: "inherit-instance", streamerId: "ydls" }
		];
		config.providers.yandex.streaming = [
			{ id: "yandex-volna", mode: "volna", proxy: "inherit-instance", streamerId: "volna" },
			{ id: "yandex-raw", mode: "raw-link", proxy: "inherit-service", streamerId: null }
		];

		const exported = await exportSettings(config, false);

		const legacy = editArchive(exported.data, (value) => {
			for (const streamer of (value.config as { streamers: Array<Record<string, unknown>> }).streamers) {
				streamer.trustYandex = streamer.trustCredentials === true;
				delete streamer.trustCredentials;
			}
		});

		const imported = await readSettingsBackup(legacy);

		expect(imported.config.streamers.find((streamer) =>
			streamer.id === "volna")?.trustCredentials).toBe(true);
		expect(imported.config.providers.spotify.streaming?.map((entry) =>
			entry.mode)).toEqual(["volna", "ydls"]);
		expect(() =>
			saveProvider(imported.config, { id: "youtube", enabled: true, proxy: "inherit" })).not.toThrow();
	});

	test("legacy trustYandex backups import as trustCredentials", async () => {
		const exported = await exportSettings(configured(), false);

		const legacy = editArchive(exported.data, (value) => {
			const streamer = ((value.config as { streamers: Array<Record<string, unknown>> }).streamers[0])!;

			expect(streamer.trustCredentials).toBe(true);
			streamer.trustYandex = true;
			delete streamer.trustCredentials;
		});

		const imported = await readSettingsBackup(legacy);

		expect(imported.config.streamers[0]?.trustCredentials).toBe(true);
		expect(imported.config.streamers[0]).not.toHaveProperty("trustYandex");

		const revoked = editArchive(exported.data, (value) => {
			const streamer = (value.config as StoredConfig).streamers[0] as StoredConfig["streamers"][number] & {
				trustYandex?: boolean;
			};

			streamer.trustYandex = true;
			streamer.trustCredentials = false;
		});

		expect((await readSettingsBackup(revoked)).config.streamers[0]?.trustCredentials).toBe(false);
	});

	test("missing known fields receive defaults and duplicate IDs and invalid headers are rejected", async () => {
		const exported = await exportSettings(defaultConfig(), false);

		const minimal = editArchive(exported.data, (value) => {
			value.config = { version: 1, bitrate: "64k" };
		});

		expect((await readSettingsBackup(minimal)).config).toMatchObject({
			bitrate: "64k",
			searchResultLimit: 20,
			providers: { spotify: { localVolnaMatch: false } }
		});

		const malformed = [
			{ ...configured(), proxies: [configured().proxies[0], configured().proxies[0]] },
			{ ...configured(), streamers: [{ ...configured().streamers[0], headers: [{ name: "Host", value: "bad" }] }] },
			{ ...configured(), proxies: [{ ...configured().proxies[0], url: "socks4://proxy.example/" }] }
		];

		for (const config of malformed) {
			const file = editArchive(exported.data, (value) => {
				value.config = config;
			});

			await expect(readSettingsBackup(file)).rejects.toThrow();
		}
	});
});

describe("owner-only backup operations", () => {
	test("logs import failure stages and invalid field paths without exposing backup contents", async () => {
		const logs: string[] = [];

		const backups = createBackups({
			isOwner: async () =>
				true,
			getConfig: configured,
			update: async (mutate) =>
				mutate(configured()),
			logger: { error: (...args: unknown[]) =>
				logs.push(args.join(" ")) }
		});

		const file = await exportSettings(defaultConfig(), false);

		const invalid = editArchive(file.data, (value) => {
			(value.config as StoredConfig).providers.youtube.token = { secret: "private-content" } as unknown as string;
		});

		await expect(backups.preview(7, invalid, password)).rejects.toThrow(/backup.invalid/);
		expect(logs.at(-1)).toContain("reading backup file");
		expect(logs.at(-1)).toContain("config.providers.youtube.token");
		expect(logs.at(-1)).not.toContain("private-content");
		expect(logs.at(-1)).not.toContain(password);

		await expect(backups.preview(7, Buffer.from("bad gzip").toString("base64"))).rejects.toThrow(/backup.invalid/);
		expect(logs.at(-1)).toContain("Decompression:");

		await expect(backups.preview(7, gzipSync("{\"password\":\"private-json-password\"").toString("base64"))).rejects.toThrow(/backup.invalid/);
		expect(logs.at(-1)).toContain("JSON parsing:");
		expect(logs.at(-1)).not.toContain("private-json-password");

		const encrypted = await exportSettings(configured(), true, password);

		await expect(backups.preview(7, encrypted.data, "wrong password")).rejects.toThrow(/backup.decryptFailed/);
		expect(logs.at(-1)).toContain("Decryption: AES-GCM authentication failed");
		expect(logs.at(-1)).not.toContain("wrong password");
	});

	test("logs storage errors with their cause and code while redacting imported secrets", async () => {
		const logs: string[] = [];

		const backups = createBackups({
			isOwner: async () =>
				true,
			getConfig: configured,
			update: async () => {
				throw Object.assign(new Error("Persistence failed: private-header-value", { cause: new Error("Database is readonly") }), { code: "SQLITE_READONLY" });
			},
			logger: { error: (...args: unknown[]) =>
				logs.push(args.join(" ")) }
		});

		const file = await exportSettings(configured(), true, password);
		const preview = await backups.preview(7, file.data, password);

		await expect(backups.apply(7, preview.id)).rejects.toThrow("Persistence failed");
		expect(logs.at(-1)).toContain("persisting configuration");
		expect(logs.at(-1)).toContain("SQLITE_READONLY");
		expect(logs.at(-1)).toContain("Database is readonly");
		expect(logs.at(-1)).not.toContain("private-header-value");
	});

	const setup = () => {
		let current = configured();
		let owner = 7;
		let failPersistence = false;

		const backups = createBackups({
			isOwner: async (id) =>
				id === owner,
			getConfig: () =>
				current,
			update: async (mutate) => {
				const next = mutate(current);

				if (failPersistence)
					throw new Error("Storage unavailable");

				current = next;

				return next;
			}
		});

		return { backups, current: () =>
			current, change: () => {
			current.bitrate = "64k";
		}, revoke: () => {
			owner = 8;
		}, fail: () => {
			failPersistence = true;
		} };
	};

	test("checks owner authorization on export, preview and apply, including role changes", async () => {
		const state = setup();
		const file = await state.backups.export(7, false);

		await expect(state.backups.export(8, true, password)).rejects.toThrow(/backup.ownerOnly/);
		await expect(state.backups.preview(8, file.data)).rejects.toThrow(/backup.ownerOnly/);

		const preview = await state.backups.preview(7, file.data);

		state.revoke();
		await expect(state.backups.apply(7, preview.id)).rejects.toThrow(/backup.ownerOnly/);
		await expect(state.backups.apply(8, preview.id)).rejects.toThrow(/backup.expired/);
	});

	test("preview does not mutate settings or expose secrets, and applying it replaces settings once", async () => {
		const state = setup();
		const original = structuredClone(state.current());
		const imported = configured();

		imported.bitrate = "48k";

		const file = await exportSettings(imported, true, password);
		const preview = await state.backups.preview(7, file.data, password);

		expect(state.current()).toEqual(original);
		expect(JSON.stringify(preview)).not.toContain("private-");

		const response = await state.backups.apply(7, preview.id);

		expect(state.current().bitrate).toBe("48k");
		expect(state.current().usque.enabled).toBe(false);
		expect(JSON.stringify(response)).not.toContain("private-");
		await expect(state.backups.apply(7, preview.id)).rejects.toThrow(/backup.expired/);
	});

	test("rejects stale previews and leaves settings unchanged on invalid input or persistence failure", async () => {
		const state = setup();
		const file = await state.backups.export(7, false);
		const preview = await state.backups.preview(7, file.data);

		state.change();
		await expect(state.backups.apply(7, preview.id)).rejects.toThrow(/backup.changed/);
		expect(state.current().bitrate).toBe("64k");

		const nextPreview = await state.backups.preview(7, file.data);
		const previous = structuredClone(state.current());

		state.fail();
		await expect(state.backups.apply(7, nextPreview.id)).rejects.toThrow("Storage unavailable");
		await expect(state.backups.preview(7, "invalid")).rejects.toThrow();
		expect(state.current()).toEqual(previous);
	});

	test("expires previews after five minutes", async () => {
		const state = setup();
		const file = await state.backups.export(7, false);
		const preview = await state.backups.preview(7, file.data);
		const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60_000);

		try {
			await expect(state.backups.apply(7, preview.id)).rejects.toThrow(/backup.expired/);
		} finally {
			clock.mockRestore();
		}
	});

	test("only one concurrent apply can consume a preview", async () => {
		const state = setup();
		const file = await state.backups.export(7, false);
		const preview = await state.backups.preview(7, file.data);
		const results = await Promise.allSettled([state.backups.apply(7, preview.id), state.backups.apply(7, preview.id)]);

		expect(results.filter((result) =>
			result.status === "fulfilled")).toHaveLength(1);
	});

	test("runtime persistence failure leaves the live configuration untouched", async () => {
		const original = getConfig();

		replaceConfig(configured());

		try {
			await expect(updateConfig((current) =>
				({ ...current, bitrate: "32k" }), async () => {
				throw new Error("Persistence failed");
			})).rejects.toThrow();
			expect(getConfig().bitrate).toBe("96k");
		} finally {
			replaceConfig(original);
		}
	});
});
