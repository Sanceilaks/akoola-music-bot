import { parseUserText, userError } from "../../i18n/text";
import { findStreamer, resolveInstanceProxy, type StoredConfig } from "../config/model";
import { readVolnaMetadata, readVolnaSearch } from "../net/volna";
import { classifyQuery } from "../yandex";
import { profileLikesUrl } from "./soundcloud";
import { parseSpotifyUrl } from "./spotify";
import { parseYouTubeUrl } from "./youtube";
import { blankTrack, type LoadedTracks, type MusicSourceId, type PlayableTrack } from "./types";

const VOLNA_SEARCH_SOURCE: Record<MusicSourceId, string> = {
	youtube: "youtube",
	spotify: "spotify",
	soundcloud: "soundcloud",
	yandex: "yandex-music"
};

const SEARCH_QUERY_BYTES = 512;

const httpUrl = (raw: string): URL | null => {
	try {
		const url = new URL(raw);

		return /^(https?):$/.test(url.protocol) && !url.username && !url.password ? url : null;
	} catch {
		return null;
	}
};

const youtubeAlbumBrowseUrl = (url: URL): string | null => {
	if (!["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"].includes(url.hostname))
		return null;

	const parts = url.pathname.split("/").filter(Boolean);

	if (parts[0] !== "browse" || !parts[1] || parts.length !== 2)
		return null;

	const id = parts[1].startsWith("VL") ? parts[1].slice(2) : parts[1];
	const token = /^[\w-]{1,128}$/.test(id);

	const album = token && (
		(id.startsWith("MPREb_") && id.length > "MPREb_".length)
		|| (id.startsWith("OLAK5uy_") && id.length > "OLAK5uy_".length)
	);

	return album ? url.href : null;
};

const soundCloudLink = (url: URL): boolean => {
	const parts = url.pathname.split("/").filter(Boolean);

	if (["w.soundcloud.com", "player.soundcloud.com", "p.soundcloud.com"].includes(url.hostname)) {
		const inner = httpUrl(url.searchParams.get("url") ?? "");

		return !!inner && !["w.soundcloud.com", "player.soundcloud.com", "p.soundcloud.com"].includes(inner.hostname)
			&& soundCloudLink(inner);
	}

	if (["api.soundcloud.com", "api-v2.soundcloud.com"].includes(url.hostname))
		return parts.length === 2 && ["tracks", "playlists"].includes(parts[0] ?? "");

	if (url.hostname === "on.soundcloud.com" || url.hostname === "snd.sc" || url.hostname === "www.snd.sc")
		return parts.length === 1;

	return ["soundcloud.com", "www.soundcloud.com", "m.soundcloud.com"].includes(url.hostname)
		&& parts.length >= 2 && !["stations", "discover"].includes(parts[0] ?? "")
		&& !["tracks", "albums", "likes", "reposts", "spotlight", "comments"].includes(parts[1] ?? "")
		&& (parts[1] === "sets" ? parts.length >= 3 : parts.length <= 3);
};

const soundCloudProfileFeed = (url: URL): boolean => {
	if (!["soundcloud.com", "www.soundcloud.com", "m.soundcloud.com"].includes(url.hostname))
		return false;

	const parts = url.pathname.split("/").filter(Boolean);

	return parts.length === 2
		&& !!parts[0]
		&& ["tracks", "albums", "reposts", "spotlight"].includes(parts[1] ?? "");
};

const volnaMetadataUrl = (provider: MusicSourceId, query: string): string | null => {
	if (provider === "spotify") {
		const target = parseSpotifyUrl(query);

		return target
			? `https://open.spotify.com/${target.kind}/${encodeURIComponent(target.id)}`
			: null;
	}

	const url = httpUrl(query.trim());

	if (!url)
		return null;

	url.hash = "";

	if (provider === "youtube") {
		const browse = youtubeAlbumBrowseUrl(url);

		if (browse)
			return browse;

		const target = parseYouTubeUrl(url.href);

		if (!target || target.kind === "album")
			return null;

		const list = url.searchParams.get("list");

		if (list)
			return `https://www.youtube.com/playlist?list=${encodeURIComponent(list)}`;

		return target.kind === "video" ? `https://www.youtube.com/watch?v=${encodeURIComponent(target.id)}` : null;
	}

	if (provider === "soundcloud")
		return profileLikesUrl(url.href)
			?? (soundCloudProfileFeed(url) || soundCloudLink(url) ? url.href : null);

	const target = classifyQuery(url.href);

	if (target.kind === "album")
		return `https://music.yandex.ru/album/${target.albumId}`;

	if (target.kind === "track")
		return target.albumId
			? `https://music.yandex.ru/album/${target.albumId}/track/${target.trackId}`
			: `https://music.yandex.ru/track/${target.trackId}`;

	if (target.kind === "playlist")
		return `https://music.yandex.ru/users/${encodeURIComponent(target.owner)}/playlists/${target.playlistKind}`;

	if (target.kind === "playlistUuid")
		return `https://music.yandex.ru/playlists/${encodeURIComponent(target.uuid)}`;

	return null;
};

