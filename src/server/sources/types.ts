import type { StoredConfig } from "../config/model";
import type { EffectiveProxy } from "../config/model";
import type { StreamLog } from "../stream/label";
import type { ProxyFetch } from "../net/fetch";

type MusicSourceId = "youtube" | "spotify" | "soundcloud" | "yandex";

type PlayableOrigin = "search" | "link" | "playlist" | "album";

type PlayableTrack = {
	sourceId: MusicSourceId | "local";
	trackId: string;
	label: string;
	coverUrl: string | null;
	durationSeconds: number | null;
	source: PlayableOrigin;
	artists: string[];
	album: string | null;
	isrc: string | null;
	canonicalUrl: string | null;
	title?: string | null;
	youtubeMusic?: boolean;
};

type AudioBody = {
	stream: ReadableStream<Uint8Array>;
	cancel: () => void;
};

type AudioStreamInput = {
	kind: "hls";
	headers: Record<string, string>;
	proxy: EffectiveProxy;
};

type ResolvedAudio = {
	url: string;
	preview: boolean;
	decryptionKey: string | null;
	codec: string | null;
	route?: string | null;
	remove?: (() => Promise<void>) | null;
	body?: AudioBody | null;
	streamInput?: AudioStreamInput | null;
	fetchImpl?: ProxyFetch | null;
	reopen?: ((signal: AbortSignal) => Promise<ResolvedAudio>) | null;
};

type PlaybackRuntime = {
	startDeadline?: number;
	bitrate: string;
	config: StoredConfig;
};

type LoadedTracks = {
	title: string | null;
	tracks: PlayableTrack[];
};

type MusicSource = {
	id: MusicSourceId;
	claim: (query: string) => boolean;
	resolve: (query: string, runtime: PlaybackRuntime, searchLimit?: number, signal?: AbortSignal) => Promise<LoadedTracks>;
	openAudio: (
		track: PlayableTrack,
		runtime: PlaybackRuntime,
		signal: AbortSignal,
		log?: StreamLog
	) => Promise<ResolvedAudio>;
};

const blankTrack = (
	track: Omit<PlayableTrack, "artists" | "album" | "isrc" | "canonicalUrl">
		& Partial<Pick<PlayableTrack, "artists" | "album" | "isrc" | "canonicalUrl">>
): PlayableTrack =>
	({
		artists: [],
		album: null,
		isrc: null,
		canonicalUrl: null,
		...track
	});

export type {
	AudioBody,
	AudioStreamInput,
	LoadedTracks,
	MusicSource,
	MusicSourceId,
	PlayableOrigin,
	PlayableTrack,
	PlaybackRuntime,
	ResolvedAudio
};
export { blankTrack };
