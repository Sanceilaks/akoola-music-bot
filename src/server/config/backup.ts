import { createCipheriv, createDecipheriv, randomBytes, scrypt } from "node:crypto";
import { promisify } from "node:util";
import { gzip, gunzip } from "node:zlib";
import manifest from "../../../manifest.json";
import { MAX_BACKUP_BYTES } from "../../backup";
import { userError, userKey } from "../../i18n/text";
import { diagnosticDetail } from "../net/error-detail";
import { assertProxyRefs, normalizeConfig, saveGeneral, saveUsque, uniqueStreamingIds, upsertProxy, upsertStreamer, type StoredConfig } from "./model";

const MAX_JSON_BYTES = 1024 * 1024;
const MAX_CONFIG_BYTES = 64 * 1024;
const MAGIC = Buffer.from("AKOOLABK\x01");
const compress = promisify(gzip);
const decompress = promisify(gunzip);

type SettingsBackup = {
	format: "akoola-settings";
	version: 1;
	createdAt: string;
	pluginVersion: string;
	includesSecrets: boolean;
	config: StoredConfig;
};

const backupError = (key: string, reason: string): Error => {
	const error = userError(key);

	Object.defineProperty(error, "cause", { value: new Error(reason) });

	return error;
};

const invalid = (reason: string): never => {
	throw backupError("backup.invalid", reason);
};

const validateAt = (path: string, validate: () => unknown): void => {
	try {
		validate();
	} catch (error) {
		throw backupError(userKey(error) ?? "backup.invalid", `${path}: ${diagnosticDetail(error)}`);
	}
};

const record = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

// Older backups stored Volna forwarding permission as trustYandex.
const migrateLegacyBackupConfig = (value: Record<string, unknown>): Record<string, unknown> => {
	if (!Array.isArray(value.streamers))
		return value;

	return {
		...value,
		streamers: value.streamers.map((entry) => {
			if (!record(entry) || !Object.hasOwn(entry, "trustYandex"))
				return entry;

			const { trustYandex, ...rest } = entry;

			return {
				...rest,
				trustCredentials: rest.trustCredentials ?? trustYandex
			};
		})
	};
};

// Normalization may fill missing fields, but imports must never silently discard
// malformed or unknown supplied fields, entries, or unsupported modes.
const assertSuppliedFields = (value: unknown, normalized: unknown, path = "config"): void => {
	if (Array.isArray(value)) {
		if (!Array.isArray(normalized) || value.length !== normalized.length)
			invalid(`${path}: entries were discarded or the supplied value is not a valid array`);

		value.forEach((item, index) =>
			assertSuppliedFields(item, (normalized as unknown[])[index], `${path}[${index}]`));
	} else if (record(value)) {
		if (!record(normalized))
			invalid(`${path}: expected a configuration object`);

		for (const [key, item] of Object.entries(value)) {
			if (!Object.hasOwn(normalized as object, key))
				invalid(`${path}: unknown supplied field`);

			assertSuppliedFields(item, (normalized as Record<string, unknown>)[key], `${path}.${key}`);
		}
	} else if (value !== normalized)
		invalid(`${path}: supplied value is invalid or changes during normalization`);
};

const validateBackupConfig = (value: unknown): StoredConfig => {
	if (!record(value) || value.version !== 1)
		throw backupError("backup.version", "Configuration version is missing or unsupported (expected 1)");

	const supplied = migrateLegacyBackupConfig(value);
	const config = normalizeConfig(supplied);

	assertSuppliedFields(supplied, config);

	for (const [name, rows] of [["proxies", config.proxies], ["streamers", config.streamers]] as const)
		if (new Set(rows.map((row) =>
			row.id)).size !== rows.length)
			invalid(`config.${name}: duplicate IDs`);

	// Older clients reused row IDs after deleting and adding streaming entries.
	// These IDs are not references; preserve every route and repair only collisions.
	for (const provider of Object.values(config.providers))
		if (provider.streaming)
			provider.streaming = uniqueStreamingIds(provider.streaming);

	for (const [index, proxy] of config.proxies.entries())
		validateAt(`config.proxies[${index}]`, () =>
			upsertProxy(config, proxy));

	for (const [index, streamer] of config.streamers.entries())
		validateAt(`config.streamers[${index}]`, () =>
			upsertStreamer(config, streamer));

	if (config.usque.proxyId && !config.proxies.some((proxy) =>
		proxy.id === config.usque.proxyId))
		invalid("config.usque.proxyId: referenced proxy does not exist");

	validateAt("config.usque", () =>
		saveUsque(config, config.usque));
	validateAt("config general settings and references", () =>
		saveGeneral(config, config));
	validateAt("config provider and Volna routes", () =>
		assertProxyRefs(config));

	if (Buffer.byteLength(JSON.stringify(config)) > MAX_CONFIG_BYTES)
		throw backupError("backup.tooLarge", "Validated configuration exceeds the 64 KiB storage limit");

	return config;
};

