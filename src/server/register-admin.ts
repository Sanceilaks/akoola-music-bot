import { Permission } from "@sharkord/plugin-sdk";
import { loggedActions, logFailure } from "./logging";
import { OWNER_ROLE_ID } from "@sharkord/shared";
import { text, userError } from "../i18n/text";
import {
	availability,
	addWarpProxy,
	deleteProxy,
	deleteStreamer,
	effectiveProxy,
	publicConfig,
	requireAdmin,
	removeWarpProxy,
	saveGeneral,
	saveProvider,
	saveUsque,
	upsertProxy,
	upsertStreamer,
	type StoredConfig
} from "./config/model";
import { getConfig, updateConfig } from "./config/runtime";
import type { TMusicContext } from "./context";
import { exitIpCheck } from "./admin/checks";
import { runDiagnosticStep } from "./admin/diagnose";
import { checkStreamerConnection } from "./admin/streamer-checks";
import { createBackups } from "./admin/backups";
import { proxiedFetch } from "./net/fetch";
import { artworkUrlForTrack } from "./artwork";
import { getChannelIds, getExistingState } from "./player-state";
import { publishPlayerState } from "./channel-runtime";
import { reconfigureUsque, registerUsque, testUsqueConnection, unregisterUsque, uninstallUsque, usqueStatus } from "./usque/runtime";

const STORAGE_KEY = "config";

const persist = (ctx: TMusicContext) =>
	async (config: StoredConfig): Promise<void> => {
		await ctx.storage.set(STORAGE_KEY, config);
	};

const asAdmin = async (ctx: TMusicContext, userId: number): Promise<void> => {
	requireAdmin(await ctx.permissions.userCan(userId, Permission.MANAGE_PLUGINS));
};

const saved = (config: StoredConfig) =>
	({ config: publicConfig(config) });

const refreshArtworkForChannels = (ctx: TMusicContext, config: StoredConfig): void => {
	for (const channelId of getChannelIds()) {
		const state = getExistingState(channelId);

		if (!state?.currentTrack)
			continue;

		const bannerUrl = artworkUrlForTrack(config, state.currentTrack.sourceId, state.currentTrack.coverUrl);

		if (state.streamHandle)
			try {
				state.streamHandle.update({ bannerUrl: bannerUrl ?? "" });
			} catch (error) {
				logFailure(ctx.logger, `Failed to refresh external stream artwork in channel ${channelId}`, error);
			}

		publishPlayerState(ctx, channelId);
	}
};

