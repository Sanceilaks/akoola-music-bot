import { userError, userKey } from "../../i18n/text";
import { DEFAULT_SEARCH_RESULT_LIMIT, MAX_SEARCH_RESULT_LIMIT, isSearchResultLimit } from "../../search";
import type { GlobalMetadataSource, MetadataSource } from "../../metadata";
import { isIP } from "node:net";
import {
	defaultStreamingMode,
	defaultStreamingProxy,
	isStreamingMode,
	streamingModes,
	supportsStreamingMode,
	type MusicProviderId,
	type StreamMode,
	type StreamerKind
} from "../../streaming";

type ProxyRef = "inherit" | "direct" | string;
type ArtworkProxyRef = "inherit" | "disabled" | "direct" | string;

type StoredUsque = {
	enabled: boolean;
	registrationProxy: string;
	proxyType: "http" | "socks5";
	mode: "standard" | "l4";
	transport: "h3" | "h2";
	sni: string;
	endpointAddress: string;
	endpointPort: number | null;
	listenPort: number | null;
	username: string;
	password: string;
	proxyId: string | null;
};

type StoredProxy = {
	id: string;
	name: string;
	url: string;
	username: string;
	password: string;
};

type StoredHeader = {
	name: string;
	value: string;
};

type StoredStreamer = {
	id: string;
	name: string;
	baseUrl: string;
	headers: StoredHeader[];
	kind: StreamerKind;
	proxy: ProxyRef;
	trustCredentials: boolean;
};

type StoredStreaming = {
	id: string;
	mode: StreamMode;
	proxy: ProxyRef;
	streamerId: string | null;
};

type StoredProvider = {
	enabled: boolean;
	proxy: ProxyRef;
	artworkProxy: ArtworkProxyRef;
	streamingProxy: ProxyRef;
	token: string;
	clientId: string;
	clientSecret: string;
	refreshToken: string;
	streaming: StoredStreaming[] | null;
	metadataSource: MetadataSource;
	localVolnaMatch: boolean;
};

type StoredConfig = {
	version: 1;
	migrated: boolean;
	bitrate: string;
	introEnabled: boolean;
	searchPreviewsEnabled: boolean;
	liveSearchEnabled: boolean;
	searchResultLimit: number;
	globalProxy: "direct" | string;
	globalMetadataSource: GlobalMetadataSource;
	globalArtworkProxy: "disabled" | "direct" | string;
	globalStreamingProxy: "direct" | string;
	ytDlpCookies: string;
	usque: StoredUsque;
	proxies: StoredProxy[];
	streamers: StoredStreamer[];
	providers: Record<MusicProviderId, StoredProvider>;
};

type ProxyProtocol = "http" | "https" | "socks5";

type EffectiveProxy
	= | { kind: "direct" }
		| { kind: "proxy"; id: string; name: string; endpoint: string; protocol: ProxyProtocol };

type PublicProxy = {
	id: string;
	name: string;
	protocol: ProxyProtocol;
	passwordConfigured: boolean;
};

type PublicStreamer = {
	id: string;
	name: string;
	baseUrl: string;
	headers: { name: string }[];
	kind: StreamerKind;
	proxy: ProxyRef;
	metadataEffective: PublicEffective | null;
	streamingEffective: PublicEffective;
	trustCredentials: boolean;
};

type PublicEffective
	= | { kind: "direct" }
		| { kind: "proxy"; id: string; name: string };

type PublicArtworkEffective = PublicEffective | { kind: "disabled" };

type PublicStreaming = {
	id: string;
	mode: StreamMode;
	proxy: ProxyRef;
	streamerId: string | null;
	effective: PublicEffective;
};

type PublicProvider = {
	id: MusicProviderId;
	enabled: boolean;
	available: boolean;
	proxy: ProxyRef;
	effective: PublicEffective;
	artworkProxy: ArtworkProxyRef;
	artworkEffective: PublicArtworkEffective;
	streamingProxy: ProxyRef;
	streamingEffective: PublicEffective;
	secretConfigured: boolean;
	refreshConfigured: boolean;
	clientId: string;
	streaming: PublicStreaming[] | null;
	metadataSource: MetadataSource;
	localVolnaMatch: boolean;
	streamingModes: StreamMode[];
	defaultStreamingMode: StreamMode;
	defaultStreaming: boolean;
};

type PublicConfig = {
	bitrate: string;
	introEnabled: boolean;
	searchPreviewsEnabled: boolean;
	liveSearchEnabled: boolean;
	searchResultLimit: number;
	globalProxy: "direct" | string;
	globalMetadataSource: GlobalMetadataSource;
	globalArtworkProxy: "disabled" | "direct" | string;
	globalStreamingProxy: "direct" | string;
	ytDlpCookiesConfigured: boolean;
	usque: Omit<StoredUsque, "username" | "password"> & { authConfigured: boolean };
	globalEffective: PublicEffective;
	globalArtworkEffective: PublicArtworkEffective;
	globalStreamingEffective: PublicEffective;
	proxies: PublicProxy[];
	streamers: PublicStreamer[];
	providers: PublicProvider[];
};

type LegacySettings = {
	token: string;
	bitrate: string;
};

const PROVIDER_IDS: readonly MusicProviderId[] = ["youtube", "spotify", "soundcloud", "yandex"];

const BITRATE = /^\d+(?:\.\d+)?k$/i;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

const BLOCKED_HEADERS = new Set([
	"host",
	"content-length",
	"transfer-encoding",
	"connection",
	"keep-alive",
	"upgrade",
	"te",
	"trailer",
	"proxy-authorization",
	"proxy-connection"
]);

const headerKey = (name: string): string =>
	name.toLowerCase();

const readableHeader = (name: string, value: string): StoredHeader | null => {
	const trimmed = name.trim();

	if (!HEADER_NAME.test(trimmed) || BLOCKED_HEADERS.has(headerKey(trimmed)))
		return null;

	if (!value || /[\r\n]/.test(value) || value.length > 4096)
		return null;

	return { name: trimmed, value };
};

const readHeaders = (entry: Record<string, unknown>): StoredHeader[] => {
	const source = Array.isArray(entry.headers)
		? entry.headers.flatMap((header) => {
			if (!isRecord(header))
				return [];

			const stored = readableHeader(asString(header.name), asString(header.value));

			return stored ? [stored] : [];
		})
		: [];

	const token = asString(entry.token).trim();

	const migrated
		= source.length === 0 && !Array.isArray(entry.headers) && token
			? readableHeader("Authorization", token.toLowerCase().startsWith("bearer ") ? token : `Bearer ${token}`)
			: null;

	const rows = migrated ? [migrated] : source;
	const seen = new Set<string>();

	return rows.filter((header) => {
		const key = headerKey(header.name);

		if (key === "x-spotify-token" || seen.has(key))
			return false;

		seen.add(key);

		return true;
	});
};

const emptyProvider = (): StoredProvider =>
	({
		enabled: true,
		proxy: "inherit",
		artworkProxy: "inherit",
		streamingProxy: "inherit",
		token: "",
		clientId: "",
		clientSecret: "",
		refreshToken: "",
		streaming: null,
		metadataSource: "inherit",
		localVolnaMatch: false
	});

