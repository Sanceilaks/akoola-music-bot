import type { MusicProviderId, StreamMode, StreamerKind } from "./streaming";
import type { GlobalMetadataSource, MetadataSource } from "./metadata";

type MusicSourceId = MusicProviderId;
type RepeatMode = "off" | "track" | "queue";

type PlayerQueueEntry = {
	id: string;
	position: number;
	label: string;
	url: string | null;
	provider: MusicSourceId | "local";
	youtubeMusic: boolean;
	invokerUserId: number;
};

type UserText = {
	key: string;
	params?: Record<string, string | number>;
};

type DiagnosticStep = {
	ok: boolean;
	title: UserText;
	lines: UserText[];
};

type DiagnosticStepId = "disabled" | "connection" | "auth" | "api" | "match" | "stream";

type PlayerStateSnapshot = {
	currentSong: string | null;
	currentTrackUrl: string | null;
	currentProvider: MusicSourceId | "local" | null;
	currentLabelKey: string | null;
	currentPreview: boolean;
	currentInvokerUserId: number | null;
	currentThumbnailUrl: string | null;
	streamActive: boolean;
	streamStarting: boolean;
	paused: boolean;
	pausedAtEpochMs: number | null;
	playbackStartedAtEpochMs: number | null;
	currentTrackDurationSeconds: number | null;
	currentSeekable: boolean;
	shuffle: boolean;
	repeat: RepeatMode;
	queue: PlayerQueueEntry[];
	playbackError: UserText | null;
};

type PlayerActionResponse = {
	message: UserText;
	title: string | null;
	player: PlayerStateSnapshot;
};

type ProxyRef = "inherit" | "direct" | string;
type ArtworkProxyRef = "inherit" | "disabled" | "direct" | string;

type PublicEffective
	= | { kind: "direct" }
		| { kind: "proxy"; id: string; name: string };

type StreamerCheckResult = {
	ok: boolean;
	message: UserText;
	checks: {
		route: "metadata" | "streaming" | "both";
		proxy: PublicEffective;
		ok: boolean;
		message: UserText;
	}[];
};

type PublicArtworkEffective = PublicEffective | { kind: "disabled" };

export type PublicStreaming = {
	id: string;
	mode: StreamMode;
	proxy: ProxyRef;
	streamerId: string | null;
	effective: PublicEffective;
};

type PublicProvider = {
	id: MusicSourceId;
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
	metadataSource: MetadataSource;
	localVolnaMatch: boolean;
	streamingModes: StreamMode[];
	defaultStreamingMode: StreamMode;
	streaming: PublicStreaming[] | null;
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
	usque: {
		enabled: boolean;
		registrationProxy: string;
		proxyType: "http" | "socks5";
		mode: "standard" | "l4";
		transport: "h3" | "h2";
		sni: string;
		endpointAddress: string;
		endpointPort: number | null;
		listenPort: number | null;
		proxyId: string | null;
		authConfigured: boolean;
	};
	globalEffective: PublicEffective;
	globalArtworkEffective: PublicArtworkEffective;
	globalStreamingEffective: PublicEffective;
	proxies: {
		id: string;
		name: string;
		protocol: "http" | "https" | "socks5";
		passwordConfigured: boolean;
	}[];
	streamers: {
		id: string;
		name: string;
		baseUrl: string;
		headers: { name: string }[];
		kind: StreamerKind;
		proxy: ProxyRef;
		metadataEffective: PublicEffective | null;
		streamingEffective: PublicEffective;
		trustCredentials: boolean;
	}[];
	providers: PublicProvider[];
};

type AdminResult = { config: PublicConfig };

type SettingsImportPreview = {
	id: string;
	createdAt: string;
	pluginVersion: string;
	includesSecrets: boolean;
	proxies: number;
	streamers: number;
};

type UsqueStatus = {
	installed: boolean;
	version: string | null;
	registered: boolean;
	process: "stopped" | "running" | "restarting";
	connection: "unknown" | "connected" | "disconnected";
	downloading: boolean;
	supportsHttp2: boolean;
	supportsSni: boolean;
};

type ProviderAvailability = Record<MusicSourceId, boolean>;

type SearchResult = {
	id: string;
	provider: MusicSourceId;
	label: string;
	durationSeconds: number | null;
};

