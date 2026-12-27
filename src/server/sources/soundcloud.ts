import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolveMetadataProxy } from "../config/model";
import { userError } from "../../i18n/text";
import { createFetch, type ProxyFetch } from "../net/fetch";
import { openProviderAudio } from "../stream/deliver";
import { childEnv } from "../stream/ytdlp";
import { resolveYtDlpAudio } from "../stream/ytdlp";
import { createCookieFile } from "../stream/cookies";
import { getYtDlpExecutable } from "../paths";
import { blankTrack, type LoadedTracks, type MusicSource, type PlayableTrack } from "./types";

const runFile = promisify(execFile);
const COLLECTION_LIMIT = 500;
const HYDRATION_BATCH_SIZE = 8;

const claimsSoundCloud = (query: string): boolean => {
	try {
		const url = new URL(query.trim());
		const host = url.hostname.toLowerCase();

		return (url.protocol === "https:" || url.protocol === "http:")
			&& (host === "soundcloud.com" || host.endsWith(".soundcloud.com") || host === "snd.sc");
	} catch {
		return false;
	}
};

const isShortUrl = (raw: string): boolean => {
	try {
		const host = new URL(raw).hostname.toLowerCase();

		return host === "on.soundcloud.com" || host === "snd.sc";
	} catch {
		return false;
	}
};

const expandShortUrl = async (raw: string, request: ProxyFetch): Promise<string> => {
	if (!isShortUrl(raw))
		return raw;

	let current = raw;

	for (let hop = 0; hop < 5; hop += 1) {
		let response: Response;

		try {
			response = await request(current, {
				method: "HEAD",
				redirect: "manual",
				signal: AbortSignal.timeout(8_000)
			});
		} catch {
			throw userError("soundcloud.failed");
		}

		await response.body?.cancel();

		const location = response.headers.get("location");

		if (response.status < 300 || response.status >= 400 || !location)
			break;

		let next: string;

		try {
			next = new URL(location, current).href;
		} catch {
			break;
		}

		if (!claimsSoundCloud(next) || new URL(next).protocol !== "https:")
			break;

		current = next;

		if (!isShortUrl(current))
			return current;
	}

	throw userError("soundcloud.failed");
};

type SoundCloudItem = {
	_type?: unknown;
	id?: unknown;
	title?: unknown;
	name?: unknown;
	track?: unknown;
	artist?: unknown;
	artists?: unknown;
	uploader?: unknown;
	thumbnail?: unknown;
	thumbnails?: unknown;
	url?: unknown;
	duration?: unknown;
	album_type?: unknown;
	webpage_url?: unknown;
	entries?: unknown;
};

const isItem = (value: unknown): value is SoundCloudItem =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const trimmed = (value: unknown): string =>
	typeof value === "string" ? value.trim() : "";

const itemUrl = (item: SoundCloudItem): string =>
	trimmed(item.webpage_url) || trimmed(item.url);

const isCollectionUrl = (raw: string): boolean => {
	try {
		const url = new URL(raw);

		if (url.protocol !== "https:" && url.protocol !== "http:")
			return false;

		const parts = url.pathname.split("/").filter(Boolean);

		return parts.length <= 1 || ["sets", "albums", "tracks", "likes", "reposts", "spotlight"].includes(parts[1] ?? "");
	} catch {
		return false;
	}
};

const profileLikesUrl = (raw: string): string | null => {
	const url = new URL(raw);
	const profile = /^\/([^/]+)(\/likes)?\/?$/.exec(url.pathname);
	const name = profile?.[1];

	if (!/^(?:(?:www|m)\.)?soundcloud\.com$/.test(url.hostname) || !name
		|| /^(?:charts|discover|search|stations|stream|upload|you)$/i.test(name))
		return null;

	if (profile[2])
		return raw;

	url.pathname = `/${name}/likes`;

	return url.href;
};

