import { useCanUseAction, usePush } from "@sharkord/plugin-sdk/client";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MusicSourceId, PlayerActionResponse, PlayerStateSnapshot, ProviderAvailability, RepeatMode, SearchResult, TSharkord } from "../contract";
import { callAction, useCurrentVoiceChannelId } from "./store";

const EMPTY_PLAYER_STATE: PlayerStateSnapshot = {
	currentSong: null,
	currentTrackUrl: null,
	currentProvider: null,
	currentLabelKey: null,
	currentPreview: false,
	currentInvokerUserId: null,
	currentThumbnailUrl: null,
	streamActive: false,
	streamStarting: false,
	paused: false,
	pausedAtEpochMs: null,
	playbackStartedAtEpochMs: null,
	currentTrackDurationSeconds: null,
	currentSeekable: false,
	shuffle: false,
	repeat: "off",
	queue: [],
	playbackError: null
};

const getErrorMessage = (error: unknown): string =>
	error instanceof Error && error.message
		? error.message
		: JSON.stringify({ key: "error.generic" });

const formatDuration = (totalSeconds: number | null): string => {
	if (totalSeconds === null || !Number.isFinite(totalSeconds))
		return "--:--";

	const safeSeconds = Math.max(0, Math.floor(totalSeconds));
	const minutes = Math.floor(safeSeconds / 60);
	const seconds = safeSeconds % 60;

	return `${minutes}:${String(seconds).padStart(2, "0")}`;
};

const useElapsedSeconds = (player: PlayerStateSnapshot): number | null => {
	const startedAt = player.playbackStartedAtEpochMs;
	const pausedAt = player.pausedAtEpochMs;
	const isPlaying = player.streamActive && startedAt !== null;
	const frozen = player.paused && pausedAt !== null && startedAt !== null;

	const [now, setNow] = useState(() =>
		Date.now());

	useEffect(() => {
		if (!isPlaying || frozen)
			return;

		setNow(Date.now());

		const interval = window.setInterval(() =>
			setNow(Date.now()), 1000);

		return () =>
			window.clearInterval(interval);
	}, [isPlaying, frozen, startedAt]);

	if (!isPlaying || startedAt === null)
		return null;

	const elapsedMs
		= frozen && pausedAt !== null ? pausedAt - startedAt : now - startedAt;

	const elapsed = Math.max(0, Math.floor(elapsedMs / 1000));

	return player.currentTrackDurationSeconds === null
		? elapsed
		: Math.min(elapsed, player.currentTrackDurationSeconds);
};