const defaultUsque = (): StoredUsque =>
	({
		enabled: false,
		registrationProxy: "direct",
		proxyType: "http",
		mode: "standard",
		transport: "h3",
		sni: "",
		endpointAddress: "",
		endpointPort: null,
		listenPort: null,
		username: "",
		password: "",
		proxyId: null
	});

const savedPort = (value: unknown): number | null =>
	Number.isInteger(value) && Number(value) >= 1 && Number(value) <= 65535 ? Number(value) : null;

const normalizeUsque = (value: unknown): StoredUsque => {
	const base = defaultUsque();

	if (!isRecord(value))
		return base;

	return {
		enabled: value.enabled === true,
		registrationProxy: typeof value.registrationProxy === "string" && value.registrationProxy.trim() ? value.registrationProxy.trim() : "direct",
		proxyType: value.proxyType === "socks5" ? "socks5" : "http",
		mode: value.mode === "l4" ? "l4" : "standard",
		transport: value.transport === "h2" ? "h2" : "h3",
		sni: asString(value.sni),
		endpointAddress: asString(value.endpointAddress),
		endpointPort: savedPort(value.endpointPort),
		listenPort: savedPort(value.listenPort),
		username: asString(value.username),
		password: asString(value.password),
		proxyId: typeof value.proxyId === "string" && value.proxyId ? value.proxyId : null
	};
};

const defaultConfig = (): StoredConfig =>
	({
		version: 1,
		migrated: false,
		bitrate: "128k",
		introEnabled: true,
		searchPreviewsEnabled: true,
		liveSearchEnabled: true,
		searchResultLimit: DEFAULT_SEARCH_RESULT_LIMIT,
		globalProxy: "direct",
		globalMetadataSource: "provider",
		globalArtworkProxy: "disabled",
		globalStreamingProxy: "direct",
		ytDlpCookies: "",
		usque: defaultUsque(),
		proxies: [],
		streamers: [],
		providers: {
			youtube: emptyProvider(),
			spotify: emptyProvider(),
			soundcloud: emptyProvider(),
			yandex: emptyProvider()
		}
	});

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const asString = (value: unknown): string =>
	(typeof value === "string" ? value : "");

const asProxyRef = (value: unknown): ProxyRef => {
	if (value === "inherit" || value === "direct")
		return value;

	if (typeof value === "string" && value.trim())
		return value.trim();

	return "inherit";
};

const asArtworkProxyRef = (value: unknown, fallback: "inherit" | "disabled"): ArtworkProxyRef => {
	if (value === "inherit" || value === "disabled" || value === "direct")
		return value;

	if (typeof value === "string" && value.trim())
		return value.trim();

	return fallback;
};

const streamingProxyRef = (value: unknown, mode: StreamMode): ProxyRef => {
	if (value === undefined || value === null || value === "")
		return defaultStreamingProxy(mode);

	const ref = asProxyRef(value);

	return ref === "inherit" ? mode === "ydls" ? "direct" : "inherit-service" : ref;
};

const normalizeStreaming = (
	value: unknown,
	provider: MusicProviderId
): StoredStreaming[] | null => {
	if (value === null || value === undefined)
		return null;

	if (!Array.isArray(value))
		return null;

	return value.flatMap((entry) => {
		if (!isRecord(entry))
			return [];

		const legacyYandexMode = provider === "yandex" && (entry.mode === "yt-dlp" || entry.mode === "ydls");

		const mode = isStreamingMode(entry.mode)
			&& (supportsStreamingMode(provider, entry.mode) || legacyYandexMode)
			? entry.mode
			: null;

		if (!mode || typeof entry.id !== "string" || !entry.id.trim())
			return [];

		const proxy = entry.proxy ?? (legacyYandexMode ? mode === "ydls" ? "direct" : "inherit" : undefined);

		return [
			{
				id: entry.id.trim(),
				mode,
				proxy: streamingProxyRef(proxy, mode),
				streamerId: typeof entry.streamerId === "string" && entry.streamerId.trim()
					? entry.streamerId.trim()
					: null
			}
		];
	});
};

const normalizeMetadataSource = (value: unknown): MetadataSource => {
	if (value === "inherit")
		return "inherit";

	if (!Array.isArray(value))
		return "provider";

	const ids = [...new Set(value.filter((id): id is string =>
		typeof id === "string")
		.map((id) =>
			id.trim()).filter(Boolean))];

	return ids.length ? ids : "provider";
};

const migrateMetadataSource = (value: unknown): MetadataSource => {
	if (value === undefined || value === "inherit")
		return "inherit";

	const id = asString(value).trim();

	return id ? [id] : "provider";
};

const normalizeProvider = (value: unknown, provider: MusicProviderId): StoredProvider => {
	const base = emptyProvider();

	if (!isRecord(value))
		return base;

	return {
		enabled: value.enabled !== false,
		proxy: asProxyRef(value.proxy),
		artworkProxy: asArtworkProxyRef(value.artworkProxy, "inherit"),
		streamingProxy: asProxyRef(value.streamingProxy),
		token: asString(value.token),
		clientId: asString(value.clientId).trim(),
		clientSecret: asString(value.clientSecret),
		refreshToken: asString(value.refreshToken),
		streaming: normalizeStreaming(value.streaming, provider),
		metadataSource: value.metadataSource !== undefined
			? normalizeMetadataSource(value.metadataSource)
			: migrateMetadataSource(value.metadataStreamerId),
		localVolnaMatch: provider === "spotify" && value.localVolnaMatch === true
	};
};

