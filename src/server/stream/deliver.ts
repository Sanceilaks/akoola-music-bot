import { plansFor, type MusicProviderId, type StoredConfig } from "../config/model";
import { userError } from "../../i18n/text";
import { openVolna } from "../net/volna";
import type { ResolvedAudio } from "../sources/types";
import { openRawLinkPlan, type RawLinkResolver } from "./raw-link";
import { failureLine, streamingOptionLabel, type StreamLog } from "./label";
import { firstAudio } from "./race";
import { openYdls } from "./ydls";
import { openYtDlp } from "./ytdlp";

const START_TIMEOUT_MS = 20_000;

type AudioOptions = {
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
		open: (url: string) => Promise<T>
	): Promise<T> => {
		const urls = await resolveLegacyUrls(startup);
		let failure: unknown;

		if (urls.length === 0)
			throw userError("spotify.noMatch");

		for (const url of urls)
			try {
				return await open(url);
			} catch (error) {
				if (startup.aborted)
					throw error;

				failure = error;
				log?.error("Matched recording failed to open", failureLine(error));
			}

		throw failure;
	};

	const winner = await firstAudio(
		plans.map((plan) =>
			({
				id: plan.id,
				start: async (child) => {
					const timeout = AbortSignal.timeout(START_TIMEOUT_MS);
					const startup = AbortSignal.any([child, timeout]);

					const opened = await (async () => {
						switch (plan.mode) {
							case "volna": {
								if (!plan.streamer)
									throw userError("admin.streamerMissing");

								const { streamer } = plan;

								if (provider === "spotify" && config.providers.spotify.localVolnaMatch && options.matchLegacyUrl)
									return openLegacy(startup, (url) =>
										openVolna(streamer, plan.proxy, url, child, timeout, { config, provider: "youtube" }));

								return openVolna(streamer, plan.proxy, mediaUrl, child, timeout, { config, provider });
							}

							case "raw-link":
								if (!options.resolveRaw)
									throw userError("stream.none");

								return openRawLinkPlan(plan.proxy, options.resolveRaw, startup, child);

							case "ydls": {
								const { streamer } = plan;

								if (!streamer)
									throw userError("admin.streamerMissing");

								return openLegacy(startup, (url) =>
									openYdls(streamer.baseUrl, streamer.headers, url, plan.proxy, child, timeout));
							}

							case "yt-dlp":
								return openLegacy(startup, (url) =>
									openYtDlp(url, plan.proxy, child, timeout, config.ytDlpCookies));
						}
					})().catch((error: unknown) => {
						if (timeout.aborted && !child.aborted)
							throw userError("stream.timeout");

						if (child.aborted)
							throw userError("stream.cancelled");

						throw error;
					});

					if (timeout.aborted && !child.aborted) {
						if ("url" in opened)
							void opened.remove?.();
						else
							opened.cancel();

						throw userError("stream.timeout", { detail: "audio was ready only after the start deadline" });
					}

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
		}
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
