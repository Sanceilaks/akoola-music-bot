import { describe, expect, test } from "bun:test";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { looksLikeAudio, probeAudio } from "../src/server/stream/probe";
import { firstAudio } from "../src/server/stream/race";
import { buildYdlsUrl, openYdls } from "../src/server/stream/ydls";
import { openYtDlp } from "../src/server/stream/ytdlp";
import { userError, userKey } from "../src/i18n/text";

const bytes = (text: string): Uint8Array =>
	new TextEncoder().encode(text);

test("local yt-dlp streaming receives a temporary cookie jar", async () => {
	const directory = await mkdtemp(join(tmpdir(), "akoola-stream-cookie-test-"));
	const binary = join(directory, "yt-dlp");
	const marker = join(directory, "cookie-path");
	const previous = process.env.YT_DLP_BIN;
	const previousMarker = process.env.YM_COOKIE_TEST_MARKER;

	await Bun.write(binary, `#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--cookies" ]; then
    printf '%s' "$2" > "$YM_COOKIE_TEST_MARKER"
    grep -q session "$2" || exit 6
  fi
  shift
done
printf 'ID3'
dd if=/dev/zero bs=1024 count=1 2>/dev/null
`);
	await Bun.spawn(["chmod", "+x", binary]).exited;
	process.env.YT_DLP_BIN = binary;
	process.env.YM_COOKIE_TEST_MARKER = marker;

	try {
		const opened = await openYtDlp("https://example.test/track", { kind: "direct" }, new AbortController().signal, undefined, "# Netscape HTTP Cookie File\n.example.test\tTRUE\t/\tFALSE\t0\tsession\tsecret\n");

		expect(await readFile(marker, "utf8")).toContain("akoola-ytdlp-cookies-");
		opened.cancel();

		const cookiePath = await readFile(marker, "utf8");

		for (let attempt = 0; attempt < 20; attempt++) {
			try {
				await access(cookiePath);
			} catch {
				break;
			}

			await Bun.sleep(10);
		}

		await expect(access(cookiePath)).rejects.toThrow();
	} finally {
		if (previous === undefined)
			delete process.env.YT_DLP_BIN;
		else
			process.env.YT_DLP_BIN = previous;

		if (previousMarker === undefined)
			delete process.env.YM_COOKIE_TEST_MARKER;
		else
			process.env.YM_COOKIE_TEST_MARKER = previousMarker;

		await rm(directory, { recursive: true, force: true });
	}
});

const streamOf = (chunk: Uint8Array): ReadableStream<Uint8Array> =>
	new ReadableStream({
		start(controller) {
			controller.enqueue(chunk);
			controller.close();
		}
	});

const wait = (ms: number, signal?: AbortSignal): Promise<void> =>
	new Promise((resolve, reject) => {
		const timer = setTimeout(resolve, ms);

		signal?.addEventListener(
			"abort",
			() => {
				clearTimeout(timer);
				reject(new Error("aborted"));
			},
			{ once: true }
		);
	});

describe("audio probe", () => {
	test("accepts an audio header and rejects html or an empty body", async () => {
		expect(looksLikeAudio(bytes("ID3rest"))).toBe(true);
		expect(looksLikeAudio(bytes("<html>"))).toBe(false);
		expect(looksLikeAudio(bytes("{"))).toBe(false);

		const probed = await probeAudio(streamOf(bytes("ID3audio-bytes")), new AbortController().signal);
		const reader = probed.stream.getReader();
		const first = await reader.read();

		expect(new TextDecoder().decode(first.value)).toContain("ID3audio");
		probed.cancel();
	});

	test("an http success that is not audio does not win", async () => {
		await expect(probeAudio(streamOf(bytes("<html>ok</html>")), new AbortController().signal)).rejects.toThrow(
			"invalid-audio"
		);
	});
});