const normalizeConfig = (value: unknown): StoredConfig => {
	const base = defaultConfig();

	if (!isRecord(value) || value.version !== 1)
		return base;

	const usque = normalizeUsque(value.usque);

	const proxies = Array.isArray(value.proxies)
		? value.proxies.flatMap((entry) => {
			if (!isRecord(entry) || typeof entry.id !== "string" || !entry.id.trim())
				return [];

			return [
				{
					id: entry.id.trim(),
					name: asString(entry.name).trim(),
					url: asString(entry.url).trim(),
					username: asString(entry.username),
					password: asString(entry.password)
				}
			];
		})
		: [];

	const streamers = Array.isArray(value.streamers)
		? value.streamers.flatMap((entry) => {
			if (!isRecord(entry) || typeof entry.id !== "string" || !entry.id.trim())
				return [];

			return [
				{
					id: entry.id.trim(),
					name: asString(entry.name).trim(),
					baseUrl: asString(entry.baseUrl).trim(),
					headers: readHeaders(entry),
					kind: entry.kind === "volna" ? "volna" as const : "ydls" as const,
					proxy: asProxyRef(entry.proxy ?? "direct"),
					trustCredentials: entry.kind === "volna" && (entry.trustCredentials ?? entry.trustYandex) === true
				}
			];
		})
		: [];

	const providers = isRecord(value.providers) ? value.providers : {};

	const globalMetadataSource = value.globalMetadataSource === undefined
		? migrateMetadataSource(value.globalMetadataStreamerId)
		: normalizeMetadataSource(value.globalMetadataSource);

	const migrated: StoredConfig = {
		version: 1,
		migrated: value.migrated === true,
		bitrate: BITRATE.test(asString(value.bitrate).trim())
			? asString(value.bitrate).trim().toLowerCase()
			: "128k",
		introEnabled: value.introEnabled !== false,
		searchPreviewsEnabled: value.searchPreviewsEnabled !== false,
		liveSearchEnabled: value.liveSearchEnabled !== false,
		searchResultLimit: isSearchResultLimit(value.searchResultLimit) ? value.searchResultLimit : DEFAULT_SEARCH_RESULT_LIMIT,
		globalMetadataSource: globalMetadataSource === "inherit" ? "provider" : globalMetadataSource,
		globalProxy: value.globalProxy === "direct" || typeof value.globalProxy === "string"
			? value.globalProxy === "direct"
				? "direct"
				: value.globalProxy.trim() || "direct"
			: "direct",
		globalArtworkProxy: value.globalArtworkProxy === "inherit"
			? "disabled"
			: asArtworkProxyRef(value.globalArtworkProxy, "disabled"),
		globalStreamingProxy: typeof value.globalStreamingProxy === "string" && value.globalStreamingProxy !== "inherit"
			? value.globalStreamingProxy.trim() || "direct"
			: "direct",
		ytDlpCookies: asString(value.ytDlpCookies),
		usque: {
			...usque,
			proxyId: usque.proxyId && proxies.some((proxy) =>
				proxy.id === usque.proxyId)
				? usque.proxyId
				: null
		},
		proxies,
		streamers,
		providers: {
			youtube: normalizeProvider(providers.youtube, "youtube"),
			spotify: normalizeProvider(providers.spotify, "spotify"),
			soundcloud: normalizeProvider(providers.soundcloud, "soundcloud"),
			yandex: normalizeProvider(providers.yandex, "yandex")
		}
	};

	const { yandex } = migrated.providers;

	if (yandex.streaming?.some((entry) =>
		entry.mode === "ydls" || entry.mode === "yt-dlp"))
		yandex.streaming = yandex.streaming.map((entry) =>
			(
				entry.mode === "raw-link" || entry.mode === "volna"
					? entry
					: {
						id: entry.id,
						mode: "raw-link" as const,
						proxy: entry.proxy,
						streamerId: null
					}
			));

	return migrated;
};

const applyLegacy = (config: StoredConfig, legacy: LegacySettings): StoredConfig => {
	if (config.migrated)
		return config;

	const next = normalizeConfig(config);
	const token = legacy.token.trim();
	const bitrate = legacy.bitrate.trim();

	if (!next.providers.yandex.token && token)
		next.providers.yandex.token = token;

	if (BITRATE.test(bitrate))
		next.bitrate = bitrate.toLowerCase();

	next.migrated = true;

	return next;
};

const assertBitrate = (bitrate: string): string => {
	const trimmed = bitrate.trim().toLowerCase();

	if (!BITRATE.test(trimmed))
		throw userError("admin.invalidBitrate", { field: "general.bitrate" }, new Error("Bitrate is missing or not in the allowed list"));

	return trimmed;
};

const PROXY_PROTOCOLS = new Set<ProxyProtocol>(["http", "https", "socks5"]);

const parseUrl = (raw: string, key: "admin.proxyUrl" | "admin.streamerUrl"): URL => {
	try {
		return new URL(raw.trim());
	} catch {
		throw userError(key);
	}
};

const proxyProtocol = (raw: string): ProxyProtocol => {
	const protocol = parseUrl(raw, "admin.proxyUrl").protocol.slice(0, -1).toLowerCase();

	if (!PROXY_PROTOCOLS.has(protocol as ProxyProtocol))
		throw userError("admin.proxyScheme");

	return protocol as ProxyProtocol;
};

const jsProxyProtocol = (protocol: ProxyProtocol): boolean =>
	protocol === "http" || protocol === "https";

const assertProxyUrl = (raw: string): URL => {
	const url = parseUrl(raw, "admin.proxyUrl");

	proxyProtocol(url.toString());

	if (url.username || url.password)
		throw userError("admin.proxyCredentials");

	if (!url.hostname)
		throw userError("admin.proxyUrl");

	return url;
};

const assertStreamerUrl = (raw: string): URL => {
	const url = parseUrl(raw, "admin.streamerUrl");

	if (url.protocol !== "http:" && url.protocol !== "https:")
		throw userError("admin.streamerUrl");

	if (url.username || url.password)
		throw userError("admin.proxyCredentials");

	if (!url.hostname)
		throw userError("admin.streamerUrl");

	return url;
};

const requireJsProxy = (proxy: EffectiveProxy): EffectiveProxy => {
	if (proxy.kind === "proxy" && !jsProxyProtocol(proxy.protocol))
		throw userError("admin.proxyTransport");

	return proxy;
};

const publicUrl = (raw: string): string => {
	const url = new URL(raw);

	url.username = "";
	url.password = "";

	return url.toString();
};

const proxyEndpoint = (proxy: StoredProxy): string => {
	const url = new URL(proxy.url);

	url.username = "";
	url.password = "";

	if (proxy.username)
		url.username = proxy.username;

	if (proxy.password)
		url.password = proxy.password;

	return url.toString();
};

const findProxy = (config: StoredConfig, id: string): StoredProxy | undefined =>
	config.proxies.find((proxy) =>
		proxy.id === id);

const effectiveProxy = (proxy: StoredProxy): EffectiveProxy =>
	({
		kind: "proxy",
		id: proxy.id,
		name: proxy.name,
		endpoint: proxyEndpoint(proxy),
		protocol: proxyProtocol(proxy.url)
	});

const namedProxy = (config: StoredConfig, id: string): EffectiveProxy => {
	const proxy = findProxy(config, id);

	if (!proxy)
		throw userError("admin.proxyMissing");

	return effectiveProxy(proxy);
};

const resolveGlobal = (config: StoredConfig): EffectiveProxy =>
	requireJsProxy(
		config.globalProxy === "direct" ? { kind: "direct" } : namedProxy(config, config.globalProxy)
	);

const resolveUsqueRegistrationProxy = (config: StoredConfig): EffectiveProxy => {
	const ref = config.usque.registrationProxy;

	if (ref === "direct")
		return { kind: "direct" };

	if (ref === config.usque.proxyId)
		throw userError("usque.registrationProxySelf");

	return namedProxy(config, ref);
};

const resolveChain = (config: StoredConfig, ref: ProxyRef, fallback: EffectiveProxy): EffectiveProxy => {
	if (ref === "direct")
		return { kind: "direct" };

	if (ref === "inherit")
		return fallback;

	return namedProxy(config, ref);
};

const resolveMetadataProxy = (config: StoredConfig, provider: MusicProviderId): EffectiveProxy =>
	requireJsProxy(resolveChain(config, config.providers[provider].proxy, resolveGlobal(config)));

const resolveMetadataStreamerIds = (config: StoredConfig, provider: MusicProviderId): string[] => {
	const selected = config.providers[provider].metadataSource;
	const effective = selected === "inherit" ? config.globalMetadataSource : selected;

	return Array.isArray(effective) ? effective : [];
};

