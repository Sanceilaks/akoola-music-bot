import { createSocket } from "node:dgram";
import { mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { userError } from "../i18n/text";
import { failureLine } from "./stream/label";
import type { EffectiveProxy } from "./config/model";
import { directFetch, type ProxyFetch } from "./net/fetch";
import { assertYandexFileUrl, createTrackDecipher, decryptTrack, downloadTrackBytes } from "./decrypt";
import { getFfmpegBinaryPath } from "./paths";
import type { AudioBody, AudioStreamInput } from "./sources/types";

type TSpawnedStreamProcess = {
	ffmpeg: ReturnType<typeof Bun.spawn>;
	stop: () => void;
};

type MusicStreamExit = {
	exitCode: number;
	signal: string | null;
	intentionalStop: boolean;
	inputError: string | null;
	stderr: string;
};

type TMusicOptions = {
	sourceUrl: string;
	decryptionKey?: string | null;
	codec?: string | null;
	audioPayloadType: number;
	audioSsrc: number;
	rtpHost: string;
	audioRtpPort: number;
	localRtpPort: number;
	seekSeconds?: number;
	bitrate?: string;
	fetchImpl?: ProxyFetch;
	body?: AudioBody | null;
	streamInput?: AudioStreamInput | null;
	log: (...messages: unknown[]) => void;
	error: (...messages: unknown[]) => void;
	debug: (...messages: unknown[]) => void;
	onEnd?: (exit: MusicStreamExit) => void;
};

const FORCE_KILL_TIMEOUT_MS = 1500;

const readLines = async (
	stream: ReadableStream<Uint8Array>,
	onLine: (line: string) => void
): Promise<void> => {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	let reads = 0;

	const flush = (text: string) => {
		const trimmedLine = text.trim();

		if (trimmedLine)
			onLine(trimmedLine);
	};

	try {
		while (true) {
			const { done, value } = await reader.read();

			if (done)
				break;

			buffer += decoder.decode(value, { stream: true });

			const lines = buffer.split(/\r\n|[\n\r]/);

			buffer = lines.pop() ?? "";

			for (const line of lines)
				flush(line);

			if (++reads % 25 === 0)
				await new Promise<void>((resolve) =>
					setTimeout(resolve, 0));
		}

		flush(buffer);
	} finally {
		try {
			reader.releaseLock();
		} catch {
			// Cancellation may already have released this reader.
		}
	}
};

const logFfmpegLine = (line: string, options: TMusicOptions): void => {
	if (/\[(error|fatal|panic)\]/.test(line)) {
		options.error("[FFmpeg]", failureLine(new Error(line)));

		return;
	}

	options.log("[FFmpeg]", failureLine(new Error(line)));
};

const pendingForcedKill = new WeakSet<object>();

const terminateProcess = (process: ReturnType<typeof Bun.spawn> | null): void => {
	if (!process)
		return;

	let exited = false;

	process.exited.finally(() => {
		exited = true;
	});

	try {
		process.kill("SIGCONT");
	} catch {
		// The process may already have exited.
	}

	try {
		process.kill("SIGTERM");
	} catch {
		// The process may already have exited.
	}

	if (pendingForcedKill.has(process as unknown as object))
		return;

	pendingForcedKill.add(process as unknown as object);

	setTimeout(() => {
		pendingForcedKill.delete(process as unknown as object);

		if (exited)
			return;

		try {
			process.kill("SIGKILL");
		} catch {
			// The process may already have exited.
		}
	}, FORCE_KILL_TIMEOUT_MS);
};

const reserveUdpPort = (): Promise<number> =>
	new Promise((resolve, reject) => {
		const socket = createSocket("udp4");

		const fail = (error: Error): void => {
			socket.close();
			reject(error);
		};

		socket.once("error", fail);
		socket.bind(0, () => {
			const address = socket.address();
			const port = typeof address === "object" ? address.port : 0;

			socket.close(() => {
				if (port <= 0) {
					reject(userError("ffmpeg.port"));

					return;
				}

				resolve(port);
			});
		});
	});

// comedia locks the PlainTransport to the first packet's source port.
// Every ffmpeg for that transport has to send from this same port.
const buildRtpUrl = (host: string, port: number, localPort: number): string =>
	`rtp://${host}:${port}?pkt_size=1200&localrtpport=${localPort}`;

const normalizeBitrate = (bitrate: string | undefined): string => {
	const trimmed = bitrate?.trim() ?? "";

	if (/^\d+(?:\.\d+)?k$/i.test(trimmed))
		return trimmed.toLowerCase();

	if (/^\d+$/.test(trimmed))
		return trimmed;

	return "128k";
};

const opusAverageBitrate = (bitrate: string | undefined): number => {
	const normalized = normalizeBitrate(bitrate);

	return Math.round(Number.parseFloat(normalized) * (normalized.endsWith("k") ? 1000 : 1));
};

const opusRtpCodecParameters = (bitrate: string | undefined) =>
	({
		"stereo": 1,
		"sprop-stereo": 1,
		"maxplaybackrate": 48000,
		"maxaveragebitrate": opusAverageBitrate(bitrate)
	});

const writeChunk = async (
	stdin: { write: (chunk: Uint8Array) => number | Promise<number>; flush: () => number | Promise<number> },
	chunk: Uint8Array
): Promise<void> => {
	if (chunk.length === 0)
		return;

	await stdin.write(chunk);
	await stdin.flush();
};

const rawHeaders = (headers: Record<string, string> | undefined): Record<string, string> =>
	Object.fromEntries(
		Object.entries(headers ?? {}).filter(([name, value]) =>
			/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)
			&& !["host", "content-length", "connection", "transfer-encoding", "keep-alive", "upgrade"].includes(name.toLowerCase())
			&& !/[\r\n]/.test(value)
			&& value.length <= 4096
		)
	);

