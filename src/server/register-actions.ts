import { Permission } from "@sharkord/plugin-sdk";
import { loggedActions } from "./logging";
import { searchMode } from "../search";
import { text, translate, userError } from "../i18n/text";
import { failureLine } from "./stream/label";
import { START_TIMEOUT_MS } from "./stream/race";
import { beginSkip, withChannelLock } from "./playback-lock";
import { completeQueueTrack, getExistingState, getPlayerStateSnapshot, getState, moveQueueItem, removeQueueItem, setShuffle } from "./player-state";
import { signalMusicStream } from "./ffmpeg";
import { assertFfmpegReady } from "./ffmpeg-status";
import { resolveMusic, searchMusic } from "./sources/registry";
import { createSearchResults } from "./search-results";
import { createSearchRequests } from "./search-requests";
import { buildActionResult, channelHasLivePlayback, requestChannelStop, requireVoiceChannelId } from "./channel-runtime";
import type { PlaybackSettings, TMusicContext } from "./context";
import {
	consumeSkips,
	formatClock,
	queueOrStart,
	retireLivePlayback,
	seekMusicStream,
	startMusicStream
} from "./playback";

const registerPlayerActions = (
	ctx: TMusicContext,
	getPlaybackSettings: () => PlaybackSettings
): void => {
	const actions = loggedActions(ctx);
	const searchResults = createSearchResults();
	const searchRequests = createSearchRequests();

	actions.register({
		name: "getSearchSettings",
		description: "Reads the server-wide search preview preference",
		executes: async () => {
			const { config } = getPlaybackSettings();

			return { enabled: config.searchPreviewsEnabled, live: config.liveSearchEnabled };
		}
	});

	actions.register({
		name: "searchMusic",
		description: "Previews text search results from the selected provider",
		requiresNativePermission: Permission.JOIN_VOICE_CHANNELS,
		executes: async (invoker, payload) => {
			const channelId = requireVoiceChannelId(invoker.currentVoiceChannelId, "voice.play");
			const options = getPlaybackSettings();
			const mode = searchMode({ enabled: options.config.searchPreviewsEnabled, live: options.config.liveSearchEnabled });

			if (mode === "direct" || (payload.live && mode !== "live"))
				return { enabled: false, results: [] };

			const tracks = await searchRequests.run(invoker.userId, payload.requestId, (signal) =>
				searchMusic(payload.query, payload.source, options, signal));

			return { enabled: true, results: tracks ? searchResults.store(invoker.userId, channelId, tracks) : [] };
		}
	});

	actions.register({
		name: "cancelSearch",
		description: "Cancels a preview request belonging to the caller",
		requiresNativePermission: Permission.JOIN_VOICE_CHANNELS,
		executes: async (invoker, { requestId }) => {
			searchRequests.cancel(invoker.userId, requestId);
		}
	});

	actions.register({
		name: "playSearchResult",
		description: "Queues the exact track selected in search results, or starts playback when idle",
		requiresNativePermission: Permission.JOIN_VOICE_CHANNELS,
		executes: async (invoker, payload) => {
			const startDeadline = performance.now() + START_TIMEOUT_MS;

			await assertFfmpegReady();

			const channelId = requireVoiceChannelId(invoker.currentVoiceChannelId, "voice.play");
			const options = { ...getPlaybackSettings(), startDeadline };
			const track = searchResults.take(payload.id, invoker.userId, channelId);

			if (track.sourceId === "local" || !options.config.providers[track.sourceId].enabled)
				throw userError("source.disabled");

			const message = await withChannelLock(channelId, () =>
				queueOrStart(ctx, channelId, [track], invoker.userId, options, invoker.signal)
			);

			return buildActionResult(ctx, message, channelId);
		}
	});

	actions.register({
		name: "getPlayerState",
		description: "Reads what is playing in the selected voice channel",
		// The client can observe a rejoin before the invoker's voice channel is updated.
		executes: async (_invoker, payload) =>
			getPlayerStateSnapshot(payload.channelId)
	});

	actions.register({
		name: "playMusic",
		description: translate("en", "action.playMusicDescription"),
		requiresNativePermission: Permission.JOIN_VOICE_CHANNELS,
		executes: async (invoker, payload) => {
			const startDeadline = performance.now() + START_TIMEOUT_MS;

			await assertFfmpegReady();

			const channelId = requireVoiceChannelId(
				invoker.currentVoiceChannelId,
				"voice.play"
			);

			const options = { ...getPlaybackSettings(), startDeadline };

			const loaded = await resolveMusic(payload.query, payload.source, options, invoker.signal).catch((error: unknown) => {
				ctx.logger.error("Music request failed", failureLine(error));

				throw error;
			});

			const message = await withChannelLock(channelId, () =>
				queueOrStart(ctx, channelId, loaded.tracks, invoker.userId, options, invoker.signal)
			);

			return buildActionResult(ctx, message, channelId, loaded.title);
		}
	});

	actions.register({
		name: "removeQueueItem",
		description: "Removes one track from the queue",
		requiresNativePermission: Permission.JOIN_VOICE_CHANNELS,
		executes: async (invoker, payload) => {
			const channelId = requireVoiceChannelId(
				invoker.currentVoiceChannelId,
				"voice.queue"
			);

			const removedItem = await withChannelLock(channelId, () => {
				const removed = removeQueueItem(channelId, payload.position);
				const state = getExistingState(channelId);

				if (state && state.queue.length === 0)
					state.playbackError = null;

				return removed;
			});

			if (!removedItem)
				throw userError("queue.missing");

			return buildActionResult(
				ctx,
				text("queue.removed", { label: removedItem.label }),
				channelId
			);
		}
	});

	actions.register({
		name: "moveQueueItem",
		description: "Moves a queued track before another track or to the end",
		requiresNativePermission: Permission.JOIN_VOICE_CHANNELS,
		executes: async (invoker, payload) => {
			const channelId = requireVoiceChannelId(invoker.currentVoiceChannelId, "voice.queue");

			const moved = await withChannelLock(channelId, () =>
				moveQueueItem(channelId, payload.id, payload.beforeId));

			if (!moved)
				throw userError("queue.missing");

			return buildActionResult(ctx, text("queue.reordered"), channelId);
		}
	});

	actions.register({
		name: "setPlaybackMode",
		description: "Changes shuffle and repeat for the channel",
		requiresNativePermission: Permission.JOIN_VOICE_CHANNELS,
		executes: async (invoker, payload) => {
			const channelId = requireVoiceChannelId(invoker.currentVoiceChannelId, "voice.queue");

			if (payload.repeat !== undefined && !["off", "track", "queue"].includes(payload.repeat))
				throw userError("queue.invalidMode");

			if (payload.shuffle !== undefined && typeof payload.shuffle !== "boolean")
				throw userError("queue.invalidMode");

			await withChannelLock(channelId, () => {
				const state = getState(channelId);

				if (payload.shuffle !== undefined)
					setShuffle(channelId, payload.shuffle);

				if (payload.repeat !== undefined)
					state.repeat = payload.repeat;
			});

			return buildActionResult(ctx, text("queue.modeUpdated"), channelId);
		}
	});

	actions.register({
		name: "nextMusic",
		description: "Skips to the next queued track",
		requiresNativePermission: Permission.JOIN_VOICE_CHANNELS,
		executes: async (invoker) => {
			const startDeadline = performance.now() + START_TIMEOUT_MS;

			await assertFfmpegReady();

			const channelId = requireVoiceChannelId(
				invoker.currentVoiceChannelId,
				"voice.skip"
			);

			const options = { ...getPlaybackSettings(), startDeadline };

			// Count the click before waiting. The lock holder applies every click
			// that landed while it was busy, and starts one stream.
			beginSkip(getState(channelId));

			const message = await withChannelLock(channelId, () =>
				consumeSkips(ctx, channelId, options, invoker.signal)
			);

			return buildActionResult(ctx, message, channelId);
		}
	});

	actions.register({
		name: "jumpToQueueItem",
		description: "Plays a queued track right away",
		requiresNativePermission: Permission.JOIN_VOICE_CHANNELS,
		executes: async (invoker, payload) => {
			const startDeadline = performance.now() + START_TIMEOUT_MS;

			await assertFfmpegReady();

			const channelId = requireVoiceChannelId(
				invoker.currentVoiceChannelId,
				"voice.jump"
			);

			const options = { ...getPlaybackSettings(), startDeadline };

			const message = await withChannelLock(channelId, async () => {
				const state = getState(channelId);
				const selectedItem = removeQueueItem(channelId, payload.position);

				if (!selectedItem)
					throw userError("queue.missing");

				state.fastFails = 0;
				state.failedTracks.clear();

				if (channelHasLivePlayback(state)) {
					completeQueueTrack(channelId, state.currentTrack, "skipped");
					retireLivePlayback(ctx, channelId);
				}

				return startMusicStream(ctx, channelId, selectedItem, options, 0, invoker.signal);
			});

			return buildActionResult(ctx, message, channelId);
		}
	});

	actions.register({
		name: "seekMusic",
		description: "Seeks the current track",
		requiresNativePermission: Permission.JOIN_VOICE_CHANNELS,
		executes: async (invoker, payload) => {
			await assertFfmpegReady();

			const channelId = requireVoiceChannelId(
				invoker.currentVoiceChannelId,
				"voice.seek"
			);

			const options = getPlaybackSettings();

			const seconds = await withChannelLock(channelId, async () => {
				const state = getState(channelId);

				if (!state.streamActive || state.streamStarting || !state.currentTrack)
					throw userError("seek.nothing");

				if (!Number.isFinite(payload.seconds))
					throw userError("seek.invalid");

				const duration = state.currentTrack.durationSeconds;
				let target = Math.max(0, payload.seconds);

				if (duration !== null && duration > 1)
					target = Math.min(target, duration - 0.25);

				await seekMusicStream(ctx, channelId, target, options);

				return target;
			});

			return buildActionResult(ctx, text("seek.done", { time: formatClock(seconds) }), channelId);
		}
	});

	actions.register({
		name: "pauseMusic",
		description: "Pauses or resumes the current track",
		requiresNativePermission: Permission.JOIN_VOICE_CHANNELS,
		executes: async (invoker) => {
			const channelId = requireVoiceChannelId(
				invoker.currentVoiceChannelId,
				"voice.pause"
			);

			const message = await withChannelLock(channelId, () => {
				const state = getState(channelId);

				if (!state.streamActive || state.streamStarting || !state.ffmpegProcess)
					throw userError("pause.nothing");

				if (state.paused) {
					signalMusicStream(state.ffmpegProcess, "SIGCONT");

					if (state.playbackStartedAtEpochMs !== null && state.pausedAtEpochMs !== null)
						state.playbackStartedAtEpochMs += Date.now() - state.pausedAtEpochMs;

					state.paused = false;
					state.pausedAtEpochMs = null;

					return text("pause.resume");
				}

				signalMusicStream(state.ffmpegProcess, "SIGSTOP");
				state.paused = true;
				state.pausedAtEpochMs = Date.now();

				return text("pause.paused");
			});

			return buildActionResult(ctx, message, channelId);
		}
	});

	actions.register({
		name: "stopMusic",
		description: "Stops playback and clears the channel queue",
		requiresNativePermission: Permission.JOIN_VOICE_CHANNELS,
		executes: async (invoker) => {
			const channelId = requireVoiceChannelId(
				invoker.currentVoiceChannelId,
				"voice.stop"
			);

			requestChannelStop(ctx, channelId, true);
			await withChannelLock(channelId, () => {});

			return buildActionResult(ctx, text("stop.done"), channelId);
		}
	});
};

export { registerPlayerActions };
