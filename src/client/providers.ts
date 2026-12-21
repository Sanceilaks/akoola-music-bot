import type { MusicSourceId } from "../contract";

type ProviderAccent = {
	id: MusicSourceId;
	accent: string;
	ink: string;
	labelKey: "provider.youtube" | "provider.spotify" | "provider.soundcloud" | "provider.yandex";
	shortLabelKey: "provider.youtubeShort" | "provider.spotifyShort" | "provider.soundcloudShort" | "provider.yandexShort";
	searchKey: "player.searchYouTube" | "player.searchSpotify" | "player.searchSoundCloud" | "player.searchYandex";
};

const PROVIDERS: readonly ProviderAccent[] = [
	{
		id: "youtube",
		accent: "#FF0033",
		ink: "#ffffff",
		labelKey: "provider.youtube",
		shortLabelKey: "provider.youtubeShort",
		searchKey: "player.searchYouTube"
	},
	{
		id: "spotify",
		accent: "#1ED760",
		ink: "#000000",
		labelKey: "provider.spotify",
		shortLabelKey: "provider.spotifyShort",
		searchKey: "player.searchSpotify"
	},
	{
		id: "soundcloud",
		accent: "#FF5500",
		ink: "#ffffff",
		labelKey: "provider.soundcloud",
		shortLabelKey: "provider.soundcloudShort",
		searchKey: "player.searchSoundCloud"
	},
	{
		id: "yandex",
		accent: "#FFDB4D",
		ink: "#000000",
		labelKey: "provider.yandex",
		shortLabelKey: "provider.yandexShort",
		searchKey: "player.searchYandex"
	}
];

const providerById = (id: string | null | undefined): ProviderAccent =>
	PROVIDERS.find((provider) =>
		provider.id === id) ?? PROVIDERS[0]!;

const isProviderId = (id: string | null | undefined): id is MusicSourceId =>
	PROVIDERS.some((provider) =>
		provider.id === id);

const washOf = (accent: string): string => {
	const value = Number.parseInt(accent.slice(1), 16);

	const channel = (shift: number): string =>
		Math.round(((value >> shift) & 255) * 0.1 + 0x12 * 0.9)
			.toString(16)
			.padStart(2, "0");

	return `#${channel(16)}${channel(8)}${channel(0)}`;
};

const accentVars = (
	searchId: MusicSourceId,
	playingId: string | null
): Record<string, string> => {
	const search = providerById(searchId);
	const playing = playingId ? providerById(playingId) : null;

	return {
		"--akoola-search": search.accent,
		"--akoola-search-ink": search.ink,
		"--akoola-wash": washOf(search.accent),
		"--akoola-play": playing?.accent ?? "#ffffff",
		"--akoola-tab": String(Math.max(0, PROVIDERS.findIndex((provider) =>
			provider.id === search.id)))
	};
};

export { PROVIDERS, accentVars, isProviderId, providerById };
export type { ProviderAccent };
