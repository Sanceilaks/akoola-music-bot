import { UnauthorizedError } from "ya-music-api-ts-lib";
import { text, translate, userError, userKey, type MessageParams, type UserText } from "../../i18n/text";
import {
	findStreamer,
	plansFor,
	resolveInstanceProxy,
	resolveMetadataProxy,
	resolveMetadataStreamerIds,
	type EffectiveProxy,
	type MusicProviderId,
	type StoredConfig,
	type StreamingPlan
} from "../config/model";
import { technicalDetail } from "../net/error-detail";
import { createFetch, proxiedFetch, proxyKey } from "../net/fetch";
import { checkVolna } from "../net/volna";
import { searchSongItems } from "../sources/youtube";
import { spotifyClient } from "../sources/spotify-auth";
import { soundcloudSource } from "../sources/soundcloud";
import { searchWithVolna } from "../sources/volna";
import { createClient, searchTrack } from "../yandex";
import { blankTrack, type PlayableTrack } from "../sources/types";
import { openTrackAudio } from "../sources/registry";
import { parseExitIp } from "./checks";

const SAMPLE_QUERY = "never gonna give you up";
const STREAM_SAMPLE_MS = 3_000;
const EXIT_IP_URL = "https://api.ipify.org";

type Found = {
	count: number;
	title: string;
	mediaUrl: string | null;
	trackId: string | null;
};

type StepOutcome = {
	ok: boolean;
	lines: UserText[];
};

type DiagnosticStepId = "disabled" | "connection" | "auth" | "api" | "match" | "stream";

type DiagnosticCursor = {
	mediaUrl: string | null;
	trackId: string | null;
};

type DiagnosticStep = {
	ok: boolean;
	title: UserText;
	lines: UserText[];
};

type DiagnosticReport = {
	ok: boolean;
	steps: DiagnosticStep[];
};

type DiagnosticDeps = {
	connection: (config: StoredConfig, provider: MusicProviderId) => Promise<StepOutcome>;
	volnaSearch: (config: StoredConfig, provider: MusicProviderId) => Promise<Found>;
	youtubeSearch: (config: StoredConfig) => Promise<Found>;
	spotifyAuth: (config: StoredConfig) => Promise<void>;
	spotifySearch: (config: StoredConfig) => Promise<Found>;
	soundcloudSearch: (config: StoredConfig) => Promise<Found>;
	yandexAuth: (config: StoredConfig) => Promise<void>;
	yandexSearch: (config: StoredConfig) => Promise<Found>;
	stream: (config: StoredConfig, provider: MusicProviderId, found: Found) => Promise<StepOutcome>;
};

const statusOf = (error: unknown): number | null => {
	if (!error || typeof error !== "object" || !("status" in error))
		return null;

	return typeof error.status === "number" ? error.status : null;
};

const paramsOf = (error: unknown): MessageParams | undefined =>
	error && typeof error === "object" && "userParams" in error
		? (error as { userParams?: MessageParams }).userParams
		: undefined;

const VAGUE_KEYS = new Set(["diag.failed", "spotify.failed", "upstream.failed", "youtube.failed"]);

const detailLine = (error: unknown): UserText | null => {
	const detail = technicalDetail(error);

	return detail ? text("diag.detail", { detail }) : null;
};