const resolveArtworkProxy = (config: StoredConfig, provider: MusicProviderId): EffectiveProxy | null => {
	const selected = config.providers[provider].artworkProxy;
	const ref = selected === "inherit" ? config.globalArtworkProxy : selected;

	if (ref === "disabled")
		return null;

	if (ref === "direct")
		return { kind: "direct" };

	return requireJsProxy(namedProxy(config, ref));
};

const resolveGlobalArtworkProxy = (config: StoredConfig): EffectiveProxy | null => {
	if (config.globalArtworkProxy === "disabled")
		return null;

	if (config.globalArtworkProxy === "direct")
		return { kind: "direct" };

	return requireJsProxy(namedProxy(config, config.globalArtworkProxy));
};

const resolveGlobalStreamingProxy = (config: StoredConfig): EffectiveProxy =>
	config.globalStreamingProxy === "direct" ? { kind: "direct" } : namedProxy(config, config.globalStreamingProxy);

const resolveStreamingProxy = (config: StoredConfig, provider: MusicProviderId): EffectiveProxy =>
	resolveChain(config, config.providers[provider].streamingProxy, resolveGlobalStreamingProxy(config));

const resolveInstanceProxy = (
	config: StoredConfig,
	streamer: StoredStreamer,
	purpose: "metadata" | "streaming"
): EffectiveProxy => {
	if (streamer.proxy === "direct")
		return { kind: "direct" };

	if (streamer.proxy === "inherit")
		return requireJsProxy(purpose === "metadata" ? resolveGlobal(config) : resolveGlobalStreamingProxy(config));

	return requireJsProxy(namedProxy(config, streamer.proxy));
};

const resolveStreamingEntryProxy = (
	config: StoredConfig,
	provider: MusicProviderId,
	entry: StoredStreaming
): EffectiveProxy => {
	const ref = streamingProxyRef(entry.proxy, entry.mode);

	if (ref === "inherit-service")
		return resolveStreamingProxy(config, provider);

	if (ref === "inherit-global")
		return resolveGlobalStreamingProxy(config);

	if (ref === "inherit-instance") {
		if (entry.mode !== "volna" && entry.mode !== "ydls")
			throw userError("admin.proxyInheritance");

		return resolveInstanceProxy(config, findStreamer(config, entry.streamerId, entry.mode), "streaming");
	}

	if (ref === "direct")
		return { kind: "direct" };

	return namedProxy(config, ref);
};

const findStreamer = (config: StoredConfig, id: string | null, kind: StreamerKind): StoredStreamer => {
	const streamer = config.streamers.find((item) =>
		item.id === id && item.kind === kind);

	if (!streamer)
		throw userError("admin.streamerMissing");

	return streamer;
};

const proxyLabel = (proxy: EffectiveProxy): string =>
	proxy.kind === "direct" ? "direct" : `${proxy.name} (${proxy.id})`;

const volnaTrustReason = (streamer: StoredStreamer, proxy: EffectiveProxy): string | null => {
	const url = assertStreamerUrl(streamer.baseUrl);
	const local = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);

	if (streamer.kind !== "volna")
		return `streamer ${streamer.name} (${streamer.id}) is ${streamer.kind}, not Volna`;

	if (!streamer.trustCredentials)
		return `credential forwarding is disabled for Volna server ${streamer.name} (${streamer.id}) at ${url.origin}`;

	if (url.protocol !== "https:" && !local)
		return `Volna server ${streamer.name} (${streamer.id}) uses ${url.protocol}//${url.host}; credential forwarding requires HTTPS or direct HTTP loopback`;

	if (url.protocol !== "https:" && proxy.kind !== "direct")
		return `Volna server ${streamer.name} (${streamer.id}) is HTTP loopback, but the request proxy is ${proxyLabel(proxy)}`;

	return null;
};

const assertVolnaTrust = (streamer: StoredStreamer, proxy: EffectiveProxy, field?: string): void => {
	const reason = volnaTrustReason(streamer, proxy);

	if (reason)
		throw userError("admin.volnaTrustRequired", field ? { field } : {}, new Error(reason));
};

type ConfigSection
	= { kind: "all" }
		| { kind: "general" }
		| { kind: "proxy" }
		| { kind: "streamer"; id: string }
		| { kind: "provider"; id: MusicProviderId }
		| { kind: "usque" };

const withSaveField = (field: string, reason: string, work: () => void): void => {
	try {
		work();
	} catch (error) {
		const key = userKey(error);

		if (!key)
			throw error;

		const params = error && typeof error === "object" && "userParams" in error
			? { ...(error as { userParams: Record<string, string | number> }).userParams, field }
			: { field };

		const cause = error instanceof Error && error.cause instanceof Error
			? error.cause
			: new Error(reason);

		throw userError(key, params, cause);
	}
};

const needsVolnaTrust = (providerId: MusicProviderId, provider: StoredProvider): boolean =>
	(providerId === "yandex" || providerId === "spotify")
	&& (provider.metadataSource !== "inherit" || providerAvailable(providerId, provider));

const resolveEntryProxy = (
	config: StoredConfig,
	provider: MusicProviderId,
	entry: StoredStreaming
): EffectiveProxy => {
	const proxy = resolveStreamingEntryProxy(config, provider, entry);

	return entry.mode === "yt-dlp" ? proxy : requireJsProxy(proxy);
};

const toPublicEffective = (proxy: EffectiveProxy): PublicEffective =>
	proxy.kind === "direct" ? { kind: "direct" } : { kind: "proxy", id: proxy.id, name: proxy.name };

const toPublicArtworkEffective = (proxy: EffectiveProxy | null): PublicArtworkEffective =>
	proxy ? toPublicEffective(proxy) : { kind: "disabled" };

const defaultStreaming = (config: StoredConfig, provider: MusicProviderId): StoredStreaming[] => {
	const servers = resolveMetadataStreamerIds(config, provider);

	if (servers.length)
		return servers.map((streamerId) =>
			({ id: `default-volna-${streamerId}`, mode: "volna", proxy: defaultStreamingProxy("volna"), streamerId }));

	const mode = defaultStreamingMode(provider);
	const proxy = defaultStreamingProxy(mode);

	return [{ id: `default-${mode}`, mode, proxy, streamerId: null }];
};

const streamingEntries = (config: StoredConfig, provider: MusicProviderId): StoredStreaming[] =>
	config.providers[provider].streaming ?? defaultStreaming(config, provider);

const usesDefaultStreaming = (provider: StoredProvider): boolean =>
	provider.streaming === null;

const providerAvailable = (id: MusicProviderId, provider: StoredProvider): boolean => {
	if (!provider.enabled)
		return false;

	if (id === "yandex")
		return provider.token.trim().length > 0;

	if (id === "spotify")
		return provider.clientId.trim().length > 0 && provider.clientSecret.trim().length > 0;

	return true;
};

