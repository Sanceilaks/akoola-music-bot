import { describe, expect, test } from "bun:test";
import { coreTitle, pickMatch, pickMatches, type Recording } from "../src/server/match/recording";

const song = (patch: Partial<Recording>): Recording =>
	({
		title: "Nightcall",
		artists: ["Kavinsky"],
		durationSeconds: 258,
		album: "OutRun",
		isrc: null,
		...patch
	});

describe("recording match", () => {
	test("picks the closer recording instead of the first result", () => {
		const requested = song({});

		const index = pickMatch(requested, [
			song({ title: "Night Drive", artists: ["Other"], durationSeconds: 180, album: null }),
			song({})
		]);

		expect(index).toBe(1);
	});

	test("keeps a live recording when the request is live and rejects it otherwise", () => {
		const studio = song({});
		const live = song({ title: "Nightcall (Live)", durationSeconds: 270 });

		expect(pickMatch(studio, [live])).toBeNull();
		expect(pickMatch(song({ title: "Nightcall (Live)" }), [live, studio])).toBe(0);
	});

	test("rejects a weak field of candidates", () => {
		expect(
			pickMatch(song({}), [
				song({ title: "Daycall", artists: ["Someone"], durationSeconds: 40, album: "Other" })
			])
		).toBeNull();
	});

	test("an exact ISRC outranks a title collision and a mismatch is rejected", () => {
		const requested = song({ isrc: "USAAA0000001" });

		expect(
			pickMatch(requested, [
				song({ title: "Nightcall", isrc: "USBBB0000002" }),
				song({ title: "Night Call", artists: ["Kavinsky"], isrc: "USAAA0000001", album: null })
			])
		).toBe(1);
	});

	test("accepts duplicate equally good recordings", () => {
		expect(pickMatch(song({}), [song({}), song({})])).toBe(0);
	});

	test("accepts Infohazard with a slightly longer duration", () => {
		const requested = song({
			title: "Infohazard",
			artists: ["Ninajirachi"],
			durationSeconds: 269,
			album: null
		});

		expect(
			pickMatch(requested, [
				{ ...requested, durationSeconds: 274 }
			])
		).toBe(0);
	});

	test("tolerates spelling differences in artist names", () => {
		const requested = song({
			title: "HIGHSCHOOL OF THE DEAD",
			artists: ["KISIDA KYODAN & THE AKEBOSI ROCKETS"],
			durationSeconds: 202,
			album: null
		});

		expect(
			pickMatch(requested, [
				{
					...requested,
					artists: ["Kishida Kyoudan & The Akeboshi Rockets"]
				}
			])
		).toBe(0);
	});

	test("rejects recordings with very different durations", () => {
		expect(
			pickMatch(song({}), [
				song({ durationSeconds: 90 })
			])
		).toBeNull();
	});

	test("matches service suffixes and radio edits against the studio title", () => {
		expect(coreTitle("Nightcall (feat. Lovefoxxx) - Remastered 2011")).toBe("Nightcall");
		expect(pickMatch(song({ title: "Nightcall (feat. Lovefoxxx)" }), [song({})])).toBe(0);
		expect(pickMatch(song({ title: "Nightcall - Remastered 2011" }), [song({})])).toBe(0);
		expect(pickMatch(song({ title: "Nightcall (Radio Edit)" }), [song({})])).toBe(0);
		expect(pickMatch(song({}), [song({ title: "Nightcall (Live)", durationSeconds: 270 })])).toBeNull();
	});

	test("keeps every accepted candidate in score order", () => {
		expect(
			pickMatches(song({}), [
				song({ title: "Night Drive", artists: ["Other"], durationSeconds: 180, album: null }),
				song({ durationSeconds: 262 }),
				song({})
			])
		).toEqual([2, 1]);
	});
});
