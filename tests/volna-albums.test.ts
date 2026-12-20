import { afterEach, describe, expect, test } from "bun:test";
import { defaultConfig, saveProvider, upsertStreamer } from "../src/server/config/model";
import { openTrackAudio, resolveMusic } from "../src/server/sources/registry";
import { mapVolnaMetadata, volnaMetadataUrl } from "../src/server/sources/volna";
import type { MusicSourceId } from "../src/server/sources/types";

const originalFetch = globalThis.fetch;

const stubFetch = (request: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) => {
	globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) =>
		new URL(String(input)).hostname === "accounts.spotify.com"
			? Response.json({ access_token: "album-token", expires_in: 3600 })
			: request(input, init), { preconnect: originalFetch.preconnect });
};

afterEach(() => {
	globalThis.fetch = originalFetch;
});

const configured = (provider: MusicSourceId) => {
	const config = upsertStreamer(defaultConfig(), {
		kind: "volna", name: "Volna", baseUrl: "https://volna.example/prefix", trustCredentials: provider === "yandex" || provider === "spotify",
		headers: [{ name: "Authorization", value: "Bearer gateway-secret" }]
	});

	return saveProvider(config, {
		id: provider, enabled: true, proxy: "direct", metadataSource: [config.streamers[0]!.id],
		token: provider === "yandex" ? "listener-secret" : undefined,
		clientId: "album-test", clientSecret: "client-secret",
		streaming: [{ mode: "volna", proxy: "inherit-instance", streamerId: config.streamers[0]!.id }]
	});
};

