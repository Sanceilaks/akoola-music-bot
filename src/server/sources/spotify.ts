import type { Album, SpotifyApi } from "@spotify/web-api-ts-sdk";
import { userError, type MessageParams } from "../../i18n/text";
import { technicalDetail } from "../net/error-detail";
import { metadataSignal } from "../net/fetch";
import {
	coreTitle,
	pickMatches,
	scoreRecording,
	type Recording
} from "../match/recording";
import { searchSongItems, searchVideoItems } from "./youtube";
import { requireSpotifyCredentials, spotifyClient } from "./spotify-auth";
import type { StreamLog } from "../stream/label";
import { openProviderAudio } from "../stream/deliver";
import { blankTrack, type MusicSource, type PlayableTrack, type PlaybackRuntime } from "./types";

const statusOf = (error: unknown): number | null => {
	if (!error || typeof error !== "object" || !("status" in error))
		return null;

	return typeof error.status === "number" ? error.status : null;
};

const explainSpotify = (error: unknown): Error => {
	if (error instanceof Error && "userKey" in error)
		return error;

	const detail = technicalDetail(error);
	const params: MessageParams = detail ? { detail } : {};
	const status = statusOf(error);

	if (status === 401 || status === 403)
		return userError("spotify.forbidden", params, error);

	if (status === 404)
		return userError("spotify.missing", params, error);

	return userError("spotify.failed", params, error);
};

type SpotifyTarget
	= | { kind: "track"; id: string }
		| { kind: "album"; id: string }
		| { kind: "playlist"; id: string };

const claimsSpotify = (query: string): boolean =>
	parseSpotifyUrl(query) !== null;

const parseSpotifyUrl = (raw: string): SpotifyTarget | null => {
	const trimmed = raw.trim();
	const uri = /^spotify:(track|album|playlist):([A-Za-z0-9]+)$/i.exec(trimmed);

	if (uri?.[1] && uri[2])
		return { kind: uri[1].toLowerCase() as SpotifyTarget["kind"], id: uri[2] };

	try {
		const url = new URL(trimmed);
		const host = url.hostname.toLowerCase();

		if (host !== "open.spotify.com" && !host.endsWith(".spotify.com"))
			return null;

		const parts = url.pathname.split("/").filter(Boolean);

		const kindIndex = parts.findIndex((part) =>
			part === "track" || part === "album" || part === "playlist");

		const kind = parts[kindIndex];
		const id = parts[kindIndex + 1];

		if (!kind || !id)
			return null;

		return { kind: kind as SpotifyTarget["kind"], id: id.split("?")[0] ?? id };
	} catch {
		return null;
	}
};

type SpotifyMeta = {
	id: string;
	name: string;
	duration_ms: number;
	artists: { name: string }[];
	external_urls?: { spotify?: string };
	album?: { name?: string; images?: { url: string }[] };
	external_ids?: { isrc?: string };
};

const fromTrack = (
	track: SpotifyMeta,
	origin: PlayableTrack["source"],
	albumName?: string | null
): PlayableTrack | null => {
	if (!track.id || !track.name)
		return null;

	const artists = track.artists.map((artist) =>
		artist.name).filter(Boolean);

	const album = albumName ?? track.album?.name ?? null;

	return blankTrack({
		sourceId: "spotify",
		trackId: track.id,
		label: artists.length > 0 ? `${artists.join(", ")} — ${track.name}` : track.name,
		title: track.name,
		coverUrl: track.album?.images?.[0]?.url ?? null,
		durationSeconds: Number.isFinite(track.duration_ms) ? Math.round(track.duration_ms / 1000) : null,
		source: origin,
		artists,
		album,
		isrc: track.external_ids?.isrc ?? null,
		canonicalUrl: track.external_urls?.spotify ?? `https://open.spotify.com/track/${track.id}`
	});
};

const titleOf = (track: PlayableTrack): string => {
	if (track.title?.trim())
		return track.title.trim();

	if (!track.artists.length)
		return track.label;

	const prefix = `${track.artists.join(", ")} — `;

	return track.label.startsWith(prefix) ? track.label.slice(prefix.length) : track.label;
};

const recordingOf = (track: PlayableTrack): Recording =>
	({
		title: titleOf(track),
		artists: track.artists,
		durationSeconds: track.durationSeconds,
		album: track.album,
		isrc: track.isrc
	});