const usePlayer = () => {
	const currentVoiceChannelId = useCurrentVoiceChannelId();

	const can = {
		play: useCanUseAction<TSharkord>("playMusic"),
		skip: useCanUseAction<TSharkord>("nextMusic"),
		stop: useCanUseAction<TSharkord>("stopMusic"),
		pause: useCanUseAction<TSharkord>("pauseMusic"),
		seek: useCanUseAction<TSharkord>("seekMusic"),
		jump: useCanUseAction<TSharkord>("jumpToQueueItem"),
		remove: useCanUseAction<TSharkord>("removeQueueItem"),
		mode: useCanUseAction<TSharkord>("setPlaybackMode"),
		move: useCanUseAction<TSharkord>("moveQueueItem")
	};

	const [player, setPlayer] = useState(EMPTY_PLAYER_STATE);
	const [error, setError] = useState("");
	const queuedBeforeRef = useRef(0);
	const queueCleared = queuedBeforeRef.current > 0 && player.queue.length === 0 && !player.playbackError;

	queuedBeforeRef.current = player.queue.length;

	const [isBusy, setIsBusy] = useState(false);
	const [isAdding, setIsAdding] = useState(false);
	const [searchState, setSearchState] = useState<"idle" | "loading" | "ready">("idle");
	const searchTimerRef = useRef<number | null>(null);
	const [searchResults, setSearchResults] = useState<SearchResult[]>([]);
	const [searchError, setSearchError] = useState("");
	const [searchSettings, setSearchSettings] = useState<TSharkord["actions"]["getSearchSettings"]["response"] | null>(null);
	const searchRequestRef = useRef<string | null>(null);

	const cancelSearch = useCallback(() => {
		if (searchTimerRef.current !== null) {
			window.clearTimeout(searchTimerRef.current);
			searchTimerRef.current = null;
		}

		const requestId = searchRequestRef.current;

		searchRequestRef.current = null;

		if (requestId)
			void callAction("cancelSearch", { requestId }).catch(() => {});
	}, []);

	const clearSearch = useCallback(() => {
		cancelSearch();
		setSearchResults([]);
		setSearchError("");
		setSearchState("idle");
	}, [cancelSearch]);

	const [availability, setAvailability] = useState<ProviderAvailability>({
		youtube: true,
		spotify: false,
		soundcloud: true,
		yandex: true
	});

	const [source, setSource] = useState<MusicSourceId>("youtube");
	const playerUpdatesRef = useRef(0);
	const snapshotRequestRef = useRef(0);
	const activeChannelRef = useRef<number | null>(currentVoiceChannelId ?? null);

	useLayoutEffect(() => {
		activeChannelRef.current = currentVoiceChannelId ?? null;
		playerUpdatesRef.current += 1;
		clearSearch();

		return () => {
			activeChannelRef.current = null;
			playerUpdatesRef.current += 1;
			cancelSearch();
		};
	}, [currentVoiceChannelId, cancelSearch, clearSearch]);

	const refreshPlayer = useCallback(async () => {
		const channelId = activeChannelRef.current;

		if (!channelId)
			return;

		const updatesAtRequest = playerUpdatesRef.current;
		const request = ++snapshotRequestRef.current;

		try {
			const state = await callAction("getPlayerState", { channelId });

			if (channelId === activeChannelRef.current && request === snapshotRequestRef.current && playerUpdatesRef.current === updatesAtRequest) {
				playerUpdatesRef.current += 1;
				setPlayer(state);
			}
		} catch {
			// A later push or focus event can refresh after a disconnected request.
		}
	}, []);

	usePush<TSharkord>(({ channelId, player: pushedPlayer }) => {
		if (channelId !== activeChannelRef.current)
			return;

		playerUpdatesRef.current += 1;

		if (pushedPlayer)
			setPlayer(pushedPlayer);
		else
			void refreshPlayer();
	});

	useEffect(() => {
		if (player.streamActive || queueCleared)
			setError("");
	}, [player.streamActive, player.playbackStartedAtEpochMs, queueCleared]);

	useEffect(() => {
		setError("");

		if (!currentVoiceChannelId) {
			playerUpdatesRef.current += 1;
			setPlayer(EMPTY_PLAYER_STATE);

			return;
		}

		let cancelled = false;

		callAction("getProviderAvailability")
			.then((next) => {
				if (cancelled)
					return;

				setAvailability(next);
				setSource((current) => {
					if (next[current])
						return current;

					if (next.youtube)
						return "youtube";

					if (next.spotify)
						return "spotify";

					if (next.soundcloud)
						return "soundcloud";

					if (next.yandex)
						return "yandex";

					return current;
				});
			})
			.catch(() => {});

		const refresh = () => {
			void refreshPlayer();
			void callAction("getSearchSettings").then((settings) => {
				if (!cancelled)
					setSearchSettings(settings);
			}).catch(() => {});
		};

		refresh();
		window.addEventListener("focus", refresh);
		window.addEventListener("online", refresh);

		return () => {
			cancelled = true;
			window.removeEventListener("focus", refresh);
			window.removeEventListener("online", refresh);
		};
	}, [currentVoiceChannelId, refreshPlayer]);

	const run = useCallback(
		async (
			call: () => Promise<PlayerActionResponse>,
			adding = false,
			searchAction = false
		) => {
			const channelAtRequest = activeChannelRef.current;
			const updatesAtRequest = playerUpdatesRef.current;

			setIsBusy(true);

			if (adding)
				setIsAdding(true);

			try {
				const response = await call();

				if (activeChannelRef.current === channelAtRequest) {
					if (playerUpdatesRef.current === updatesAtRequest) {
						playerUpdatesRef.current += 1;
						setPlayer(response.player);
					} else
						void refreshPlayer();

					setError("");
				}
			} catch (err) {
				if (activeChannelRef.current === channelAtRequest) {
					setError(getErrorMessage(err));

					if (searchAction)
						setSearchError(getErrorMessage(err));

					void refreshPlayer();
				}
			} finally {
				setIsBusy(false);

				if (adding)
					setIsAdding(false);
			}
		},
		[refreshPlayer]
	);

	const search = useCallback(async (query: string, live: boolean) => {
		clearSearch();

		const requestId = Array.from(crypto.getRandomValues(new Uint32Array(4)), (value) =>
			value.toString(36)).join("-");

		searchRequestRef.current = requestId;
		setSearchState("loading");

		try {
			const response = await callAction("searchMusic", { query, source, requestId, live });

			if (searchRequestRef.current !== requestId)
				return;

			setSearchResults(response.results);

			if (!response.enabled) {
				const settings = await callAction("getSearchSettings");

				if (searchRequestRef.current === requestId) {
					setSearchSettings(settings);

					return false;
				}
			}
		} catch (err) {
			if (searchRequestRef.current === requestId)
				setSearchError(getErrorMessage(err));
		} finally {
			if (searchRequestRef.current === requestId) {
				searchRequestRef.current = null;
				setSearchState("ready");
			}
		}
	}, [clearSearch, source]);

	const scheduleSearch = useCallback((query: string) => {
		clearSearch();
		setSearchState("loading");
		searchTimerRef.current = window.setTimeout(() => {
			searchTimerRef.current = null;
			void search(query, true);
		}, 300);
	}, [clearSearch, search]);

	const shownError
		= player.streamActive || queueCleared
			? ""
			: error || (player.playbackError ? JSON.stringify(player.playbackError) : "");

	const elapsedSeconds = useElapsedSeconds(player);
	const duration = player.currentTrackDurationSeconds;

	const progressPercent
		= elapsedSeconds !== null && duration !== null && duration > 0
			? Math.min(100, (elapsedSeconds / duration) * 100)
			: 0;

	return {
		can,
		elapsedSeconds,
		error: searchState === "idle" && searchError ? searchError : shownError,
		isBusy,
		isAdding,
		isSearching: searchState === "loading",
		searchOpen: searchState !== "idle",
		searchError,
		scheduleSearch,
		isDisconnected: !currentVoiceChannelId,
		availability,
		search,
		searchResults,
		searchSettings,
		clearSearch,
		playSearchResult: (id: string) => {
			clearSearch();

			return run(() =>
				callAction("playSearchResult", { id }), true, true);
		},
		play: (query: string) =>
			run(() =>
				callAction("playMusic", { query, source }), true),
		setSource,
		source,
		player,
		progressPercent,
		setPlaybackMode: (mode: { shuffle?: boolean; repeat?: RepeatMode }) =>
			run(() =>
				callAction("setPlaybackMode", mode)),
		move: (id: string, beforeId: string | null) =>
			run(() =>
				callAction("moveQueueItem", { id, beforeId })),
		remove: (position: number) =>
			run(() =>
				callAction("removeQueueItem", { position })),
		jumpTo: (position: number) =>
			run(() =>
				callAction("jumpToQueueItem", { position })),
		skip: () =>
			run(() =>
				callAction("nextMusic")),
		pause: () =>
			run(() =>
				callAction("pauseMusic")),
		stop: () =>
			run(() =>
				callAction("stopMusic")),
		seek: (seconds: number) =>
			run(() =>
				callAction("seekMusic", { seconds }))
	};
};

export { formatDuration, usePlayer };
