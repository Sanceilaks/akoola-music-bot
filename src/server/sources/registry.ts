import { userError } from "../../i18n/text";
import { resolveMetadataStreamerIds } from "../config/model";
import type { StreamLog } from "../stream/label";
import type {
	LoadedTracks,
	MusicSource,
	MusicSourceId,
	PlayableTrack,
	PlaybackRuntime,
	ResolvedAudio
} from "./types";
import { spotifySource } from "./spotify";
import { soundcloudSource } from "./soundcloud";
import { yandexSource } from "./yandex";
import { youtubeSource } from "./youtube";
import { resolveWithVolna, searchWithVolna, volnaMetadataUrl } from "./volna";

const sources: MusicSource[] = [youtubeSource, spotifySource, soundcloudSource, yandexSource];

const isProvider = (value: string | undefined): value is MusicSourceId =>
	value === "youtube" || value === "spotify" || value === "soundcloud" || value === "yandex";

const selectSource = (query: string, sourceId: string | undefined): MusicSourceId => {
	const trimmed = query.trim();

	if (!trimmed)
		throw userError("query.required");

	const owner = sources.find((source) =>
		source.claim(trimmed));

	if (owner)
		return owner.id;

	if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed))
		throw userError("query.unknown");

	if (sourceId && !isProvider(sourceId))
		throw userError("source.unknown");

	return isProvider(sourceId) ? sourceId : "yandex";
};

const resolveMusic = async (
	query: string,
	sourceId: string | undefined,
	runtime: PlaybackRuntime,
	signal?: AbortSignal
): Promise<LoadedTracks> => {
	const id = selectSource(query, sourceId);

	const source = sources.find((candidate) =>
		candidate.id === id) ?? yandexSource;

	const connections = resolveMetadataStreamerIds(runtime.config, id);
	const mediaUrl = connections.length && source.claim(query) ? volnaMetadataUrl(id, query) : null;

	signal?.throwIfAborted();

	const loaded = await (mediaUrl
		? resolveWithVolna(runtime.config, id, mediaUrl, connections)
		: source.resolve(query, runtime, undefined, signal));

	if (id !== "youtube")
		return loaded;

	const youtubeMusic = !source.claim(query) || new URL(query.trim()).hostname === "music.youtube.com";

	return { ...loaded, tracks: loaded.tracks.map((track) =>
		({ ...track, youtubeMusic })) };
};

const searchMusic = async (
	query: string,
	sourceId: MusicSourceId,
	runtime: PlaybackRuntime,
	signal: AbortSignal
): Promise<PlayableTrack[]> => {
	const trimmed = query.trim();

	if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed))
		throw userError("query.unknown");

	const id = selectSource(trimmed, sourceId);

	const source = sources.find((candidate) =>
		candidate.id === id)!;

	const limit = runtime.config.searchResultLimit;
	const connections = resolveMetadataStreamerIds(runtime.config, id);

	signal.throwIfAborted();

	const tracks = connections.length
		? await searchWithVolna(runtime.config, id, trimmed, limit, connections, signal)
		: (await source.resolve(trimmed, runtime, limit, signal)).tracks;

	signal.throwIfAborted();

	return tracks.slice(0, limit).map((track) =>
		id === "youtube" ? { ...track, youtubeMusic: true } : track);
};

const openTrackAudio = async (
	track: PlayableTrack & { localFilePath?: string },
	runtime: PlaybackRuntime,
	signal: AbortSignal = new AbortController().signal,
	log?: StreamLog
): Promise<ResolvedAudio> => {
	if (track.localFilePath)
		return {
			url: track.localFilePath,
			preview: false,
			decryptionKey: null,
			codec: track.localFilePath.endsWith(".ogg") ? "ogg" : "mp3",
			route: "Local file",
			remove: null,
			body: null,
			reopen: null
		};

	const source = sources.find((candidate) =>
		candidate.id === track.sourceId);

	if (!source)
		throw userError("source.unknown");

	const audio = await source.openAudio(track, runtime, signal, log);

	return { ...audio, remove: audio.remove ?? null };
};

export { openTrackAudio, resolveMusic, searchMusic, selectSource };