const failureLines = (error: unknown, provider: MusicProviderId): UserText[] => {
	const key = userKey(error);
	const detail = detailLine(error);
	const params = paramsOf(error);

	if (key === "stream.allFailed") {
		const reasons = String(params?.reasons ?? "")
			.split(",")
			.map((reason) =>
				reason.trim())
			.filter(Boolean);

		const lines = reasons.length > 0
			? reasons.map((reason) =>
				text(reason))
			: [text("diag.failed")];

		if (detail)
			lines.push(detail);

		return lines;
	}

	if (key && !VAGUE_KEYS.has(key))
		return detail ? [text(key, params), detail] : [text(key, params)];

	if (error instanceof UnauthorizedError)
		return detail ? [text("auth.rejected"), detail] : [text("auth.rejected")];

	const status = statusOf(error);

	if (provider === "spotify" && (status === 401 || status === 403))
		return detail ? [text("spotify.forbidden"), detail] : [text("spotify.forbidden")];

	if (provider === "spotify" && status === 404)
		return detail ? [text("spotify.missing"), detail] : [text("spotify.missing")];

	if (status)
		return detail ? [text("diag.http", { status }), detail] : [text("diag.http", { status })];

	if (detail)
		return [detail];

	if (key)
		return [text(key, params)];

	return [text("diag.failed")];
};

const routeLine = (proxy: EffectiveProxy): UserText =>
	proxy.kind === "direct" ? text("diag.viaDirect") : text("diag.viaProxy", { name: proxy.name });

const entryLine = (plan: StreamingPlan): UserText => {
	const proxy = plan.proxy.kind === "proxy" ? plan.proxy.name : null;

	if (plan.mode === "volna") {
		const name = plan.streamer?.name || "Volna";

		return proxy ? text("diag.entryVolnaProxy", { name, proxy }) : text("diag.entryVolnaDirect", { name });
	}

	if (plan.mode === "ydls") {
		const name = plan.streamer?.name || "YDLS";

		return proxy
			? text("diag.entryYdlsProxy", { name, proxy })
			: text("diag.entryYdlsDirect", { name });
	}

	if (plan.mode === "raw-link")
		return proxy
			? text("diag.entryRawProxy", { proxy })
			: text("diag.entryRawDirect");

	return proxy ? text("diag.entryYtdlpProxy", { proxy }) : text("diag.entryYtdlpDirect");
};

const describeFound = (proxy: EffectiveProxy, found: Found): StepOutcome => {
	const lines = [routeLine(proxy)];

	if (found.count <= 0) {
		lines.push(text("diag.apiEmpty"));

		return { ok: false, lines };
	}

	lines.push(text("diag.apiOk", { count: found.count, title: found.title || "—" }));

	return { ok: true, lines };
};

const volnaMetadataPlan = (config: StoredConfig, id: string): StreamingPlan => {
	const streamer = findStreamer(config, id, "volna");

	return {
		id,
		mode: "volna",
		proxy: resolveInstanceProxy(config, streamer, "metadata"),
		mediaUrl: "",
		streamer
	};
};

const volnaMetadataLines = (config: StoredConfig, provider: MusicProviderId): UserText[] =>
	resolveMetadataStreamerIds(config, provider).map((id) =>
		entryLine(volnaMetadataPlan(config, id)));

const describeVolnaFound = (config: StoredConfig, provider: MusicProviderId, found: Found): StepOutcome => {
	const lines = volnaMetadataLines(config, provider);

	if (found.count <= 0) {
		lines.push(text("diag.apiEmpty"));

		return { ok: false, lines };
	}

	lines.push(text("diag.apiOk", { count: found.count, title: found.title || "—" }));

	return { ok: true, lines };
};

const nativeConnection = async (config: StoredConfig, provider: MusicProviderId): Promise<StepOutcome> => {
	const proxy = resolveMetadataProxy(config, provider);
	const route = routeLine(proxy);

	if (proxy.kind === "proxy" && proxy.protocol !== "http" && proxy.protocol !== "https")
		return { ok: false, lines: [route, text("admin.proxyTransport")] };

	try {
		const response = await proxiedFetch(proxy, EXIT_IP_URL, { signal: AbortSignal.timeout(8_000) });
		const body = (await response.text()).slice(0, 200);
		const ip = parseExitIp(body.slice(0, 64));

		if (!response.ok || !ip) {
			const statusText = response.statusText.trim();

			const detail = [!response.ok ? `HTTP ${response.status}${statusText ? ` ${statusText}` : ""}` : "exit ip", body]
				.filter(Boolean)
				.join(" ");

			return { ok: false, lines: [route, text("diag.detail", { detail: detail.slice(0, 400) })] };
		}

		return { ok: true, lines: [route, text("admin.testExitIp", { ip })] };
	} catch (error) {
		const detail = technicalDetail(error);

		return {
			ok: false,
			lines: [route, detail ? text("diag.detail", { detail }) : text("diag.unreachable")]
		};
	}
};

