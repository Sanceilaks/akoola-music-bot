import { describe, expect, test } from "bun:test";
import { userError } from "../src/i18n/text";
import { failureLine, streamingOptionLabel } from "../src/server/stream/label";
import { logFailure, logPlaybackEnd, loggedActions, loggedCommands } from "../src/server/logging";
import { getConfig, replaceConfig } from "../src/server/config/runtime";
import { defaultConfig } from "../src/server/config/model";
import type { TMusicContext } from "../src/server/context";
import type { MusicStreamExit } from "../src/server/ffmpeg";
import { spawnMusicStream } from "../src/server/ffmpeg";
import { getDataDir, setDataDir } from "../src/server/paths";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

describe("failure logs", () => {
	test.skipIf(process.platform === "win32")("FFmpeg exit reports retain final stderr and distinguish EOF from a deliberate stop", async () => {
		const previousDir = getDataDir();
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "akoola-ffmpeg-end-"));
		let spawned: Awaited<ReturnType<typeof spawnMusicStream>> | undefined;
		let timeout: ReturnType<typeof setTimeout> | undefined;

		try {
			setDataDir(directory);
			await fs.mkdir(path.join(directory, "bin"));
			await fs.writeFile(path.join(directory, "bin", "ffmpeg"), `#!${process.execPath}
console.error("Final decoder report https://user:pass@audio.example/file?token=audio-secret");
`, { mode: 0o700 });

			for (const intentional of [false, true]) {
				let report: (exit: MusicStreamExit) => void = () => {};

				const ended = new Promise<MusicStreamExit>((resolve) => {
					report = resolve;
				});

				spawned = await spawnMusicStream({
					sourceUrl: path.join(directory, "input.mp3"),
					audioPayloadType: 111, audioSsrc: 1, rtpHost: "127.0.0.1", audioRtpPort: 40000, localRtpPort: 40002,
					log: () => {}, error: () => {}, debug: () => {}, onEnd: report
				});

				if (intentional)
					spawned.stop();

				const exit = await Promise.race([ended, new Promise<never>((_resolve, reject) => {
					timeout = setTimeout(() =>
						reject(new Error("No FFmpeg exit report")), 1000);
				})]);

				clearTimeout(timeout);
				expect(exit.exitCode).toBe(0);
				expect(exit.intentionalStop).toBe(intentional);
				expect(exit.stderr).toContain("Final decoder report");
				expect(exit.stderr).not.toContain("user:pass");
				expect(exit.stderr).not.toContain("audio-secret");
			}
		} finally {
			clearTimeout(timeout);
			spawned?.stop();
			setDataDir(previousDir);
			await fs.rm(directory, { recursive: true, force: true });
		}
	});

	test("a user error keeps its sentence and the redacted technical reason", () => {
		const error = userError("youtube.failed", {
			detail: "HTTP 403 Forbidden Authorization: Bearer secret-token"
		});

		expect(failureLine(error)).toBe("YouTube did not answer. | HTTP 403 Forbidden Authorization: [redacted]");
	});

	test("preserves nested causes, network codes and aggregate attempts without leaking credentials", () => {
		const previous = getConfig();
		const config = defaultConfig();

		config.providers.yandex.token = "saved-test-token";
		replaceConfig(config);

		try {
			const failure = userError("volna.unavailable", {}, new AggregateError([
				Object.assign(new Error("https://user:pass@proxy.example/path?api_key=query-secret saved-test-token"), { code: "ECONNREFUSED", address: "127.0.0.1", port: 8080 }),
				new Error("Second server timed out")
			], "All servers failed"));

			const line = failureLine(failure);

			expect(line).toContain("ECONNREFUSED");
			expect(line).toContain("127.0.0.1:8080");
			expect(line).toContain("Second server timed out");

			for (const secret of ["saved-test-token", "user:pass", "query-secret"])
				expect(line).not.toContain(secret);

			expect(failure.message).not.toContain("All servers failed");
			expect(JSON.stringify(failure)).not.toContain("All servers failed");
		} finally {
			replaceConfig(previous);
		}
	});

	test("all registered actions and commands log failures and preserve responses and thrown errors", async () => {
		type Action = Parameters<TMusicContext["actions"]["register"]>[0];
		type Command = Parameters<TMusicContext["commands"]["register"]>[0];

		const actions = new Map<string, Action>();
		const commands = new Map<string, Command>();
		const logs: string[] = [];

		const ctx = {
			logger: { error: (...args: unknown[]) =>
				logs.push(args.join(" ")) },
			actions: { register: (action: Action) =>
				actions.set(action.name, action) },
			commands: { register: (command: Command) =>
				commands.set(command.name, command) }
		} as unknown as TMusicContext;

		const invoker = { userId: 7, currentVoiceChannelId: 42 } as Parameters<Action["executes"]>[0];
		const error = userError("spotify.failed", {}, Object.assign(new Error("Connection reset"), { code: "ECONNRESET" }));

		loggedActions(ctx).register({ name: "getBackupAccess", executes: async () =>
			({ owner: true }) });
		expect(await actions.get("getBackupAccess")!.executes(invoker, undefined)).toEqual({ owner: true });
		expect(logs).toHaveLength(0);
		loggedActions(ctx).register({ name: "saveProxy", executes: async () => {
			throw error;
		} });
		await expect(actions.get("saveProxy")!.executes(invoker, { name: "Proxy", url: "http://proxy.example/", password: "payload-secret" })).rejects.toBe(error);
		expect(logs.at(-1)).toContain("Action 'saveProxy'");
		expect(logs.at(-1)).toContain("user 7, channel 42");
		expect(logs.at(-1)).toContain("spotify.failed");
		expect(logs.at(-1)).toContain("ECONNRESET");
		expect(logs.at(-1)).not.toContain("Spotify");
		expect(logs.at(-1)).not.toContain("payload-secret");
		expect(logs.at(-1)).not.toContain("{\"key\"");

		const trust = userError("admin.volnaTrustRequired", { field: "spotify.streaming.0.streamerId" }, new Error("credential forwarding is disabled for Volna server Trusted (volna-1) at https://volna.example"));

		loggedActions(ctx).register({ name: "saveSource", executes: async () => {
			throw trust;
		} });
		await expect(actions.get("saveSource")!.executes(invoker, { id: "spotify" })).rejects.toBe(trust);
		expect(logs.at(-1)).toContain("admin.volnaTrustRequired");
		expect(logs.at(-1)).toContain("field=spotify.streaming.0.streamerId");
		expect(logs.at(-1)).toContain("credential forwarding is disabled for Volna server Trusted");
		expect(logs.at(-1)).not.toContain("Enable credential forwarding");
		loggedCommands(ctx).register({ name: "update-usque", executes: async () => {
			throw error;
		} });
		await expect(commands.get("update-usque")!.executes(invoker, undefined)).rejects.toBe(error);
		expect(logs.at(-1)).toContain("Command 'update-usque'");

		const count = logs.length;

		logFailure(ctx.logger, "Cancelled request", userError("stream.cancelled"));
		expect(logs).toHaveLength(count);
	});

	test("logs early successful EOF and input failures while normal ends and deliberate stops stay quiet", () => {
		const errors: string[] = [];
		const debug: string[] = [];

		const logger = { error: (...args: unknown[]) =>
			errors.push(args.join(" ")), debug: (...args: unknown[]) =>
			debug.push(args.join(" ")) };

		const track = { channelId: 42, provider: "youtube", trackId: "track-id", route: "Volna through proxy P", positionSeconds: 30, durationSeconds: 180 };
		const eof: MusicStreamExit = { exitCode: 0, signal: null, intentionalStop: false, inputError: null, stderr: "EOF" };

		logPlaybackEnd(logger, track, eof);
		expect(errors.at(-1)).toContain("Playback ended unexpectedly");
		expect(errors.at(-1)).toContain("position=30.0s, expected=180s, exit=0");
		expect(errors.at(-1)).toContain("Volna through proxy P");
		expect(errors.at(-1)).toContain("EOF before the expected metadata duration");
		logPlaybackEnd(logger, { ...track, durationSeconds: null }, { ...eof, exitCode: 1, inputError: "ECONNRESET" });
		expect(errors.at(-1)).toContain("input error: ECONNRESET");
		logPlaybackEnd(logger, { ...track, positionSeconds: 178 }, eof);
		logPlaybackEnd(logger, { ...track, positionSeconds: 30, durationSeconds: 30 }, eof);
		logPlaybackEnd(logger, { ...track, durationSeconds: null }, eof);
		logPlaybackEnd(logger, track, { ...eof, exitCode: 137, intentionalStop: true });
		expect(errors).toHaveLength(2);
		expect(debug).toHaveLength(3);
	});

	test("a streaming option names the server and the proxy", () => {
		expect(
			streamingOptionLabel({
				mode: "ydls",
				proxy: { kind: "direct" },
				streamerName: "streaming.oljk.ru"
			})
		).toBe("YDLS streaming.oljk.ru directly");
		expect(
			streamingOptionLabel({
				mode: "raw-link",
				proxy: { kind: "direct" }
			})
		).toBe("Raw link directly");
		expect(
			streamingOptionLabel({
				mode: "yt-dlp",
				proxy: {
					kind: "proxy",
					id: "proxy",
					name: "proxy.oljk.ru",
					endpoint: "http://proxy.oljk.ru:8080",
					protocol: "http"
				}
			})
		).toBe("Local yt-dlp through proxy proxy.oljk.ru");
	});
});