const proxyEnvironment = (proxy: EffectiveProxy): NodeJS.ProcessEnv => {
	const environment: NodeJS.ProcessEnv = { ...process.env };
	const names = ["http_proxy", "https_proxy", "all_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "no_proxy", "NO_PROXY"];

	for (const name of names)
		delete environment[name];

	if (proxy.kind !== "proxy")
		return environment;

	for (const name of ["http_proxy", "https_proxy", "all_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"])
		environment[name] = proxy.endpoint;

	return environment;
};

const pumpDecryptedAudio = async (
	url: string,
	key: string,
	stdin: { write: (chunk: Uint8Array) => number | Promise<number>; flush: () => number | Promise<number>; end: () => number | Promise<number> },
	signal: AbortSignal,
	fetchImpl: ProxyFetch
): Promise<void> => {
	assertYandexFileUrl(url);

	const response = await fetchImpl(url, {
		signal,
		headers: { Accept: "*/*" }
	});

	assertYandexFileUrl(response.url || url);

	if (!response.ok || !response.body)
		throw userError("audio.downloadHttp", { status: response.status });

	const decipher = createTrackDecipher(key);
	const reader = response.body.getReader();

	try {
		while (!signal.aborted) {
			const { done, value } = await reader.read();

			if (done)
				break;

			await writeChunk(stdin, decipher.update(value));
		}

		if (signal.aborted)
			return;

		await writeChunk(stdin, decipher.final());
		await stdin.end();
	} finally {
		try {
			reader.releaseLock();
		} catch {
			// Cancellation may already have released this reader.
		}
	}
};

const pumpPlainAudio = async (
	source: AudioBody | { url: string; fetchImpl: ProxyFetch },
	stdin: { write: (chunk: Uint8Array) => number | Promise<number>; flush: () => number | Promise<number>; end: () => number | Promise<number> },
	signal: AbortSignal
): Promise<void> => {
	let cancel = (): void => {};

	let stream: ReadableStream<Uint8Array>;

	if ("stream" in source) {
		stream = source.stream;
		cancel = source.cancel;
	} else {
		assertYandexFileUrl(source.url);

		const response = await source.fetchImpl(source.url, {
			signal,
			headers: { Accept: "*/*" }
		});

		assertYandexFileUrl(response.url || source.url);

		if (!response.ok || !response.body)
			throw userError("audio.downloadHttp", { status: response.status });

		stream = response.body;
	}

	const reader = stream.getReader();

	try {
		while (!signal.aborted) {
			const { done, value } = await reader.read();

			if (done)
				break;

			if (value)
				await writeChunk(stdin, value);
		}

		if (!signal.aborted)
			await stdin.end();
	} finally {
		try {
			reader.releaseLock();
		} catch {
			// Cancellation may already have released this reader.
		}

		if (signal.aborted)
			cancel();
	}
};

const materializeDecryptedFile = async (
	url: string,
	key: string,
	signal: AbortSignal,
	fetchImpl: ProxyFetch
): Promise<{ filePath: string; remove: () => Promise<void> }> => {
	const directory = await mkdtemp(path.join(tmpdir(), "yandex-music-"));

	const remove = (): Promise<void> =>
		rm(directory, { recursive: true, force: true });

	try {
		const plain = decryptTrack(await downloadTrackBytes(url, signal, fetchImpl), key);
		const filePath = path.join(directory, "audio.m4a");

		await writeFile(filePath, plain);

		return { filePath, remove };
	} catch (error) {
		await remove();

		throw error;
	}
};

const spawnMusicStream = async (
	options: TMusicOptions
): Promise<TSpawnedStreamProcess> => {
	const ffmpegPath = getFfmpegBinaryPath();
	const fetchImpl = options.fetchImpl ?? directFetch;
	const audioBitrate = normalizeBitrate(options.bitrate);
	const decryptionKey = options.decryptionKey?.trim() ?? "";
	const decrypting = decryptionKey.length > 0;
	const seekSeconds = Math.max(0, options.seekSeconds ?? 0);
	const seeking = seekSeconds >= 0.05;
	const pipedBody = options.body ?? null;
	const rawHls = options.streamInput?.kind === "hls";

	const containerNeedsFile
		= decrypting && !pipedBody && (/mp4/i.test(options.codec ?? "") || seeking);

	const abort = new AbortController();
	let removed = false;

	let removeFile = async (): Promise<void> => {};

	const stop = (): void => {
		abort.abort();
		options.body?.cancel();

		if (removed)
			return;

		removed = true;
		void removeFile().catch((error: unknown) =>
			options.error("Failed to remove FFmpeg temporary audio", failureLine(error)));
	};

	if (audioBitrate === "128k" && options.bitrate && options.bitrate.trim() !== "128k")
		options.log("Invalid bitrate setting, using default 128k:", options.bitrate);

	let input = options.sourceUrl;
	let stdinMode: "ignore" | "pipe" = "ignore";

	if (decrypting && containerNeedsFile) {
		const file = await materializeDecryptedFile(options.sourceUrl, decryptionKey, abort.signal, fetchImpl);

		input = file.filePath;
		removeFile = file.remove;
		options.debug("Decrypted encraw audio to a temp file", options.codec ?? "");
	} else if (!rawHls && (decrypting || pipedBody || options.sourceUrl.startsWith("https://"))) {
		input = "pipe:0";
		stdinMode = "pipe";
		options.debug("Streaming audio into FFmpeg", options.codec ?? "");
	}

	const fileInput = !input.startsWith("pipe:");
	// A 20 ms packet at 512 kb/s exceeds the 1188-byte RTP payload budget.
	const highRate = opusAverageBitrate(audioBitrate) > 256000;
	const frameMs = highRate ? 10 : 20;

	// Pace decoded samples, independent of input packet sizes and timestamps.
	// Trim pipes before pacing so seeking does not wait through discarded audio.
	const filters = [
		"aresample=48000",
		...(!fileInput && seeking ? [`atrim=start_sample=${Math.round(seekSeconds * 48000)}`] : []),
		`asetnsamples=n=${frameMs * 48}:p=0`,
		"asetpts=N/SR/TB",
		// Reset the clock after a stall or SIGSTOP instead of replaying the backlog in a burst.
		"arealtime=limit=0.05"
	];

	const hlsHeaders = rawHls ? rawHeaders(options.streamInput?.headers) : {};

	const headerText = Object.entries(hlsHeaders).map(([name, value]) =>
		`${name}: ${value}\r\n`).join("");

	const ffmpegArgs = [
		"-hide_banner",
		"-nostats",
		"-loglevel",
		"level+warning",
		...(fileInput && seeking ? ["-ss", seekSeconds.toFixed(3)] : []),
		...(rawHls && headerText ? ["-headers", headerText] : []),
		"-i",
		input,
		"-vn",
		"-af",
		filters.join(","),
		"-c:a",
		"libopus",
		"-ar",
		"48000",
		"-ac",
		"2",
		"-mapping_family",
		"0",
		"-vbr",
		highRate ? "off" : "constrained",
		"-frame_duration",
		String(frameMs),
		"-b:a",
		audioBitrate,
		"-application",
		"audio",
		"-payload_type",
		String(options.audioPayloadType),
		"-ssrc",
		String(options.audioSsrc),
		"-f",
		"rtp",
		buildRtpUrl(options.rtpHost, options.audioRtpPort, options.localRtpPort)
	];

	options.debug("Starting music stream with FFmpeg");

	let ffmpegProcess: ReturnType<typeof Bun.spawn>;

	try {
		ffmpegProcess = Bun.spawn({
			cmd: [ffmpegPath, ...ffmpegArgs],
			stdout: "ignore",
			stderr: "pipe",
			stdin: stdinMode,
			env: rawHls ? proxyEnvironment(options.streamInput!.proxy) : undefined
		});
	} catch (error) {
		stop();

		throw error;
	}

	let stderrTail = "";
	let inputError: string | null = null;
	let stderrRead = Promise.resolve();

	if (ffmpegProcess.stderr && typeof ffmpegProcess.stderr !== "number")
		stderrRead = readLines(ffmpegProcess.stderr, (line) => {
			stderrTail = `${stderrTail}\n${failureLine(new Error(line))}`.slice(-8192);
			logFfmpegLine(line, options);
		}).catch(
			(error: unknown) =>
				options.error("[FFmpeg stderr error]", failureLine(error))
		);

	if (stdinMode === "pipe") {
		const { stdin } = ffmpegProcess;

		if (!stdin || typeof stdin === "number") {
			stop();
			terminateProcess(ffmpegProcess);

			throw userError("ffmpeg.rejected");
		}

		const pump = decrypting
			? pumpDecryptedAudio(options.sourceUrl, decryptionKey, stdin, abort.signal, fetchImpl)
			: pumpPlainAudio(
				pipedBody ?? { url: options.sourceUrl, fetchImpl },
				stdin,
				abort.signal
			);

		void pump.catch(
			(error: unknown) => {
				if (abort.signal.aborted)
					return;

				inputError = failureLine(error);
				options.error(decrypting ? "Could not decrypt and feed audio to FFmpeg" : "Could not feed audio to FFmpeg", failureLine(error));

				try {
					void stdin.end();
				} catch {
					// FFmpeg may already have closed its input.
				}

				terminateProcess(ffmpegProcess);
			}
		);
	}

	ffmpegProcess.exited.then(async (exitCode) => {
		const intentionalStop = abort.signal.aborted;

		stop();
		await stderrRead;

		if (exitCode !== 0 && !intentionalStop)
			options.error(`[FFmpeg] exited with code ${exitCode}`);

		options.onEnd?.({ exitCode, signal: ffmpegProcess.signalCode, intentionalStop, inputError, stderr: stderrTail.trim() });
	});

	return { ffmpeg: ffmpegProcess, stop };
};

const killMusicStream = (process: TSpawnedStreamProcess | null): void => {
	if (!process)
		return;

	process.stop();
	terminateProcess(process.ffmpeg);
};

const signalMusicStream = (
	process: TSpawnedStreamProcess | null,
	signal: "SIGSTOP" | "SIGCONT"
): void => {
	if (!process)
		throw userError("pause.nothing");

	process.ffmpeg.kill(signal);
};

export { buildRtpUrl, killMusicStream, opusRtpCodecParameters, reserveUdpPort, signalMusicStream, spawnMusicStream };
export type { MusicStreamExit, TSpawnedStreamProcess };