describe("parallel streaming", () => {
	test("a slow success wins after a fast failure", async () => {
		const cancelled: string[] = [];

		const winner = await firstAudio(
			[
				{
					id: "fast",
					start: async () => {
						throw new Error("nope");
					}
				},
				{
					id: "slow",
					start: async () => {
						await wait(20);

						return {
							id: "slow",
							codec: "m4a",
							stream: streamOf(bytes("ID3")),
							cancel: () => {
								cancelled.push("slow");
							}
						};
					}
				}
			],
			new AbortController().signal
		);

		expect(winner.id).toBe("slow");
		expect(cancelled).not.toContain("slow");
	});

	test("a failed option is reported and a cancelled loser is not", async () => {
		const failed: string[] = [];

		const winner = await firstAudio(
			[
				{
					id: "broken",
					start: async () => {
						throw userError("stream.invalid", { detail: "HTTP 403 Forbidden" });
					}
				},
				{
					id: "kept",
					start: async () => {
						await wait(30);

						return {
							id: "kept",
							codec: "m4a",
							stream: streamOf(bytes("ID3")),
							cancel: () =>
								undefined
						};
					}
				},
				{
					id: "late",
					start: async (signal) => {
						await wait(200, signal);

						return {
							id: "late",
							codec: "m4a",
							stream: streamOf(bytes("ID3")),
							cancel: () =>
								undefined
						};
					}
				}
			],
			new AbortController().signal,
			{
				failed: (id) => {
					failed.push(id);
				}
			}
		);

		await wait(20);

		expect(winner.id).toBe("kept");
		expect(failed).toEqual(["broken"]);
	});

	test("one of two simultaneous successes is kept and the other is cancelled", async () => {
		const cancelled: string[] = [];

		const winner = await firstAudio(
			["a", "b"].map((id) =>
				({
					id,
					start: async () =>
						({
							id,
							codec: null,
							stream: streamOf(bytes("ID3")),
							cancel: () => {
								cancelled.push(id);
							}
						})
				})),
			new AbortController().signal
		);

		await wait(10);

		expect(["a", "b"]).toContain(winner.id);
		expect(cancelled).toEqual([winner.id === "a" ? "b" : "a"]);
	});

	test("cancel before a winner rejects and late work is dropped", async () => {
		const parent = new AbortController();
		const cancelled: string[] = [];

		const pending = firstAudio(
			[
				{
					id: "late",
					start: async (signal) => {
						await wait(30, signal);

						return {
							id: "late",
							codec: null,
							stream: streamOf(bytes("ID3")),
							cancel: () => {
								cancelled.push("late");
							}
						};
					}
				}
			],
			parent.signal
		);

		parent.abort();

		await expect(pending).rejects.toThrow(/stream\.cancelled/);
		expect(userKey(await pending.catch((error: unknown) =>
			error))).toBe("stream.cancelled");
	});

	test("a start deadline keeps each entry's error", async () => {
		const pending = firstAudio(
			[
				{
					id: "ydls",
					start: (signal) =>
						new Promise((_, reject) => {
							signal.addEventListener(
								"abort",
								() =>
									reject(userError("stream.timeout", { detail: "HTTP 502 bad gateway" })),
								{ once: true }
							);
						})
				},
				{
					id: "ytdlp",
					start: (signal) =>
						new Promise((_, reject) => {
							signal.addEventListener(
								"abort",
								() =>
									reject(userError("stream.timeout", { detail: "yt-dlp: ERROR: Sign in to confirm" })),
								{ once: true }
							);
						})
				}
			],
			AbortSignal.timeout(40)
		);

		await expect(pending).rejects.toThrow(/stream\.timeout/);

		const error = await pending.catch((caught: unknown) =>
			caught);

		expect(userKey(error)).toBe("stream.timeout");
		expect(JSON.stringify(error)).toContain("HTTP 502 bad gateway");
		expect(JSON.stringify(error)).toContain("yt-dlp: ERROR: Sign in to confirm");
		expect(JSON.stringify(error)).not.toContain("stream.cancelled");
	});

	test("every candidate failing is one error", async () => {
		await expect(
			firstAudio(
				[
					{ id: "one", start: async () =>
						Promise.reject(new Error("bad")) },
					{ id: "two", start: async () =>
						Promise.reject(new Error("bad")) }
				],
				new AbortController().signal
			)
		).rejects.toThrow(/stream\.allFailed/);
	});
});

