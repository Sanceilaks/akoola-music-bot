import { Innertube, UniversalCache, YTNodes } from "youtubei.js";
import { resolveMetadataProxy, type StoredConfig } from "../config/model";
import { userError } from "../../i18n/text";
import { technicalDetail } from "../net/error-detail";
import { cancellableFetch, createFetch, metadataSignal, proxyKey } from "../net/fetch";
import { coreTitle, type Recording } from "../match/recording";
import { openProviderAudio } from "../stream/deliver";
import { blankTrack, type LoadedTracks, type MusicSource, type PlayableTrack, type PlaybackRuntime } from "./types";

const clients = new Map<string, Promise<Innertube>>();

const youtubeClient = (config: StoredConfig): Promise<Innertube> => {
	const proxy = resolveMetadataProxy(config, "youtube");
	const key = proxyKey(proxy);
	const existing = clients.get(key);

	if (existing)
		return existing;

	const created = Innertube.create({
		// youtubei.js types this as `typeof fetch`, which includes Bun's preconnect.
		// The library only calls the function. Requests still go through createFetch.
		fetch: cancellableFetch(createFetch(proxy)) as typeof fetch,
		generate_session_locally: true,
		retrieve_player: false,
		enable_session_cache: false,
		cache: new UniversalCache(false)
	});

	clients.set(key, created);
	created.catch(() => {
		clients.delete(key);
	});

	return created;
};

const clockSeconds = (text: string | undefined): number | null => {
	if (!text)
		return null;

	const parts = text.split(":").map((part) =>
		Number(part.trim()));

	if (parts.length < 2 || parts.some((part) =>
		!Number.isFinite(part)))
		return null;

	return parts.reduce((total, part) =>
		total * 60 + part, 0);
};

const asText = (value: unknown): string => {
	if (typeof value === "string")
		return value.trim();

	if (!value || typeof value !== "object")
		return "";

	if ("text" in value && typeof value.text === "string")
		return value.text.trim();

	const rendered = String(value);

	return rendered === "[object Object]" ? "" : rendered.trim();
};

const artwork = (thumbnails: { url?: string }[] | undefined): string | null => {
	const url = thumbnails?.find((thumb) =>
		thumb.url)?.url;

	return url ?? null;
};

const watchUrl = (id: string): string =>
	`https://www.youtube.com/watch?v=${id}`;

const trackFromVideo = (
	id: string,
	title: string,
	artists: string[],
	durationSeconds: number | null,
	coverUrl: string | null,
	origin: PlayableTrack["source"]
): PlayableTrack | null => {
	if (!id || !title)
		return null;

	return blankTrack({
		sourceId: "youtube",
		trackId: id,
		label: artists.length > 0 ? `${artists.join(", ")} — ${title}` : title,
		coverUrl,
		durationSeconds,
		source: origin,
		artists,
		canonicalUrl: watchUrl(id)
	});
};

const claimsYouTube = (query: string): boolean => {
	try {
		const url = new URL(query.trim());
		const host = url.hostname.toLowerCase();

		return host === "youtu.be" || host === "youtube.com" || host.endsWith(".youtube.com");
	} catch {
		return false;
	}
};

type YouTubeTarget
	= | { kind: "video"; id: string }
		| { kind: "playlist"; id: string }
		| { kind: "album"; id: string };

const parseYouTubeUrl = (raw: string): YouTubeTarget | null => {
	let url: URL;

	try {
		url = new URL(raw.trim());
	} catch {
		return null;
	}

	const host = url.hostname.toLowerCase();
	const music = host === "music.youtube.com";

	if (host === "youtu.be") {
		const id = url.pathname.split("/").filter(Boolean)[0] ?? "";

		return id ? { kind: "video", id } : null;
	}

	if (host !== "youtube.com" && !host.endsWith(".youtube.com"))
		return null;

	const video = url.searchParams.get("v");
	const list = url.searchParams.get("list");
	const parts = url.pathname.split("/").filter(Boolean);

	if (parts[0] === "shorts" && parts[1])
		return { kind: "video", id: parts[1] };

	if (parts[0] === "embed" && parts[1])
		return { kind: "video", id: parts[1] };

	if (parts[0] === "watch" && video)
		return { kind: "video", id: video };

	if (parts[0] === "playlist" && list)
		return { kind: "playlist", id: list };

	if (music && parts[0] === "browse" && parts[1])
		return { kind: "album", id: parts[1] };

	if (video)
		return { kind: "video", id: video };

	if (list)
		return { kind: "playlist", id: list };

	return null;
};

const requireEnabled = (runtime: PlaybackRuntime): void => {
	if (!runtime.config.providers.youtube.enabled)
		throw userError("source.disabled");
};