const streamingVolnaPlans = (config: StoredConfig, provider: MusicProviderId): StreamingPlan[] =>
	plansFor(config, provider, "").filter((plan) =>
		plan.mode === "volna" && plan.streamer);

const spotifyNeedsMatch = (config: StoredConfig): boolean =>
	config.providers.spotify.localVolnaMatch
	|| plansFor(config, "spotify", "").some((plan) =>
		plan.mode !== "volna");

const checkVolnaRoute = async (
	plan: StreamingPlan,
	route: "metadata" | "streaming" | "both",
	lines: UserText[]
): Promise<boolean> => {
	if (!plan.streamer)
		throw userError("admin.streamerMissing");

	const result = await checkVolna(plan.streamer, plan.proxy);

	lines.push(text(`admin.checkRoute.${route}`), entryLine(plan), result.message);

	return result.ok;
};

const diagnosticConnection = async (config: StoredConfig, provider: MusicProviderId): Promise<StepOutcome> => {
	const metadataIds = resolveMetadataStreamerIds(config, provider);
	const streamPlans = streamingVolnaPlans(config, provider);
	const lines: UserText[] = [];
	let ok = true;

	if (metadataIds.length === 0) {
		const native = await nativeConnection(config, provider);

		lines.push(...native.lines);

		if (!native.ok)
			ok = false;
	}

	const checked = new Set<string>();
	const healthy = new Set<string>();
	let metadataReachable = metadataIds.length === 0;

	for (const id of metadataIds) {
		const metadataPlan = volnaMetadataPlan(config, id);

		const streamPlan = streamPlans.find((plan) =>
			plan.streamer?.id === id);

		const sameRoute = !!streamPlan && proxyKey(streamPlan.proxy) === proxyKey(metadataPlan.proxy);
		const reachable = await checkVolnaRoute(sameRoute && streamPlan ? streamPlan : metadataPlan, sameRoute ? "both" : "metadata", lines);
		const metadataKey = `${id}:${proxyKey(metadataPlan.proxy)}`;

		checked.add(metadataKey);

		if (sameRoute && streamPlan)
			checked.add(`${id}:${proxyKey(streamPlan.proxy)}`);

		if (reachable) {
			metadataReachable = true;
			healthy.add(metadataKey);

			if (sameRoute && streamPlan)
				healthy.add(`${id}:${proxyKey(streamPlan.proxy)}`);
		}
	}

	if (!metadataReachable)
		ok = false;

	let streamingReachable = streamPlans.length === 0;

	const streamPlansOnly = plansFor(config, provider, "").every((plan) =>
		plan.mode === "volna");

	for (const plan of streamPlans) {
		if (!plan.streamer)
			continue;

		const key = `${plan.streamer.id}:${proxyKey(plan.proxy)}`;

		if (checked.has(key)) {
			if (healthy.has(key))
				streamingReachable = true;

			continue;
		}

		if (await checkVolnaRoute(plan, "streaming", lines))
			streamingReachable = true;
	}

	if (streamPlansOnly && !streamingReachable)
		ok = false;

	return { ok, lines };
};

