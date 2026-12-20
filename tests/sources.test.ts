import { describe, expect, test } from "bun:test";
import { resolveMusic, selectSource } from "../src/server/sources/registry";
import { parseYouTubeUrl, youtubeSource } from "../src/server/sources/youtube";
import { defaultConfig } from "../src/server/config/model";
import { blankTrack } from "../src/server/sources/types";
import { enqueueTrack, getPlayerStateSnapshot } from "../src/server/player-state";
import { fromTrack, pageTracks, parseSpotifyUrl } from "../src/server/sources/spotify";

describe("source routing", () => {
	test("preserves YouTube link origin even when metadata normalizes the URL", async () => {
		const original = youtubeSource.resolve;

		youtubeSource.resolve = async () =>
			({ title: null, tracks: [blankTrack({
				sourceId: "youtube", trackId: "abcdefghijk", label: "Track", coverUrl: null,
				durationSeconds: 100, source: "link", canonicalUrl: "https://www.youtube.com/watch?v=abcdefghijk"
			})] });

		try {
			const queries = [
				["https://music.youtube.com/watch?v=abcdefghijk", true],
				["https://www.youtube.com/watch?v=abcdefghijk", false],
				["https://youtu.be/abcdefghijk", false],
				["https://www.youtube.com/shorts/abcdefghijk", false],
				["song search", true]
			] as const;

			for (const [query, expected] of queries) {
				const loaded = await resolveMusic(query, "youtube", { config: defaultConfig(), bitrate: "128k" });

				expect(loaded.tracks[0]?.youtubeMusic).toBe(expected);
				enqueueTrack(94301, loaded.tracks[0]!, 7);
			}

			expect(getPlayerStateSnapshot(94301).queue.map((item) =>
				item.youtubeMusic)).toEqual(queries.map(([, expected]) =>
				expected));
		} finally {
			youtubeSource.resolve = original;
		}
	});

	test("plain text and yandex links stay on yandex", () => {
		expect(selectSource("кино", "yandex")).toBe("yandex");
		expect(selectSource("кино", "spotify")).toBe("spotify");
		expect(selectSource("кино", "youtube")).toBe("youtube");
		expect(selectSource("кино", undefined)).toBe("yandex");
		expect(() =>
			selectSource("кино", "vk")).toThrow(/source\.unknown/);
		expect(selectSource("https://music.yandex.ru/album/1/track/2", "spotify")).toBe("yandex");
		expect(selectSource("https://music.yandex.ru/album/1", "youtube")).toBe("yandex");
		expect(selectSource("https://youtu.be/abcdefghijk", "yandex")).toBe("youtube");
		expect(selectSource("https://open.spotify.com/track/abc", "youtube")).toBe("spotify");
		expect(() =>
			selectSource("   ", "yandex")).toThrow(/query\.required/);
		expect(() =>
			selectSource("https://vk.ru/audio1_2", "yandex")).toThrow(/query\.unknown/);
		expect(() =>
			selectSource("https://vk.com/audio-1_2", "yandex")).toThrow(/query\.unknown/);
		expect(() =>
			selectSource("https://example.com/track/1", "yandex")).toThrow(/query\.unknown/);
	});
});

describe("provider urls and metadata", () => {
	test("recognizes YouTube and YouTube Music links", () => {
		expect(parseYouTubeUrl("https://youtu.be/abcdefghijk")).toEqual({ kind: "video", id: "abcdefghijk" });
		expect(parseYouTubeUrl("https://www.youtube.com/shorts/abcdefghijk")).toEqual({
			kind: "video",
			id: "abcdefghijk"
		});
		expect(parseYouTubeUrl("https://www.youtube.com/watch?v=abcdefghijk&list=PLtest")).toEqual({
			kind: "video",
			id: "abcdefghijk"
		});
		expect(parseYouTubeUrl("https://www.youtube.com/playlist?list=PLtest")).toEqual({
			kind: "playlist",
			id: "PLtest"
		});
		expect(parseYouTubeUrl("https://music.youtube.com/playlist?list=OLAK5uy_test")).toEqual({
			kind: "playlist",
			id: "OLAK5uy_test"
		});
		expect(parseYouTubeUrl("https://music.youtube.com/browse/MPREb_album")).toEqual({
			kind: "album",
			id: "MPREb_album"
		});
		expect(parseYouTubeUrl("not a url")).toBeNull();
	});

	test("recognizes Spotify links and normalizes a track", () => {
		expect(parseSpotifyUrl("spotify:track:abc")).toEqual({ kind: "track", id: "abc" });
		expect(parseSpotifyUrl("https://open.spotify.com/album/alb?si=1")).toEqual({ kind: "album", id: "alb" });
		expect(parseSpotifyUrl("https://open.spotify.com/playlist/pl")).toEqual({ kind: "playlist", id: "pl" });

		const track = fromTrack(
			{
				id: "abc",
				name: "Song",
				duration_ms: 183500,
				artists: [{ name: "Artist" }],
				external_urls: { spotify: "https://open.spotify.com/track/abc" },
				album: { name: "Album", images: [{ url: "https://i.scdn.co/image/cover" }] },
				external_ids: { isrc: "USAAA0000001" }
			},
			"link"
		);

		expect(track).toMatchObject({
			sourceId: "spotify",
			trackId: "abc",
			label: "Artist — Song",
			title: "Song",
			artists: ["Artist"],
			album: "Album",
			isrc: "USAAA0000001",
			durationSeconds: 184,
			canonicalUrl: "https://open.spotify.com/track/abc",
			coverUrl: "https://i.scdn.co/image/cover"
		});
	});

	test("pages a Spotify collection and skips an entry without an id", async () => {
		const tracks = await pageTracks(
			async (offset) =>
				offset === 0
					? {
						items: [
							{
								id: "one",
								name: "One",
								duration_ms: 1000,
								artists: [{ name: "A" }],
								external_urls: { spotify: "https://open.spotify.com/track/one" }
							},
							{
								id: "",
								name: "Missing",
								duration_ms: 1000,
								artists: [],
								external_urls: { spotify: "" }
							}
						],
						next: "next"
					}
					: {
						items: [
							{
								id: "two",
								name: "Two",
								duration_ms: 2000,
								artists: [{ name: "B" }],
								external_urls: { spotify: "https://open.spotify.com/track/two" }
							}
						],
						next: null
					},
			"playlist",
			"Album",
			"https://i.scdn.co/image/cover"
		);

		expect(tracks.map((track) =>
			track.trackId)).toEqual(["one", "two"]);
		expect(tracks[0]?.album).toBe("Album");
		expect(tracks[1]?.coverUrl).toBe("https://i.scdn.co/image/cover");
	});
});