const stringField = (value: unknown): string =>
	typeof value === "string" ? value.trim() : "";

const trackUrl = (provider: MusicSourceId, id: string, requested: URL, collection: boolean): string => {
	if (provider === "youtube")
		return `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`;

	if (provider === "spotify")
		return `https://open.spotify.com/track/${encodeURIComponent(id)}`;

	if (provider === "yandex") {
		const target = classifyQuery(requested.href);

		if (target.kind === "album")
			return `https://music.yandex.ru/album/${target.albumId}/track/${id}`;

		return collection ? `https://music.yandex.ru/track/${encodeURIComponent(id)}` : requested.href;
	}

	if (!collection)
		return requested.href;

	const soundCloudId = id.replace(/^soundcloud:tracks:/, "");
	const url = new URL(`https://api.soundcloud.com/tracks/${soundCloudId}`);
	const embedded = httpUrl(requested.searchParams.get("url") ?? "");
	const privatePath = /^\/[^/]+\/sets\/[^/]+\/(s-[\w-]+)\/?$/.exec((embedded ?? requested).pathname);
	const secret = requested.searchParams.get("secret_token") ?? embedded?.searchParams.get("secret_token") ?? privatePath?.[1];

	if (secret)
		url.searchParams.set("secret_token", secret);

	return url.href;
};

const ID_PATTERNS: Record<MusicSourceId, RegExp> = {
	youtube: /^[\w-]+$/,
	spotify: /^[a-z\d]+$/i,
	soundcloud: /^(?:soundcloud:tracks:)?\d+$/,
	yandex: /^\d+$/
};

const mapTrack = (value: unknown, provider: MusicSourceId, requested: URL, sourceKind: "link" | "playlist" | "album"): PlayableTrack => {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw userError("volna.metadataInvalid");

	const row = value as Record<string, unknown>;
	const source = stringField(row.source);
	const expected = provider === "yandex" ? "yandex-music" : provider;
	const id = stringField(row.id);

	if ((source && source !== expected) || !ID_PATTERNS[provider].test(id))
		throw userError("volna.metadataInvalid");

	const artist = stringField(row.artist);
	const title = stringField(row.title) || id;
	const duration = row.duration_ms;
	const album = provider === "yandex" && sourceKind === "album" ? classifyQuery(requested.href) : null;

	return blankTrack({
		sourceId: provider,
		trackId: album?.kind === "album" ? `${id}:${album.albumId}` : id,
		label: artist ? `${artist} — ${title}` : title,
		artists: artist ? [artist] : [],
		canonicalUrl: trackUrl(provider, id, requested, sourceKind !== "link"),
		coverUrl: httpUrl(stringField(row.artwork_url))?.href ?? null,
		durationSeconds: typeof duration === "number" && Number.isFinite(duration) && duration >= 0 ? duration / 1000 : null,
		source: sourceKind
	});
};

const searchCanonicalUrl = (provider: MusicSourceId, id: string, url: string): string => {
	const parsed = httpUrl(url);

	if (parsed)
		return parsed.href;

	if (provider === "youtube")
		return `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`;

	if (provider === "spotify")
		return `https://open.spotify.com/track/${encodeURIComponent(id)}`;

	if (provider === "yandex")
		return `https://music.yandex.ru/track/${encodeURIComponent(id)}`;

	return `https://api.soundcloud.com/tracks/${id.replace(/^soundcloud:tracks:/, "")}`;
};

const mapSearchTrack = (value: unknown, provider: MusicSourceId): PlayableTrack => {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw userError("volna.metadataInvalid");

	const row = value as Record<string, unknown>;
	const source = stringField(row.source);
	const expected = provider === "yandex" ? "yandex-music" : provider;
	const id = stringField(row.id);

	if ((source && source !== expected) || !ID_PATTERNS[provider].test(id))
		throw userError("volna.metadataInvalid");

	const artist = stringField(row.artist);
	const title = stringField(row.title) || id;
	const duration = row.duration_ms;
	const url = stringField(row.url);

	if (url && !httpUrl(url))
		throw userError("volna.metadataInvalid");

	return blankTrack({
		sourceId: provider,
		trackId: id,
		label: artist ? `${artist} — ${title}` : title,
		artists: artist ? [artist] : [],
		canonicalUrl: searchCanonicalUrl(provider, id, url),
		coverUrl: httpUrl(stringField(row.artwork_url))?.href ?? null,
		durationSeconds: typeof duration === "number" && Number.isFinite(duration) && duration >= 0 ? duration / 1000 : null,
		source: "search"
	});
};

