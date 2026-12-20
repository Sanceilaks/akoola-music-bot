const VERSION_TAGS = [
	"live",
	"remix",
	"cover",
	"instrumental",
	"sped up",
	"slowed",
	"radio edit",
	"acoustic",
	"karaoke",
	"tv size",
	"nightcore"
] as const;

type Recording = {
	title: string;
	artists: string[];
	durationSeconds: number | null;
	album: string | null;
	isrc: string | null;
};

const normalize = (value: string): string =>
	value
		.normalize("NFKC")
		.toLowerCase()
		.replace(/&/g, " and ")
		.replace(/[’']/g, "")
		.replace(/[^\p{L}\p{N}\p{M}]+/gu, " ")
		.replace(/\s+/g, " ")
		.trim();

const tokens = (value: string): string[] => {
	const normalized = normalize(value);

	return normalized ? normalized.split(" ") : [];
};

const bigrams = (value: string): string[] => {
	const chars = Array.from(normalize(value).replace(/\s/g, ""));

	return chars.slice(0, -1).map((char, index) =>
		char + chars[index + 1]
	);
};

const dice = (left: string[], right: string[]): number => {
	if (left.length === 0 || right.length === 0)
		return 0;

	const counts = new Map<string, number>();

	for (const token of left)
		counts.set(token, (counts.get(token) ?? 0) + 1);

	let shared = 0;

	for (const token of right) {
		const count = counts.get(token) ?? 0;

		if (count > 0) {
			shared += 1;
			counts.set(token, count - 1);
		}
	}

	return (2 * shared) / (left.length + right.length);
};

const similarity = (left: string, right: string): number =>
	Math.max(
		dice(tokens(left), tokens(right)),
		dice(bigrams(left), bigrams(right))
	);

const tagsIn = (value: string): Set<string> => {
	const text = ` ${normalize(value)} `;

	return new Set(
		VERSION_TAGS.filter((tag) =>
			text.includes(` ${normalize(tag)} `)
		)
	);
};

const comparableTags = (value: string): Set<string> => {
	const tags = tagsIn(value);

	tags.delete("radio edit");

	return tags;
};

const sameTags = (
	requested: Recording,
	candidate: Recording
): boolean => {
	const left = comparableTags(requested.title);
	const right = comparableTags(candidate.title);

	if (left.size !== right.size)
		return false;

	return [...left].every((tag) =>
		right.has(tag));
};

const coreTitle = (value: string): string => {
	const cleaned = value
		.replace(/\s*[([]\s*(?:feat\.?|ft\.?|featuring)\s+[^)\]]+[)\]]/gi, "")
		.replace(/\s+(?:feat\.?|ft\.?|featuring)\s+.+$/i, "")
		.replace(/\s*[([]\s*(?:official\s+)?(?:music\s+video|audio|video|lyric\s+video|lyrics)\s*[)\]]/gi, "")
		.replace(/\s*[([]\s*(?:\d{4}\s+)?re-?master(?:ed)?(?:\s+\d{4})?\s*[)\]]/gi, "")
		.replace(/\s*[-–—:]\s*(?:\d{4}\s+)?re-?master(?:ed)?(?:\s+(?:version|edition))?(?:\s+\d{4})?\s*$/i, "")
		.replace(/\s*[([]\s*from\s+(?:the\s+)?[^)\]]+[)\]]/gi, "")
		.replace(/\s*[-–—]\s*from\s+(?:the\s+)?["“']?[^"”']+["”']?\s*$/i, "")
		.replace(/\s*(?:[-–—]\s*|\s*[([]\s*)single version\s*[)\]]?\s*$/i, "")
		.replace(/\s*[([]\s*(?:radio edit|explicit|deluxe(?:\s+edition)?)\s*[)\]]/gi, "")
		.replace(/\s*[-–—]\s*radio edit\s*$/i, "")
		.replace(/\s+/g, " ")
		.trim();

	return cleaned || value.trim();
};

const durationScore = (
	requested: number | null,
	candidate: number | null
): number => {
	if (requested === null || candidate === null)
		return 0.5;

	return Math.max(0, 1 - Math.abs(requested - candidate) / 15);
};

const SCRIPT_FAMILIES: readonly [string, RegExp][] = [
	["latin", /\p{Script=Latin}/u],
	["cyrillic", /\p{Script=Cyrillic}/u],
	["greek", /\p{Script=Greek}/u],
	["cjk", /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u],
	["hangul", /\p{Script=Hangul}/u],
	["arabic", /\p{Script=Arabic}/u],
	["hebrew", /\p{Script=Hebrew}/u],
	["thai", /\p{Script=Thai}/u],
	["devanagari", /\p{Script=Devanagari}/u]
];

const scriptFamilies = (value: string): Set<string> => {
	const families = new Set<string>();

	for (const [name, pattern] of SCRIPT_FAMILIES)
		if (pattern.test(value))
			families.add(name);

	return families;
};

const artistsComparable = (left: string, right: string): boolean => {
	if (!normalize(left) || !normalize(right))
		return true;

	const leftScripts = scriptFamilies(left);
	const rightScripts = scriptFamilies(right);

	if (leftScripts.size === 0 || rightScripts.size === 0)
		return true;

	return [...leftScripts].some((script) =>
		rightScripts.has(script));
};

const artistScore = (
	requested: Recording,
	candidate: Recording,
	title: number
): number => {
	const left = requested.artists.join(" ");
	const right = candidate.artists.join(" ");
	const compared = similarity(left, right);

	if (artistsComparable(left, right) || title < 0.95)
		return compared;

	if (requested.durationSeconds === null || candidate.durationSeconds === null)
		return compared;

	if (Math.abs(requested.durationSeconds - candidate.durationSeconds) > 5)
		return compared;

	return Math.max(compared, 0.5);
};

const scoreRecording = (
	requested: Recording,
	candidate: Recording
): number | null => {
	if (requested.isrc && candidate.isrc)
		if (requested.isrc !== candidate.isrc)
			return null;

	if (!sameTags(requested, candidate))
		return null;

	if (
		requested.durationSeconds !== null
		&& candidate.durationSeconds !== null
		&& Math.abs(requested.durationSeconds - candidate.durationSeconds) > 12
	)
		return null;

	const title = similarity(coreTitle(requested.title), coreTitle(candidate.title));
	const artist = artistScore(requested, candidate, title);

	const album
		= requested.album && candidate.album
			? similarity(requested.album, candidate.album)
			: 0.5;

	const duration = durationScore(
		requested.durationSeconds,
		candidate.durationSeconds
	);

	const score
		= title * 0.4
			+ artist * 0.35
			+ duration * 0.2
			+ album * 0.05;

	if (
		requested.isrc
		&& candidate.isrc
		&& requested.isrc === candidate.isrc
	)
		return Math.max(score, 0.95);

	if (title < 0.65)
		return null;

	return score;
};

const ACCEPT = 0.65;

const pickMatches = (
	requested: Recording,
	candidates: readonly Recording[]
): number[] =>
	candidates.flatMap((candidate, index) => {
		const score = scoreRecording(requested, candidate);

		return score === null || score < ACCEPT ? [] : [{ index, score }];
	}).sort((left, right) =>
		right.score - left.score || left.index - right.index
	).map(({ index }) =>
		index);

const pickMatch = (
	requested: Recording,
	candidates: readonly Recording[]
): number | null =>
	pickMatches(requested, candidates)[0] ?? null;

export { coreTitle, normalize, pickMatch, pickMatches, scoreRecording };
export type { Recording };