const readFor = async (stream: ReadableStream<Uint8Array>, ms: number): Promise<number> => {
	const reader = stream.getReader();
	const deadline = Date.now() + ms;
	let bytes = 0;

	try {
		while (Date.now() < deadline) {
			const remaining = Math.max(1, deadline - Date.now());

			const result = await new Promise<
				| { kind: "timeout" }
				| { kind: "chunk"; chunk: Awaited<ReturnType<typeof reader.read>> }
				| { kind: "error"; error: unknown }
			>((resolve) => {
				const timer = setTimeout(() =>
					resolve({ kind: "timeout" }), remaining);

				reader.read().then(
					(chunk) => {
						clearTimeout(timer);
						resolve({ kind: "chunk", chunk });
					},
					(error: unknown) => {
						clearTimeout(timer);
						resolve({ kind: "error", error });
					}
				);
			});

			if (result.kind === "timeout")
				break;

			if (result.kind === "error")
				throw result.error;

			if (result.chunk.done)
				break;

			bytes += result.chunk.value.byteLength;
		}
	} finally {
		await reader.cancel().catch(() =>
			undefined);
	}

	return bytes;
};

const requireSpotifyCredentials = (config: StoredConfig): void => {
	const provider = config.providers.spotify;

	if (!provider.clientId.trim() || !provider.clientSecret.trim())
		throw userError("spotify.credentials");
};

const liveDeps = (): DiagnosticDeps =>
	({
		connection: diagnosticConnection,
		volnaSearch: async (config, provider) => {
			const ids = resolveMetadataStreamerIds(config, provider);

			const tracks = await searchWithVolna(
				config,
				provider,
				SAMPLE_QUERY,
				Math.min(5, config.searchResultLimit),
				ids,
				AbortSignal.timeout(15_000)
			);

			const [first] = tracks;

			return {
				count: tracks.length,
				title: first?.label ?? "",
				mediaUrl: first?.canonicalUrl ?? null,
				trackId: first?.trackId ?? null
			};
		},
		youtubeSearch: async (config) => {
			const songs = await searchSongItems(config, SAMPLE_QUERY);
			const [first] = songs;

			return {
				count: songs.length,
				title: first?.recording.title ?? "",
				mediaUrl: first ? `https://www.youtube.com/watch?v=${first.id}` : null,
				trackId: first?.id ?? null
			};
		},
		spotifyAuth: async (config) => {
			requireSpotifyCredentials(config);

			const authenticated = await spotifyClient(config).authenticate();

			if (!authenticated.authenticated)
				throw userError("spotify.forbidden");
		},
		spotifySearch: async (config) => {
			requireSpotifyCredentials(config);

			const found = await spotifyClient(config).search(SAMPLE_QUERY, ["track"], undefined, 5);

			const items = found.tracks.items.filter((item) =>
				item.id);

			const [first] = items;

			return {
				count: items.length,
				title: first?.name ?? "",
				mediaUrl: null,
				trackId: first?.id ?? null
			};
		},
		soundcloudSearch: async (config) => {
			const found = await soundcloudSource.resolve(SAMPLE_QUERY, { config, bitrate: config.bitrate });
			const [first] = found.tracks;

			return {
				count: found.tracks.length,
				title: first?.label ?? "",
				mediaUrl: first?.canonicalUrl ?? null,
				trackId: first?.trackId ?? null
			};
		},
		yandexAuth: async (config) => {
			const token = config.providers.yandex.token.trim();

			if (!token)
				throw userError("auth.missing");

			await createClient(token, createFetch(resolveMetadataProxy(config, "yandex"))).account.status();
		},
		yandexSearch: async (config) => {
			const token = config.providers.yandex.token.trim();

			if (!token)
				throw userError("auth.missing");

			const fetchImpl = createFetch(resolveMetadataProxy(config, "yandex"));
			const track = await searchTrack(createClient(token, fetchImpl), SAMPLE_QUERY);

			return { count: 1, title: track.label, mediaUrl: null, trackId: track.trackId };
		},
		stream: async (config, provider, found) => {
			if (!found.mediaUrl && !found.trackId)
				throw userError("diag.skippedNoMedia");

			const playable: PlayableTrack = blankTrack({
				sourceId: provider,
				trackId: found.trackId ?? "diagnostic",
				label: found.title,
				coverUrl: null,
				durationSeconds: null,
				source: "search",
				canonicalUrl: found.mediaUrl
			});

			const audio = await openTrackAudio(
				playable,
				{ config, bitrate: config.bitrate },
				AbortSignal.timeout(20_000)
			);

			try {
				if (!audio.body && audio.streamInput)
					return { ok: true, lines: [text("diag.streamStopped")] };

				const bytes = audio.body ? await readFor(audio.body.stream, STREAM_SAMPLE_MS) : 0;

				if (bytes <= 0)
					throw userError("diag.streamEmpty");

				return { ok: true, lines: [text("diag.streamStopped")] };
			} finally {
				audio.body?.cancel();
				await audio.remove?.().catch(() =>
					undefined);
			}
		}
	});