const withoutUrlSecrets = (raw: string): string => {
	const url = new URL(raw);

	url.username = "";
	url.password = "";
	url.search = "";
	url.hash = "";

	return url.toString();
};

const withoutSecrets = (config: StoredConfig): StoredConfig => {
	const safe = structuredClone(config);

	safe.ytDlpCookies = "";
	safe.usque.username = "";
	safe.usque.password = "";

	for (const provider of Object.values(safe.providers)) {
		provider.token = "";
		provider.clientSecret = "";
		provider.refreshToken = "";
	}

	for (const proxy of safe.proxies) {
		proxy.username = "";
		proxy.password = "";
		proxy.url = withoutUrlSecrets(proxy.url);
	}

	for (const streamer of safe.streamers) {
		streamer.headers = [];
		streamer.baseUrl = withoutUrlSecrets(streamer.baseUrl);
	}

	return safe;
};

const passwordKey = (password: string, salt: Buffer): Promise<Buffer> => {
	if (typeof password !== "string" || password.length < 8 || Buffer.byteLength(password) > 1024)
		throw userError("backup.passwordRequired");

	return new Promise((resolve, reject) => {
		scrypt(password, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (error, key) => {
			if (error)
				reject(error);
			else
				resolve(key);
		});
	});
};

const exportSettings = async (config: StoredConfig, includeSecrets: boolean, password = "") => {
	const backup: SettingsBackup = {
		format: "akoola-settings",
		version: 1,
		createdAt: new Date().toISOString(),
		pluginVersion: manifest.version,
		includesSecrets: includeSecrets,
		config: includeSecrets ? structuredClone(config) : withoutSecrets(config)
	};

	const json = Buffer.from(JSON.stringify(backup));

	if (json.length > MAX_JSON_BYTES)
		throw userError("backup.tooLarge");

	let data = await compress(json);

	if (includeSecrets) {
		const salt = randomBytes(16);
		const iv = randomBytes(12);
		const header = Buffer.concat([MAGIC, salt, iv]);
		const key = await passwordKey(password, salt);

		try {
			const cipher = createCipheriv("aes-256-gcm", key, iv);

			cipher.setAAD(header);
			data = Buffer.concat([header, cipher.update(data), cipher.final(), cipher.getAuthTag()]);
		} finally {
			key.fill(0);
		}
	}

	if (data.length > MAX_BACKUP_BYTES)
		throw userError("backup.tooLarge");

	return {
		data: data.toString("base64"),
		filename: `akoola-settings-${backup.createdAt.slice(0, 10)}.json.gz${includeSecrets ? ".enc" : ""}`
	};
};