describe("Volna album metadata", () => {
	test("normalizes album links and keeps text queries off the metadata path", () => {
		expect(volnaMetadataUrl("spotify", "https://open.spotify.com/intl-de/embed/album/Album123?si=tracking"))
			.toBe("https://open.spotify.com/album/Album123");
		expect(volnaMetadataUrl("spotify", "spotify:album:Album123")).toBe("https://open.spotify.com/album/Album123");
		expect(volnaMetadataUrl("youtube", "https://youtu.be/Video?list=OLAK5uy_album"))
			.toBe("https://www.youtube.com/playlist?list=OLAK5uy_album");
		expect(volnaMetadataUrl("youtube", "https://music.youtube.com/watch?v=Video&list=OLAK5uy_album"))
			.toBe("https://www.youtube.com/playlist?list=OLAK5uy_album");
		expect(volnaMetadataUrl("yandex", "https://music.yandex.com/album/42?utm_source=share"))
			.toBe("https://music.yandex.ru/album/42");
		expect(volnaMetadataUrl("youtube", "https://music.youtube.com/browse/MPREb_album"))
			.toBe("https://music.youtube.com/browse/MPREb_album");
		expect(volnaMetadataUrl("youtube", "https://music.youtube.com/browse/OLAK5uy_album"))
			.toBe("https://music.youtube.com/browse/OLAK5uy_album");
		expect(volnaMetadataUrl("youtube", "https://music.youtube.com/browse/MPRE_album")).toBeNull();

		for (const provider of ["youtube", "spotify", "soundcloud", "yandex"] as const)
			expect(volnaMetadataUrl(provider, "album title artist")).toBeNull();
	});

	test("resolves collections in order and streams individual tracks for every provider without native lookups", async () => {
		const cases = [
			{ provider: "youtube", source: "youtube", url: "https://www.youtube.com/playlist?list=OLAK5uy_album", ids: ["Video2", "Video1", "Video2"],
				tracks: ["https://www.youtube.com/watch?v=Video2", "https://www.youtube.com/watch?v=Video1", "https://www.youtube.com/watch?v=Video2"] },
			{ provider: "youtube", source: "youtube", url: "https://music.youtube.com/browse/MPREb_album", ids: ["Video2", "Video1", "Video2"],
				tracks: ["https://www.youtube.com/watch?v=Video2", "https://www.youtube.com/watch?v=Video1", "https://www.youtube.com/watch?v=Video2"] },
			{ provider: "spotify", source: "spotify", url: "https://open.spotify.com/album/Album123", ids: ["Track2", "Track1", "Track2"],
				tracks: ["https://open.spotify.com/track/Track2", "https://open.spotify.com/track/Track1", "https://open.spotify.com/track/Track2"] },
			{ provider: "yandex", source: "yandex-music", url: "https://music.yandex.ru/album/42", ids: ["20", "10", "20"],
				tracks: ["https://music.yandex.ru/album/42/track/20", "https://music.yandex.ru/album/42/track/10", "https://music.yandex.ru/album/42/track/20"] },
			{ provider: "soundcloud", source: "soundcloud", url: "https://soundcloud.com/artist/sets/album", ids: ["20", "10", "20"],
				tracks: ["https://api.soundcloud.com/tracks/20", "https://api.soundcloud.com/tracks/10", "https://api.soundcloud.com/tracks/20"] }
		] as const;

		for (const row of cases) {
			const config = configured(row.provider);
			const calls: { path: string; url: string | null }[] = [];

			stubFetch(async (input, init) => {
				const url = new URL(String(input));

				expect(url.origin).toBe("https://volna.example");
				expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer gateway-secret");
				expect(new Headers(init?.headers).get("X-Yandex-Music-Token")).toBe(row.provider === "yandex" ? "listener-secret" : null);
				expect(new Headers(init?.headers).get("X-Spotify-Token")).toBe(row.provider === "spotify" ? "Bearer album-token" : null);
				expect(init?.redirect).toBe("manual");
				calls.push({ path: url.pathname, url: url.searchParams.get("url") });

				if (url.pathname.endsWith("/metadata"))
					return Response.json(row.ids.map((id, index) =>
						({
							id, source: row.source, title: index === 1 ? null : "Title", artist: "Artist", duration_ms: null, artwork_url: null
						})));

				return new Response("ID3audio");
			});

			const runtime = { config, bitrate: config.bitrate };
			const result = await resolveMusic(row.url, undefined, runtime);

			expect(calls).toEqual([{ path: "/prefix/api/v1/metadata", url: row.url }]);
			expect(result.tracks.map(({ canonicalUrl }) =>
				canonicalUrl)).toEqual([...row.tracks]);
			expect(result.tracks.map(({ trackId }) =>
				trackId)).toEqual(row.provider === "yandex"
				? row.ids.map((id) =>
					`${id}:42`)
				: [...row.ids]);

			for (const track of result.tracks) {
				expect(track.sourceId).toBe(row.provider);
				expect(track.source).toBe(row.provider === "soundcloud" ? "playlist" : "album");
				expect(track.coverUrl).toBeNull();
				expect(track.durationSeconds).toBeNull();

				const opened = await openTrackAudio(track, runtime);

				await opened.remove?.();
			}

			expect(calls).toEqual([
				{ path: "/prefix/api/v1/metadata", url: row.url },
				...row.tracks.map((url) =>
					({ path: "/prefix/api/v1/stream", url }))
			]);
		}
	});

	test("rejects malformed or empty album responses with album errors", () => {
		for (const [provider, url] of [
			["spotify", "https://open.spotify.com/album/Album123"],
			["yandex", "https://music.yandex.ru/album/42"],
			["youtube", "https://www.youtube.com/playlist?list=OLAK5uy_album"],
			["youtube", "https://music.youtube.com/browse/MPREb_album"]
		] as const) {
			expect(() =>
				mapVolnaMetadata([], provider, url)).toThrow(/album\.empty/);
			expect(() =>
				mapVolnaMetadata({ id: "20" }, provider, url)).toThrow(/volna\.metadataInvalid/);
			expect(() =>
				mapVolnaMetadata([null], provider, url)).toThrow(/volna\.metadataInvalid/);
		}
	});

	test("reports incomplete albums without a native fallback or exposing response details", async () => {
		for (const [provider, url, code] of [
			["spotify", "https://open.spotify.com/album/Album123", "spotify_album_incomplete"],
			["yandex", "https://music.yandex.ru/album/42", "yandex_album_incomplete"],
			["youtube", "https://www.youtube.com/playlist?list=OLAK5uy_album", "youtube_collection_incomplete"],
			["youtube", "https://music.youtube.com/browse/MPREb_album", "youtube_collection_incomplete"]
		] as const) {
			const config = configured(provider);
			let calls = 0;

			stubFetch(async () => {
				calls++;

				return Response.json({ error: code, detail: "gateway-secret" }, { status: 502 });
			});
			await expect(resolveMusic(url, undefined, { config, bitrate: config.bitrate }))
				.rejects.toMatchObject({ userKey: "volna.http", userParams: { status: 502, code, detail: `HTTP 502 (${code})` } });
			expect(calls).toBe(1);
		}
	});

	test("album metadata participates in the server race and skips malformed responses", async () => {
		let config = configured("spotify");

		config = upsertStreamer(config, { kind: "volna", name: "Second", baseUrl: "https://second.example", trustCredentials: true });
		config = saveProvider(config, { id: "spotify", enabled: true, proxy: "direct", metadataSource: config.streamers.map(({ id }) =>
			id) });

		const calls: string[] = [];

		stubFetch(async (input) => {
			const url = new URL(String(input));

			calls.push(url.origin);

			return Response.json(url.origin === "https://second.example" ? [{ id: "Track1", source: "spotify", title: "Album track" }] : { id: "Track2" });
		});

		const result = await resolveMusic("https://open.spotify.com/album/Album123", undefined, { config, bitrate: config.bitrate });

		expect(calls).toEqual(["https://volna.example", "https://second.example"]);
		expect(result.tracks[0]).toMatchObject({ trackId: "Track1", source: "album", canonicalUrl: "https://open.spotify.com/track/Track1" });
	});

	test("resolves SoundCloud likes and profile feeds through Volna", async () => {
		const config = configured("soundcloud");
		const likes = "https://m.soundcloud.com/listener/likes/?si=tracking";
		const calls: string[] = [];

		stubFetch(async (input) => {
			const url = new URL(String(input));

			expect(url.origin).toBe("https://volna.example");
			calls.push(url.searchParams.get("url") ?? "");

			return Response.json([
				{ id: "20", source: "soundcloud", title: "Second", artist: "Artist" },
				{ id: "10", source: "soundcloud", title: "First", artist: "Artist" },
				{ id: "20", source: "soundcloud", title: "Second", artist: "Artist" }
			]);
		});

		const result = await resolveMusic(likes, undefined, { config, bitrate: config.bitrate });

		expect(calls).toEqual([likes]);
		expect(result.tracks.map(({ canonicalUrl, source }) =>
			[canonicalUrl, source])).toEqual([
			["https://api.soundcloud.com/tracks/20", "playlist"],
			["https://api.soundcloud.com/tracks/10", "playlist"],
			["https://api.soundcloud.com/tracks/20", "playlist"]
		]);
		expect(volnaMetadataUrl("soundcloud", "https://soundcloud.com/listener/tracks"))
			.toBe("https://soundcloud.com/listener/tracks");
	});
});