const publicConfig = (config: StoredConfig): PublicConfig =>
	({
		bitrate: config.bitrate,
		introEnabled: config.introEnabled,
		searchPreviewsEnabled: config.searchPreviewsEnabled,
		liveSearchEnabled: config.liveSearchEnabled,
		searchResultLimit: config.searchResultLimit,
		globalProxy: config.globalProxy,
		globalMetadataSource: config.globalMetadataSource,
		globalArtworkProxy: config.globalArtworkProxy,
		globalStreamingProxy: config.globalStreamingProxy,
		ytDlpCookiesConfigured: config.ytDlpCookies.length > 0,
		usque: {
			enabled: config.usque.enabled,
			registrationProxy: config.usque.registrationProxy,
			proxyType: config.usque.proxyType,
			mode: config.usque.mode,
			transport: config.usque.transport,
			sni: config.usque.sni,
			endpointAddress: config.usque.endpointAddress,
			endpointPort: config.usque.endpointPort,
			listenPort: config.usque.listenPort,
			proxyId: config.usque.proxyId,
			authConfigured: !!(config.usque.username && config.usque.password)
		},
		globalEffective: toPublicEffective(resolveGlobal(config)),
		globalArtworkEffective: toPublicArtworkEffective(resolveGlobalArtworkProxy(config)),
		globalStreamingEffective: toPublicEffective(resolveGlobalStreamingProxy(config)),
		proxies: config.proxies.map((proxy) =>
			({
				id: proxy.id,
				name: proxy.name,
				protocol: proxyProtocol(proxy.url),
				passwordConfigured: proxy.password.length > 0
			})),
		streamers: config.streamers.map((streamer) =>
			({
				id: streamer.id,
				name: streamer.name,
				baseUrl: streamer.baseUrl,
				kind: streamer.kind,
				proxy: streamer.proxy,
				metadataEffective: streamer.kind === "volna" ? toPublicEffective(resolveInstanceProxy(config, streamer, "metadata")) : null,
				streamingEffective: toPublicEffective(resolveInstanceProxy(config, streamer, "streaming")),
				trustCredentials: streamer.trustCredentials,
				headers: streamer.headers.map((header) =>
					({ name: header.name }))
			})),
		providers: PROVIDER_IDS.map((id) => {
			const provider = config.providers[id];
			const entries = streamingEntries(config, id);

			return {
				id,
				enabled: provider.enabled,
				available: providerAvailable(id, provider),
				proxy: provider.proxy,
				effective: toPublicEffective(resolveMetadataProxy(config, id)),
				artworkProxy: provider.artworkProxy,
				artworkEffective: toPublicArtworkEffective(resolveArtworkProxy(config, id)),
				streamingProxy: provider.streamingProxy,
				streamingEffective: toPublicEffective(resolveStreamingProxy(config, id)),
				secretConfigured: id === "yandex"
					? provider.token.trim().length > 0
					: id === "spotify"
						? provider.clientSecret.length > 0
						: false,
				refreshConfigured: id === "spotify" && provider.refreshToken.trim().length > 0,
				clientId: id === "spotify" ? provider.clientId : "",
				metadataSource: provider.metadataSource,
				localVolnaMatch: id === "spotify" && provider.localVolnaMatch,
				streaming: usesDefaultStreaming(provider)
					? null
					: entries.map((entry) =>
						({
							id: entry.id,
							mode: entry.mode,
							proxy: entry.proxy,
							streamerId: entry.streamerId,
							effective: toPublicEffective(resolveEntryProxy(config, id, entry))
						})),
				streamingModes: [...streamingModes(id)],
				defaultStreamingMode: defaultStreaming(config, id)[0]!.mode,
				defaultStreaming: usesDefaultStreaming(provider)
			};
		})
	});

const availability = (config: StoredConfig): Record<MusicProviderId, boolean> =>
	({
		youtube: providerAvailable("youtube", config.providers.youtube),
		spotify: providerAvailable("spotify", config.providers.spotify),
		soundcloud: providerAvailable("soundcloud", config.providers.soundcloud),
		yandex: providerAvailable("yandex", config.providers.yandex)
	});

const proxyReferencedBy = (config: StoredConfig, id: string): boolean => {
	if (config.usque.registrationProxy === id)
		return true;

	if (config.globalProxy === id || config.globalArtworkProxy === id || config.globalStreamingProxy === id)
		return true;

	if (config.streamers.some((streamer) =>
		streamer.proxy === id))
		return true;

	return PROVIDER_IDS.some((providerId) => {
		const provider = config.providers[providerId];

		if (provider.proxy === id || provider.artworkProxy === id || provider.streamingProxy === id)
			return true;

		return (provider.streaming ?? []).some((entry) =>
			entry.proxy === id);
	});
};

const streamerReferencedBy = (config: StoredConfig, id: string): boolean =>
	(Array.isArray(config.globalMetadataSource) && config.globalMetadataSource.includes(id))
	|| PROVIDER_IDS.some((providerId) =>
		(Array.isArray(config.providers[providerId].metadataSource) && config.providers[providerId].metadataSource.includes(id))
		|| (config.providers[providerId].streaming ?? []).some((entry) =>
			entry.streamerId === id)
	);

const assertProxyDeletable = (config: StoredConfig, id: string): void => {
	if (!findProxy(config, id))
		throw userError("admin.proxyMissing");

	if (proxyReferencedBy(config, id))
		throw userError("admin.proxyInUse");
};

const assertStreamerDeletable = (config: StoredConfig, id: string): void => {
	if (!config.streamers.some((streamer) =>
		streamer.id === id))
		throw userError("admin.streamerMissing");

	if (streamerReferencedBy(config, id))
		throw userError("admin.streamerInUse");
};

const assertSelectable = (config: StoredConfig, id: string, transport: "js" | "any"): void => {
	const proxy = findProxy(config, id);

	if (!proxy)
		throw userError("admin.proxyMissing");

	if (transport === "js" && !jsProxyProtocol(proxyProtocol(proxy.url)))
		throw userError("admin.proxyTransport");
};

const assertStreamerSection = (config: StoredConfig, streamer: StoredStreamer): void => {
	withSaveField("streamer.proxy", `Volna/YDLS server ${streamer.name} (${streamer.id}) references an unusable instance proxy`, () => {
		resolveInstanceProxy(config, streamer, "streaming");

		if (streamer.kind === "volna")
			resolveInstanceProxy(config, streamer, "metadata");
	});

	if (streamer.kind === "volna" && streamer.trustCredentials)
		assertVolnaTrust(streamer, { kind: "direct" }, "streamer.trustCredentials");
};

