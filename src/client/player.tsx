import { Button, Popover, PopoverAnchor, PopoverContent, PopoverTrigger, Tooltip } from "@sharkord/ui";
import { useUserData } from "@sharkord/plugin-sdk/client";
import type { TSharkord } from "../contract";
import { memo, useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { searchMode } from "../search";
import { parseUserText } from "../i18n/text";
import { godGifUrl, musicNoteUrl } from "./assets/credit-assets";
import { usePluginT } from "./i18n";
import { NoteIcon, PauseIcon, PlayIcon, RepeatIcon, SearchIcon, ShuffleIcon, SkipIcon, StopIcon } from "./icons";
import { Queue } from "./queue";
import { providerForLink } from "./link-provider";
import { useUserName } from "./store";
import { panelStyle } from "./styles";
import { PROVIDERS, accentVars, isProviderId, providerById } from "./providers";
import { formatDuration, usePlayer } from "./use-player";

type PlayerPanelProps = {
	controller: ReturnType<typeof usePlayer>;
};

const PlayerPanel = ({ controller }: PlayerPanelProps) => {
	const t = usePluginT();
	const { data: userData } = useUserData<TSharkord>();
	const hideCredit = userData.hideCredit === true;

	const {
		can,
		elapsedSeconds,
		error,
		isBusy,
		isAdding,
		jumpTo,
		pause,
		play,
		player,
		remove,
		seek,
		skip,
		source,
		stop
	} = controller;

	const [query, setQuery] = useState("");
	const [failedArtworkUrl, setFailedArtworkUrl] = useState<string | null>(null);
	const [scrubSeconds, setScrubSeconds] = useState<number | null>(null);

	const [pendingSeek, setPendingSeek] = useState<number | null>(null);

	const addedBy = useUserName(player.currentInvokerUserId);
	const isPlaying = player.streamActive;
	const isLoading = player.streamStarting;
	const canStopNow = can.stop && (isPlaying || isLoading || player.queue.length > 0);
	const selected = providerById(source);
	const playing = providerById(player.currentProvider);
	const { clearSearch, scheduleSearch, search, searchSettings, searchResults, isSearching, searchError } = controller;
	const resultsRef = useRef<HTMLDivElement>(null);
	const trimmed = query.trim();
	const isLink = /^[a-z][a-z0-9+.-]*:/i.test(trimmed);
	const mode = searchSettings ? searchMode(searchSettings) : null;
	const live = mode === "live";
	const manual = mode === "manual" && !isLink;
	const canSearch = can.play && controller.availability[source];
	const canSubmit = trimmed !== "" && !isBusy && canSearch && (isLink || searchSettings !== null) && !(manual && isSearching);
	const duration = player.currentTrackDurationSeconds;

	const canSeek
		= isPlaying && !isBusy && can.seek && player.currentSeekable && duration !== null && duration > 0;

	const shownElapsed = scrubSeconds ?? pendingSeek ?? elapsedSeconds;

	const shownProgress
		= shownElapsed !== null && duration !== null && duration > 0
			? Math.min(100, (shownElapsed / duration) * 100)
			: 0;

	useEffect(() => {
		setPendingSeek(null);
	}, [player.playbackStartedAtEpochMs, player.currentSong]);

	useEffect(() => {
		if (error)
			setPendingSeek(null);
	}, [error]);

	useLayoutEffect(() => {
		if (mode === "live" && canSearch && trimmed && !isLink)
			scheduleSearch(trimmed);
		else
			clearSearch();

		return clearSearch;
	}, [mode, canSearch, trimmed, isLink, scheduleSearch, clearSearch]);

	const secondsFromBar = (event: PointerEvent<HTMLDivElement>): number => {
		if (duration === null || duration <= 0)
			return 0;

		const rect = event.currentTarget.getBoundingClientRect();
		const raw = rect.width <= 0 ? 0 : (event.clientX - rect.left) / rect.width;
		const ratio = Math.min(1, Math.max(0, raw));

		return ratio * duration;
	};

	const submit = () => {
		if (!canSubmit)
			return;

		if (manual) {
			void search(trimmed, false).then((enabled) => {
				if (enabled === false) {
					play(trimmed);
					setQuery((current) =>
						current.trim() === trimmed ? "" : current);
				}
			});

			return;
		}

		const first = live && !isLink ? searchResults[0] : undefined;

		if (first)
			void controller.playSearchResult(first.id);
		else {
			clearSearch();
			void play(trimmed);
		}

		setQuery("");
	};

	const changeQuery = (next: string) => {
		setQuery(next);

		const provider = providerForLink(next);

		if (provider && controller.availability[provider])
			controller.setSource(provider);
	};

	const parsedError = error ? parseUserText(error) : null;
	const previewError = searchError ? parseUserText(searchError) : null;
	const empty = !searchError || previewError?.key === "search.empty" || previewError?.key === "search.unavailable";

	const errorText = parsedError
		? t(parsedError.key, parsedError.params ?? {})
		: error || null;

	const trackLabel = player.currentLabelKey
		? t(player.currentLabelKey)
		: (player.currentSong ?? t("player.unknownTrack"));

	const title = isPlaying
		? trackLabel
		: isLoading
			? t("player.starting")
			: t("player.silence");

	let submitLabel = isPlaying || isLoading ? "player.queue" : "player.play";

	if (isAdding)
		submitLabel = "player.adding";
	else if (manual)
		submitLabel = isSearching ? "player.searching" : "player.search";

	return (
		<div className="akoola-panel" style={accentVars(source, player.currentProvider)}>
			<div className="akoola-providers" role="tablist" aria-label={t("player.providerLabel")}>
				<span className="akoola-provider-glide" aria-hidden="true" />
				{PROVIDERS.map((provider) => {
					const enabled = controller.availability[provider.id];

					return (
						<button
							key={provider.id}
							type="button"
							role="tab"
							className="akoola-provider"
							aria-label={t(provider.labelKey)}
							aria-selected={source === provider.id}
							aria-disabled={!enabled}
							disabled={!enabled}
							onClick={() =>
								controller.setSource(provider.id)}
						>
							<span className="akoola-provider-label" title={t(provider.labelKey)}>{t(provider.shortLabelKey)}</span>
						</button>
					);
				})}
			</div>
			<PopoverAnchor asChild>
				<div className="akoola-search">
					<div className="akoola-search-field">
						<SearchIcon />
						<input
							className="akoola-search-input"
							value={query}
							placeholder={t(selected.searchKey)}
							aria-label={t("player.searchLabel")}
							disabled={!can.play}
							onChange={(event) =>
								changeQuery(event.target.value)}
							onKeyDown={(event) => {
								if (event.key === "ArrowDown" && searchResults.length) {
									event.preventDefault();
									resultsRef.current?.querySelector("button")?.focus();
								}

								if (event.key !== "Enter")
									return;

								event.preventDefault();
								submit();
							}}
						/>
					</div>

					<button
						type="button"
						className="akoola-add"
						disabled={!canSubmit}
						aria-busy={isAdding || (manual && isSearching)}
						onClick={submit}
					>
						{isAdding || (manual && isSearching) ? <span className="akoola-spinner" aria-hidden="true" /> : null}
						{t(submitLabel)}
					</button>
				</div>
			</PopoverAnchor>

			<div className="akoola-search-hint">
				{mode
					? t({
						live: "player.liveSearchHint", manual: "player.searchPreviewHint", direct: "player.searchDirectHint"
					}[mode])
					: null}
			</div>

			<div className="akoola-hero">
				<div className="akoola-art">
					{player.currentThumbnailUrl && player.currentThumbnailUrl !== failedArtworkUrl
						? (
							<img
								src={player.currentThumbnailUrl}
								alt=""
								onError={() =>
									setFailedArtworkUrl(player.currentThumbnailUrl)}
							/>
						)
						: (
							<span className="akoola-art-fallback">
								<NoteIcon size={34} />
							</span>
						)}
				</div>

				<div>
					<div
						className={isPlaying ? "akoola-eyebrow" : "akoola-eyebrow akoola-eyebrow-idle"}
					>
						{player.paused
							? t("player.paused")
							: isPlaying
								? t("player.playingFrom", { provider: t(playing.labelKey) })
								: t("player.silence")}
					</div>
					<div className="akoola-title">
						{isPlaying && player.currentTrackUrl
							? <a className="akoola-track-link" href={player.currentTrackUrl} target="_blank" rel="noopener noreferrer">{title}</a>
							: title}
						{isPlaying && player.currentPreview
							? (
								<span className="akoola-preview">
									{" "}
									{t("player.preview")}
								</span>
							)
							: null}
					</div>
					<div className="akoola-sub">
						{!can.play
							? t("player.noPermission")
							: isPlaying && addedBy
								? t("player.addedBy", { name: addedBy })
								: t("player.hint")}
					</div>
				</div>
			</div>

			<div className="akoola-progress">
				<div
					className="akoola-bar-hit"
					data-disabled={canSeek ? "false" : "true"}
					role="slider"
					aria-label={t("player.seek")}
					aria-valuemin={0}
					aria-valuemax={duration ?? 0}
					aria-valuenow={shownElapsed ?? 0}
					onPointerDown={(event) => {
						if (!canSeek)
							return;

						event.currentTarget.setPointerCapture(event.pointerId);
						setScrubSeconds(secondsFromBar(event));
					}}
					onPointerMove={(event) => {
						if (!event.currentTarget.hasPointerCapture(event.pointerId))
							return;

						setScrubSeconds(secondsFromBar(event));
					}}
					onPointerUp={(event) => {
						if (!event.currentTarget.hasPointerCapture(event.pointerId))
							return;

						const seconds = secondsFromBar(event);

						setScrubSeconds(null);
						setPendingSeek(seconds);
						seek(seconds);
					}}
				>
					<div className="akoola-bar">
						<div
							className={
								scrubSeconds === null ? "akoola-bar-fill" : "akoola-bar-fill akoola-bar-fill-scrub"
							}
							style={{ width: `${shownProgress}%` }}
						/>
					</div>
				</div>
				<div className="akoola-times">
					<span>{formatDuration(shownElapsed)}</span>
					<span>{formatDuration(duration)}</span>
				</div>
			</div>

			<div className="akoola-controls">
				<div className="akoola-transport">
					<Tooltip content={t("player.shuffle")}>
						<span className="akoola-tip">
							<button
								type="button"
								className="akoola-ctrl akoola-mode"
								aria-label={t("player.shuffle")}
								aria-pressed={player.shuffle}
								disabled={isBusy || !can.mode}
								onClick={() =>
									controller.setPlaybackMode({ shuffle: !player.shuffle })}
							>
								<ShuffleIcon />
							</button>
						</span>
					</Tooltip>
					<Tooltip content={canStopNow ? t("player.stop") : t("player.nothingToStop")}>
						<span className="akoola-tip">
							<button
								type="button"
								className="akoola-ctrl"
								aria-label={canStopNow ? t("player.stop") : t("player.nothingToStop")}
								disabled={isBusy || !canStopNow}
								onClick={stop}
							>
								<StopIcon size={22} />
							</button>
						</span>
					</Tooltip>

					<Tooltip content={player.paused ? t("player.resume") : t("player.pause")}>
						<span className="akoola-tip">
							<button
								type="button"
								className="akoola-ctrl akoola-ctrl-main"
								aria-label={player.paused ? t("player.resume") : t("player.pause")}
								disabled={isBusy || !isPlaying || !can.pause}
								onClick={pause}
							>
								{player.paused ? <PlayIcon size={22} /> : <PauseIcon size={22} />}
							</button>
						</span>
					</Tooltip>

					<Tooltip content={t("player.next")}>
						<span className="akoola-tip">
							<button
								type="button"
								className="akoola-ctrl"
								aria-label={t("player.next")}
								disabled={
									isBusy || !can.skip || (!isPlaying && player.queue.length === 0)
								}
								onClick={skip}
							>
								<SkipIcon size={22} />
							</button>
						</span>
					</Tooltip>
					<Tooltip content={t(`player.repeat.${player.repeat}`)}>
						<span className="akoola-tip">
							<button
								type="button"
								className="akoola-ctrl akoola-mode"
								aria-label={t(`player.repeat.${player.repeat}`)}
								aria-pressed={player.repeat !== "off"}
								disabled={isBusy || !can.mode}
								onClick={() =>
									controller.setPlaybackMode({ repeat: player.repeat === "off" ? "track" : player.repeat === "track" ? "queue" : "off" })}
							>
								<RepeatIcon single={player.repeat === "track"} />
							</button>
						</span>
					</Tooltip>
				</div>
			</div>

			{errorText ? <div className="akoola-note">{errorText}</div> : null}

			{player.queue.length > 0
				? (
					<Queue
						queue={player.queue}
						isBusy={isBusy}
						canJump={can.jump}
						canRemove={can.remove}
						canMove={can.move}
						onMove={controller.move}
						onJump={jumpTo}
						onRemove={remove}
					/>
				)
				: (
					<div className="akoola-empty">{t("player.emptyQueue")}</div>
				)}

			{!hideCredit
				? (
					<div className="akoola-credit">
						<div className="akoola-madeby">{t("player.madeBy")}</div>
						<img className="akoola-god" src={godGifUrl} alt={t("credit.alt")} />
					</div>
				)
				: null}
			<PopoverContent
				ref={resultsRef}
				side="bottom"
				sideOffset={0}
				hideWhenDetached={false}
				avoidCollisions={false}
				className="akoola-results-overlay"
				aria-label={t("player.searchResults")}
				onOpenAutoFocus={(event) =>
					event.preventDefault()}
				onCloseAutoFocus={(event) =>
					event.preventDefault()}
				onInteractOutside={(event) => {
					// Keep live search open while the provider tabs change its source.
					const searchControls = live ? ".akoola-search, .akoola-providers" : ".akoola-search";

					if (event.target instanceof Element && event.target.closest(searchControls))
						event.preventDefault();
				}}
			>
				{isSearching && (
					<div role="status" className="akoola-search-status">
						<span className="akoola-spinner" aria-hidden="true" />
						{t("player.searching")}
					</div>
				)}
				{!isSearching && !searchResults.length && (
					<div role={empty ? "status" : "alert"} className="akoola-search-status">
						{empty ? t("search.empty", { text: trimmed }) : t(previewError?.key ?? "error.generic", previewError?.params ?? {})}
					</div>
				)}
				{searchResults.map((result) =>
					(
						<button
							key={result.id}
							type="button"
							className="akoola-search-result"
							disabled={isBusy || !canSearch}
							onClick={() => {
								void controller.playSearchResult(result.id);
								setQuery("");
							}}
						>
							<span>{result.label}</span>
							<small>
								{t(providerById(result.provider).labelKey)}
								{" "}
								·
								{" "}
								{formatDuration(result.durationSeconds)}
							</small>
						</button>
					))}
			</PopoverContent>
		</div>
	);
};

const Player = memo(() => {
	const t = usePluginT();
	const [open, setOpen] = useState(false);
	const controller = usePlayer();

	const handleOpenChange = (next: boolean) => {
		setOpen(next);

		if (!next)
			controller.clearSearch();

		const { currentProvider } = controller.player;

		if (next && isProviderId(currentProvider))
			controller.setSource(currentProvider);
	};

	if (controller.isDisconnected)
		return null;

	return (
		<Popover open={open} onOpenChange={handleOpenChange}>
			<Tooltip content={t("player.open")}>
				<PopoverTrigger asChild>
					<Button
						variant="ghost"
						size="icon"
						aria-label={t("player.open")}
						style={{ position: "relative", ...accentVars(controller.source, controller.player.currentProvider) }}
					>
						<span
							className="akoola-toolbar-icon"
							aria-hidden="true"
							style={{ maskImage: `url("${musicNoteUrl}")`, WebkitMaskImage: `url("${musicNoteUrl}")` }}
						/>
						{controller.player.streamActive
							? (
								<span className="akoola-dot">
									<span className="akoola-sr">
										{t("player.playingFrom", {
											provider: t(providerById(controller.player.currentProvider).labelKey)
										})}
									</span>
								</span>
							)
							: null}
					</Button>
				</PopoverTrigger>
			</Tooltip>

			<PopoverContent
				align="end"
				className="akoola-popover"
				style={{ ...panelStyle, ...accentVars(controller.source, controller.player.currentProvider) }}
				onInteractOutside={(event) => {
					if (event.target instanceof Element && event.target.closest(".akoola-results-overlay"))
						event.preventDefault();
				}}
			>
				<Popover
					open={open && controller.searchSettings?.enabled === true && controller.searchOpen}
					onOpenChange={(next) => {
						if (!next)
							controller.clearSearch();
					}}
				>
					<PlayerPanel controller={controller} />
				</Popover>
			</PopoverContent>
		</Popover>
	);
});

export { Player };
