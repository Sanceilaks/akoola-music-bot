import { userError, userKey } from "../../i18n/text";
import { technicalDetail } from "../net/error-detail";
import { isDeadline } from "./deadline";
import type { ResolvedAudio } from "../sources/types";

type AudioWin = {
	id: string;
	stream: ReadableStream<Uint8Array>;
	cancel: () => void;
	codec: string | null;
	audio?: ResolvedAudio;
};

type AudioCandidate = {
	id: string;
	start: (signal: AbortSignal) => Promise<AudioWin>;
};

type AudioReport = {
	failed?: (id: string, error: unknown) => void;
};

const MAX_PARALLEL = 4;
// Leave three seconds for FFmpeg and the response within Sharkord's 30-second action limit.
const START_TIMEOUT_MS = 27_000;

const firstAudio = (
	candidates: readonly AudioCandidate[],
	signal: AbortSignal,
	report?: AudioReport,
	timeoutMs = START_TIMEOUT_MS
): Promise<AudioWin> => {
	if (candidates.length === 0)
		return Promise.reject(userError("stream.none"));

	const parent = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
	const waves = Math.ceil(candidates.length / MAX_PARALLEL);

	return new Promise((resolve, reject) => {
		let cursor = 0;
		let rotation: ReturnType<typeof setInterval> | undefined;
		let settled = false;
		const controllers = new Map<AbortController, string>();
		const reasons: string[] = [];
		const details: string[] = [];

		const remember = (error: unknown): void => {
			const key = userKey(error) ?? "stream.failed";

			if (!reasons.includes(key))
				reasons.push(key);

			const detail = technicalDetail(error);

			if (detail && !details.includes(detail))
				details.push(detail);
		};

		const allFailed = (): Error =>
			userError("stream.allFailed", {
				reasons: reasons.join(", ") || "stream.failed",
				...(details.length > 0 ? { details: details.join(" | ").slice(0, 400) } : {})
			});

		const deadlineFailure = (): Error =>
			userError("stream.timeout", {
				...(details.length > 0 ? { detail: details.join(" | ").slice(0, 400) } : {})
			});

		const cleanup = (): void => {
			settled = true;
			clearInterval(rotation);
			parent.removeEventListener("abort", onParent);

			for (const controller of controllers.keys())
				controller.abort(parent.reason);

			controllers.clear();
		};

		const finish = (error: Error): void => {
			if (settled)
				return;

			cleanup();
			reject(error);
		};

		const run = async (candidate: AudioCandidate, controller: AbortController): Promise<void> => {
			try {
				const result = await candidate.start(controller.signal);

				controllers.delete(controller);

				if (settled || parent.aborted || controller.signal.aborted) {
					result.cancel();

					return;
				}

				cleanup();
				resolve(result);
			} catch (error) {
				if (!controllers.delete(controller) || settled)
					return;

				remember(error);

				if (userKey(error) !== "stream.cancelled")
					report?.failed?.(candidate.id, error);

				launch();
			}
		};

		const launch = (): void => {
			if (settled || parent.aborted)
				return;

			while (controllers.size < MAX_PARALLEL && cursor < candidates.length) {
				const candidate = candidates[cursor++];

				if (!candidate)
					continue;

				const controller = new AbortController();

				controllers.set(controller, candidate.id);
				void run(candidate, controller);
			}

			if (cursor >= candidates.length)
				clearInterval(rotation);

			if (controllers.size === 0)
				finish(allFailed());
		};

		const onParent = (): void => {
			clearInterval(rotation);

			if (!isDeadline(parent)) {
				finish(userError("stream.cancelled"));

				return;
			}

			for (const controller of controllers.keys())
				controller.abort(parent.reason);

			// Collect immediate cancellation details without waiting for unresponsive transports.
			setTimeout(() =>
				finish(deadlineFailure()), 0);
		};

		if (parent.aborted) {
			finish(isDeadline(parent) ? deadlineFailure() : userError("stream.cancelled"));

			return;
		}

		parent.addEventListener("abort", onParent, { once: true });

		// Only retire as many stalled attempts as there are waiting alternatives.
		if (waves > 1)
			rotation = setInterval(() => {
				const count = Math.min(controllers.size, candidates.length - cursor);

				for (const [controller, id] of [...controllers].slice(0, count)) {
					controllers.delete(controller);
					controller.abort(new DOMException("Streaming slot expired", "TimeoutError"));
					report?.failed?.(id, userError("stream.timeout"));
				}

				launch();
			}, Math.max(1, Math.floor(timeoutMs / waves)));

		launch();
	});
};

export { firstAudio, START_TIMEOUT_MS };
export type { AudioCandidate, AudioReport, AudioWin };