describe("stream deadline", () => {
	test("a stalled YDLS request reports the deadline instead of a cancel", async () => {
		const stalled = Bun.serve({
			port: 0,
			fetch() {
				return new Response(new ReadableStream({ start() {} }));
			}
		});

		try {
			const pending = openYdls(
				`http://127.0.0.1:${stalled.port}/ydls`,
				[],
				"https://www.youtube.com/watch?v=abc",
				{ kind: "direct" },
				AbortSignal.timeout(50)
			);

			await expect(pending).rejects.toThrow(/YDLS did not answer before the start deadline/);
			expect(userKey(await pending.catch((error: unknown) =>
				error))).toBe("stream.timeout");
		} finally {
			stalled.stop(true);
		}
	});

	test("a start deadline does not cut audio that already started", async () => {
		const directory = await mkdtemp(join(tmpdir(), "akoola-ytdlp-"));
		const file = join(directory, "yt-dlp");

		await Bun.write(
			file,
			"#!/bin/sh\nprintf 'ID3'\ndd if=/dev/zero bs=61 count=1 2>/dev/null\ni=0\nwhile [ \"$i\" -lt 40 ]; do\n  dd if=/dev/zero bs=200 count=1 2>/dev/null\n  i=$((i + 1))\n  sleep 0.05\ndone\n"
		);
		await Bun.spawn(["chmod", "+x", file]).exited;

		const previous = process.env.YT_DLP_BIN;

		process.env.YT_DLP_BIN = file;

		const parent = new AbortController();

		try {
			const opened = await openYtDlp(
				"https://www.youtube.com/watch?v=abc",
				{ kind: "direct" },
				parent.signal,
				AbortSignal.timeout(80)
			);

			await Bun.sleep(250);

			const reader = opened.stream.getReader();
			let total = 0;
			const readUntil = Date.now() + 500;

			while (total < 1200 && Date.now() < readUntil) {
				const chunk = await reader.read();

				if (chunk.done)
					break;

				total += chunk.value?.byteLength ?? 0;
			}

			expect(total).toBeGreaterThan(1200);
			opened.cancel();
		} finally {
			if (previous === undefined)
				delete process.env.YT_DLP_BIN;
			else
				process.env.YT_DLP_BIN = previous;

			await rm(directory, { recursive: true, force: true });
		}
	});

	test("a start deadline does not cut a YDLS body that already started", async () => {
		const ydls = Bun.serve({
			port: 0,
			fetch() {
				let sent = 0;

				return new Response(
					new ReadableStream({
						pull(controller) {
							const chunk = new Uint8Array(200);

							if (sent === 0)
								chunk.set(new TextEncoder().encode("ID3"));

							sent += 1;
							controller.enqueue(chunk);

							if (sent > 40)
								controller.close();
						}
					})
				);
			}
		});

		const parent = new AbortController();

		try {
			const opened = await openYdls(
				`http://127.0.0.1:${ydls.port}/ydls`,
				[],
				"https://www.youtube.com/watch?v=abc",
				{ kind: "direct" },
				parent.signal,
				AbortSignal.timeout(40)
			);

			await Bun.sleep(80);

			const reader = opened.stream.getReader();
			let total = 0;

			while (total < 1200) {
				const chunk = await reader.read();

				if (chunk.done)
					break;

				total += chunk.value?.byteLength ?? 0;
			}

			expect(total).toBeGreaterThan(1200);
			opened.cancel();
		} finally {
			ydls.stop(true);
		}
	});

	test("a yt-dlp deadline keeps stderr", async () => {
		const directory = await mkdtemp(join(tmpdir(), "akoola-ytdlp-"));
		const file = join(directory, "yt-dlp");

		await Bun.write(file, "#!/bin/sh\necho 'ERROR: Sign in to confirm you are not a bot' >&2\nsleep 30\n");
		await Bun.spawn(["chmod", "+x", file]).exited;

		const previous = process.env.YT_DLP_BIN;

		process.env.YT_DLP_BIN = file;

		try {
			const pending = openYtDlp("https://www.youtube.com/watch?v=abc", { kind: "direct" }, AbortSignal.timeout(400));

			await expect(pending).rejects.toThrow(/Sign in to confirm you are not a bot/);
			expect(userKey(await pending.catch((error: unknown) =>
				error))).toBe("stream.timeout");
		} finally {
			if (previous === undefined)
				delete process.env.YT_DLP_BIN;
			else
				process.env.YT_DLP_BIN = previous;

			await rm(directory, { recursive: true, force: true });
		}
	});
});