const assertProviderSection = (config: StoredConfig, providerId: MusicProviderId): void => {
	const provider = config.providers[providerId];

	for (const id of resolveMetadataStreamerIds(config, providerId))
		withSaveField(`${providerId}.metadataSource`, `${providerId} metadata references missing Volna server ${id}`, () => {
			const streamer = findStreamer(config, id, "volna");

			if (needsVolnaTrust(providerId, provider))
				assertVolnaTrust(streamer, resolveInstanceProxy(config, streamer, "metadata"), `${providerId}.metadataSource`);
		});

	if (provider.proxy !== "inherit" && provider.proxy !== "direct")
		withSaveField(`${providerId}.proxy`, `${providerId} metadata proxy ${provider.proxy} is missing or cannot be used for HTTP requests`, () =>
			assertSelectable(config, provider.proxy, "js"));

	if (provider.artworkProxy !== "inherit" && provider.artworkProxy !== "disabled" && provider.artworkProxy !== "direct")
		withSaveField(`${providerId}.artworkProxy`, `${providerId} artwork proxy ${provider.artworkProxy} is missing or cannot be used for HTTP requests`, () =>
			assertSelectable(config, provider.artworkProxy, "js"));

	if (provider.streamingProxy !== "inherit" && provider.streamingProxy !== "direct")
		withSaveField(`${providerId}.streamingProxy`, `${providerId} streaming proxy ${provider.streamingProxy} is missing`, () =>
			assertSelectable(config, provider.streamingProxy, "any"));

	for (const [index, entry] of streamingEntries(config, providerId).entries()) {
		if (!supportsStreamingMode(providerId, entry.mode))
			throw userError("admin.modeUnsupported", { field: `${providerId}.streaming.${index}.mode` }, new Error(`${providerId} streaming row ${index + 1} uses unsupported mode ${entry.mode}`));

		const ref = streamingProxyRef(entry.proxy, entry.mode);

		if (!["inherit-instance", "inherit-service", "inherit-global", "direct"].includes(ref))
			withSaveField(`${providerId}.streaming.${index}.proxy`, `${providerId} streaming row ${index + 1} proxy ${entry.proxy} is missing or incompatible with ${entry.mode}`, () =>
				assertSelectable(config, entry.proxy, entry.mode === "yt-dlp" ? "any" : "js"));

		withSaveField(`${providerId}.streaming.${index}.proxy`, `${providerId} streaming row ${index + 1} cannot resolve its ${entry.mode} proxy`, () =>
			resolveEntryProxy(config, providerId, entry));

		if (entry.mode === "ydls" || entry.mode === "volna") {
			const { mode } = entry;

			withSaveField(`${providerId}.streaming.${index}.streamerId`, `${providerId} streaming row ${index + 1} references missing ${mode} server ${entry.streamerId ?? "none"}`, () => {
				const streamer = findStreamer(config, entry.streamerId, mode);

				if (mode === "volna" && (needsVolnaTrust(providerId, provider) || ((providerId === "yandex" || providerId === "spotify") && provider.streaming !== null)))
					assertVolnaTrust(streamer, resolveEntryProxy(config, providerId, entry), `${providerId}.streaming.${index}.streamerId`);
			});
		}
	}
};

const assertProxyRefs = (config: StoredConfig, section: ConfigSection = { kind: "all" }): void => {
	if (section.kind === "all" || section.kind === "usque")
		withSaveField("usque.registrationProxy", "Usque registration proxy is missing or cannot be used", () =>
			resolveUsqueRegistrationProxy(config));

	if (section.kind === "all" || section.kind === "general") {
		if (Array.isArray(config.globalMetadataSource))
			for (const id of config.globalMetadataSource)
				withSaveField("general.globalMetadataSource", `General metadata source references missing Volna server ${id}`, () =>
					findStreamer(config, id, "volna"));

		if (config.globalProxy !== "direct")
			withSaveField("general.globalProxy", `General metadata proxy ${config.globalProxy} is missing or cannot be used for HTTP requests`, () =>
				assertSelectable(config, config.globalProxy, "js"));

		if (config.globalStreamingProxy !== "direct")
			withSaveField("general.globalStreamingProxy", `General streaming proxy ${config.globalStreamingProxy} is missing`, () =>
				assertSelectable(config, config.globalStreamingProxy, "any"));

		if (config.globalArtworkProxy !== "disabled" && config.globalArtworkProxy !== "direct")
			withSaveField("general.globalArtworkProxy", `General artwork proxy ${config.globalArtworkProxy} is missing or cannot be used for HTTP requests`, () =>
				assertSelectable(config, config.globalArtworkProxy, "js"));
	}

	if (section.kind === "all")
		for (const streamer of config.streamers)
			assertStreamerSection(config, streamer);
	else if (section.kind === "streamer") {
		const streamer = config.streamers.find((item) =>
			item.id === section.id);

		if (!streamer)
			throw userError("admin.streamerMissing", { field: "streamer.name" }, new Error(`Saved streamer ${section.id} is missing after the update`));

		assertStreamerSection(config, streamer);
	}

	if (section.kind === "all")
		for (const providerId of PROVIDER_IDS)
			assertProviderSection(config, providerId);
	else if (section.kind === "provider")
		assertProviderSection(config, section.id);
};

const keepSecret = (next: string | undefined, clear: boolean | undefined, current: string): string => {
	if (clear)
		return "";

	if (next === undefined || next === "")
		return current;

	return next;
};

const newId = (): string =>
	crypto.randomUUID();

const uniqueStreamingIds = (entries: StoredStreaming[]): StoredStreaming[] => {
	const reserved = new Set(entries.map((entry) =>
		entry.id));

	const seen = new Set<string>();

	return entries.map((entry) => {
		let { id } = entry;

		if (seen.has(id)) {
			do
				id = newId();
			while (reserved.has(id));

			reserved.add(id);
		}

		seen.add(id);

		return id === entry.id ? entry : { ...entry, id };
	});
};

type ProxyInput = {
	id?: string;
	name: string;
	url: string;
	username?: string;
	password?: string;
	clearPassword?: boolean;
};

const upsertProxy = (config: StoredConfig, input: ProxyInput): StoredConfig => {
	const name = input.name.trim();

	if (!name)
		throw userError("admin.proxyName", { field: "proxy.name" }, new Error("Proxy name is empty"));

	let url: URL;

	try {
		url = assertProxyUrl(input.url);
	} catch (error) {
		const key = userKey(error) ?? "admin.proxyUrl";

		throw userError(key, { field: "proxy.url" }, new Error("Proxy URL is invalid"));
	}

	const next = normalizeConfig(structuredClone(config));
	const existing = input.id ? findProxy(next, input.id) : undefined;

	if (input.id && !existing)
		throw userError("admin.proxyMissing");

	const stored: StoredProxy = {
		id: existing?.id ?? newId(),
		name,
		url: publicUrl(url.toString()),
		username: input.username?.trim() ?? existing?.username ?? "",
		password: keepSecret(input.password, input.clearPassword, existing?.password ?? "")
	};

	next.proxies = existing
		? next.proxies.map((proxy) =>
			(proxy.id === stored.id ? stored : proxy))
		: [...next.proxies, stored];

	assertProxyRefs(next, { kind: "proxy" });

	return next;
};

type UsqueInput = Omit<StoredUsque, "username" | "password" | "proxyId" | "registrationProxy"> & {
	registrationProxy?: string;
	username?: string;
	password?: string;
	clearAuth?: boolean;
};

const usquePort = (value: number | null): number | null => {
	if (value === null)
		return null;

	if (!Number.isInteger(value) || value < 1 || value > 65535)
		throw userError("usque.invalidPort");

	return value;
};

const usqueProxyUrl = (settings: StoredUsque): string =>
	`${settings.proxyType}://127.0.0.1:${settings.listenPort ?? (settings.proxyType === "http" ? 8000 : 1080)}`;

