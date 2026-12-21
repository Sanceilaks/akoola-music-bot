import type { PlayerActionResponse, UserText } from "../contract";
import { userError } from "../i18n/text";
import { killMusicStream } from "./ffmpeg";
import { withChannelLock } from "./playback-lock";
import {
	completeQueueTrack,
	getExistingState,
	getPlayerStateSnapshot,
	takeExternalStreams,
	type ChannelStreamState
} from "./player-state";
import type { TCleanupContext, TMusicContext } from "./context";
import { logFailure } from "./logging";

const publishPlayerState = (ctx: TCleanupContext, channelId: number): void => {
	if (!ctx.push)
		return;

	const update = { channelId, player: getPlayerStateSnapshot(channelId) };

	// Sharkord limits push payloads to 64 KiB. Large queues are fetched through
	// the action API after a small invalidation event instead of losing the update.
	ctx.push.toAll(Buffer.byteLength(JSON.stringify(update)) <= 48 * 1024 ? update : { channelId });
};

const channelHasLivePlayback = (state: ChannelStreamState): boolean =>
	state.streamActive
	|| state.streamStarting
	|| state.ffmpegProcess !== null
	|| state.streamHandle !== null
	|| state.externalStreams.length > 0
	|| state.audioProducer !== null
	|| state.audioTransport !== null;

const cleanupChannel = (ctx: TCleanupContext, channelId: number): void => {
	const state = getExistingState(channelId);

	if (!state || state.cleaning)
		return;

	state.cleaning = true;

	try {
		killMusicStream(state.ffmpegProcess);
		state.ffmpegProcess = null;

		if (state.producerCloseHandler && state.audioProducer)
			state.audioProducer.observer.off("close", state.producerCloseHandler);

		if (state.routerCloseHandler && state.router)
			state.router.off("@close", state.routerCloseHandler);

		for (const handle of takeExternalStreams(state))
			try {
				handle.remove();
			} catch (error) {
				logFailure(ctx.logger, `Failed to remove external stream in channel ${channelId}`, error);
			}

		try {
			state.audioProducer?.close();
		} catch (error) {
			logFailure(ctx.logger, `Failed to close audio producer in channel ${channelId}`, error);
		}

		try {
			state.audioTransport?.close();
		} catch (error) {
			logFailure(ctx.logger, `Failed to close audio transport in channel ${channelId}`, error);
		}

		state.audioProducer = null;
		state.audioTransport = null;
		state.router = null;
		state.routerCloseHandler = null;
		state.producerCloseHandler = null;
		state.streamActive = false;
		state.streamStarting = false;
		state.paused = false;
		state.pausedAtEpochMs = null;

		const removePrepared = state.preparedAudio?.remove ?? null;

		state.preparedAudio = null;
		state.audioSsrc = null;
		state.rtpHost = null;
		state.audioLocalPort = null;

		publishPlayerState(ctx, channelId);
		void removePrepared?.().catch((error: unknown) =>
			logFailure(ctx.logger, `Failed to remove prepared audio in channel ${channelId}`, error));
	} finally {
		state.cleaning = false;
	}
};

const releaseOwnedResources = (
	ctx: TCleanupContext,
	channelId: number,
	state: ChannelStreamState
): void => {
	if (getExistingState(channelId) === state) {
		cleanupChannel(ctx, channelId);

		return;
	}

	killMusicStream(state.ffmpegProcess);
	state.ffmpegProcess = null;

	if (state.producerCloseHandler && state.audioProducer)
		state.audioProducer.observer.off("close", state.producerCloseHandler);

	if (state.routerCloseHandler && state.router)
		state.router.off("@close", state.routerCloseHandler);

	for (const handle of takeExternalStreams(state))
		try {
			handle.remove();
		} catch (error) {
			logFailure(ctx.logger, `Failed to remove superseded external stream in channel ${channelId}`, error);
		}

	try {
		state.audioProducer?.close();
	} catch (error) {
		logFailure(ctx.logger, `Failed to close superseded audio producer in channel ${channelId}`, error);
	}

	try {
		state.audioTransport?.close();
	} catch (error) {
		logFailure(ctx.logger, `Failed to close superseded audio transport in channel ${channelId}`, error);
	}

	state.audioProducer = null;
	state.audioTransport = null;
	state.streamActive = false;
	state.streamStarting = false;

	const removePrepared = state.preparedAudio?.remove ?? null;

	state.preparedAudio = null;
	void removePrepared?.().catch((error: unknown) =>
		logFailure(ctx.logger, `Failed to remove superseded prepared audio in channel ${channelId}`, error));
};

const requestChannelStop = (
	ctx: TCleanupContext,
	channelId: number,
	clearQueue: boolean
): void => {
	const state = getExistingState(channelId);

	if (!state || state.cleaning)
		return;

	// Bump before the lock so an in-flight start sees the cancel after its await
	// and does not create a second external stream.
	state.ffmpegEpoch += 1;
	state.endAction = "stop";
	state.skipWaiters = 0;

	if (clearQueue) {
		state.queue = [];
		state.failedTracks.clear();
		state.fastFails = 0;
		state.playbackError = null;
	}

	const interrupted = clearQueue ? null : state.currentTrack;

	state.currentTrack = null;
	state.playbackStartedAtEpochMs = null;
	publishPlayerState(ctx, channelId);

	void withChannelLock(channelId, () => {
		if (getExistingState(channelId) !== state)
			return;

		completeQueueTrack(channelId, interrupted, "failed");
		cleanupChannel(ctx, channelId);
	});
};

const requireVoiceChannelId = (
	channelId: number | null | undefined,
	key: string
): number => {
	if (!channelId)
		throw userError(key);

	return channelId;
};

const buildActionResult = (
	ctx: TMusicContext,
	message: UserText,
	channelId: number,
	title: string | null = null
): PlayerActionResponse => {
	publishPlayerState(ctx, channelId);

	return { message, title, player: getPlayerStateSnapshot(channelId) };
};

export {
	buildActionResult,
	channelHasLivePlayback,
	cleanupChannel,
	publishPlayerState,
	releaseOwnedResources,
	requestChannelStop,
	requireVoiceChannelId
};
