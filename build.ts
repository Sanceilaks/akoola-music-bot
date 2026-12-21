import { build } from "@sharkord/plugin-builder";
import fs from "fs/promises";
import path from "path";

const assetsDir = path.join(import.meta.dir, "src/client/assets");
const introMp3Path = path.join(import.meta.dir, "src/server/assets/intro.mp3");

const writeCreditAssets = async (providerIconUrls: Record<string, string>): Promise<void> => {
	const [icon, gif] = await Promise.all([
		fs.readFile(path.join(assetsDir, "music-note.svg")),
		fs.readFile(path.join(assetsDir, "bog-imgui.gif"))
	]);

	const source = `const musicNoteUrl = "data:image/svg+xml;base64,${icon.toString("base64")}";
const godGifUrl = "data:image/gif;base64,${gif.toString("base64")}";
const providerIconUrls = ${JSON.stringify(providerIconUrls)} as const;

export { godGifUrl, musicNoteUrl, providerIconUrls };
`;

	await fs.writeFile(path.join(assetsDir, "credit-assets.ts"), source);
};

const avatarFiles = {
	local: "music-note.svg",
	youtube: "youtubemusic.svg",
	spotify: "spotify.svg",
	soundcloud: "soundcloud.svg",
	yandex: "yandex-music.svg"
} as const;

const avatarUrls = Object.fromEntries(
	await Promise.all(Object.entries(avatarFiles).map(async ([provider, filename]) => {
		const svg = await fs.readFile(path.join(assetsDir, filename), "utf8");
		const whiteSvg = svg.replaceAll("currentColor", "#fff");

		return [provider, `data:image/svg+xml;base64,${Buffer.from(whiteSvg).toString("base64")}`];
	}))
);

const youtubeSvg = await fs.readFile(path.join(assetsDir, "youtube.svg"));

await writeCreditAssets({
	...avatarUrls,
	youtubeMusic: avatarUrls.youtube!,
	youtube: `data:image/svg+xml;base64,${youtubeSvg.toString("base64")}`
});

await fs.writeFile(
	path.join(import.meta.dir, "src/server/logo-url.ts"),
	`const avatarUrls = ${JSON.stringify(avatarUrls)} as const;\n`
	+ `const avatarUrlForTrack = (sourceId: string): string => {\n`
	+ `  return sourceId in avatarUrls ? avatarUrls[sourceId as keyof typeof avatarUrls] : avatarUrls.local;\n`
	+ `};\n\nexport { avatarUrlForTrack };\n`
);

const introMp3 = await fs.readFile(introMp3Path);

await fs.writeFile(
	path.join(import.meta.dir, "src/server/intro-asset.ts"),
	`const introMp3Base64 = "${introMp3.toString("base64")}";\n\nexport { introMp3Base64 };\n`
);

const pluginsPath = process.env.SHARKORD_PLUGINS_PATH;

const result = await build();

if (pluginsPath) {
	const targetPath = path.join(pluginsPath, path.basename(result.outDir));

	await fs.rm(targetPath, { recursive: true, force: true });
	await fs.cp(result.outDir, targetPath, { recursive: true });

	console.log(`Copied the built plugin to ${targetPath}`);
}
