import { userKey } from "../i18n/text";
import type { TMusicContext } from "./context";
import { getConfig } from "./config/runtime";
import { configSecrets, diagnosticDetail, redactSecrets } from "./net/error-detail";
import type { MusicStreamExit } from "./ffmpeg";

type ErrorLogger = Pick<TMusicContext["logger"], "error">;

const logFailure = (logger: ErrorLogger, operation: string, error: unknown): void => {
	if (userKey(error) === "stream.cancelled" || (error instanceof Error && error.name === "AbortError"))
		return;

	const secrets = configSecrets(getConfig());
	const key = userKey(error);

	const field = error && typeof error === "object" && "userParams" in error
		? (error as { userParams?: { field?: unknown } }).userParams?.field
		: undefined;

	const cause = error instanceof Error && error.cause
		? diagnosticDetail(error.cause, secrets)
		: "";

	const detail = key
		? [key, typeof field === "string" && field ? `field=${field}` : "", cause]
			.filter(Boolean)
			.join("; ")
		: diagnosticDetail(error, secrets);

	logger.error(`${redactSecrets(operation)}: ${detail}`);
};

const logPlaybackEnd = (
	logger: Pick<TMusicContext["logger"], "error" | "debug">,
	playback: { channelId: number; provider: string; trackId: string; route: string; positionSeconds: number; durationSeconds: number | null },
	exit: MusicStreamExit
): void => {
	if (exit.intentionalStop)
		return;

	const expected = playback.durationSeconds;
	const early = expected !== null && expected > 0 && expected - playback.positionSeconds > Math.max(5, expected * 0.03);
	const context = `channel=${playback.channelId}, provider=${playback.provider}, track=${playback.trackId}, route=${playback.route}, position=${playback.positionSeconds.toFixed(1)}s, expected=${expected ?? "unknown"}s, exit=${exit.exitCode}, signal=${exit.signal ?? "none"}`;

	if (exit.exitCode !== 0 || exit.inputError || early)
		logFailure(logger, "Playback ended unexpectedly", new Error(`${context}; input error: ${exit.inputError ?? "none"}; stderr: ${exit.stderr || "(empty)"}${early ? "; EOF before the expected metadata duration" : ""}`));
	else
		logger.debug(`Playback ended: ${redactSecrets(context, 2048)}`);
};

const loggedActions = (ctx: TMusicContext): TMusicContext["actions"] =>
	({
		register(action) {
			ctx.actions.register({
				...action,
				executes: async (invoker, payload) => {
					try {
						return await action.executes(invoker, payload);
					} catch (error) {
						logFailure(ctx.logger, `Action '${action.name}' failed (user ${invoker.userId}, channel ${invoker.currentVoiceChannelId ?? "none"})`, error);

						throw error;
					}
				}
			});
		}
	});

const loggedCommands = (ctx: TMusicContext): TMusicContext["commands"] =>
	({
		register(command) {
			ctx.commands.register({
				...command,
				executes: async (invoker, args) => {
					try {
						return await command.executes(invoker, args);
					} catch (error) {
						logFailure(ctx.logger, `Command '${command.name}' failed (user ${invoker.userId})`, error);

						throw error;
					}
				}
			});
		}
	});

export { logFailure, logPlaybackEnd, loggedActions, loggedCommands };
