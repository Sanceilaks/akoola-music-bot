import type { AccessToken } from "@spotify/web-api-ts-sdk";
import { text, userError } from "../../i18n/text";
import { assertVolnaTrust, type EffectiveProxy, type MusicProviderId, type StoredConfig, type StoredStreamer } from "../config/model";
import { requireSpotifyCredentials, spotifyConnection } from "../sources/spotify-auth";
import { isDeadline } from "../stream/deadline";
import { probeAudio, type ProbedBody } from "../stream/probe";
import { createFetch } from "./fetch";

const YANDEX_TOKEN_HEADER = "X-Yandex-Music-Token";
const SPOTIFY_TOKEN_HEADER = "X-Spotify-Token";

type VolnaProvider = { config: StoredConfig; provider: MusicProviderId };

type VolnaSearch = { source: string; query: string; limit: number };

const ERROR_CODES = new Set([
	"invalid_url", "unsupported_source", "invalid_search", "not_implemented",
	"yandex_token_required", "invalid_yandex_token_header", "invalid_yandex_token",
	"yandex_unsupported_path", "yandex_not_found", "yandex_unavailable", "yandex_bad_response",
	"soundcloud_unsupported_path", "soundcloud_not_found", "soundcloud_unavailable", "soundcloud_bad_response",
	"youtube_unsupported_path", "youtube_live_unsupported", "youtube_not_found", "youtube_playback_restricted",
	"youtube_no_audio", "youtube_unavailable", "youtube_bad_response", "youtube_solver_failed", "youtube_solver_busy",
	"youtube_search_unavailable", "youtube_search_bad_response",
	"spotify_unsupported_path", "spotify_not_found", "spotify_youtube_no_match", "spotify_unavailable",
	"spotify_bad_response", "spotify_playlist_incomplete",
	"spotify_playback_no_match", "spotify_playback_unavailable",
	"yandex_album_unavailable", "yandex_album_incomplete", "spotify_album_incomplete", "youtube_collection_incomplete"
]);

const requestVolna = async (
	server: StoredStreamer,
	proxy: EffectiveProxy,
	endpoint: "metadata" | "stream" | "health" | "search",
	signal: AbortSignal,
	mediaUrl?: string,
	credential?: { name: string; value: string },
	search?: VolnaSearch
): Promise<Response> => {
	const url = new URL(server.baseUrl);

	url.pathname = url.pathname.replace(/\/+$/, "") + (endpoint === "health" ? "/healthz" : `/api/v1/${endpoint}`);
	url.search = "";
	url.hash = "";

	if (mediaUrl)
		url.searchParams.set("url", mediaUrl);

	if (search) {
		url.searchParams.set("source", search.source);
		url.searchParams.set("query", search.query);
		url.searchParams.set("limit", String(search.limit));
	}

	const headers = new Headers(server.headers.map(({ name, value }): [string, string] =>
		[name, value]));

	headers.delete(YANDEX_TOKEN_HEADER);
	headers.delete(SPOTIFY_TOKEN_HEADER);

	if (credential)
		headers.set(credential.name, credential.value);

	signal.throwIfAborted();

	return createFetch(proxy)(url, { headers, signal, redirect: "manual" });
};

const readShortBody = async (response: Response, limit: number): Promise<string> => {
	const reader = response.body?.getReader();

	if (!reader)
		return "";

	const decoder = new TextDecoder();
	let raw = "";
	let bytes = 0;

	try {
		while (bytes < limit) {
			const { done, value } = await reader.read();

			if (done)
				break;

			const chunk = value.subarray(0, limit - bytes);

			bytes += chunk.length;
			raw += decoder.decode(chunk, { stream: true });
		}
	} finally {
		void reader.cancel().catch(() =>
			undefined);
		reader.releaseLock();
	}

	return raw + decoder.decode();
};

const errorCode = async (response: Response): Promise<unknown> => {
	const raw = await readShortBody(response, 512);

	try {
		return JSON.parse(raw)?.error;
	} catch {
		// A proxy or reverse proxy can return an HTML error.
		return null;
	}
};

const responseError = (status: number, code: unknown): Error => {
	const known = typeof code === "string" && ERROR_CODES.has(code) ? code : null;

	return userError("volna.http", {
		status,
		code: known ?? "—",
		detail: known ? `HTTP ${status} (${known})` : `HTTP ${status}`
	});
};

const waitForToken = async (token: Promise<AccessToken>, signal: AbortSignal): Promise<AccessToken> => {
	const aborted = Promise.withResolvers<never>();

	const stop = () =>
		aborted.reject(signal.reason);

	signal.addEventListener("abort", stop, { once: true });

	try {
		if (signal.aborted)
			stop();

		return await Promise.race([token, aborted.promise]);
	} finally {
		signal.removeEventListener("abort", stop);
	}
};