const mapVolnaSearch = (value: unknown, provider: MusicSourceId): PlayableTrack[] => {
	if (!Array.isArray(value))
		throw userError("volna.metadataInvalid");

	return value.map((row) =>
		mapSearchTrack(row, provider));
};

const mapVolnaMetadata = (value: unknown, provider: MusicSourceId, url: string): LoadedTracks => {
	const requested = new URL(url);

	const album = provider === "spotify"
		? parseSpotifyUrl(url)?.kind === "album"
		: provider === "youtube"
			? requested.searchParams.get("list")?.startsWith("OLAK5uy_") === true
			|| youtubeAlbumBrowseUrl(requested) !== null
			: provider === "yandex" && classifyQuery(url).kind === "album";

	const collection = Array.isArray(value);

	if (album && !collection)
		throw userError("volna.metadataInvalid");

	const rows = collection ? value : [value];

	if (rows.length === 0)
		throw userError(album ? "album.empty" : "playlist.empty");

	const sourceKind = album ? "album" : collection ? "playlist" : "link";

	return { title: null, tracks: rows.map((row) =>
		mapTrack(row, provider, requested, sourceKind)) };
};

const resolveWithVolna = async (
	config: StoredConfig,
	provider: MusicSourceId,
	mediaUrl: string,
	connectionIds: string[]
): Promise<LoadedTracks> => {
	if (!config.providers[provider].enabled)
		throw userError("source.disabled");

	const servers = connectionIds.map((id) =>
		findStreamer(config, id, "volna"));

	if (!servers.length)
		throw userError("admin.streamerMissing");

	const requests = new AbortController();

	try {
		return await Promise.any(servers.map(async (server) => {
			const value = await readVolnaMetadata(server, resolveInstanceProxy(config, server, "metadata"), mediaUrl, { config, provider }, requests.signal);

			return mapVolnaMetadata(value, provider, mediaUrl);
		}));
	} catch (error) {
		if (error instanceof AggregateError) {
			const [primary] = error.errors;
			const parsed = primary instanceof Error ? parseUserText(primary.message) : null;

			const cause = new AggregateError(error.errors.map((failure, index) =>
				new Error(`Volna metadata server ${servers[index]?.id ?? index}`, { cause: failure })), "All selected Volna metadata servers failed");

			throw parsed
				? userError(parsed.key, parsed.params, cause)
				: new Error(primary instanceof Error ? primary.message : String(primary), { cause });
		}

		throw error;
	} finally {
		requests.abort();
	}
};

const emptySearch = new Error("empty-search");

const searchWithVolna = async (
	config: StoredConfig,
	provider: MusicSourceId,
	query: string,
	limit: number,
	connectionIds: string[],
	signal: AbortSignal
): Promise<PlayableTrack[]> => {
	if (!config.providers[provider].enabled)
		throw userError("source.disabled");

	if (new TextEncoder().encode(query).length > SEARCH_QUERY_BYTES)
		throw userError("query.tooLong");

	const servers = connectionIds.map((id) =>
		findStreamer(config, id, "volna"));

	if (!servers.length)
		throw userError("admin.streamerMissing");

	const requests = new AbortController();
	const cancelled = AbortSignal.any([signal, requests.signal]);

	try {
		return await Promise.any(servers.map(async (server) => {
			const proxy = resolveInstanceProxy(config, server, "metadata");

			try {
				const value = await readVolnaSearch(
					server,
					proxy,
					{ source: VOLNA_SEARCH_SOURCE[provider], query, limit },
					{ config, provider },
					cancelled
				);

				const tracks = mapVolnaSearch(value, provider);

				if (!tracks.length)
					throw emptySearch;

				return tracks.slice(0, limit);
			} catch (failure) {
				if (failure === emptySearch)
					throw failure;

				throw new Error(`Volna search server ${server.id} (provider ${provider}, proxy ${proxy.kind === "direct" ? "direct" : proxy.id})`, { cause: failure });
			}
		}));
	} catch (error) {
		if (signal.aborted)
			throw error;

		if (error instanceof AggregateError) {
			if (error.errors.some((failure) =>
				failure === emptySearch))
				throw userError("search.empty", { text: query });

			const [primary] = error.errors;
			const causeError = primary instanceof Error && primary.cause instanceof Error ? primary.cause : primary;
			const parsed = causeError instanceof Error ? parseUserText(causeError.message) : null;

			const cause = new AggregateError(error.errors, "All selected Volna search servers failed");

			throw parsed
				? userError(parsed.key, parsed.params, cause)
				: new Error(causeError instanceof Error ? causeError.message : String(causeError), { cause });
		}

		throw error;
	} finally {
		requests.abort();
	}
};

export { mapVolnaMetadata, mapVolnaSearch, resolveWithVolna, searchWithVolna, volnaMetadataUrl };
