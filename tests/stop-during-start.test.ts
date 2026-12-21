import { describe, expect, test } from "bun:test";
import { defaultConfig } from "../src/server/config/model";
import type { TMusicContext } from "../src/server/context";
import { withChannelLock } from "../src/server/playback-lock";
import { startMusicStream } from "../src/server/playback";
import { enqueueTrack, getPlayerStateSnapshot, getState } from "../src/server/player-state";
import { registerPlayerActions } from "../src/server/register-actions";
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

describe("stop during a stuck start", () => {
	test("clears the queue before the channel lock is free", async () => {
		const channel = 94501;
		const state = getState(channel);
		const first = track("a");
		const second = track("b");

		state.currentTrack = { ...first, invokerUserId: 7 };
		state.streamStarting = true;
		enqueueTrack(channel, second, 7);

		let release!: () => void;
		let entered!: () => void;

		const enteredLock = new Promise<void>((resolve) => {
			entered = resolve;
		});

		const held = withChannelLock(channel, async () => {
			entered();
			await new Promise<void>((resolve) => {
				release = resolve;
			});
		});

		await enteredLock;

		let stop: ((invoker: { currentVoiceChannelId: number }) => Promise<unknown>) | undefined;
		const pushes: unknown[] = [];

		const ctx = {
			push: { toAll: (update: unknown) => {
				pushes.push(update);
			} },
			actions: { register(action: { name: string; executes: unknown }) {
				if (action.name === "stopMusic")
					stop = action.executes as typeof stop;
			} },
			logger: { error() {}, log() {}, debug() {} }
		} as unknown as TMusicContext;

		registerPlayerActions(ctx, () =>
			({ config: defaultConfig(), bitrate: "128k" }));

		const stopping = stop!({ currentVoiceChannelId: channel });

		expect(getPlayerStateSnapshot(channel).queue).toEqual([]);
		expect(getPlayerStateSnapshot(channel).currentSong).toBeNull();
		expect(getPlayerStateSnapshot(channel).streamStarting).toBe(true);
		expect(pushes.length).toBeGreaterThan(0);

		release();
		await held;
		await stopping;

		expect(getPlayerStateSnapshot(channel).queue).toEqual([]);
		expect(getPlayerStateSnapshot(channel).currentSong).toBeNull();
		expect(state.streamStarting).toBe(false);
	});

	test("puts the starting track back when the action is aborted", async () => {
		const channel = 94502;
		const state = getState(channel);
		const first = track("a");
		const second = track("b");
		const abort = new AbortController();
		const ctx = { logger: { error() {}, log() {}, debug() {} } } as unknown as TMusicContext;

		enqueueTrack(channel, second, 7);
		abort.abort();

		await expect(startMusicStream(ctx, channel, { ...first, invokerUserId: 7 }, { config: defaultConfig(), bitrate: "128k" }, 0, abort.signal))
			.resolves.toMatchObject({ key: "start.cancelled" });

		expect(state.queue.map((item) =>
			item.trackId)).toEqual(["a", "b"]);
		expect(state.currentTrack).toBeNull();
		expect(state.streamStarting).toBe(false);
	});
});