const saveUsque = (config: StoredConfig, input: UsqueInput): StoredConfig => {
	if (input.proxyType !== "http" && input.proxyType !== "socks5")
		throw userError("usque.invalidSettings");

	if (input.mode !== "standard" && input.mode !== "l4")
		throw userError("usque.invalidSettings");

	if (input.transport !== "h3" && input.transport !== "h2")
		throw userError("usque.invalidSettings");

	if (input.mode === "l4" && input.transport === "h2")
		throw userError("usque.l4Http2");

	const sni = input.sni.trim();
	const endpointAddress = input.endpointAddress.trim();

	if (sni && (sni.length > 253 || !/^[a-zA-Z0-9.-]+$/.test(sni)))
		throw userError("usque.invalidSni");

	if (endpointAddress && isIP(endpointAddress) === 0)
		throw userError("usque.invalidEndpoint");

	const username = input.clearAuth ? "" : input.username?.trim() || config.usque.username;
	const password = input.clearAuth ? "" : input.password || config.usque.password;

	if (username.length > 255 || password.length > 255 || /[\r\n]/.test(username + password) || (!!username !== !!password))
		throw userError("usque.invalidAuth");

	let next = normalizeConfig(structuredClone(config));

	next.usque = {
		enabled: input.enabled,
		registrationProxy: input.registrationProxy ?? config.usque.registrationProxy,
		proxyType: input.proxyType,
		mode: input.mode,
		transport: input.transport,
		sni,
		endpointAddress,
		endpointPort: usquePort(input.endpointPort),
		listenPort: usquePort(input.listenPort),
		username,
		password,
		proxyId: config.usque.proxyId
	};

	resolveUsqueRegistrationProxy(next);
	assertProxyRefs(next, { kind: "usque" });

	if (next.usque.proxyId)
		next = upsertProxy(next, {
			id: next.usque.proxyId,
			name: "WARP",
			url: usqueProxyUrl(next.usque),
			username,
			password,
			clearPassword: !password
		});

	return next;
};

const addWarpProxy = (config: StoredConfig): StoredConfig => {
	if (config.proxies.some((proxy) =>
		proxy.name.trim().toLowerCase() === "warp" && proxy.id !== config.usque.proxyId))
		throw userError("usque.duplicateWarp");

	const next = upsertProxy(config, {
		id: config.usque.proxyId ?? undefined,
		name: "WARP",
		url: usqueProxyUrl(config.usque),
		username: config.usque.username,
		password: config.usque.password,
		clearPassword: !config.usque.password
	});

	next.usque.proxyId = config.usque.proxyId ?? next.proxies.at(-1)!.id;

	return next;
};

const removeWarpProxy = (config: StoredConfig): StoredConfig => {
	if (!config.usque.proxyId)
		return config;

	const next = deleteProxy(config, config.usque.proxyId);

	next.usque.proxyId = null;

	return next;
};

type HeaderInput = {
	name: string;
	value?: string;
	clear?: boolean;
};

type StreamerInput = {
	id?: string;
	name: string;
	baseUrl: string;
	headers?: HeaderInput[];
	kind?: StreamerKind;
	proxy?: ProxyRef;
	trustCredentials?: boolean;
};

const mergeHeaders = (existing: StoredHeader[], input: HeaderInput[] | undefined): StoredHeader[] => {
	if (input === undefined)
		return existing;

	if (input.length > 16)
		throw userError("admin.headerLimit");

	const seen = new Set<string>();
	const merged: StoredHeader[] = [];

	for (const header of input) {
		if (header.clear)
			continue;

		const name = header.name.trim();

		if (!HEADER_NAME.test(name) || BLOCKED_HEADERS.has(headerKey(name)))
			throw userError("admin.headerName");

		const key = headerKey(name);

		if (seen.has(key))
			throw userError("admin.headerDuplicate");

		seen.add(key);

		const previous = existing.find((item) =>
			headerKey(item.name) === key);

		const raw = header.value ?? "";
		const value = raw === "" ? (previous?.value ?? "") : raw;

		if (!value || /[\r\n]/.test(value) || value.length > 4096)
			throw userError("admin.headerValue");

		merged.push({ name, value });
	}

	return merged;
};

const upsertStreamer = (config: StoredConfig, input: StreamerInput): StoredConfig => {
	const name = input.name.trim();

	if (!name)
		throw userError("admin.streamerName", { field: "streamer.name" }, new Error("Streamer name is empty"));

	let url: URL;

	try {
		url = assertStreamerUrl(input.baseUrl);
	} catch (error) {
		const key = userKey(error) ?? "admin.streamerUrl";

		throw userError(key, { field: "streamer.baseUrl" }, new Error("Streamer base URL is invalid"));
	}

	const next = normalizeConfig(structuredClone(config));

	const existing = input.id
		? next.streamers.find((streamer) =>
			streamer.id === input.id)
		: undefined;

	if (input.id && !existing)
		throw userError("admin.streamerMissing");

	const kind = existing?.kind ?? (input.kind === "volna" ? "volna" : "ydls");

	if (kind === "volna") {
		if (url.search || url.hash)
			throw userError("admin.volnaUrl", { field: "streamer.baseUrl" }, new Error("Volna base URL contains a query string or fragment"));

		if (existing && new URL(existing.baseUrl).origin !== url.origin)
			throw userError("admin.volnaOrigin", { field: "streamer.baseUrl" }, new Error("Volna origin cannot change on an existing connection"));
	}

	const stored: StoredStreamer = {
		kind,
		proxy: input.proxy === undefined ? existing?.proxy ?? "direct" : asProxyRef(input.proxy),
		trustCredentials: kind === "volna" && (input.trustCredentials ?? existing?.trustCredentials ?? false),
		id: existing?.id ?? newId(),
		name,
		baseUrl: publicUrl(url.toString()),
		headers: mergeHeaders(existing?.headers ?? [], input.headers)
	};

	if (stored.headers.some((header) =>
		headerKey(header.name) === "x-spotify-token"))
		throw userError("admin.volnaSpotifyTokenHeader");

	if (kind === "volna" && stored.headers.some((header) =>
		headerKey(header.name) === "x-yandex-music-token"))
		throw userError("admin.volnaTokenHeader");

	next.streamers = existing
		? next.streamers.map((streamer) =>
			(streamer.id === stored.id ? stored : streamer))
		: [...next.streamers, stored];

	assertProxyRefs(next, { kind: "streamer", id: stored.id });

	return next;
};

const deleteProxy = (config: StoredConfig, id: string): StoredConfig => {
	assertProxyDeletable(config, id);

	const next = normalizeConfig(structuredClone(config));

	next.proxies = next.proxies.filter((proxy) =>
		proxy.id !== id);

	if (next.usque.proxyId === id)
		next.usque.proxyId = null;

	return next;
};

const deleteStreamer = (config: StoredConfig, id: string): StoredConfig => {
	assertStreamerDeletable(config, id);

	const next = normalizeConfig(structuredClone(config));

	next.streamers = next.streamers.filter((streamer) =>
		streamer.id !== id);

	return next;
};