const matchQuery = (track: PlayableTrack): string => {
	const requested = recordingOf(track);

	return [requested.artists[0], coreTitle(requested.title)].filter(Boolean).join(" ");
};

const MATCH_POLICY = "2";
const MATCH_CACHE_LIMIT = 256;
const matchCache = new Map<string, string[]>();

const matchCacheKey = (trackId: string): string =>
	`${MATCH_POLICY}:${trackId}`;

const cachedMatch = (trackId: string): string[] | null => {
	const urls = matchCache.get(matchCacheKey(trackId));

	return urls ? [...urls] : null;
};

const rememberMatch = (trackId: string, urls: string[]): void => {
	const key = matchCacheKey(trackId);

	matchCache.delete(key);
	matchCache.set(key, urls);

	if (matchCache.size <= MATCH_CACHE_LIMIT)
		return;

	const oldest = matchCache.keys().next().value;

	if (oldest)
		matchCache.delete(oldest);
};

const clearSpotifyMatchCache = (): void => {
	matchCache.clear();
};

const pageTracks = async (
	load: (offset: number) => Promise<{ items: SpotifyMeta[]; next: string | null }>,
	origin: PlayableTrack["source"],
	albumName: string | null,
	coverUrl: string | null
): Promise<PlayableTrack[]> => {
	const tracks: PlayableTrack[] = [];
	let offset = 0;

	for (let page = 0; page < 20 && tracks.length < 500; page += 1) {
		const result = await load(offset);

		const batch = result.items.flatMap((item) => {
			const playable = fromTrack(
				{
					id: item.id,
					name: item.name,
					duration_ms: item.duration_ms,
					artists: item.artists,
					external_urls: item.external_urls
				},
				origin,
				albumName
			);

			if (!playable)
				return [];

			return [{ ...playable, coverUrl: playable.coverUrl ?? coverUrl }];
		});

		tracks.push(...batch);

		if (!result.next || result.items.length === 0)
			break;

		offset += result.items.length;
	}

	return tracks;
};

const albumCover = (album: Album): string | null =>
	album.images[0]?.url ?? null;

const matchSpotifyAudio = async (
	track: PlayableTrack,
	runtime: PlaybackRuntime,
	signal: AbortSignal,
	log?: StreamLog
): Promise<string[]> => {
	const cached = cachedMatch(track.trackId);

	if (cached?.length)
		return cached;

	const requested = recordingOf(track);
	const query = matchQuery(track);

	const controller = new AbortController();
	const startup = AbortSignal.any([signal, controller.signal]);

	const find = async (name: string, search: typeof searchSongItems): Promise<string[]> => {
		startup.throwIfAborted();

		const songs = await metadataSignal.run(startup, () =>
			search(runtime.config, query)).catch((error: unknown) => {
			startup.throwIfAborted();

			const detail = technicalDetail(error) || `${name} search failed`;

			log?.error(`${name} search failed`, detail);

			throw userError("spotify.noMatch", { detail }, error);
		});

		startup.throwIfAborted();

		const indexes = pickMatches(
			requested,
			songs.map((song) =>
				song.recording)
		);

		if (indexes.length === 0) {
			const diagnostics = songs.slice(0, 10).map((song) =>
				({
					id: song.id,
					title: song.recording.title,
					artists: song.recording.artists,
					duration: song.recording.durationSeconds,
					score: scoreRecording(requested, song.recording)
				}));

			const lastFailure = songs.length === 0
				? `${name} returned no candidates`
				: `${name} returned no acceptable match`;

			log?.error(
				`Spotify matching: ${lastFailure}`,
				JSON.stringify({ requested, candidates: diagnostics })
			);

			throw userError("spotify.noMatch", { detail: lastFailure });
		}

		const urls = indexes.flatMap((index) => {
			const song = songs[index];

			return song ? [`https://www.youtube.com/watch?v=${song.id}`] : [];
		});

		if (urls.length === 0)
			throw userError("spotify.noMatch");

		return urls;
	};

	// Give Music a head start, but don't serialize a slow Music request and video search.
	const fallback = Promise.withResolvers<void>();

	const timer = setTimeout(() =>
		fallback.resolve(), 1500);

	const music = find("YouTube Music", searchSongItems);

	void music.catch(() =>
		fallback.resolve());

	try {
		const urls = await Promise.any([
			music,
			fallback.promise.then(() =>
				find("YouTube", searchVideoItems))
		]);

		signal.throwIfAborted();
		rememberMatch(track.trackId, urls);

		return urls;
	} catch (error) {
		if (signal.aborted)
			throw userError("stream.cancelled");

		throw error instanceof AggregateError ? error.errors[1] : error;
	} finally {
		clearTimeout(timer);
		controller.abort();
	}
};