describe("YDLS urls", () => {
	test("keeps a path prefix and does not put the token in the url", () => {
		const url = new URL(buildYdlsUrl("https://example.test/ydls", "https://www.youtube.com/watch?v=abc"));

		expect(url.pathname.startsWith("/ydls")).toBe(true);
		expect(url.searchParams.get("format")).toBe("m4a");
		expect(url.searchParams.get("url")).toBe("https://www.youtube.com/watch?v=abc");
		expect(url.toString()).not.toContain("Bearer");
	});

	test("sends custom headers to YDLS and drops them after a redirect", async () => {
		const seen: { where: string; value: string | null }[] = [];

		const upstream = Bun.serve({
			port: 0,
			fetch(request) {
				seen.push({ where: "upstream", value: request.headers.get("x-gate") });

				return new Response(bytes("ID3xxxx"));
			}
		});

		const ydls = Bun.serve({
			port: 0,
			fetch(request) {
				seen.push({ where: "ydls", value: request.headers.get("x-gate") });

				const path = new URL(request.url).pathname;

				if (path === "/away")
					return Response.redirect(`http://127.0.0.1:${upstream.port}/file`, 302);

				return new Response(bytes("ID3xxxx"));
			}
		});

		try {
			const direct = await openYdls(
				`http://127.0.0.1:${ydls.port}/ydls`,
				[{ name: "X-Gate", value: "gate-secret" }],
				"https://www.youtube.com/watch?v=abc",
				{ kind: "direct" },
				new AbortController().signal
			);

			await direct.cancel();

			const redirected = await openYdls(
				`http://127.0.0.1:${ydls.port}/away`,
				[{ name: "X-Gate", value: "gate-secret" }],
				"https://www.youtube.com/watch?v=abc",
				{ kind: "direct" },
				new AbortController().signal
			);

			await redirected.cancel();
			expect(seen.filter((item) =>
				item.where === "ydls").every((item) =>
				item.value === "gate-secret")).toBe(true);
			expect(seen.find((item) =>
				item.where === "upstream")?.value ?? null).toBeNull();
		} finally {
			ydls.stop(true);
			upstream.stop(true);
		}
	});
});

describe("streaming slots", () => {
	test("a fifth route can win when the first four stall and only one slot expires", async () => {
		const failed: string[] = [];
		const aborted: string[] = [];
		let active = 0;
		let peak = 0;

		const winner = await firstAudio(["a", "b", "c", "d", "e"].map((id) =>
			({
				id,
				start: async (signal: AbortSignal) => {
					active += 1;
					peak = Math.max(peak, active);
					signal.addEventListener("abort", () => {
						active -= 1;
						aborted.push(id);
					});

					if (id !== "e")
						await wait(1000, signal);

					return { id, codec: null, stream: streamOf(bytes("ID3")), cancel: () =>
						undefined };
				}
			})), new AbortController().signal, { failed: (id) => {
			failed.push(id);
		} }, 200);

		expect(winner.id).toBe("e");
		expect(peak).toBe(4);
		expect(failed).toEqual(["a"]);
		expect(aborted).toEqual(["a", "b", "c", "d"]);
	});

	test("the deadline releases a hung start and drops its late result", async () => {
		const late = Promise.withResolvers<void>();
		let cancelled = false;

		const pending = firstAudio([{
			id: "stalled",
			start: async () => {
				await late.promise;

				return { id: "stalled", codec: null, stream: streamOf(bytes("ID3")), cancel: () => {
					cancelled = true;
				} };
			}
		}], new AbortController().signal, undefined, 40);

		await expect(pending).rejects.toThrow(/stream\.timeout/);
		late.resolve();
		await wait(10);
		expect(cancelled).toBe(true);
	});
});