type StreamingInput = {
	id?: string;
	mode: StreamMode;
	proxy: ProxyRef;
	streamerId?: string | null;
};

type ProviderInput = {
	id: MusicProviderId;
	enabled: boolean;
	proxy: ProxyRef;
	artworkProxy?: ArtworkProxyRef;
	streamingProxy?: ProxyRef;
	token?: string;
	clearToken?: boolean;
	clientId?: string;
	clientSecret?: string;
	clearClientSecret?: boolean;
	refreshToken?: string;
	clearRefreshToken?: boolean;
	streaming?: StreamingInput[] | null;
	metadataSource?: MetadataSource;
	localVolnaMatch?: boolean;
};

const saveGeneral = (
	config: StoredConfig,
	input: {
		bitrate: string;
		introEnabled?: boolean;
		searchPreviewsEnabled?: boolean;
		liveSearchEnabled?: boolean;
		searchResultLimit?: number;
		globalProxy: "direct" | string;
		globalMetadataSource?: GlobalMetadataSource;
		globalArtworkProxy?: "disabled" | "direct" | string;
		globalStreamingProxy?: "direct" | string;
		ytDlpCookies?: string;
		clearYtDlpCookies?: boolean;
	}
): StoredConfig => {
	const next = normalizeConfig(structuredClone(config));

	next.bitrate = assertBitrate(input.bitrate);

	if (input.introEnabled !== undefined)
		next.introEnabled = input.introEnabled;

	if (input.searchPreviewsEnabled !== undefined)
		next.searchPreviewsEnabled = input.searchPreviewsEnabled === true;

	if (input.liveSearchEnabled !== undefined)
		next.liveSearchEnabled = input.liveSearchEnabled === true;

	if (input.searchResultLimit !== undefined) {
		if (!isSearchResultLimit(input.searchResultLimit))
			throw userError("admin.invalidSearchResultLimit", { max: MAX_SEARCH_RESULT_LIMIT, field: "general.searchResultLimit" }, new Error(`Search result limit must be an integer from 1 to ${MAX_SEARCH_RESULT_LIMIT}`));

		next.searchResultLimit = input.searchResultLimit;
	}

	next.globalProxy = input.globalProxy;

	if (input.globalMetadataSource !== undefined) {
		const source = normalizeMetadataSource(input.globalMetadataSource);

		next.globalMetadataSource = source === "inherit" ? "provider" : source;
	}

	if (input.globalArtworkProxy !== undefined)
		next.globalArtworkProxy = input.globalArtworkProxy;

	if (input.globalStreamingProxy !== undefined)
		next.globalStreamingProxy = input.globalStreamingProxy;

	if (input.clearYtDlpCookies)
		next.ytDlpCookies = "";
	else if (input.ytDlpCookies?.trim()) {
		const cookies = input.ytDlpCookies.replace(/\r\n/g, "\n");

		if (cookies.length > 1024 * 1024 || !/^# (?:Netscape )?HTTP Cookie File(?:\n|\r?\n)/.test(cookies))
			throw userError("admin.invalidYtDlpCookies", { field: "general.ytDlpCookies" }, new Error("yt-dlp cookies are not a Netscape cookie file"));

		next.ytDlpCookies = cookies;
	}

	assertProxyRefs(next, { kind: "general" });

	return next;
};

const saveProvider = (config: StoredConfig, input: ProviderInput): StoredConfig => {
	const next = normalizeConfig(structuredClone(config));
	const current = next.providers[input.id];

	current.enabled = input.enabled;

	if (input.metadataSource !== undefined)
		current.metadataSource = normalizeMetadataSource(input.metadataSource);

	current.proxy = input.proxy;

	if (input.artworkProxy !== undefined)
		current.artworkProxy = input.artworkProxy;

	if (input.streamingProxy !== undefined)
		current.streamingProxy = asProxyRef(input.streamingProxy);

	if (input.id === "yandex")
		current.token = keepSecret(input.token, input.clearToken, current.token);

	if (input.id === "spotify") {
		if (input.clientId !== undefined)
			current.clientId = input.clientId.trim();

		current.clientSecret = keepSecret(input.clientSecret, input.clearClientSecret, current.clientSecret);
		current.refreshToken = keepSecret(input.refreshToken, input.clearRefreshToken, current.refreshToken);

		if (input.localVolnaMatch !== undefined)
			current.localVolnaMatch = input.localVolnaMatch === true;
	}

	current.streaming
		= input.streaming === null || input.streaming === undefined
			? input.streaming === null
				? null
				: current.streaming
			: input.streaming.map((entry) => {
				if (!supportsStreamingMode(input.id, entry.mode))
					throw userError("admin.modeUnsupported");

				return {
					id: entry.id?.trim() || newId(),
					mode: entry.mode,
					proxy: streamingProxyRef(entry.proxy, entry.mode),
					streamerId: entry.mode === "ydls" || entry.mode === "volna" ? entry.streamerId?.trim() || null : null
				};
			});

	if (current.streaming)
		current.streaming = uniqueStreamingIds(current.streaming);

	assertProxyRefs(next, { kind: "provider", id: input.id });

	return next;
};

const requireAdmin = (allowed: boolean): void => {
	if (!allowed)
		throw userError("admin.forbidden");
};

type StreamingPlan = {
	id: string;
	mode: StreamMode;
	proxy: EffectiveProxy;
	mediaUrl: string;
	streamer: StoredStreamer | null;
};

const plansFor = (
	config: StoredConfig,
	provider: MusicProviderId,
	mediaUrl: string
): StreamingPlan[] =>
	streamingEntries(config, provider).map((entry) =>
		({
			id: entry.id,
			mode: entry.mode,
			proxy: resolveEntryProxy(config, provider, entry),
			mediaUrl,
			streamer: entry.mode === "ydls" || entry.mode === "volna"
				? findStreamer(config, entry.streamerId, entry.mode)
				: null
		}));

export type {
	ArtworkProxyRef,
	EffectiveProxy,
	LegacySettings,
	ProxyProtocol,
	MusicProviderId,
	ProviderInput,
	ProxyInput,
	PublicConfig,
	PublicArtworkEffective,
	PublicEffective,
	StoredConfig,
	StoredProxy,
	StoredStreamer,
	StoredUsque,
	StreamerInput,
	StreamingPlan,
	UsqueInput
};
export {
	applyLegacy,
	assertProxyRefs,
	assertVolnaTrust,
	findStreamer,
	addWarpProxy,
	availability,
	defaultConfig,
	deleteProxy,
	deleteStreamer,
	effectiveProxy,
	normalizeConfig,
	plansFor,
	providerAvailable,
	proxyEndpoint,
	publicConfig,
	removeWarpProxy,
	requireAdmin,
	resolveEntryProxy,
	resolveGlobal,
	resolveMetadataProxy,
	resolveStreamingProxy,
	resolveGlobalStreamingProxy,
	resolveMetadataStreamerIds,
	resolveArtworkProxy,
	resolveInstanceProxy,
	resolveUsqueRegistrationProxy,
	saveGeneral,
	saveProvider,
	saveUsque,
	usqueProxyUrl,
	upsertProxy,
	uniqueStreamingIds,
	upsertStreamer
};