const registerAdminActions = (ctx: TMusicContext): void => {
	const actions = loggedActions(ctx);

	const isOwner = async (userId: number): Promise<boolean> =>
		(await ctx.users.get(userId))?.roleIds.includes(OWNER_ROLE_ID) === true;

	const backups = createBackups({
		logger: ctx.logger,
		isOwner,
		getConfig,
		update: (mutate) =>
			updateConfig(mutate, persist(ctx))
	});

	actions.register({
		name: "getBackupAccess",
		description: "Checks whether the caller owns the server",
		requiresNativePermission: Permission.MANAGE_PLUGINS,
		executes: async (invoker) =>
			({ owner: await isOwner(invoker.userId) })
	});
	actions.register({
		name: "exportSettings",
		description: "Exports settings for the server owner",
		requiresNativePermission: Permission.MANAGE_PLUGINS,
		executes: async (invoker, payload) =>
			backups.export(invoker.userId, payload.includeSecrets, payload.password)
	});
	actions.register({
		name: "previewSettingsImport",
		description: "Validates an import and prepares an owner-only preview",
		requiresNativePermission: Permission.MANAGE_PLUGINS,
		executes: async (invoker, payload) =>
			backups.preview(invoker.userId, payload.data, payload.password)
	});
	actions.register({
		name: "importSettings",
		description: "Applies the settings import confirmed by the server owner",
		requiresNativePermission: Permission.MANAGE_PLUGINS,
		executes: async (invoker, payload) => {
			const result = await backups.apply(invoker.userId, payload.id);

			refreshArtworkForChannels(ctx, getConfig());
			await reconfigureUsque().catch((error: unknown) =>
				logFailure(ctx.logger, "Failed to stop Usque after importing settings", error));

			return result;
		}
	});

	actions.register({
		name: "getProviderAvailability",
		description: "Lists which music providers can accept a request",
		executes: async () =>
			availability(getConfig())
	});

	actions.register({
		name: "getAdminConfig",
		description: "Reads plugin configuration without secrets",
		requiresNativePermission: Permission.MANAGE_PLUGINS,
		executes: async (invoker) => {
			await asAdmin(ctx, invoker.userId);

			return publicConfig(getConfig());
		}
	});

	actions.register({
		name: "getUsqueStatus",
		description: "Reads the installed Usque and WARP connection status",
		requiresNativePermission: Permission.MANAGE_PLUGINS,
		executes: async (invoker) => {
			await asAdmin(ctx, invoker.userId);

			return usqueStatus();
		}
	});

	actions.register({
		name: "saveUsque",
		description: "Saves Usque settings and restarts its local proxy",
		requiresNativePermission: Permission.MANAGE_PLUGINS,
		executes: async (invoker, payload) => {
			await asAdmin(ctx, invoker.userId);

			const config = await updateConfig((current) =>
				saveUsque(current, payload), persist(ctx));

			await reconfigureUsque();

			return saved(config);
		}
	});

	actions.register({
		name: "testUsque",
		description: "Checks the WARP tunnel through the configured local proxy",
		requiresNativePermission: Permission.MANAGE_PLUGINS,
		executes: async (invoker) => {
			await asAdmin(ctx, invoker.userId);

			return testUsqueConnection();
		}
	});

	actions.register({
		name: "addWarpProxy",
		description: "Creates or synchronizes the WARP proxy entry",
		requiresNativePermission: Permission.MANAGE_PLUGINS,
		executes: async (invoker) => {
			await asAdmin(ctx, invoker.userId);

			const status = await usqueStatus();

			if (!status.installed)
				throw userError("usque.notInstalled");

			if (!status.registered)
				throw userError("usque.notRegistered");

			return saved(await updateConfig(addWarpProxy, persist(ctx)));
		}
	});

	actions.register({
		name: "registerUsque",
		description: "Registers a WARP device and stores its private credentials locally",
		requiresNativePermission: Permission.MANAGE_PLUGINS,
		executes: async (invoker) => {
			await asAdmin(ctx, invoker.userId);
			await registerUsque(ctx.logger);

			return { message: text("usque.registered"), status: await usqueStatus() };
		}
	});

	actions.register({
		name: "unregisterUsque",
		description: "Removes local WARP credentials without revoking the remote device",
		requiresNativePermission: Permission.MANAGE_PLUGINS,
		executes: async (invoker) => {
			await asAdmin(ctx, invoker.userId);
			await unregisterUsque();

			return { message: text("usque.localUnregistered"), status: await usqueStatus() };
		}
	});

	actions.register({
		name: "uninstallUsque",
		description: "Stops Usque and removes its binary after checking WARP proxy references",
		requiresNativePermission: Permission.MANAGE_PLUGINS,
		executes: async (invoker, payload) => {
			await asAdmin(ctx, invoker.userId);

			if (payload.confirm !== true)
				throw userError("usque.confirmRequired");

			const config = await updateConfig(removeWarpProxy, persist(ctx));

			await uninstallUsque();

			return { message: text("usque.uninstalled"), status: await usqueStatus(), config: publicConfig(config) };
		}
	});

	actions.register({
		name: "saveGeneral",
		description: "Saves bitrate, global proxy, and optional yt-dlp cookies",
		requiresNativePermission: Permission.MANAGE_PLUGINS,
		executes: async (invoker, payload) => {
			await asAdmin(ctx, invoker.userId);

			const config = await updateConfig((current) =>
				saveGeneral(current, payload), persist(ctx));

			refreshArtworkForChannels(ctx, config);

			return saved(config);
		}
	});

	actions.register({
		name: "saveProxy",
		description: "Creates or updates a forward proxy",
		requiresNativePermission: Permission.MANAGE_PLUGINS,
		executes: async (invoker, payload) => {
			await asAdmin(ctx, invoker.userId);

			const config = await updateConfig((current) =>
				upsertProxy(current, payload), persist(ctx));

			refreshArtworkForChannels(ctx, config);

			return saved(config);
		}
	});

	actions.register({
		name: "deleteProxy",
		description: "Deletes a proxy that nothing references",
		requiresNativePermission: Permission.MANAGE_PLUGINS,
		executes: async (invoker, payload) => {
			await asAdmin(ctx, invoker.userId);

			return saved(await updateConfig((config) =>
				deleteProxy(config, payload.id), persist(ctx)));
		}
	});

	actions.register({
		name: "testProxy",
		description: "Checks that a proxy can reach the public web",
		requiresNativePermission: Permission.MANAGE_PLUGINS,
		executes: async (invoker, payload) => {
			await asAdmin(ctx, invoker.userId);

			const proxy = getConfig().proxies.find((item) =>
				item.id === payload.id);

			if (!proxy) {
				logFailure(ctx.logger, "Exit IP check could not start", userError("admin.proxyMissing"));

				return { ok: false, message: text("admin.proxyMissing") };
			}

			const effective = effectiveProxy(proxy);

			return exitIpCheck((input, init) =>
				proxiedFetch(effective, input, init), effective, (error) =>
				logFailure(ctx.logger, `Exit IP check failed (proxy ${proxy.id})`, error));
		}
	});

	actions.register({
		name: "saveStreamer",
		description: "Creates or updates a streaming server",
		requiresNativePermission: Permission.MANAGE_PLUGINS,
		executes: async (invoker, payload) => {
			await asAdmin(ctx, invoker.userId);

			return saved(await updateConfig((config) =>
				upsertStreamer(config, payload), persist(ctx)));
		}
	});

	actions.register({
		name: "deleteStreamer",
		description: "Deletes a streaming server that nothing references",
		requiresNativePermission: Permission.MANAGE_PLUGINS,
		executes: async (invoker, payload) => {
			await asAdmin(ctx, invoker.userId);

			return saved(
				await updateConfig((config) =>
					deleteStreamer(config, payload.id), persist(ctx))
			);
		}
	});

	actions.register({
		name: "testStreamer",
		description: "Checks that a streaming server answers",
		requiresNativePermission: Permission.MANAGE_PLUGINS,
		executes: async (invoker, payload) => {
			await asAdmin(ctx, invoker.userId);

			const streamer = getConfig().streamers.find((item) =>
				item.id === payload.id);

			if (!streamer) {
				logFailure(ctx.logger, "Streaming server check could not start", userError("admin.streamerMissing"));

				return { ok: false, message: text("admin.streamerMissing"), checks: [] };
			}

			return checkStreamerConnection(getConfig(), streamer, ctx.logger);
		}
	});

	actions.register({
		name: "runDiagnostic",
		description: "Runs the saved-settings diagnostic for one music provider",
		requiresNativePermission: Permission.MANAGE_PLUGINS,
		executes: async (invoker, payload) => {
			await asAdmin(ctx, invoker.userId);

			return runDiagnosticStep(getConfig(), payload.provider, payload.step, {
				mediaUrl: payload.mediaUrl ?? null,
				trackId: payload.trackId ?? null
			}, undefined, (error) =>
				logFailure(ctx.logger, `Diagnostic failed (provider ${payload.provider}, step ${payload.step})`, error));
		}
	});

	actions.register({
		name: "saveSource",
		description: "Saves one music provider",
		requiresNativePermission: Permission.MANAGE_PLUGINS,
		executes: async (invoker, payload) => {
			await asAdmin(ctx, invoker.userId);

			const config = await updateConfig((current) =>
				saveProvider(current, payload), persist(ctx));

			refreshArtworkForChannels(ctx, config);

			return saved(config);
		}
	});
};

export { STORAGE_KEY, registerAdminActions };