const artistNames = (item: SoundCloudItem): string[] => {
	const artists = Array.isArray(item.artists)
		? item.artists.map((artist) =>
			trimmed(isItem(artist) ? artist.name : artist)).filter(Boolean)
		: [];

	const artist = trimmed(item.artist) || trimmed(item.uploader);

	return artists.length > 0 ? artists : artist ? [artist] : [];
};

const trackFromItem = (item: SoundCloudItem, origin: PlayableTrack["source"]): PlayableTrack | null => {
	const url = itemUrl(item);
	const title = trimmed(item.track) || trimmed(item.title);

	if (!claimsSoundCloud(url) || isCollectionUrl(url) || !title)
		return null;

	const artists = artistNames(item);

	const thumbnail = trimmed(item.thumbnail)
		|| (Array.isArray(item.thumbnails)
			? trimmed(item.thumbnails.find((image) =>
				isItem(image) && trimmed(image.url))?.url)
			: "");

	const duration = typeof item.duration === "number" && Number.isFinite(item.duration)
		? Math.max(0, Math.round(item.duration))
		: null;

	return blankTrack({
		sourceId: "soundcloud",
		trackId: trimmed(item.id) || url,
		label: artists.length > 0 ? `${artists.join(", ")} — ${title}` : title,
		coverUrl: thumbnail || null,
		durationSeconds: duration,
		source: origin,
		artists,
		canonicalUrl: url
	});
};

type MetadataLoader = (url: string) => Promise<unknown>;

const tracksFromLikes = async (metadata: unknown, load: MetadataLoader): Promise<LoadedTracks> => {
	if (!isItem(metadata) || !Array.isArray(metadata.entries))
		throw userError("soundcloud.failed");

	const entries = metadata.entries.slice(0, COLLECTION_LIMIT);
	const tracks: PlayableTrack[] = [];
	const hydrated = new Map<string, Promise<PlayableTrack | null>>();

	const resolveTrack = async (entry: unknown): Promise<PlayableTrack | null> => {
		if (!isItem(entry))
			return null;

		const url = itemUrl(entry);

		// A liked set is a separate collection. Do not fetch or expand it.
		if (!claimsSoundCloud(url) || isCollectionUrl(url))
			return null;

		const complete = trackFromItem(entry, "playlist");

		if (complete)
			return complete;

		let pending = hydrated.get(url);

		if (!pending) {
			pending = load(url).then((value) =>
				isItem(value) && !Array.isArray(value.entries) ? trackFromItem(value, "playlist") : null).catch(() =>
				null);
			hydrated.set(url, pending);
		}

		return pending;
	};

	for (let offset = 0; offset < entries.length; offset += HYDRATION_BATCH_SIZE) {
		const batch = await Promise.all(entries.slice(offset, offset + HYDRATION_BATCH_SIZE).map(resolveTrack));

		tracks.push(...batch.filter((track) =>
			track !== null));
	}

	if (tracks.length === 0)
		throw userError("soundcloud.likesEmpty");

	return { title: trimmed(metadata.title) || null, tracks };
};

