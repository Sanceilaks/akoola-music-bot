import { describe, expect, spyOn, test } from "bun:test";
import { defaultConfig } from "../src/server/config/model";
import { getConfig, replaceConfig } from "../src/server/config/runtime";
import type { TMusicContext } from "../src/server/context";
import { requestChannelStop } from "../src/server/channel-runtime";
import { withChannelLock } from "../src/server/playback-lock";
import { startMusicStream } from "../src/server/playback";
import { completeQueueTrack, enqueueTrack, getPlayerStateSnapshot, getState, removeQueueItem, setShuffle, takeNextFromQueue } from "../src/server/player-state";
import { blankTrack } from "../src/server/sources/types";

const track = (id: string) =>
	blankTrack({
		sourceId: "yandex",
		trackId: id,
		label: id,
		coverUrl: null,
		durationSeconds: 30,
		source: "search"
	});

describe("queue playback modes", () => {
	test("restores insertion order after shuffle, including edits and duplicate tracks", () => {
		const channel = 94101;
		const state = getState(channel);

		for (const id of ["a", "b", "a", "c"])
			enqueueTrack(channel, track(id), 7);

		const ids = getPlayerStateSnapshot(channel).queue.map((item) =>
			item.id);

		const random = spyOn(Math, "random").mockReturnValue(0);

		try {
			setShuffle(channel, true);
			expect(state.queue.map((item) =>
				item.queueId)).not.toEqual(ids);

			const played = takeNextFromQueue(channel)!;
			const removed = removeQueueItem(channel, 1)!;

			enqueueTrack(channel, track("new"), 7);
			setShuffle(channel, false);
			expect(state.queue.map((item) =>
				item.queueId)).toEqual([
				...ids.filter((id) =>
					id !== played.queueId && id !== removed.queueId),
				state.queue.at(-1)!.queueId
			]);
			expect(state.queue.at(-1)?.trackId).toBe("new");
			expect(new Set(ids).size).toBe(4);
		} finally {
			random.mockRestore();
		}
	});

	test("repeats the queue in a cycle and does not lose skipped tracks", () => {
		const channel = 94102;
		const state = getState(channel);

		state.repeat = "queue";
		enqueueTrack(channel, track("a"), 7);
		enqueueTrack(channel, track("b"), 8);

		const first = takeNextFromQueue(channel)!;

		completeQueueTrack(channel, first, "ended");
		setShuffle(channel, true);
		setShuffle(channel, false);
		expect(state.queue.map((item) =>
			item.trackId)).toEqual(["b", "a"]);

		const second = takeNextFromQueue(channel)!;

		completeQueueTrack(channel, second, "skipped");
		expect(state.queue.map((item) =>
			item.trackId)).toEqual(["a", "b"]);
		expect(state.queue[0]?.invokerUserId).toBe(7);
		setShuffle(channel, true);
		setShuffle(channel, false);
		expect(state.queue.map((item) =>
			item.trackId)).toEqual(["a", "b"]);
	});

	test("repeat track applies to normal endings, while skips and failures advance", () => {
		const channel = 94103;
		const state = getState(channel);

		state.repeat = "track";
		enqueueTrack(channel, track("a"), 7);
		enqueueTrack(channel, track("b"), 7);

		const first = takeNextFromQueue(channel)!;

		expect(completeQueueTrack(channel, first, "ended")).toBe(first);
		expect(completeQueueTrack(channel, first, "skipped")).toBeNull();
		expect(completeQueueTrack(channel, first, "failed")).toBeNull();
		expect(state.queue.map((item) =>
			item.trackId)).toEqual(["b", "a"]);
		expect(takeNextFromQueue(channel, true)?.trackId).toBe("b");
		expect(takeNextFromQueue(channel, true)).toBeNull();
		expect(state.queue[0]).toBe(first);
	});

	test("retains failed starts and stops retrying after three failures", async () => {
		const channel = 94104;
		const state = getState(channel);
		const errors: unknown[] = [];

		const ctx = { logger: { error: (...args: unknown[]) =>
			errors.push(args) } } as unknown as TMusicContext;

		const previous = getConfig();
		const config = defaultConfig();

		config.providers.yandex.enabled = false;
		replaceConfig(config);
		state.repeat = "queue";

		for (const id of ["a", "b", "c", "d"])
			enqueueTrack(channel, track(id), 7);

		try {
			await expect(startMusicStream(ctx, channel, takeNextFromQueue(channel)!, { config: defaultConfig(), bitrate: "128k" })).rejects.toThrow();
		} finally {
			replaceConfig(previous);
		}

		expect(errors).toHaveLength(3);
		expect(state.queue.map((item) =>
			item.trackId).sort()).toEqual(["a", "b", "c", "d"]);
		expect(state.streamStarting).toBe(false);
		expect(state.currentTrack).toBeNull();
	});

	test("does not repeat the local intro or share modes across channels", () => {
		const state = getState(94105);

		state.repeat = "track";
		expect(completeQueueTrack(94105, { ...track("intro"), sourceId: "local", invokerUserId: 7 }, "ended")).toBeNull();
		expect(getPlayerStateSnapshot(94106).repeat).toBe("off");
		expect(getPlayerStateSnapshot(94106).shuffle).toBe(false);
	});

	test("keeps a track after a transport failure, while explicit stop clears it", async () => {
		const channel = 94107;
		const state = getState(channel);
		const ctx = {} as TMusicContext;

		state.currentTrack = { ...track("interrupted"), invokerUserId: 7 };
		requestChannelStop(ctx, channel, false);
		await withChannelLock(channel, () => {});
		expect(state.queue.map((item) =>
			item.trackId)).toEqual(["interrupted"]);

		state.currentTrack = { ...track("stopped"), invokerUserId: 7 };
		requestChannelStop(ctx, channel, true);
		await withChannelLock(channel, () => {});
		expect(state.queue).toEqual([]);
	});

	test("starts a queued track with the settings saved after it was queued", async () => {
		const channel = 94108;
		const previous = getConfig();
		const stale = defaultConfig();
		const live = defaultConfig();
		const ctx = { logger: { error() {}, log() {}, debug() {} } } as unknown as TMusicContext;

		live.providers.yandex.enabled = false;
		replaceConfig(live);
		enqueueTrack(channel, track("queued"), 7);

		try {
			await expect(startMusicStream(ctx, channel, takeNextFromQueue(channel)!, { config: stale, bitrate: "128k" }))
				.rejects.toThrow();
			expect(getState(channel).playbackError?.key).toBe("source.disabled");
		} finally {
			replaceConfig(previous);
		}
	});
});