const STEP_TITLE: Record<DiagnosticStepId, string> = {
	disabled: "diag.step.disabled",
	connection: "diag.step.connection",
	auth: "diag.step.auth",
	api: "diag.step.api",
	match: "diag.step.match",
	stream: "diag.step.stream"
};

const diagnosticSteps = (provider: MusicProviderId, enabled: boolean, config?: StoredConfig): DiagnosticStepId[] => {
	const steps: DiagnosticStepId[] = [];

	if (!enabled)
		steps.push("disabled");

	steps.push("connection");

	if (provider === "spotify" || provider === "yandex")
		steps.push("auth");

	steps.push("api");

	if (provider === "spotify" && (!config || spotifyNeedsMatch(config)))
		steps.push("match");

	steps.push("stream");

	return steps;
};

const failedStep = (step: DiagnosticStepId, error: unknown, provider: MusicProviderId): DiagnosticStep =>
	({
		ok: false,
		title: text(STEP_TITLE[step]),
		lines: failureLines(error, provider)
	});

const streamStep = async (
	config: StoredConfig,
	provider: MusicProviderId,
	playable: Found,
	deps: DiagnosticDeps,
	onFailure?: (error: unknown) => void
): Promise<DiagnosticStep> => {
	if (!playable.mediaUrl && !playable.trackId)
		return { ok: false, title: text("diag.step.stream"), lines: [text("diag.skippedNoMedia")] };

	const plans = plansFor(config, provider, playable.mediaUrl ?? "");
	const described = plans.map(entryLine);

	if (plans.length === 0)
		return { ok: false, title: text("diag.step.stream"), lines: [text("stream.none")] };

	try {
		const outcome = await deps.stream(config, provider, playable);

		return { ok: outcome.ok, title: text("diag.step.stream"), lines: [...described, ...outcome.lines] };
	} catch (error) {
		onFailure?.(error);

		return {
			ok: false,
			title: text("diag.step.stream"),
			lines: [...described, ...failureLines(error, provider)]
		};
	}
};