const readSettingsBackup = async (encoded: string, password = ""): Promise<SettingsBackup> => {
	if (typeof encoded !== "string" || encoded.length > Math.ceil(MAX_BACKUP_BYTES / 3) * 4)
		throw backupError("backup.tooLarge", "Encoded input exceeds the 256 KiB backup file limit or is not a string");

	if (!encoded || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded))
		invalid("File decoding: empty input or invalid base64 encoding");

	let data = Buffer.from(encoded, "base64");

	if (data.length > MAX_BACKUP_BYTES)
		throw backupError("backup.tooLarge", "Decoded backup exceeds the 256 KiB file limit");

	const encrypted = data.subarray(0, 8).equals(MAGIC.subarray(0, 8));

	if (encrypted) {
		if (data.length < MAGIC.length + 16 + 12 + 16 || !data.subarray(0, MAGIC.length).equals(MAGIC))
			throw backupError("backup.version", "Encrypted header: truncated file or unsupported container version");

		const headerLength = MAGIC.length + 16 + 12;
		const header = data.subarray(0, headerLength);
		const salt = data.subarray(MAGIC.length, MAGIC.length + 16);
		const iv = data.subarray(MAGIC.length + 16, headerLength);
		const key = await passwordKey(password, salt);

		try {
			const decipher = createDecipheriv("aes-256-gcm", key, iv);

			decipher.setAAD(header);
			decipher.setAuthTag(data.subarray(-16));
			data = Buffer.concat([decipher.update(data.subarray(headerLength, -16)), decipher.final()]);
		} catch {
			throw backupError("backup.decryptFailed", "Decryption: AES-GCM authentication failed; password is incorrect or encrypted content was altered");
		} finally {
			key.fill(0);
		}
	}

	let value: unknown;

	let json: string;

	try {
		json = (await decompress(data, { maxOutputLength: MAX_JSON_BYTES })).toString("utf8");
	} catch (error) {
		return invalid(`Decompression: ${diagnosticDetail(error)}; expanded JSON limit is 1 MiB`);
	}

	try {
		value = JSON.parse(json);
	} catch {
		// JSON parser messages can contain fragments of passwords or tokens.
		invalid("JSON parsing: decompressed backup is not valid JSON");
	}

	if (!record(value) || value.format !== "akoola-settings" || value.version !== 1)
		throw backupError("backup.version", "Backup envelope: format identifier or version is missing or unsupported");

	if (value.includesSecrets !== encrypted || typeof value.createdAt !== "string" || !Number.isFinite(Date.parse(value.createdAt)) || typeof value.pluginVersion !== "string")
		return invalid("Backup envelope: invalid timestamp, plugin version or encryption/secrets flag mismatch");

	const config = validateBackupConfig(value.config);

	if (!encrypted && JSON.stringify(withoutSecrets(config)) !== JSON.stringify(config))
		invalid("Secret policy: an unencrypted backup contains credentials or other secret fields");

	return { format: "akoola-settings", version: 1, createdAt: value.createdAt, pluginVersion: value.pluginVersion, includesSecrets: encrypted, config };
};

const prepareSettingsImport = (backup: SettingsBackup, current: StoredConfig): StoredConfig => {
	const next = structuredClone(backup.config);

	if (!backup.includesSecrets) {
		next.ytDlpCookies = current.ytDlpCookies;

		for (const id of Object.keys(next.providers) as (keyof StoredConfig["providers"])[])
			for (const key of ["token", "clientSecret", "refreshToken"] as const)
				next.providers[id][key] = key !== "token" && next.providers[id].clientId !== current.providers[id].clientId ? "" : current.providers[id][key];

		for (const proxy of next.proxies) {
			const previous = current.proxies.find((item) =>
				item.id === proxy.id && withoutUrlSecrets(item.url) === proxy.url);

			if (previous) {
				proxy.url = previous.url;
				proxy.username = previous.username;
				proxy.password = previous.password;
			}
		}

		for (const streamer of next.streamers) {
			const previous = current.streamers.find((item) =>
				item.id === streamer.id && item.kind === streamer.kind && withoutUrlSecrets(item.baseUrl) === streamer.baseUrl);

			if (previous) {
				streamer.baseUrl = previous.baseUrl;
				streamer.headers = structuredClone(previous.headers);
			}
		}

		if (next.usque.listenPort === current.usque.listenPort && next.usque.proxyType === current.usque.proxyType) {
			next.usque.username = current.usque.username;
			next.usque.password = current.usque.password;
		}
	}

	// WARP registration and binaries belong to the destination machine.
	next.usque.enabled = false;
	next.migrated = true;

	return validateBackupConfig(next);
};

export { exportSettings, readSettingsBackup, prepareSettingsImport, MAX_BACKUP_BYTES };
export type { SettingsBackup };