const searchTracks = async (runtime: PlaybackRuntime, text: string, limit: number, signal?: AbortSignal): Promise<PlayableTrack[]> => {
	const yt = await youtubeClient(runtime.config);

	signal?.throwIfAborted();

	const results = await metadataSignal.run(signal, () =>
		yt.search(text, { type: "video" }));

	const videos = results.results.filter((item) =>
		item.type === "Video").slice(0, limit);

	if (!videos.length)
		throw userError("search.empty", { text });

	const tracks = videos.flatMap((video) => {
		const selected = video as typeof video & {
			video_id: string;
			title: unknown;
			author?: { name?: string };
			length_text?: unknown;
			thumbnails?: { url?: string }[];
		};

		const artists = selected.author?.name ? [selected.author.name] : [];

		const track = trackFromVideo(
			selected.video_id,
			asText(selected.title),
			artists,
			clockSeconds(asText(selected.length_text)),
			artwork(selected.thumbnails),
			"search"
		);

		return track ? [track] : [];
	});

	if (!tracks.length)
		throw userError("search.unavailable", { text });

	return tracks;
};

const trackFromInfo = (
	info: {
		basic_info: {
			id?: string;
			title?: string;
			author?: string;
			duration?: number;
			thumbnail?: { url?: string }[];
		};
	},
	id: string
): PlayableTrack | null => {
	const basic = info.basic_info;

	return trackFromVideo(
		basic.id || id,
		basic.title?.trim() || "",
		basic.author ? [basic.author] : [],
		typeof basic.duration === "number" ? basic.duration : null,
		artwork(basic.thumbnail),
		"link"
	);
};

const videoById = async (
	runtime: PlaybackRuntime,
	id: string
): Promise<PlayableTrack> => {
	const yt = await youtubeClient(runtime.config);

	// Innertube often marks a public video LOGIN_REQUIRED or UNPLAYABLE. Audio
	// still comes from yt-dlp or YDLS, so that status does not reject the link.
	let failure = "";
	const failures: unknown[] = [];

	try {
		const track = trackFromInfo(await yt.getBasicInfo(id), id);

		if (track)
			return track;
	} catch (error) {
		if (error instanceof Error && "userKey" in error)
			throw error;

		failure = technicalDetail(error) || failure;
		failures.push(error);
	}

	try {
		const track = trackFromInfo(await yt.music.getInfo(id), id);

		if (track)
			return track;
	} catch (error) {
		if (error instanceof Error && "userKey" in error)
			throw error;

		failure = technicalDetail(error) || failure;
		failures.push(error);
	}

	throw userError("track.linkMissing", failure ? { detail: failure } : {}, failures.length ? new AggregateError(failures, "YouTube metadata attempts failed") : undefined);
};

const collectPlaylist = async (runtime: PlaybackRuntime, id: string): Promise<LoadedTracks> => {
	const yt = await youtubeClient(runtime.config);
	let page = await yt.getPlaylist(id);
	const tracks: PlayableTrack[] = [];
	let pages = 0;

	while (pages < 30 && tracks.length < 500) {
		for (const item of page.items) {
			if (item.type !== "PlaylistVideo")
				continue;

			const row = item as typeof item & {
				id: string;
				title: unknown;
				author?: { name?: string };
				duration?: { seconds?: number };
			};

			const track = trackFromVideo(
				row.id,
				asText(row.title),
				row.author?.name ? [row.author.name] : [],
				typeof row.duration?.seconds === "number" ? row.duration.seconds : null,
				null,
				"playlist"
			);

			if (track)
				tracks.push(track);
		}

		if (!page.has_continuation)
			break;

		page = await page.getContinuation();
		pages += 1;
	}

	if (tracks.length === 0) {
		const title = page.info.title?.trim() || null;

		throw title ? userError("playlist.emptyTitled", { title }) : userError("playlist.empty");
	}

	return { title: page.info.title?.trim() || null, tracks };
};

const musicItem = (
	item: {
		id?: string;
		title?: string;
		artists?: { name: string }[];
		album?: { name: string };
		duration?: { seconds: number };
		thumbnails?: { url?: string }[];
	},
	origin: PlayableTrack["source"]
): PlayableTrack | null =>
	trackFromVideo(
		item.id ?? "",
		item.title?.trim() ?? "",
		(item.artists ?? []).map((artist) =>
			artist.name).filter(Boolean),
		item.duration?.seconds ?? null,
		artwork(item.thumbnails),
		origin
	);

