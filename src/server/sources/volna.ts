import { parseUserText, userError } from "../../i18n/text";
import { findStreamer, resolveInstanceProxy, type StoredConfig } from "../config/model";
import { readVolnaMetadata } from "../net/volna";
import { classifyQuery } from "../yandex";
import { parseSpotifyUrl } from "./spotify";
import { parseYouTubeUrl } from "./youtube";
import { blankTrack, type LoadedTracks, type MusicSourceId, type PlayableTrack } from "./types";

const httpUrl = (raw: string): URL | null => {
	try {
		const url = new URL(raw);

		return /^(https?):$/.test(url.protocol) && !url.username && !url.password ? url : null;
	} catch {
		return null;
	}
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

	if (url.hostname === "on.soundcloud.com")
		return parts.length === 1;

	return ["soundcloud.com", "www.soundcloud.com", "m.soundcloud.com"].includes(url.hostname)
		&& parts.length >= 2 && !["stations", "discover"].includes(parts[0] ?? "")
		&& !["tracks", "albums", "likes", "reposts", "spotlight", "comments"].includes(parts[1] ?? "")
		&& (parts[1] === "sets" ? parts.length >= 3 : parts.length <= 3);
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
		const target = parseYouTubeUrl(url.href);

		if (!target || target.kind === "album")
			return null;

		const list = url.searchParams.get("list");

		if (list)
			return `https://www.youtube.com/playlist?list=${encodeURIComponent(list)}`;

		return target.kind === "video" ? `https://www.youtube.com/watch?v=${encodeURIComponent(target.id)}` : null;
	}

	if (provider === "soundcloud")
		return soundCloudLink(url) ? url.href : null;

	const target = classifyQuery(url.href);

	if (target.kind === "album")
		return `https://music.yandex.ru/album/${target.albumId}`;

	if (target.kind === "track")
		return target.albumId
			? `https://music.yandex.ru/album/${target.albumId}/track/${target.trackId}`
			: `https://music.yandex.ru/track/${target.trackId}`;

	if (target.kind === "playlist")
		return `https://music.yandex.ru/users/${encodeURIComponent(target.owner)}/playlists/${target.playlistKind}`;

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

const mapVolnaMetadata = (value: unknown, provider: MusicSourceId, url: string): LoadedTracks => {
	const requested = new URL(url);

	const album = provider === "spotify"
		? parseSpotifyUrl(url)?.kind === "album"
		: provider === "youtube"
			? requested.searchParams.get("list")?.startsWith("OLAK5uy_") === true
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

export { mapVolnaMetadata, resolveWithVolna, volnaMetadataUrl };
