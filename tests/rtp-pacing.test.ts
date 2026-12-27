import { expect, test } from "bun:test";
import { createSocket } from "node:dgram";
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killMusicStream, reserveUdpPort, signalMusicStream, spawnMusicStream } from "../src/server/ffmpeg";
import { getDataDir, setDataDir } from "../src/server/paths";

// Opt in to the local UDP integration check; ordinary tests need no FFmpeg.
const binary = process.env.FFMPEG_TEST_BIN;

for (const input of ["file", "pipe", "hls", "high-rate", "stall"] as const)
	test.skipIf(!binary)(`RTP stays paced for ${input} audio at startup and after pause`, async () => {
		const directory = await mkdtemp(join(tmpdir(), "akoola-rtp-pacing-"));
		const previousDataDir = getDataDir();
		const socket = createSocket("udp4");
		const packets: { at: number; sequence: number; timestamp: number; size: number }[] = [];
		const refill = Promise.withResolvers<void>();
		const errors: unknown[][] = [];
		let running: Awaited<ReturnType<typeof spawnMusicStream>> | null = null;
		let bound = false;

		const waitForPackets = async (count: number): Promise<void> => {
			const deadline = performance.now() + 8500;

			while (packets.length < count) {
				if (performance.now() > deadline)
					throw new Error(`Timed out receiving RTP: ${packets.length}/${count}; ${JSON.stringify(errors)}`);

				await Bun.sleep(10);
			}
		};

		try {
			await mkdir(join(directory, "bin"));

			const executable = join(directory, "bin", process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg");

			await symlink(binary!, executable);

			setDataDir(directory);

			const audio = join(directory, input === "hls" ? "audio.m3u8" : "audio.wav");

			const generated = Bun.spawn([
				binary!, "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
				"sine=frequency=440:sample_rate=48000", "-t", input === "stall" ? "10" : "5",
				...(input === "hls" ? ["-c:a", "aac", "-f", "hls", "-hls_time", "1", "-hls_playlist_type", "vod"] : []),
				audio
			], { stdout: "ignore", stderr: "pipe" });

			expect(await generated.exited).toBe(0);

			await new Promise<void>((resolve, reject) => {
				socket.once("error", reject);
				socket.bind(0, "127.0.0.1", resolve);
			});
			bound = true;

			socket.on("message", (data) => {
				if (data.length >= 12 && (data[1]! & 127) === 111)
					packets.push({ at: performance.now(), sequence: data.readUInt16BE(2), timestamp: data.readUInt32BE(4), size: data.length });
			});

			const address = socket.address();

			if (typeof address === "string")
				throw new Error("Expected a UDP socket address");

			const contents = await readFile(audio);
			// Leave enough WAV data for FFmpeg to finish probing before starving the pipe.
			const split = Math.floor(contents.length * 0.7);

			running = await spawnMusicStream({
				sourceUrl: audio,
				seekSeconds: input === "pipe" ? 3 : 0,
				bitrate: input === "high-rate" ? "512k" : "128k",
				audioPayloadType: 111,
				audioSsrc: 12345678,
				rtpHost: "127.0.0.1",
				audioRtpPort: address.port,
				localRtpPort: await reserveUdpPort(),
				streamInput: input === "hls" ? { kind: "hls", headers: {}, proxy: { kind: "direct" } } : null,
				body: input === "pipe" || input === "high-rate" || input === "stall"
					? {
						stream: new ReadableStream<Uint8Array>({
							start(controller) {
								if (input === "stall")
									controller.enqueue(contents.subarray(0, split));
								else {
									controller.enqueue(contents);
									controller.close();
								}
							},
							async pull(controller) {
								await refill.promise;
								controller.enqueue(contents.subarray(split));
								controller.close();
							}
						}),
						cancel() {}
					}
					: null,
				log() {},
				debug() {},
				error: (...messages) =>
					errors.push(messages)
			});

			await waitForPackets(20);
			// The previous zero burst setting emitted half a second almost at once.
			expect(packets[19]!.at - packets[0]!.at).toBeGreaterThan(input === "high-rate" ? 130 : 250);

			if (input === "stall") {
				await waitForPackets(320);
				await Bun.sleep(1300);
			} else {
				signalMusicStream(running, "SIGSTOP");
				await Bun.sleep(1000);
			}

			const resumeIndex = packets.length;

			if (input === "stall")
				refill.resolve();
			else
				signalMusicStream(running, "SIGCONT");

			await waitForPackets(resumeIndex + 30);
			expect(packets[resumeIndex]!.at - packets[resumeIndex - 1]!.at).toBeGreaterThan(400);
			expect(packets[resumeIndex + 29]!.at - packets[resumeIndex]!.at).toBeGreaterThan(input === "high-rate" ? 200 : 400);

			expect(Math.max(...packets.map((packet) =>
				packet.size))).toBeLessThanOrEqual(1200);

			for (let index = 1; index < packets.length; index++) {
				expect(packets[index]!.sequence).toBe((packets[index - 1]!.sequence + 1) & 65535);
				expect((packets[index]!.timestamp - packets[index - 1]!.timestamp) >>> 0).toBe(input === "high-rate" ? 480 : 960);
			}

			if (input === "pipe") {
				expect(await running.ffmpeg.exited).toBe(0);
				await waitForPackets(100);
				// Two seconds remain after seeking, plus the Opus encoder tail.
				expect(packets.length).toBeLessThanOrEqual(101);
			}
		} finally {
			refill.resolve();
			killMusicStream(running);

			if (running)
				await running.ffmpeg.exited;

			if (bound)
				socket.close();

			setDataDir(previousDataDir);
			await rm(directory, { recursive: true, force: true });
		}
	}, 15000);