const collectMusicList = async (
	runtime: PlaybackRuntime,
	kind: "playlist" | "album",
	id: string
): Promise<LoadedTracks> => {
	const yt = await youtubeClient(runtime.config);
	const page = kind === "album" ? await yt.music.getAlbum(id) : await yt.music.getPlaylist(id);
	const tracks: PlayableTrack[] = [];
	const contents = "items" in page ? page.items : page.contents;

	for (const item of contents ?? []) {
		if (!("item_type" in item))
			continue;

		if (item.item_type !== "song" && item.item_type !== "video")
			continue;

		const track = musicItem(item, kind);

		if (track)
			tracks.push(track);
	}

	let current = page;
	let pages = 0;

	while ("has_continuation" in current && current.has_continuation && pages < 30) {
		if (!("getContinuation" in current))
			break;

		current = await current.getContinuation();
		pages += 1;

		for (const item of current.items ?? []) {
			if (!("item_type" in item))
				continue;

			if (item.item_type !== "song" && item.item_type !== "video")
				continue;

			const track = musicItem(item, kind);

			if (track)
				tracks.push(track);
		}
	}

	if (tracks.length === 0)
		throw kind === "album" ? userError("album.empty") : userError("playlist.empty");

	return { title: null, tracks };
};

const searchSongItems = async (
	config: StoredConfig,
	query: string
): Promise<{ id: string; recording: Recording }[]> => {
	const yt = await youtubeClient(config);
	const results = await yt.music.search(query, { type: "song" });

	const shelves = results.contents?.filterType(YTNodes.MusicShelf) ?? [];
	const seen = new Set<string>();

	return shelves.flatMap((shelf) =>
		shelf.contents.flatMap((item) => {
			if (item.item_type !== "song")
				return [];

			if (!item.title || !item.id || seen.has(item.id))
				return [];

			seen.add(item.id);

			return [
				{
					id: item.id,
					recording: {
						title: item.title,
						artists: (item.artists ?? []).map((artist) =>
							artist.name),
						durationSeconds: item.duration?.seconds ?? null,
						album: item.album?.name ?? null,
						isrc: null
					}
				}
			];
		})
	);
};

const searchVideoItems = async (
	config: StoredConfig,
	query: string
): Promise<{ id: string; recording: Recording }[]> => {
	const yt = await youtubeClient(config);
	const results = await yt.search(query, { type: "video" });

	return results.results.filterType(YTNodes.Video).flatMap((video) => {
		const rawTitle = asText(video.title);
		const duration = video.duration.seconds;

		if (!video.video_id || !rawTitle || duration <= 0)
			return [];

		const cleaned = coreTitle(rawTitle);
		const separator = /\s+[-–—]\s+/.exec(cleaned);

		const channel = video.author?.name
			?.replace(/\s*-\s*Topic$/i, "")
			.replace(/vevo$/i, "")
			.replace(/\s+official$/i, "")
			.trim();

		const artist = separator
			? cleaned.slice(0, separator.index).trim()
			: channel;

		const title = separator
			? coreTitle(cleaned.slice(separator.index + separator[0].length))
			: cleaned;

		return [
			{
				id: video.video_id,
				recording: {
					title,
					artists: artist ? [artist] : [],
					durationSeconds: duration,
					album: null,
					isrc: null
				}
			}
		];
	});
};

const searchSongs = async (config: StoredConfig, query: string): Promise<Recording[]> =>
	(await searchSongItems(config, query)).map((item) =>
		item.recording);

const youtubeSource: MusicSource = {
	id: "youtube",
	claim: claimsYouTube,
	resolve: async (query, runtime, searchLimit = 1, signal) => {
		requireEnabled(runtime);

		const target = parseYouTubeUrl(query);

		try {
			if (!target)
				return { title: null, tracks: await searchTracks(runtime, query.trim(), searchLimit, signal) };

			if (target.kind === "video")
				return { title: null, tracks: [await videoById(runtime, target.id)] };

			if (target.kind === "album")
				return collectMusicList(runtime, "album", target.id);

			const music = /music\.youtube\.com/i.test(query);

			return music
				? collectMusicList(runtime, "playlist", target.id)
				: collectPlaylist(runtime, target.id);
		} catch (error) {
			if (error instanceof Error && "userKey" in error)
				throw error;

			const detail = technicalDetail(error);

			throw userError("youtube.failed", detail ? { detail } : {}, error);
		}
	},
	openAudio: (track, runtime, signal, log) => {
		requireEnabled(runtime);

		const media = track.canonicalUrl || watchUrl(track.trackId);

		return openProviderAudio(runtime.config, "youtube", media, signal, log, { startDeadline: runtime.startDeadline });
	}
};

export {
	claimsYouTube,
	parseYouTubeUrl,
	searchSongItems,
	searchSongs,
	searchVideoItems,
	youtubeClient,
	youtubeSource
};