const tracksFromMetadata = async (
	metadata: unknown,
	search: boolean,
	load?: MetadataLoader,
	visited = new Set<string>(),
	searchLimit = 1
): Promise<LoadedTracks> => {
	if (!isItem(metadata))
		throw userError("soundcloud.failed");

	if (Array.isArray(metadata.entries)) {
		const origin = search
			? "search"
			: ["album", "ep", "single"].includes(trimmed(metadata.album_type).toLowerCase())
				? "album"
				: "playlist";

		const title = search ? null : trimmed(metadata.title) || null;
		const entries = metadata.entries.slice(0, search ? searchLimit : COLLECTION_LIMIT);
		const tracks: PlayableTrack[] = [];

		for (let offset = 0; offset < entries.length && tracks.length < COLLECTION_LIMIT; offset += HYDRATION_BATCH_SIZE) {
			const batch = await Promise.all(entries.slice(offset, offset + HYDRATION_BATCH_SIZE).map(async (entry): Promise<PlayableTrack[]> => {
				if (!isItem(entry))
					return [];

				const complete = trackFromItem(entry, origin);

				if (complete)
					return [{ ...complete, album: origin === "album" ? title : complete.album }];

				const url = itemUrl(entry);

				if (!load || !claimsSoundCloud(url) || visited.has(url))
					return [];

				visited.add(url);

				try {
					const nested = await tracksFromMetadata(await load(url), false, load, visited);

					return nested.tracks.map((track) =>
						({
							...track,
							source: origin,
							album: origin === "album" ? title : track.album
						}));
				} catch {
					return [];
				}
			}));

			tracks.push(...batch.flat());
		}

		if (tracks.length === 0)
			throw search ? userError("search.empty") : userError("playlist.empty");

		return { title, tracks: tracks.slice(0, COLLECTION_LIMIT) };
	}

	const track = trackFromItem(metadata, search ? "search" : "link");

	if (!track)
		throw userError(search ? "search.empty" : "track.linkMissing");

	return { title: null, tracks: [track] };
};

const soundcloudSource: MusicSource = {
	id: "soundcloud",
	claim: claimsSoundCloud,
	resolve: async (query, runtime, searchLimit = 1, signal) => {
		if (!runtime.config.providers.soundcloud.enabled)
			throw userError("source.disabled");

		const search = !claimsSoundCloud(query);
		const proxy = resolveMetadataProxy(runtime.config, "soundcloud");

		const input = search
			? `scsearch${searchLimit}:${query.trim()}`
			: await expandShortUrl(query.trim(), createFetch(proxy));

		const likes = search ? null : profileLikesUrl(input);
		const target = likes ?? input;

		const load = async (url: string): Promise<unknown> => {
			const collection = isCollectionUrl(url);
			const count = collection ? COLLECTION_LIMIT : url === target && search ? searchLimit : 1;

			const args = [
				"--ignore-config", "--use-extractors", "soundcloud.*",
				"--no-warnings", "--ignore-errors", "--skip-download",
				"--flat-playlist", "--dump-single-json", "--playlist-end", String(count),
				"--proxy", proxy.kind === "direct" ? "" : proxy.endpoint, "--", url
			];

			const cookieFile = await createCookieFile(runtime.config.ytDlpCookies);

			if (cookieFile)
				args.splice(args.length - 2, 0, "--cookies", cookieFile.path);

			let stdout: string;

			try {
				({ stdout } = await runFile(getYtDlpExecutable(), args, {
					env: childEnv(),
					signal,
					timeout: collection ? 60_000 : 20_000,
					maxBuffer: 16 * 1024 * 1024
				}));
			} finally {
				await cookieFile?.remove();
			}

			return JSON.parse(stdout) as unknown;
		};

		try {
			const metadata = await load(target);

			return await (likes
				? tracksFromLikes(metadata, load)
				: tracksFromMetadata(metadata, search, load, new Set([target]), searchLimit));
		} catch (error) {
			if (error instanceof Error && "userKey" in error)
				throw error;

			if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
				throw userError("stream.ytdlpMissing", {}, error);

			throw userError("soundcloud.failed", {}, error);
		}
	},
	openAudio: (track, runtime, signal, log) => {
		if (!runtime.config.providers.soundcloud.enabled)
			throw userError("source.disabled");

		if (!track.canonicalUrl || !claimsSoundCloud(track.canonicalUrl))
			throw userError("track.linkMissing");

		return openProviderAudio(runtime.config, "soundcloud", track.canonicalUrl, signal, log, {
			startDeadline: runtime.startDeadline,
			resolveRaw: (proxy, child) =>
				resolveYtDlpAudio(track.canonicalUrl!, proxy, child, undefined, runtime.config.ytDlpCookies)
		});
	}
};

export { claimsSoundCloud, expandShortUrl, profileLikesUrl, soundcloudSource, tracksFromMetadata };