const spotifySource: MusicSource = {
	id: "spotify",
	claim: claimsSpotify,
	resolve: async (query, runtime, searchLimit, signal) => {
		requireSpotifyCredentials(runtime.config);

		const api = spotifyClient(runtime.config);
		const target = parseSpotifyUrl(query);

		try {
			if (!target) {
				const requestLimit = Math.min(searchLimit ?? 5, 10) as NonNullable<Parameters<SpotifyApi["search"]>[3]>;

				const found = await metadataSignal.run(signal, () =>
					api.search(query.trim(), ["track"], undefined, requestLimit));

				const items = found.tracks.items.filter((item) =>
					item.id).slice(0, searchLimit ?? 1);

				const tracks = items.flatMap((item) => {
					const playable = fromTrack(item, "search");

					return playable ? [playable] : [];
				});

				if (!tracks.length)
					throw userError(items.length ? "search.unavailable" : "search.empty", { text: query.trim() });

				return { title: null, tracks };
			}

			if (target.kind === "track") {
				const track = await api.tracks.get(target.id);
				const playable = fromTrack(track, "link");

				if (!playable)
					throw userError("track.linkMissing");

				return { title: null, tracks: [playable] };
			}

			if (target.kind === "album") {
				const album = await api.albums.get(target.id);

				const tracks = await pageTracks(
					async (offset) => {
						const page = await api.albums.tracks(target.id, undefined, 50, offset);

						return { items: page.items, next: page.next };
					},
					"album",
					album.name,
					albumCover(album)
				);

				if (tracks.length === 0)
					throw userError("album.emptyTitled", { title: album.name });

				return { title: album.name, tracks };
			}

			const playlist = await api.playlists.getPlaylist(target.id);
			const tracks: PlayableTrack[] = [];
			let offset = 0;

			for (let page = 0; page < 20 && tracks.length < 500; page += 1) {
				const items = await api.playlists.getPlaylistItems(target.id, undefined, undefined, 50, offset);

				const batch = items.items.flatMap((item) => {
					const { track } = item;

					if (!track || track.type !== "track")
						return [];

					const playable = fromTrack(track, "playlist");

					return playable ? [playable] : [];
				});

				tracks.push(...batch);

				if (!items.next || items.items.length === 0)
					break;

				offset += items.items.length;
			}

			if (tracks.length === 0)
				throw playlist.name
					? userError("playlist.emptyTitled", { title: playlist.name })
					: userError("playlist.empty");

			return { title: playlist.name, tracks };
		} catch (error) {
			throw explainSpotify(error);
		}
	},

	openAudio: (track, runtime, signal, log) => {
		if (!runtime.config.providers.spotify.enabled)
			throw userError("source.disabled");

		const canonical = track.canonicalUrl ? parseSpotifyUrl(track.canonicalUrl) : null;

		const url = canonical?.kind === "track" && canonical.id === track.trackId
			&& track.canonicalUrl?.startsWith("https://open.spotify.com/")
			? track.canonicalUrl
			: `https://open.spotify.com/track/${encodeURIComponent(track.trackId)}`;

		let matchedUrls: Promise<string[]> | undefined;

		return openProviderAudio(runtime.config, "spotify", url, signal, log, {
			startDeadline: runtime.startDeadline,
			matchLegacyUrl: (child) =>
				matchedUrls ??= matchSpotifyAudio(track, runtime, child, log)
		});
	}
};

export {
	cachedMatch,
	claimsSpotify,
	clearSpotifyMatchCache,
	fromTrack,
	matchQuery,
	pageTracks,
	parseSpotifyUrl,
	recordingOf,
	rememberMatch,
	spotifySource
};