const runDiagnosticStep = async (
	config: StoredConfig,
	provider: MusicProviderId,
	step: DiagnosticStepId,
	cursor: DiagnosticCursor,
	deps: DiagnosticDeps = liveDeps(),
	onFailure?: (error: unknown) => void
): Promise<{ step: DiagnosticStep; mediaUrl: string | null; trackId: string | null }> => {
	let reported = false;

	const report = (error: unknown) => {
		reported = true;
		onFailure?.(error);
	};

	const finish = (diagnosticStep: DiagnosticStep, found?: Found | null) => {
		if (!diagnosticStep.ok && !reported && step !== "disabled")
			report(new Error(diagnosticStep.lines.map((line) =>
				translate("en", line.key, line.params)).join(" | ")));

		return {
			step: diagnosticStep,
			mediaUrl: found?.mediaUrl ?? null,
			trackId: found?.trackId ?? null
		};
	};

	if (!diagnosticSteps(provider, config.providers[provider].enabled, config).includes(step))
		return finish(failedStep(step, userError("diag.failed"), provider));

	if (step === "disabled")
		return finish({ ok: false, title: text("diag.step.disabled"), lines: [text("diag.disabled")] });

	if (step === "connection")
		try {
			const connection = await deps.connection(config, provider);

			return finish({ ok: connection.ok, title: text("diag.step.connection"), lines: connection.lines });
		} catch (error) {
			report(error);

			return finish(failedStep(step, error, provider));
		}

	if (step === "auth")
		try {
			const volna = resolveMetadataStreamerIds(config, provider).length > 0;

			if (provider === "spotify")
				await deps.spotifyAuth(config);
			else if (provider === "yandex" && volna) {
				if (!config.providers.yandex.token.trim())
					throw userError("auth.missing");
			} else if (provider === "yandex")
				await deps.yandexAuth(config);

			return finish({
				ok: true,
				title: text("diag.step.auth"),
				lines: [
					...(provider === "yandex" && volna
						? volnaMetadataLines(config, provider)
						: [routeLine(resolveMetadataProxy(config, provider))]),
					text(provider === "spotify"
						? "diag.spotifyAuth"
						: provider === "yandex" && volna
							? "diag.yandexTokenReady"
							: "diag.yandexAuth")
				]
			});
		} catch (error) {
			report(error);

			return finish(failedStep(step, error, provider));
		}

	if (step === "api" || step === "match") {
		const routeProvider: MusicProviderId = step === "match" ? "youtube" : provider;
		const volnaIds = step === "api" ? resolveMetadataStreamerIds(config, provider) : [];

		const keepSpotifyTrack = step === "match" && !!cursor.trackId
			&& plansFor(config, "spotify", "").some((plan) =>
				plan.mode === "volna");

		try {
			const found
				= volnaIds.length
					? await deps.volnaSearch(config, provider)
					: step === "match" || provider === "youtube"
						? await deps.youtubeSearch(config)
						: provider === "spotify"
							? await deps.spotifySearch(config)
							: provider === "soundcloud"
								? await deps.soundcloudSearch(config)
								: await deps.yandexSearch(config);

			const outcome = volnaIds.length
				? describeVolnaFound(config, provider, found)
				: describeFound(resolveMetadataProxy(config, routeProvider), found);

			return finish(
				{ ok: outcome.ok, title: text(STEP_TITLE[step]), lines: outcome.lines },
				keepSpotifyTrack ? { ...found, ...cursor } : outcome.ok ? found : null
			);
		} catch (error) {
			report(error);

			return finish(failedStep(step, error, routeProvider));
		}
	}

	try {
		return finish(
			await streamStep(
				config,
				provider,
				{
					count: cursor.mediaUrl || cursor.trackId ? 1 : 0,
					title: "",
					mediaUrl: cursor.mediaUrl,
					trackId: cursor.trackId
				},
				deps,
				report
			)
		);
	} catch (error) {
		report(error);

		return finish(failedStep(step, error, provider));
	}
};

const runDiagnostic = async (
	config: StoredConfig,
	provider: MusicProviderId,
	deps: DiagnosticDeps = liveDeps()
): Promise<DiagnosticReport> => {
	const steps: DiagnosticStep[] = [];
	let mediaUrl: string | null = null;
	let trackId: string | null = null;
	let apiOk = true;

	for (const step of diagnosticSteps(provider, config.providers[provider].enabled, config)) {
		const result = await runDiagnosticStep(config, provider, step, { mediaUrl, trackId }, deps);

		steps.push(result.step);

		if (step === "api")
			apiOk = result.step.ok;

		if (result.mediaUrl && (step !== "match" || apiOk))
			mediaUrl = result.mediaUrl;

		if (result.trackId && (step !== "match" || apiOk))
			trackId = result.trackId;
	}

	return { ok: steps.every((item) =>
		item.ok), steps };
};

export { diagnosticSteps, runDiagnostic, runDiagnosticStep };
export type { DiagnosticCursor, DiagnosticReport, DiagnosticStep, DiagnosticStepId };