type TSharkord = {
	actions: {
		getBackupAccess: { payload: void; response: { owner: boolean } };
		exportSettings: {
			payload: { includeSecrets: boolean; password?: string };
			response: { data: string; filename: string };
		};
		previewSettingsImport: {
			payload: { data: string; password?: string };
			response: SettingsImportPreview;
		};
		importSettings: { payload: { id: string }; response: { applied: true } };
		getPlayerState: {
			payload: { channelId: number };
			response: PlayerStateSnapshot;
		};
		getProviderAvailability: {
			payload: void;
			response: ProviderAvailability;
		};
		getAdminConfig: {
			payload: void;
			response: PublicConfig;
		};
		getUsqueStatus: { payload: void; response: UsqueStatus };
		saveUsque: {
			payload: Omit<PublicConfig["usque"], "proxyId" | "authConfigured"> & {
				username?: string;
				password?: string;
				clearAuth?: boolean;
			};
			response: AdminResult;
		};
		testUsque: { payload: void; response: { ok: boolean; message: UserText } };
		addWarpProxy: { payload: void; response: AdminResult };
		registerUsque: { payload: void; response: { message: UserText; status: UsqueStatus } };
		unregisterUsque: { payload: void; response: { message: UserText; status: UsqueStatus } };
		uninstallUsque: { payload: { confirm: boolean }; response: { message: UserText; status: UsqueStatus; config: PublicConfig } };
		saveGeneral: {
			payload: {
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
			};
			response: AdminResult;
		};
		saveProxy: {
			payload: {
				id?: string;
				name: string;
				url: string;
				username?: string;
				password?: string;
				clearPassword?: boolean;
			};
			response: AdminResult;
		};
		deleteProxy: {
			payload: { id: string };
			response: AdminResult;
		};
		testProxy: {
			payload: { id: string };
			response: { ok: boolean; message: UserText };
		};
		saveStreamer: {
			payload: {
				id?: string;
				name: string;
				baseUrl: string;
				headers?: { name: string; value?: string; clear?: boolean }[];
				kind?: StreamerKind;
				proxy?: ProxyRef;
				trustCredentials?: boolean;
			};
			response: AdminResult;
		};
		deleteStreamer: {
			payload: { id: string };
			response: AdminResult;
		};
		testStreamer: {
			payload: { id: string };
			response: StreamerCheckResult;
		};
		runDiagnostic: {
			payload: {
				provider: MusicSourceId;
				step: DiagnosticStepId;
				mediaUrl?: string | null;
				trackId?: string | null;
			};
			response: {
				step: DiagnosticStep;
				mediaUrl: string | null;
				trackId: string | null;
			};
		};
		saveSource: {
			payload: {
				id: MusicSourceId;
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
				metadataSource?: MetadataSource;
				localVolnaMatch?: boolean;
				streaming?: {
					id?: string;
					mode: StreamMode;
					proxy: ProxyRef;
					streamerId?: string | null;
				}[] | null;
			};
			response: AdminResult;
		};
		playMusic: {
			payload: { query: string; source?: MusicSourceId };
			response: PlayerActionResponse;
		};
		searchMusic: {
			payload: { query: string; source: MusicSourceId; requestId: string; live: boolean };
			response: { enabled: boolean; results: SearchResult[] };
		};
		cancelSearch: {
			payload: { requestId: string };
			response: void;
		};
		getSearchSettings: {
			payload: void;
			response: { enabled: boolean; live: boolean };
		};
		playSearchResult: {
			payload: { id: string };
			response: PlayerActionResponse;
		};
		removeQueueItem: {
			payload: { position: number };
			response: PlayerActionResponse;
		};
		setPlaybackMode: {
			payload: { shuffle?: boolean; repeat?: RepeatMode };
			response: PlayerActionResponse;
		};
		moveQueueItem: {
			payload: { id: string; beforeId: string | null };
			response: PlayerActionResponse;
		};
		nextMusic: {
			payload: void;
			response: PlayerActionResponse;
		};
		jumpToQueueItem: {
			payload: { position: number };
			response: PlayerActionResponse;
		};
		stopMusic: {
			payload: void;
			response: PlayerActionResponse;
		};
		pauseMusic: {
			payload: void;
			response: PlayerActionResponse;
		};
		seekMusic: {
			payload: { seconds: number };
			response: PlayerActionResponse;
		};
	};
	commands: {
		"update-ffmpeg": {
			args: void;
			response: string;
		};
		"update-yt-dlp": {
			args: void;
			response: string;
		};
		"update-usque": { args: void; response: string };
	};
	push: {
		channelId: number;
		player?: PlayerStateSnapshot;
	};
	userData: PluginUserData;
};

export type {
	AdminResult,
	DiagnosticStep,
	DiagnosticStepId,
	MusicSourceId,
	PlayerActionResponse,
	PlayerQueueEntry,
	PlayerStateSnapshot,
	RepeatMode,
	SearchResult,
	ProviderAvailability,
	PublicConfig,
	PublicProvider,
	StreamerCheckResult,
	TSharkord,
	UsqueStatus,
	UserText
};

type PluginUserData = {
	hideCredit?: boolean;
};