const requestMedia = async (
	server: StoredStreamer,
	proxy: EffectiveProxy,
	endpoint: "metadata" | "stream" | "search",
	signal: AbortSignal,
	mediaUrl: string | undefined,
	source: VolnaProvider,
	search?: VolnaSearch
): Promise<Response> => {
	const request = (credential?: { name: string; value: string }) =>
		requestVolna(server, proxy, endpoint, signal, mediaUrl, credential, search);

	if (source.provider !== "spotify") {
		let credential;

		if (source.provider === "yandex") {
			assertVolnaTrust(server, proxy);

			const value = source.config.providers.yandex.token.trim();

			if (!value)
				throw userError("auth.missing");

			credential = { name: YANDEX_TOKEN_HEADER, value };
		}

		const response = await request(credential);

		if (!response.ok)
			throw responseError(response.status, await errorCode(response));

		return response;
	}

	requireSpotifyCredentials(source.config);
	assertVolnaTrust(server, proxy);

	const { auth } = spotifyConnection(source.config);
	let retried = false;

	// Each request may retry once, and only before returning a successful body.
	for (;;) {
		signal.throwIfAborted();

		const token = await waitForToken(auth.getOrCreateAccessToken(), signal);
		const response = await request({ name: SPOTIFY_TOKEN_HEADER, value: `Bearer ${token.access_token}` });

		if (response.ok)
			return response;

		const code = await errorCode(response);
		const { status } = response;

		if (status === 401 && code === "invalid_spotify_token") {
			auth.rejectAccessToken(token);

			if (!retried) {
				retried = true;
				continue;
			}

			throw userError("volna.spotifyTokenRejected", { detail: "HTTP 401 (invalid_spotify_token)" });
		}

		if (status === 401 && code === "spotify_token_required")
			throw userError("volna.spotifyTokenRequired", { detail: "HTTP 401 (spotify_token_required)" });

		if (status === 400 && code === "invalid_spotify_token_header")
			throw userError("volna.spotifyTokenHeaderInvalid", { detail: "HTTP 400 (invalid_spotify_token_header)" });

		if (status === 401 && code === "spotify_access_denied")
			throw userError("volna.spotifyAccessDenied", { detail: "HTTP 401 (spotify_access_denied)" });

		throw responseError(status, code);
	}
};

const readVolnaJson = async (
	server: StoredStreamer,
	proxy: EffectiveProxy,
	endpoint: "metadata" | "search",
	mediaUrl: string | undefined,
	source: VolnaProvider,
	cancelled?: AbortSignal,
	search?: VolnaSearch
): Promise<unknown> => {
	const timeout = AbortSignal.timeout(20_000);
	const signal = cancelled ? AbortSignal.any([cancelled, timeout]) : timeout;

	try {
		const response = await requestMedia(server, proxy, endpoint, signal, mediaUrl, source, search);

		try {
			return await response.json();
		} catch (error) {
			if (error instanceof SyntaxError)
				throw userError("volna.metadataInvalid");

			throw error;
		}
	} catch (error) {
		if (error instanceof Error && "userKey" in error)
			throw error;

		throw userError(signal.aborted ? "volna.timeout" : "volna.unavailable", {}, error);
	}
};

const readVolnaMetadata = async (
	server: StoredStreamer,
	proxy: EffectiveProxy,
	mediaUrl: string,
	source: VolnaProvider,
	cancelled?: AbortSignal
): Promise<unknown> =>
	readVolnaJson(server, proxy, "metadata", mediaUrl, source, cancelled);

const readVolnaSearch = async (
	server: StoredStreamer,
	proxy: EffectiveProxy,
	search: VolnaSearch,
	source: VolnaProvider,
	cancelled?: AbortSignal
): Promise<unknown> =>
	readVolnaJson(server, proxy, "search", undefined, source, cancelled, search);

const openVolna = async (
	server: StoredStreamer,
	proxy: EffectiveProxy,
	mediaUrl: string,
	signal: AbortSignal,
	deadline: AbortSignal,
	source: VolnaProvider
): Promise<ProbedBody> => {
	const request = new AbortController();
	const startup = AbortSignal.any([signal, deadline]);

	const stop = (): void =>
		request.abort(startup.reason);

	const cancel = (): void => {
		signal.removeEventListener("abort", cancel);
		request.abort();
	};

	if (startup.aborted)
		stop();
	else
		startup.addEventListener("abort", stop, { once: true });

	try {
		const response = await requestMedia(server, proxy, "stream", request.signal, mediaUrl, source);

		if (!response.body)
			throw userError("stream.invalid");

		const body = await probeAudio(response.body, request.signal);

		startup.throwIfAborted();

		signal.addEventListener("abort", cancel, { once: true });

		return { stream: body.stream, cancel: () => {
			body.cancel();
			cancel();
		} };
	} catch (error) {
		cancel();

		if (isDeadline(startup))
			throw userError("stream.timeout", {}, error);

		if (signal.aborted)
			throw userError("stream.cancelled");

		if (error instanceof Error && "userKey" in error)
			throw error;

		if (error instanceof Error && error.message === "invalid-audio")
			throw userError("stream.invalid", {}, error);

		throw userError("volna.unavailable", {}, error);
	} finally {
		startup.removeEventListener("abort", stop);
	}
};

const checkVolna = async (server: StoredStreamer, proxy: EffectiveProxy, onFailure?: (error: unknown) => void) => {
	try {
		const response = await requestVolna(server, proxy, "health", AbortSignal.timeout(8000));

		if (!response.ok) {
			await response.body?.cancel();
			onFailure?.(new Error(`Volna health check failed: HTTP ${response.status}`));

			return { ok: false, message: text("volna.healthHttp", { status: response.status }) };
		}

		const ok = (await readShortBody(response, 16)).trim() === "ok";

		if (!ok)
			onFailure?.(new Error("Volna health check returned an unexpected response body"));

		return { ok, message: text(ok ? "volna.healthOk" : "volna.healthInvalid") };
	} catch (error) {
		onFailure?.(error);

		return { ok: false, message: text("admin.testUnreachable") };
	}
};

export { checkVolna, openVolna, readVolnaMetadata, readVolnaSearch };
