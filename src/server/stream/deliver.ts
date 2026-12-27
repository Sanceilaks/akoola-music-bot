import { plansFor, type MusicProviderId, type StoredConfig } from "../config/model";
import { userError } from "../../i18n/text";
import { openVolna } from "../net/volna";
import type { ResolvedAudio } from "../sources/types";
import { openRawLinkPlan, type RawLinkResolver } from "./raw-link";
import { failureLine, streamingOptionLabel, type StreamLog } from "./label";
import { isDeadline } from "./deadline";
import { firstAudio } from "./race";
import { openYdls } from "./ydls";
import { openYtDlp } from "./ytdlp";

const MATCH_ATTEMPT_MS = 10_000;

type AudioOptions = {
	startDeadline?: number;
	resolveRaw?: RawLinkResolver;
	matchLegacyUrl?: (signal: AbortSignal) => Promise<string | readonly string[]>;
};

const waitForMatch = async <T>(match: Promise<T>, signal: AbortSignal): Promise<T> => {
	signal.throwIfAborted();

	let stop: () => void = () => {};

	const aborted = new Promise<never>((_, reject) => {
		stop = () =>
			reject(signal.reason);
		signal.addEventListener("abort", stop, { once: true });
	});

	try {
		return await Promise.race([match, aborted]);
	} finally {
		signal.removeEventListener("abort", stop);
	}
};

const openProviderAudio = async (
	config: StoredConfig,
	provider: MusicProviderId,
	mediaUrl: string,
	signal: AbortSignal,
	log?: StreamLog,
	options: AudioOptions = {},
	seek = false
): Promise<ResolvedAudio> => {
	const plans = plansFor(config, provider, mediaUrl).filter((plan) =>
		!seek || plan.mode !== "volna");

	if (plans.length === 0)
		throw userError("stream.none");

	// Give each transport a slot before trying more instances of the same kind.
	const modes = new Set(plans.map((plan) =>
		plan.mode));

	const first = plans.filter((plan) =>
		modes.delete(plan.mode));

	const ordered = [...first, ...plans.filter((plan) =>
		!first.includes(plan))];

	const labels = new Map(plans.map((plan) =>
		[plan.id, streamingOptionLabel({
			mode: plan.mode,
			proxy: plan.proxy,
			streamerName: plan.streamer?.name
		})]));

	const matchAbort = new AbortController();
	let match: Promise<string[]> | undefined;

	const resolveLegacyUrls = (startup: AbortSignal): Promise<string[]> => {
		if (!options.matchLegacyUrl)
			return Promise.resolve([mediaUrl]);

		match ??= options.matchLegacyUrl(AbortSignal.any([signal, matchAbort.signal])).then((value) =>
			typeof value === "string" ? [value] : [...value]);

		return waitForMatch(match, startup);
	};

	const openLegacy = async <T>(
		startup: AbortSignal,
		open: (url: string, deadline: AbortSignal) => Promise<T>
	): Promise<T> => {
		const urls = await resolveLegacyUrls(startup);
		let failure: unknown;

		if (urls.length === 0)
			throw userError("spotify.noMatch");

		for (const [index, url] of urls.entries())
			try {
				startup.throwIfAborted();

				const more = index + 1 < urls.length;

				return await open(url, more ? AbortSignal.timeout(MATCH_ATTEMPT_MS) : startup);
			} catch (error) {
				if (startup.aborted)
					throw error;

				failure = error;
				log?.error("Matched recording failed to open", failureLine(error));
			}

		throw failure;
	};

	const remaining = !seek && options.startDeadline !== undefined
		? Math.ceil(options.startDeadline - performance.now())
		: undefined;

	if (remaining !== undefined && remaining <= 0)
		throw userError("stream.timeout");

	const winner = await firstAudio(
		ordered.map((plan) =>
			({
				id: plan.id,
				start: async (child) => {
					const opened = await (async () => {
						switch (plan.mode) {
							case "volna": {
								if (!plan.streamer)
									throw userError("admin.streamerMissing");

								const { streamer } = plan;

								if (provider === "spotify" && config.providers.spotify.localVolnaMatch && options.matchLegacyUrl)
									return openLegacy(child, (url, deadline) =>
										openVolna(streamer, plan.proxy, url, child, deadline, { config, provider: "youtube" }));

								return openVolna(streamer, plan.proxy, mediaUrl, child, child, { config, provider });
							}

							case "raw-link":
								if (!options.resolveRaw)
									throw userError("stream.none");

								return openRawLinkPlan(plan.proxy, options.resolveRaw, child);

							case "ydls": {
								const { streamer } = plan;

								if (!streamer)
									throw userError("admin.streamerMissing");

								return openLegacy(child, (url, deadline) =>
									openYdls(streamer.baseUrl, streamer.headers, url, plan.proxy, child, deadline));
							}

							case "yt-dlp":
								return openLegacy(child, (url, deadline) =>
									openYtDlp(url, plan.proxy, child, deadline, config.ytDlpCookies));
						}
					})().catch((error: unknown) => {
						if (isDeadline(child))
							throw userError("stream.timeout");

						if (child.aborted)
							throw userError("stream.cancelled");

						throw error;
					});

					return {
						id: plan.id,
						stream: "stream" in opened
							? opened.stream
							: new ReadableStream<Uint8Array>({ start(controller) {
								controller.close();
							} }),
						cancel: "url" in opened
							? () => {
								void opened.remove?.();
							}
							: opened.cancel,
						codec: "codec" in opened ? opened.codec : plan.mode === "volna" ? null : "m4a",
						audio: "url" in opened ? opened : undefined
					};
				}
			})),
		signal,
		{
			failed: (id, error) => {
				log?.error(`Streaming option failed: ${labels.get(id) ?? id}`, failureLine(error));
			}
		},
		remaining
	).finally(() =>
		matchAbort.abort());

	const winnerMode = plans.find((plan) =>
		plan.id === winner.id)?.mode;

	return winner.audio ?? {
		url: "pipe:0",
		preview: false,
		decryptionKey: null,
		codec: winner.codec,
		route: labels.get(winner.id) ?? winner.id,
		remove: async () =>
			winner.cancel(),
		body: { stream: winner.stream, cancel: winner.cancel },
		reopen: winnerMode === "volna"
			? null
			: (next) =>
				openProviderAudio(config, provider, mediaUrl, next, log, options, true)
	};
};

export { openProviderAudio };
