import { describe, expect, test } from "bun:test";
import { SpotifyApi } from "@spotify/web-api-ts-sdk";
import { defaultConfig, publicConfig, saveProvider, upsertProxy } from "../src/server/config/model";
import { cancellableFetch, metadataSignal, type ProxyFetch } from "../src/server/net/fetch";
import { ProxiedClientCredentials, spotifyCacheKey, spotifyClient } from "../src/server/sources/spotify-auth";

const json = (body: unknown): Response =>
	new Response(JSON.stringify(body), {
		status: 200,
		headers: { "content-type": "application/json" }
	});

describe("spotify transport auth", () => {
	test("token and API calls share one fetch, and concurrent auth is one request", async () => {
		const urls: string[] = [];
		let tokenCalls = 0;

		let release: () => void = () => {};

		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});

		const fetchImpl: ProxyFetch = async (input, init) => {
			const url = String(input);

			urls.push(url);

			if (url.includes("accounts.spotify.com")) {
				expect(init?.signal).not.toBe(search.signal);
				tokenCalls += 1;
				await gate;

				return json({ access_token: "tok", token_type: "Bearer", expires_in: 3600 });
			}

			return json({ id: "track", name: "Song", duration_ms: 1000, artists: [{ name: "A" }] });
		};

		const strategy = new ProxiedClientCredentials("id", "secret", fetchImpl);
		const api = new SpotifyApi(strategy, { fetch: cancellableFetch(fetchImpl) });
		const search = new AbortController();

		const first = metadataSignal.run(search.signal, () =>
			strategy.getOrCreateAccessToken());

		const second = strategy.getOrCreateAccessToken();

		search.abort();
		release();

		const [left, right] = await Promise.all([first, second]);

		expect(left.access_token).toBe("tok");
		expect(right.access_token).toBe("tok");
		expect(tokenCalls).toBe(1);

		await strategy.getOrCreateAccessToken();
		expect(tokenCalls).toBe(1);

		await api.tracks.get("track");
		expect(urls.some((url) =>
			url.includes("https://accounts.spotify.com/api/token"))).toBe(true);
		expect(urls.some((url) =>
			url.includes("https://api.spotify.com/"))).toBe(true);
		expect(urls.join("\n")).not.toContain("secret");
	});

	test("a token within the expiry margin is requested again", async () => {
		let tokenCalls = 0;

		const fetchImpl: ProxyFetch = async () => {
			tokenCalls += 1;

			return json({ access_token: `tok-${tokenCalls}`, token_type: "Bearer", expires_in: 15 });
		};

		const strategy = new ProxiedClientCredentials("id", "secret", fetchImpl);

		await strategy.getOrCreateAccessToken();
		await strategy.getOrCreateAccessToken();

		expect(tokenCalls).toBe(2);
	});

	test("a new secret or proxy endpoint replaces the cached client", () => {
		const base = saveProvider(
			upsertProxy(defaultConfig(), { name: "A", url: "http://127.0.0.1:8080" }),
			{
				id: "spotify",
				enabled: true,
				proxy: "direct",
				clientId: "id",
				clientSecret: "one"
			}
		);

		const proxyId = base.proxies[0]!.id;

		const selected = saveProvider(base, {
			id: "spotify",
			enabled: true,
			proxy: proxyId,
			clientId: "id",
			clientSecret: "one"
		});

		const first = spotifyClient(selected);
		const again = spotifyClient(selected);

		const changedSecret = saveProvider(selected, {
			id: "spotify",
			enabled: true,
			proxy: proxyId,
			clientId: "id",
			clientSecret: "two"
		});

		const changedProxy = saveProvider(
			upsertProxy(selected, { id: proxyId, name: "A", url: "http://127.0.0.1:9090", password: "next" }),
			{
				id: "spotify",
				enabled: true,
				proxy: proxyId,
				clientId: "id",
				clientSecret: "one"
			}
		);

		expect(again).toBe(first);
		expect(spotifyClient(changedSecret)).not.toBe(first);
		expect(spotifyClient(changedProxy)).not.toBe(first);
		expect(spotifyCacheKey(changedSecret)).not.toBe(spotifyCacheKey(selected));
		expect(spotifyCacheKey(changedProxy)).not.toBe(spotifyCacheKey(selected));
	});

	test("a refresh token is sent instead of client credentials and stays off the client", async () => {
		const bodies: string[] = [];
		let calls = 0;

		const fetchImpl: ProxyFetch = async (_input, init) => {
			calls += 1;
			bodies.push(String(init?.body ?? ""));

			return json({
				access_token: `tok-${calls}`,
				token_type: "Bearer",
				expires_in: 15,
				refresh_token: calls === 1 ? "rotated" : ""
			});
		};

		const strategy = new ProxiedClientCredentials("id", "secret", fetchImpl, "refresh me");

		await strategy.getOrCreateAccessToken();
		await strategy.getOrCreateAccessToken();

		expect(bodies[0]).toContain("grant_type=refresh_token");
		expect(bodies[0]).toContain(encodeURIComponent("refresh me"));
		expect(bodies[0]).not.toContain("client_credentials");
		expect(bodies[0]).not.toContain("secret");
		expect(bodies[1]).toContain(encodeURIComponent("rotated"));
		expect(bodies[1]).not.toContain(encodeURIComponent("refresh me"));

		const saved = saveProvider(defaultConfig(), {
			id: "spotify",
			enabled: true,
			proxy: "direct",
			clientId: "id",
			clientSecret: "one",
			refreshToken: "rt-secret"
		});

		const { spotify } = saved.providers;

		const kept = saveProvider(saved, {
			id: "spotify",
			enabled: true,
			proxy: "direct",
			refreshToken: ""
		});

		const cleared = saveProvider(saved, {
			id: "spotify",
			enabled: true,
			proxy: "direct",
			clearRefreshToken: true
		});

		expect(spotify.refreshToken).toBe("rt-secret");
		expect(kept.providers.spotify.refreshToken).toBe("rt-secret");
		expect(cleared.providers.spotify.refreshToken).toBe("");
		expect(JSON.stringify(publicConfig(saved))).not.toContain("rt-secret");
		expect(publicConfig(saved).providers.find((provider) =>
			provider.id === "spotify")?.refreshConfigured).toBe(
			true
		);
		expect(spotifyCacheKey(saved)).not.toBe(spotifyCacheKey(cleared));
	});
});

test("Spotify retries a temporary token gateway failure within the same shared request", async () => {
	let calls = 0;

	const auth = new ProxiedClientCredentials("id", "secret", async () =>
		++calls === 1 ? new Response(null, { status: 503 }) : json({ access_token: "ok", expires_in: 3600 }));

	const tokens = await Promise.all([auth.getOrCreateAccessToken(), auth.getOrCreateAccessToken()]);

	expect(calls).toBe(2);
	expect(tokens[0]).toBe(tokens[1]);
	expect(tokens[0].access_token).toBe("ok");
});

test("Spotify does not retry rejected credentials, redirects or rate limits", async () => {
	for (const status of [400, 401, 403, 302, 429, 503]) {
		let calls = 0;

		const auth = new ProxiedClientCredentials("id", "secret", async () => {
			calls += 1;

			return new Response(null, { status, headers: status === 503 ? { "Retry-After": "30" } : {} });
		});

		await expect(auth.getOrCreateAccessToken()).rejects.toMatchObject({
			userKey: [400, 401, 403].includes(status) ? "spotify.tokenAcquisition" : "spotify.failed"
		});
		expect(calls).toBe(1);
	}
});
