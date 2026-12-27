import { createHash } from "crypto";
import { SpotifyApi, type AccessToken, type IAuthStrategy, type SdkConfiguration } from "@spotify/web-api-ts-sdk";
import { userError, userKey } from "../../i18n/text";
import { resolveMetadataProxy, type StoredConfig } from "../config/model";
import { cancellableFetch, createFetch, metadataSignal, proxyKey, type ProxyFetch } from "../net/fetch";

const TOKEN_URL = "https://accounts.spotify.com/api/token";
const EXPIRY_MARGIN_MS = 30_000;
const TOKEN_TIMEOUT_MS = 15_000;
const FIRST_ATTEMPT_MS = 5_000;
const RETRY_DELAY_MS = 250;

// ClientCredentialsStrategy calls the global fetch for tokens and ignores the
// fetch passed to SpotifyApi. This strategy uses the same transport for the
// token request and leaves API calls on that transport via SpotifyApi options.
// A saved user refresh token uses the refresh grant. Otherwise the request is
// client credentials. A rotated refresh token stays in this instance.
class ProxiedClientCredentials implements IAuthStrategy {
	private configuration: SdkConfiguration | null = null;
	private cached: AccessToken | null = null;
	private pending: Promise<AccessToken> | null = null;

	private refreshToken: string;

	constructor(
		private readonly clientId: string,
		private readonly clientSecret: string,
		private readonly request: ProxyFetch,
		refreshToken = ""
	) {
		this.refreshToken = refreshToken.trim();
	}

	setConfiguration(configuration: SdkConfiguration): void {
		this.configuration = configuration;
	}

	async getAccessToken(): Promise<AccessToken | null> {
		if (!this.cached || (this.cached.expires ?? 0) <= Date.now() + EXPIRY_MARGIN_MS)
			return null;

		return this.cached;
	}

	removeAccessToken(): void {
		this.cached = null;
	}

	rejectAccessToken(token: AccessToken): void {
		if (this.cached === token)
			this.removeAccessToken();
	}

	getOrCreateAccessToken(): Promise<AccessToken> {
		const current = this.cached;

		if (current && (current.expires ?? 0) > Date.now() + EXPIRY_MARGIN_MS)
			return Promise.resolve(current);

		if (!this.pending) {
			// A token refresh is shared by concurrent requests and must outlive any one search.
			const request = metadataSignal.run(undefined, () =>
				this.requestToken()).finally(() => {
				this.pending = null;
			});

			this.pending = request;
		}

		return this.pending;
	}

	private transport(): ProxyFetch {
		return this.configuration?.fetch ?? this.request;
	}

	private async requestToken(): Promise<AccessToken> {
		// All callers share both attempts. Leave time for Volna within its metadata deadline.
		const deadline = AbortSignal.timeout(TOKEN_TIMEOUT_MS);

		try {
			return await this.exchangeToken(AbortSignal.timeout(FIRST_ATTEMPT_MS));
		} catch (error) {
			if (userKey(error) !== "spotify.tokenUnavailable" || deadline.aborted)
				throw error;

			await Bun.sleep(RETRY_DELAY_MS);

			if (deadline.aborted)
				throw error;

			return this.exchangeToken(deadline);
		}
	}

	private async exchangeToken(signal: AbortSignal): Promise<AccessToken> {
		const credentials = Buffer.from(`${this.clientId}:${this.clientSecret}`).toString("base64");
		const refresh = this.refreshToken;

		let response: Response;

		try {
			response = await this.transport()(TOKEN_URL, {
				method: "POST",
				redirect: "manual",
				signal,
				headers: {
					"Content-Type": "application/x-www-form-urlencoded",
					"Authorization": `Basic ${credentials}`
				},
				body: refresh
					? `grant_type=refresh_token&refresh_token=${encodeURIComponent(refresh)}`
					: "grant_type=client_credentials"
			});
		} catch (error) {
			if (userKey(error))
				throw error;

			throw userError("spotify.tokenUnavailable", { detail: signal.aborted ? "Request timed out" : "Transport error" }, error);
		}

		if (!response.ok) {
			void response.body?.cancel().catch(() =>
				undefined);

			const detail = `HTTP ${response.status}`;

			if ([400, 401, 403].includes(response.status))
				throw userError("spotify.tokenAcquisition", { detail });

			if ([408, 500, 502, 503, 504].includes(response.status) && !response.headers.has("Retry-After"))
				throw userError("spotify.tokenUnavailable", { detail });

			throw userError("spotify.failed", { detail });
		}

		const json = await response.json().catch((error: unknown) => {
			if (error instanceof SyntaxError)
				return null;

			throw userError("spotify.tokenUnavailable", { detail: signal.aborted ? "Request timed out" : "Token response interrupted" }, error);
		}) as Partial<AccessToken> | null;

		const expiresIn = Number(json?.expires_in);

		if (typeof json?.access_token !== "string" || !/^[a-z\d._~+/=-]+$/i.test(json.access_token)
			|| !Number.isSafeInteger(expiresIn) || expiresIn <= 0)
			throw userError("spotify.failed", { detail: "Invalid token response" });

		const token: AccessToken = {
			access_token: json.access_token,
			token_type: typeof json.token_type === "string" ? json.token_type : "Bearer",
			expires_in: expiresIn,
			refresh_token: typeof json.refresh_token === "string" ? json.refresh_token : "",
			expires: Date.now() + expiresIn * 1000
		};

		if (token.refresh_token)
			this.refreshToken = token.refresh_token;

		this.cached = token;

		return token;
	}
}

const spotifyCacheKey = (config: StoredConfig): string => {
	const { clientId, clientSecret, refreshToken } = config.providers.spotify;

	return createHash("sha256").update(JSON.stringify([
		clientId, clientSecret, refreshToken, proxyKey(resolveMetadataProxy(config, "spotify"))
	])).digest("hex");
};

let cachedClient: { key: string; auth: ProxiedClientCredentials; api: SpotifyApi } | undefined;

const spotifyConnection = (config: StoredConfig) => {
	const key = spotifyCacheKey(config);

	if (cachedClient?.key !== key) {
		const { clientId, clientSecret, refreshToken } = config.providers.spotify;
		const request = createFetch(resolveMetadataProxy(config, "spotify"));
		const auth = new ProxiedClientCredentials(clientId, clientSecret, request, refreshToken);

		cachedClient = { key, auth, api: new SpotifyApi(auth, { fetch: cancellableFetch(request) }) };
	}

	return cachedClient;
};

const spotifyClient = (config: StoredConfig): SpotifyApi =>
	spotifyConnection(config).api;

const requireSpotifyCredentials = (config: StoredConfig): void => {
	const provider = config.providers.spotify;

	if (!provider.enabled)
		throw userError("source.disabled");

	if (!provider.clientId.trim() || !provider.clientSecret.trim())
		throw userError("spotify.credentials");
};

export { ProxiedClientCredentials, requireSpotifyCredentials, spotifyCacheKey, spotifyClient, spotifyConnection };
