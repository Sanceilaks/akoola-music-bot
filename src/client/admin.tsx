import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useToast } from "@sharkord/plugin-sdk/client";
import { Button, Combobox, Group, Input, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, SettingsSection, Switch, Tabs, TabsContent, TabsList, TabsTrigger } from "@sharkord/ui";
import type { DiagnosticStepId, MusicSourceId, PublicConfig, PublicProvider, PublicStreaming, StreamerCheckResult, UsqueStatus, UserText } from "../contract";
import { parseUserText } from "../i18n/text";
import { DEFAULT_SEARCH_RESULT_LIMIT, MAX_SEARCH_RESULT_LIMIT, isSearchResultLimit } from "../search";
import { defaultStreamingMode, defaultStreamingProxy, type StreamerKind } from "../streaming";
import { metadataSourceValues, selectMetadataSource, type GlobalMetadataSource } from "../metadata";
import { i18n, usePluginT } from "./i18n";
import { BackupTab } from "./backups";
import { callAction } from "./store";

const messageOf = (error: unknown): string =>
	error instanceof Error ? error.message : "";

const AdminFrame = ({
	title,
	children
}: {
	title: string;
	children: ReactNode;
}) =>
	(
		<div className="mx-auto flex w-full max-w-3xl flex-col gap-4 p-4">
			<h2 className="text-lg font-semibold">{title}</h2>
			{children}
		</div>
	);

const Field = ({
	label,
	hint,
	required,
	children
}: {
	label: string;
	hint?: string;
	required?: boolean;
	children: ReactNode;
}) =>
	(
		<Group label={label} description={hint} required={required}>
			{children}
		</Group>
	);

const CheckField = ({
	id,
	label,
	hint,
	checked,
	onChange,
	invalid
}: {
	id: string;
	label: string;
	hint: string;
	checked: boolean;
	onChange: (checked: boolean) => void;
	invalid?: boolean;
}) =>
	(
		<label htmlFor={id} className={`flex items-start gap-2 text-sm${invalid ? " rounded-md border border-destructive p-2" : ""}`}>
			<input
				id={id}
				className="mt-0.5"
				type="checkbox"
				aria-invalid={invalid}
				checked={checked}
				onChange={(event) =>
					onChange(event.target.checked)}
			/>
			<span className="flex flex-col gap-0.5">
				<span>{label}</span>
				<span className="text-xs text-muted-foreground">{hint}</span>
			</span>
		</label>
	);

const Block = ({
	title,
	hint,
	children
}: {
	title: string;
	hint?: string;
	children: ReactNode;
}) =>
	(
		<div className="flex flex-col gap-3 border-t border-border pt-4">
			<div className="flex flex-col gap-1">
				<h4 className="text-sm font-semibold">{title}</h4>
				{hint ? <p className="text-sm text-muted-foreground">{hint}</p> : null}
			</div>
			{children}
		</div>
	);

const useAdminConfig = () => {
	const t = usePluginT();
	const toast = useToast();
	const [config, setConfig] = useState<PublicConfig | null>(null);
	const [failure, setFailure] = useState<UserText | null>(null);
	const error = failure ? t(failure.key, failure.params ?? {}) : "";

	const reload = useCallback(() => {
		callAction("getAdminConfig")
			.then((next) => {
				setConfig(next);
				setFailure(null);
			})
			.catch((reason: unknown) => {
				const parsed = parseUserText(messageOf(reason));

				setFailure(parsed ?? { key: "error.generic" });
			});
	}, []);

	useEffect(() => {
		reload();
	}, [reload]);

	const run = async <T extends { config: PublicConfig }>(work: () => Promise<T>): Promise<T | null> => {
		try {
			const result = await work();

			setConfig(result.config);
			setFailure(null);

			return result;
		} catch (reason) {
			const parsed = parseUserText(messageOf(reason));

			setFailure(parsed ?? { key: "error.generic" });

			return null;
		}
	};

	const save = async <T extends { config: PublicConfig }>(work: () => Promise<T>): Promise<T | null> => {
		const result = await run(work);

		if (result)
			toast.success(t("admin.saved"));

		return result;
	};

	return { config, error, failure, reload, run, save, t };
};

const invalidField = (failure: UserText | null, field: string): boolean =>
	failure?.params?.field === field;

const TestControl = ({
	onTest,
	before,
	children
}: {
	onTest: () => Promise<{ message: { key: string; params?: Record<string, string | number> }; checks?: StreamerCheckResult["checks"] }>;
	before?: ReactNode;
	children: ReactNode;
}) => {
	const t = usePluginT();
	const [result, setResult] = useState<string[]>([]);

	return (
		<div className="flex min-w-0 flex-col items-start gap-1">
			<div className="flex flex-wrap items-start gap-2">
				{before}
				<Button
					type="button"
					variant="outline"
					onClick={() =>
						onTest().then(
							(value) =>
								setResult(value.checks?.length
									? value.checks.map((check) =>
										t("admin.connectionRouteResult", {
											route: t(`admin.checkRoute.${check.route}`),
											proxy: effectiveLabel(check.proxy, t),
											result: t(check.message.key, check.message.params ?? {})
										}))
									: [t(value.message.key, value.message.params ?? {})]),
							() =>
								setResult([t("admin.testFailed")])
						)}
				>
					{t("admin.test")}
				</Button>
				{children}
			</div>
			{result.length
				? (
					<div role="status" className="w-full break-words text-sm">
						{result.map((line) =>
							<p key={line}>{line}</p>)}
					</div>
				)
				: null}
		</div>
	);
};

const proxyChoices = (config: PublicConfig, allowInherit: boolean, transport: "js" | "any" = "js") =>
	[
		...(allowInherit ? [{ id: "inherit", label: "admin.inherit" }] : []),
		{ id: "direct", label: "admin.direct" },
		...config.proxies
			.filter((proxy) =>
				transport === "any" || proxy.protocol === "http" || proxy.protocol === "https")
			.map((proxy) =>
				({ id: proxy.id, label: proxy.name }))
	];

const artworkProxyChoices = (config: PublicConfig, allowInherit: boolean) =>
	[
		...(allowInherit ? [{ id: "inherit", label: "admin.inherit" }] : []),
		{ id: "disabled", label: "admin.artworkDisabled" },
		...proxyChoices(config, false)
	];

const effectiveLabel = (
	effective: PublicConfig["globalEffective"],
	t: ReturnType<typeof usePluginT>
): string =>
	(effective.kind === "direct" ? t("admin.direct") : effective.name);

const choiceText = (
	choice: { id: string; label: string },
	t: ReturnType<typeof usePluginT>
): string => {
	if (choice.id === "inherit")
		return t("admin.inherit");

	if (choice.id === "disabled")
		return t("admin.artworkDisabled");

	if (choice.id === "direct")
		return t("admin.direct");

	return choice.label;
};

const ChoiceSelect = ({
	id,
	label,
	value,
	placeholder,
	options,
	onChange,
	disabled,
	invalid
}: {
	id?: string;
	label: string;
	value: string;
	placeholder?: string;
	options: { id: string; label: string }[];
	onChange: (value: string) => void;
	disabled?: boolean;
	invalid?: boolean;
}) =>
	(
		<Select value={value || undefined} onValueChange={onChange} disabled={disabled}>
			<SelectTrigger id={id} aria-label={label} aria-invalid={invalid} className="w-full">
				<SelectValue placeholder={placeholder} />
			</SelectTrigger>
			<SelectContent>
				{options.map((option) =>
					(
						<SelectItem key={option.id} value={option.id}>
							{option.label}
						</SelectItem>
					))}
			</SelectContent>
		</Select>
	);

const volnaServerChoice = (name: string, t: ReturnType<typeof usePluginT>): string =>
	t("admin.volnaServerChoice", { name });

const metadataSourceLabel = (source: GlobalMetadataSource, config: PublicConfig, t: ReturnType<typeof usePluginT>): string =>
	Array.isArray(source)
		? source.map((id) => {
			const name = config.streamers.find((server) =>
				server.id === id)?.name;

			return name ? volnaServerChoice(name, t) : t("admin.streamerMissing");
		}).join(", ")
		: t("admin.metadataNative");

const GeneralTab = () => {
	const { config, error, failure, save, t } = useAdminConfig();
	const [bitrate, setBitrate] = useState("128k");
	const [introEnabled, setIntroEnabled] = useState(true);
	const [searchPreviewsEnabled, setSearchPreviewsEnabled] = useState(true);
	const [liveSearchEnabled, setLiveSearchEnabled] = useState(true);
	const [searchResultLimit, setSearchResultLimit] = useState(String(DEFAULT_SEARCH_RESULT_LIMIT));
	const [globalProxy, setGlobalProxy] = useState("direct");
	const [globalMetadataSource, setGlobalMetadataSource] = useState<GlobalMetadataSource>("provider");
	const [globalArtworkProxy, setGlobalArtworkProxy] = useState("disabled");
	const [globalStreamingProxy, setGlobalStreamingProxy] = useState("direct");
	const [ytDlpCookies, setYtDlpCookies] = useState("");
	const [clearYtDlpCookies, setClearYtDlpCookies] = useState(false);

	useEffect(() => {
		if (!config)
			return;

		setBitrate(config.bitrate);
		setIntroEnabled(config.introEnabled);
		setSearchPreviewsEnabled(config.searchPreviewsEnabled);
		setLiveSearchEnabled(config.liveSearchEnabled);
		setSearchResultLimit(String(config.searchResultLimit));
		setGlobalProxy(config.globalProxy);
		setGlobalMetadataSource(config.globalMetadataSource);
		setGlobalArtworkProxy(config.globalArtworkProxy);
		setGlobalStreamingProxy(config.globalStreamingProxy);
	}, [config]);

	if (!config)
		return <AdminFrame title={t("admin.tabGeneral")}>{error}</AdminFrame>;

	return (
		<AdminFrame title={t("admin.tabGeneral")}>
			<SettingsSection title={t("admin.sectionPlayback")}>
				<Field label={t("admin.generalBitrate")} hint={t("admin.bitrateHint")} required>
					<Input
						id="akoola-bitrate"
						aria-label={t("admin.generalBitrate")}
						aria-invalid={invalidField(failure, "general.bitrate")}
						value={bitrate}
						placeholder="128k"
						onChange={(event) =>
							setBitrate(event.target.value)}
					/>
				</Field>
				<Field label={t("admin.introEnabled")} hint={t("admin.introEnabledHint")}>
					<Switch
						id="akoola-intro-enabled"
						checked={introEnabled}
						onCheckedChange={setIntroEnabled}
						aria-label={t("admin.introEnabled")}
					/>
				</Field>
			</SettingsSection>
			<SettingsSection title={t("admin.sectionGeneralProxy")}>
				<Field label={t("admin.metadataBackend")} hint={t("admin.globalMetadataSourceHint")}>
					<Combobox
						multiple
						className={invalidField(failure, "general.globalMetadataSource") ? "border-destructive" : undefined}
						value={metadataSourceValues(globalMetadataSource)}
						options={[{ value: "provider", label: t("admin.metadataNative") }, ...config.streamers
							.filter((item) =>
								item.kind === "volna")
							.map((item) =>
								({ value: item.id, label: volnaServerChoice(item.name, t) }))]}
						onChange={(values) => {
							const next = selectMetadataSource(globalMetadataSource, values);

							setGlobalMetadataSource(next === "inherit" ? "provider" : next);
						}}
					/>
				</Field>
				<p className="text-sm text-muted-foreground">
					{t("admin.metadataEffective", {
						source: metadataSourceLabel(config.globalMetadataSource, config, t)
					})}
				</p>
				<Field label={t("admin.metadataProxy")} hint={t("admin.globalProxyHint")} required>
					<ChoiceSelect
						id="akoola-global-proxy"
						label={t("admin.metadataProxy")}
						invalid={invalidField(failure, "general.globalProxy")}
						value={globalProxy}
						options={proxyChoices(config, false).map((choice) =>
							({ id: choice.id, label: choiceText(choice, t) }))}
						onChange={setGlobalProxy}
					/>
				</Field>
				<p className="text-sm text-muted-foreground">{t("admin.effective", { proxy: effectiveLabel(config.globalEffective, t) })}</p>
				<Field label={t("admin.artworkProxy")} hint={t("admin.globalArtworkProxyHint")} required>
					<ChoiceSelect
						id="akoola-global-artwork-proxy"
						label={t("admin.artworkProxy")}
						invalid={invalidField(failure, "general.globalArtworkProxy")}
						value={globalArtworkProxy}
						options={artworkProxyChoices(config, false).map((choice) =>
							({ id: choice.id, label: choiceText(choice, t) }))}
						onChange={setGlobalArtworkProxy}
					/>
				</Field>
				<p className="text-sm text-muted-foreground">{t("admin.artworkEffective", { route: config.globalArtworkEffective.kind === "disabled" ? t("admin.artworkDisabled") : effectiveLabel(config.globalArtworkEffective, t) })}</p>
				<Field label={t("admin.streamingProxy")} hint={t("admin.globalStreamingProxyHint")} required>
					<ChoiceSelect
						id="akoola-global-streaming-proxy"
						label={t("admin.streamingProxy")}
						invalid={invalidField(failure, "general.globalStreamingProxy")}
						value={globalStreamingProxy}
						options={proxyChoices(config, false, "any").map((choice) =>
							({ id: choice.id, label: choiceText(choice, t) }))}
						onChange={setGlobalStreamingProxy}
					/>
				</Field>
				<p className="text-sm text-muted-foreground">{t("admin.effective", { proxy: effectiveLabel(config.globalStreamingEffective, t) })}</p>
			</SettingsSection>
			<SettingsSection title={t("admin.sectionSearch")}>
				<Field label={t("admin.searchPreviewsEnabled")} hint={t("admin.searchPreviewsEnabledHint")}>
					<Switch
						id="akoola-search-previews"
						checked={searchPreviewsEnabled}
						onCheckedChange={setSearchPreviewsEnabled}
						aria-label={t("admin.searchPreviewsEnabled")}
					/>
				</Field>
				<Field label={t("admin.liveSearchEnabled")} hint={t("admin.liveSearchEnabledHint")}>
					<Switch
						id="akoola-live-search"
						checked={liveSearchEnabled}
						onCheckedChange={setLiveSearchEnabled}
						disabled={!searchPreviewsEnabled}
						aria-label={t("admin.liveSearchEnabled")}
					/>
				</Field>
				<Field label={t("admin.searchResultLimit")} hint={t("admin.searchResultLimitHint", { max: MAX_SEARCH_RESULT_LIMIT })}>
					<Input
						type="number"
						min={1}
						max={MAX_SEARCH_RESULT_LIMIT}
						step={1}
						value={searchResultLimit}
						aria-label={t("admin.searchResultLimit")}
						aria-invalid={!isSearchResultLimit(Number(searchResultLimit)) || invalidField(failure, "general.searchResultLimit")}
						onChange={(event) =>
							setSearchResultLimit(event.target.value)}
					/>
				</Field>
			</SettingsSection>
			<SettingsSection title={t("admin.ytDlpCookies")} description={t("admin.ytDlpCookiesHint")}>
				<p className="text-sm text-muted-foreground">{t(config.ytDlpCookiesConfigured ? "admin.secretConfigured" : "admin.secretEmpty")}</p>
				<Field label={t("admin.ytDlpCookies")}>
					<textarea
						className={`min-h-28 w-full rounded-md border bg-background p-2 text-sm ${invalidField(failure, "general.ytDlpCookies") ? "border-destructive" : "border-border"}`}
						aria-label={t("admin.ytDlpCookies")}
						aria-invalid={invalidField(failure, "general.ytDlpCookies")}
						value={ytDlpCookies}
						onChange={(event) =>
							setYtDlpCookies(event.target.value)}
						autoComplete="off"
						spellCheck={false}
					/>
				</Field>
				<CheckField id="akoola-clear-ytdlp-cookies" label={t("admin.clearYtDlpCookies")} hint={t("admin.clearYtDlpCookiesHint")} checked={clearYtDlpCookies} onChange={setClearYtDlpCookies} />
			</SettingsSection>
			<Button
				type="button"
				onClick={() =>
					save(async () => {
						const result = await callAction("saveGeneral", { bitrate, introEnabled, searchPreviewsEnabled, liveSearchEnabled, searchResultLimit: Number(searchResultLimit), globalProxy, globalMetadataSource, globalArtworkProxy, globalStreamingProxy, ytDlpCookies, clearYtDlpCookies });

						setYtDlpCookies("");
						setClearYtDlpCookies(false);

						return result;
					})}
			>
				{t("admin.save")}
			</Button>
			<UsqueSection />
			{error ? <p role="alert">{error}</p> : null}
		</AdminFrame>
	);
};

const ProxiesTab = () => {
	const { config, error, failure, run, save, t } = useAdminConfig();
	const [name, setName] = useState("");
	const [url, setUrl] = useState("");
	const [username, setUsername] = useState("");
	const [password, setPassword] = useState("");

	if (!config)
		return <AdminFrame title={t("admin.tabProxies")}>{error}</AdminFrame>;

	return (
		<AdminFrame title={t("admin.tabProxies")}>
			<SettingsSection title={t("admin.sectionAddProxy")} description={t("admin.proxyHelp")}>
				<Field label={t("admin.name")} hint={t("admin.proxyNameHint")} required>
					<Input
						id="akoola-proxy-name"
						aria-label={t("admin.name")}
						aria-invalid={invalidField(failure, "proxy.name")}
						value={name}
						placeholder="Home"
						onChange={(event) =>
							setName(event.target.value)}
					/>
				</Field>
				<Field label={t("admin.url")} hint={t("admin.proxyUrlHint")} required>
					<Input
						id="akoola-proxy-url"
						aria-label={t("admin.url")}
						aria-invalid={invalidField(failure, "proxy.url")}
						value={url}
						placeholder="http://127.0.0.1:8080"
						onChange={(event) =>
							setUrl(event.target.value)}
					/>
				</Field>
				<Field label={t("admin.username")} hint={t("admin.proxyUserHint")}>
					<Input
						id="akoola-proxy-user"
						aria-label={t("admin.username")}
						value={username}
						placeholder="proxy-user"
						onChange={(event) =>
							setUsername(event.target.value)}
					/>
				</Field>
				<Field label={t("admin.password")} hint={t("admin.proxyPassHint")}>
					<Input
						id="akoola-proxy-pass"
						aria-label={t("admin.password")}
						type="password"
						value={password}
						autoComplete="new-password"
						onChange={(event) =>
							setPassword(event.target.value)}
					/>
				</Field>
				<Button
					type="button"
					onClick={() =>
						save(async () => {
							const result = await callAction("saveProxy", { name, url, username, password });

							setName("");
							setUrl("");
							setUsername("");
							setPassword("");

							return result;
						})}
				>
					{t("admin.add")}
				</Button>
			</SettingsSection>
			{config.proxies.length > 0
				? (
					<SettingsSection title={t("admin.sectionSavedProxies")}>
						<div className="flex flex-col gap-3">
							{config.proxies.map((proxy) =>
								(
									<div key={proxy.id} className="flex flex-col gap-2 rounded-lg border border-border p-3">
										<strong>{proxy.name}</strong>
										<span className="text-sm text-muted-foreground">{proxy.protocol.toUpperCase()}</span>
										<span className="text-sm text-muted-foreground">
											{proxy.passwordConfigured ? t("admin.secretConfigured") : t("admin.secretEmpty")}
										</span>
										<TestControl onTest={() =>
											callAction("testProxy", { id: proxy.id })}
										>
											<Button
												type="button"
												variant="destructive"
												onClick={() =>
													run(() =>
														callAction("deleteProxy", { id: proxy.id }))}
											>
												{t("admin.delete")}
											</Button>
										</TestControl>
									</div>
								))}
						</div>
					</SettingsSection>
				)
				: null}
			{error ? <p role="alert">{error}</p> : null}
		</AdminFrame>
	);
};

const emptyHeader = (): { id: string; name: string; value: string } =>
	({ id: crypto.randomUUID(), name: "", value: "" });

const InstanceProxyControl = ({ config, proxy, onChange, invalid }: {
	config: PublicConfig;
	proxy: string;
	onChange: (proxy: string) => void;
	invalid?: boolean;
}) => {
	const t = usePluginT();

	return (
		<Field label={t("admin.generalProxy")} hint={t("admin.instanceProxyHint")}>
			<ChoiceSelect
				label={t("admin.generalProxy")}
				value={proxy}
				invalid={invalid}
				onChange={onChange}
				options={proxyChoices(config, true).map((choice) =>
					({
						id: choice.id, label: choice.id === "inherit" ? t("admin.inheritGeneral") : choiceText(choice, t)
					}))}
			/>
		</Field>
	);
};

const StreamerCard = ({
	streamer,
	config,
	run,
	save,
	failure
}: {
	streamer: PublicConfig["streamers"][number];
	config: PublicConfig;
	run: <T extends { config: PublicConfig }>(work: () => Promise<T>) => Promise<T | null>;
	save: <T extends { config: PublicConfig }>(work: () => Promise<T>) => Promise<T | null>;
	failure: UserText | null;
}) => {
	const t = usePluginT();
	const [headerName, setHeaderName] = useState("");
	const [headerValue, setHeaderValue] = useState("");

	const kept = streamer.headers.map((header) =>
		({ name: header.name }));

	const [name, setName] = useState(streamer.name);
	const [baseUrl, setBaseUrl] = useState(streamer.baseUrl);
	const [proxy, setProxy] = useState(streamer.proxy);
	const [trustCredentials, setTrustCredentials] = useState(streamer.trustCredentials);

	return (
		<div className="flex flex-col gap-3 rounded-lg border border-border p-3">
			<div className="flex flex-col gap-1">
				<strong>{streamer.name}</strong>
				<span className="text-sm break-all text-muted-foreground">{streamer.baseUrl}</span>
				<span className="text-sm text-muted-foreground">
					{streamer.headers.length > 0
						? streamer.headers.map((header) =>
							header.name).join(", ")
						: t("admin.noHeaders")}
				</span>
			</div>
			<Block title={t("admin.serverConnection")}>
				<Field label={t("admin.name")} required>
					<Input
						aria-label={t("admin.name")}
						aria-invalid={invalidField(failure, "streamer.name")}
						value={name}
						onChange={(event) =>
							setName(event.target.value)}
					/>
				</Field>
				<Field label={t("admin.url")} hint={t(streamer.kind === "volna" ? "admin.volnaUrlHint" : "admin.streamerUrlHint")} required>
					<Input
						aria-label={t("admin.url")}
						aria-invalid={invalidField(failure, "streamer.baseUrl")}
						value={baseUrl}
						onChange={(event) =>
							setBaseUrl(event.target.value)}
					/>
				</Field>
				<InstanceProxyControl config={config} proxy={proxy} invalid={invalidField(failure, "streamer.proxy")} onChange={setProxy} />
				{streamer.metadataEffective
					? (
						<p className="text-sm text-muted-foreground">
							{t("admin.instanceMetadataEffective", {
								proxy: effectiveLabel(streamer.metadataEffective, t)
							})}
						</p>
					)
					: null}
				<p className="text-sm text-muted-foreground">
					{t("admin.instanceStreamingEffective", {
						proxy: effectiveLabel(streamer.streamingEffective, t)
					})}
				</p>
				{streamer.kind === "volna"
					? (
						<CheckField
							id={`akoola-volna-trust-${streamer.id}`}
							label={t("admin.volnaTrust")}
							hint={t("admin.volnaTrustHint")}
							checked={trustCredentials}
							invalid={invalidField(failure, "streamer.trustCredentials")}
							onChange={setTrustCredentials}
						/>
					)
					: null}
				<Button
					type="button"
					onClick={() =>
						save(() =>
							callAction("saveStreamer", {
								id: streamer.id, name, baseUrl, proxy, trustCredentials
							}))}
				>
					{t("admin.save")}
				</Button>
			</Block>
			{streamer.headers.map((header) =>
				(
					<Button
						key={header.name}
						type="button"
						variant="outline"
						onClick={() =>
							save(() =>
								callAction("saveStreamer", {
									id: streamer.id,
									name: streamer.name,
									baseUrl: streamer.baseUrl,
									headers: kept.filter((item) =>
										item.name !== header.name)
								})
							)}
					>
						{t("admin.removeHeader")}
						{" "}
						{header.name}
					</Button>
				))}
			<Field label={t("admin.headerNameLabel")} hint={t("admin.headerNameHint")} required>
				<Input
					id={`akoola-header-name-${streamer.id}`}
					aria-label={t("admin.headerNameLabel")}
					value={headerName}
					placeholder="Authorization"
					autoComplete="off"
					onChange={(event) =>
						setHeaderName(event.target.value)}
				/>
			</Field>
			<Field label={t("admin.headerValueLabel")} hint={t("admin.headerValueHint")} required>
				<Input
					id={`akoola-header-value-${streamer.id}`}
					aria-label={t("admin.headerValueLabel")}
					type="password"
					value={headerValue}
					placeholder="Bearer token"
					autoComplete="new-password"
					onChange={(event) =>
						setHeaderValue(event.target.value)}
				/>
			</Field>
			<TestControl
				onTest={() =>
					callAction("testStreamer", { id: streamer.id })}
				before={(
					<Button
						type="button"
						variant="outline"
						onClick={() =>
							save(async () => {
								const result = await callAction("saveStreamer", {
									id: streamer.id,
									name: streamer.name,
									baseUrl: streamer.baseUrl,
									headers: [...kept.filter((header) =>
										header.name.toLowerCase() !== headerName.trim().toLowerCase()),
									{ name: headerName, value: headerValue }]
								});

								setHeaderName("");
								setHeaderValue("");

								return result;
							})}
					>
						{t("admin.add")}
					</Button>
				)}
			>
				<Button
					type="button"
					variant="destructive"
					onClick={() =>
						run(() =>
							callAction("deleteStreamer", { id: streamer.id }))}
				>
					{t("admin.delete")}
				</Button>
			</TestControl>
		</div>
	);
};

const StreamersTab = ({ kind }: { kind: StreamerKind }) => {
	const { config, error, failure, run, save, t } = useAdminConfig();
	const [name, setName] = useState("");
	const [baseUrl, setBaseUrl] = useState("");
	const [proxy, setProxy] = useState("direct");
	const [headers, setHeaders] = useState<ReturnType<typeof emptyHeader>[]>([]);
	const [trustCredentials, setTrustCredentials] = useState(false);

	const title = kind === "volna" ? "Volna" : "YDLS";

	const servers = config?.streamers.filter((streamer) =>
		streamer.kind === kind) ?? [];

	if (!config)
		return <AdminFrame title={title}>{error}</AdminFrame>;

	return (
		<AdminFrame title={title}>
			<SettingsSection title={t("admin.sectionAddStreamer")} description={t(kind === "ydls" ? "admin.ydlsServerHelp" : "admin.streamerHelp")}>
				<Field label={t("admin.name")} hint={t("admin.streamerNameHint")} required>
					<Input
						id="akoola-streamer-name"
						aria-label={t("admin.name")}
						aria-invalid={invalidField(failure, "streamer.name")}
						value={name}
						placeholder={kind === "volna" ? "Volna" : "YDLS"}
						onChange={(event) =>
							setName(event.target.value)}
					/>
				</Field>
				<Field label={t("admin.url")} hint={t(kind === "volna" ? "admin.volnaUrlHint" : "admin.streamerUrlHint")} required>
					<Input
						id="akoola-streamer-url"
						aria-label={t("admin.url")}
						aria-invalid={invalidField(failure, "streamer.baseUrl")}
						value={baseUrl}
						placeholder={kind === "volna" ? "https://volna.example" : "https://ydls.example/yt"}
						onChange={(event) =>
							setBaseUrl(event.target.value)}
					/>
				</Field>
				<InstanceProxyControl config={config} proxy={proxy} invalid={invalidField(failure, "streamer.proxy")} onChange={setProxy} />
				{kind === "volna"
					? (
						<CheckField
							id="akoola-volna-trust-new"
							label={t("admin.volnaTrust")}
							hint={t("admin.volnaTrustHint")}
							checked={trustCredentials}
							invalid={invalidField(failure, "streamer.trustCredentials")}
							onChange={setTrustCredentials}
						/>
					)
					: null}
				<Block title={t("admin.headers")}>
					{headers.map((header, index) =>
						(
							<div key={header.id} className="flex flex-col gap-3 rounded-lg border border-border p-3">
								<div className="text-sm font-medium">{t("admin.headerRow", { n: index + 1 })}</div>
								<Field label={t("admin.headerNameLabel")} hint={t("admin.headerNameHint")} required>
									<Input
										aria-label={t("admin.headerNameLabel")}
										value={header.name}
										placeholder="Authorization"
										autoComplete="off"
										onChange={(event) =>
											setHeaders((current) =>
												current.map((item, itemIndex) =>
													(itemIndex === index ? { ...item, name: event.target.value } : item))
											)}
									/>
								</Field>
								<Field label={t("admin.headerValueLabel")} hint={t("admin.headerValueHint")} required>
									<Input
										aria-label={t("admin.headerValueLabel")}
										type="password"
										value={header.value}
										placeholder="Bearer token"
										autoComplete="new-password"
										onChange={(event) =>
											setHeaders((current) =>
												current.map((item, itemIndex) =>
													(itemIndex === index ? { ...item, value: event.target.value } : item))
											)}
									/>
								</Field>
								<Button
									type="button"
									variant="outline"
									onClick={() =>
										setHeaders((current) =>
											current.filter((_, itemIndex) =>
												itemIndex !== index))}
								>
									{t("admin.removeHeader")}
								</Button>
							</div>
						))}
					<Button
						type="button"
						variant="outline"
						onClick={() =>
							setHeaders((current) =>
								[...current, emptyHeader()])}
					>
						{t("admin.add")}
					</Button>
				</Block>
				<Button
					type="button"
					onClick={() =>
						save(async () => {
							const result = await callAction("saveStreamer", {
								name,
								baseUrl,
								kind,
								proxy,
								trustCredentials,
								headers: headers.filter((header) =>
									header.name.trim() || header.value).map(({ name, value }) =>
									({ name, value }))
							});

							setName("");
							setBaseUrl("");
							setProxy("direct");
							setHeaders([]);
							setTrustCredentials(false);

							return result;
						})}
				>
					{t("admin.add")}
				</Button>
			</SettingsSection>
			{servers.length > 0
				? (
					<SettingsSection title={t("admin.sectionSavedStreamers")}>
						<div className="flex flex-col gap-3">
							{servers.map((streamer) =>
								(
									<StreamerCard key={streamer.id} streamer={streamer} config={config} run={run} save={save} failure={failure} />
								))}
						</div>
					</SettingsSection>
				)
				: null}
			{error ? <p role="alert">{error}</p> : null}
		</AdminFrame>
	);
};

const SourceCard = ({
	provider,
	config,
	save,
	failure
}: {
	provider: PublicProvider;
	config: PublicConfig;
	save: <T extends { config: PublicConfig }>(work: () => Promise<T>) => Promise<T | null>;
	failure: UserText | null;
}) => {
	const t = usePluginT();
	const [enabled, setEnabled] = useState(provider.enabled);
	const [proxy, setProxy] = useState(provider.proxy);
	const [artworkProxy, setArtworkProxy] = useState(provider.artworkProxy);
	const [streamingProxy, setStreamingProxy] = useState(provider.streamingProxy);
	const [clientId, setClientId] = useState(provider.clientId);
	const [secret, setSecret] = useState("");
	const [clearSecret, setClearSecret] = useState(false);
	const [refresh, setRefresh] = useState("");
	const [clearRefresh, setClearRefresh] = useState(false);
	const [streaming, setStreaming] = useState(provider.streaming);
	const [metadataSource, setMetadataSource] = useState(provider.metadataSource);
	const [localVolnaMatch, setLocalVolnaMatch] = useState(provider.localVolnaMatch);

	const volnaServers = config.streamers.filter((item) =>
		item.kind === "volna" && (item.trustCredentials || (provider.id !== "yandex" && provider.id !== "spotify")));

	const effectiveMetadataSource = metadataSource === "inherit" ? config.globalMetadataSource : metadataSource;

	const defaultVolnaServers = Array.isArray(effectiveMetadataSource)
		? effectiveMetadataSource.flatMap((id) => {
			const server = config.streamers.find((item) =>
				item.id === id && item.kind === "volna");

			return server ? [server] : [];
		})
		: [];

	const defaultMode = defaultVolnaServers.length ? "volna" : defaultStreamingMode(provider.id);

	const usesVolnaStreaming = streaming === null
		? defaultVolnaServers.length > 0
		: streaming.some((entry) =>
			entry.mode === "volna");

	useEffect(() => {
		setEnabled(provider.enabled);
		setProxy(provider.proxy);
		setArtworkProxy(provider.artworkProxy);
		setStreamingProxy(provider.streamingProxy);
		setClientId(provider.clientId);
		setStreaming(provider.streaming);
		setMetadataSource(provider.metadataSource);
		setLocalVolnaMatch(provider.localVolnaMatch);
		setSecret("");
		setClearSecret(false);
		setRefresh("");
		setClearRefresh(false);
	}, [provider]);

	return (
		<>
			<SettingsSection title={t("admin.tabGeneral")}>
				<Field label={t("admin.enabled")} hint={t("admin.enabledHint")}>
					<Switch id={`${provider.id}-enabled`} checked={enabled} onCheckedChange={setEnabled} />
				</Field>
			</SettingsSection>
			<SettingsSection title={t("admin.sectionGeneralProxy")}>
				<Field label={t("admin.metadataBackend")} hint={t("admin.metadataBackendHint")}>
					<Combobox
						multiple
						className={invalidField(failure, `${provider.id}.metadataSource`) ? "border-destructive" : undefined}
						value={metadataSourceValues(metadataSource)}
						options={[
							{ value: "inherit", label: t("admin.inherit") },
							{ value: "provider", label: t("admin.metadataNative") },
							...volnaServers.map((item) =>
								({ value: item.id, label: volnaServerChoice(item.name, t) }))
						]}
						onChange={(values) =>
							setMetadataSource(selectMetadataSource(metadataSource, values))}
					/>
				</Field>
				<p className="text-sm text-muted-foreground">
					{t("admin.metadataEffective", {
						source: metadataSourceLabel(provider.metadataSource === "inherit"
							? config.globalMetadataSource
							: provider.metadataSource, config, t)
					})}
				</p>
				<Field label={t("admin.metadataProxy")} hint={t(provider.id === "spotify" ? "admin.spotifyMetadataProxyHint" : "admin.metadataProxyHint")}>
					<ChoiceSelect
						id={`${provider.id}-proxy`}
						label={t("admin.metadataProxy")}
						invalid={invalidField(failure, `${provider.id}.proxy`)}
						value={proxy}
						options={proxyChoices(config, true).map((choice) =>
							({ id: choice.id, label: choiceText(choice, t) }))}
						onChange={setProxy}
					/>
				</Field>
				<p className="text-sm text-muted-foreground">{t("admin.effective", { proxy: effectiveLabel(provider.effective, t) })}</p>
				<Field label={t("admin.artworkProxy")} hint={t("admin.sourceArtworkProxyHint")}>
					<ChoiceSelect
						id={`${provider.id}-artwork-proxy`}
						label={t("admin.artworkProxy")}
						invalid={invalidField(failure, `${provider.id}.artworkProxy`)}
						value={artworkProxy}
						options={artworkProxyChoices(config, true).map((choice) =>
							({ id: choice.id, label: choiceText(choice, t) }))}
						onChange={setArtworkProxy}
					/>
				</Field>
				<p className="text-sm text-muted-foreground">{t("admin.artworkEffective", { route: provider.artworkEffective.kind === "disabled" ? t("admin.artworkDisabled") : effectiveLabel(provider.artworkEffective, t) })}</p>
				<Field label={t("admin.streamingProxy")} hint={t("admin.sourceStreamingProxyHint")}>
					<ChoiceSelect
						id={`${provider.id}-streaming-proxy`}
						label={t("admin.streamingProxy")}
						invalid={invalidField(failure, `${provider.id}.streamingProxy`)}
						value={streamingProxy}
						options={proxyChoices(config, true, "any").map((choice) =>
							({ id: choice.id, label: choiceText(choice, t) }))}
						onChange={setStreamingProxy}
					/>
				</Field>
				<p className="text-sm text-muted-foreground">{t("admin.effective", { proxy: effectiveLabel(provider.streamingEffective, t) })}</p>
			</SettingsSection>
			{provider.id === "yandex"
				? (
					<SettingsSection title={t("admin.sectionCredentials")}>
						<p className="text-sm text-muted-foreground">{provider.secretConfigured ? t("admin.secretConfigured") : t("admin.secretEmpty")}</p>
						<Field label={t("admin.token")} hint={t("admin.tokenHint")} required>
							<Input
								id="akoola-yandex-token"
								aria-label={t("admin.token")}
								type="password"
								value={secret}
								autoComplete="new-password"
								onChange={(event) =>
									setSecret(event.target.value)}
							/>
						</Field>
						<CheckField
							id="akoola-yandex-clear"
							label={t("admin.clearSecret")}
							hint={t("admin.clearSecretHint")}
							checked={clearSecret}
							onChange={setClearSecret}
						/>
					</SettingsSection>
				)
				: null}
			{provider.id === "spotify"
				? (
					<SettingsSection title={t("admin.sectionCredentials")} description={t("admin.spotifyCredentialsHelp")}>
						<Field label={t("admin.clientId")} hint={t("admin.clientIdHint")}>
							<Input
								id="akoola-spotify-id"
								aria-label={t("admin.clientId")}
								value={clientId}
								placeholder="0123456789abcdef0123456789abcdef"
								onChange={(event) =>
									setClientId(event.target.value)}
							/>
						</Field>
						<p className="text-sm text-muted-foreground">{provider.secretConfigured ? t("admin.secretConfigured") : t("admin.secretEmpty")}</p>
						<Field label={t("admin.clientSecret")} hint={t("admin.clientSecretHint")}>
							<Input
								id="akoola-spotify-secret"
								aria-label={t("admin.clientSecret")}
								type="password"
								value={secret}
								autoComplete="new-password"
								onChange={(event) =>
									setSecret(event.target.value)}
							/>
						</Field>
						<CheckField
							id="akoola-spotify-clear-secret"
							label={t("admin.clearSecret")}
							hint={t("admin.clearSecretHint")}
							checked={clearSecret}
							onChange={setClearSecret}
						/>
						<Field label={t("admin.refreshToken")} hint={t("admin.refreshHelp")}>
							<p className="text-sm text-muted-foreground">{provider.refreshConfigured ? t("admin.refreshSaved") : t("admin.refreshEmpty")}</p>
							<Input
								id="akoola-spotify-refresh"
								aria-label={t("admin.refreshToken")}
								type="password"
								value={refresh}
								autoComplete="new-password"
								onChange={(event) =>
									setRefresh(event.target.value)}
							/>
						</Field>
						<CheckField
							id="akoola-spotify-clear-refresh"
							label={t("admin.clearRefresh")}
							hint={t("admin.clearRefreshHint")}
							checked={clearRefresh}
							onChange={setClearRefresh}
						/>
					</SettingsSection>
				)
				: null}
			<SettingsSection
				title={t("admin.sectionStreaming")}
				description={t(provider.id === "spotify" && usesVolnaStreaming ? "admin.spotifyStreamingHelp" : "admin.streamingHelp")}
			>
				{provider.id === "spotify" && usesVolnaStreaming
					? (
						<Field label={t("admin.localVolnaMatch")} hint={t("admin.localVolnaMatchHint")}>
							<Switch
								id="spotify-local-volna-match"
								checked={localVolnaMatch}
								onCheckedChange={setLocalVolnaMatch}
								aria-label={t("admin.localVolnaMatch")}
							/>
						</Field>
					)
					: null}
				{streaming === null
					? (
						<p className="text-sm text-muted-foreground">
							{defaultVolnaServers.length
								? t("admin.defaultVolnaStreamingNote", { servers: defaultVolnaServers.map((server) =>
									server.name).join(", ") })
								: t("admin.defaultStreamingNote")}
						</p>
					)
					: null}
				<Button
					type="button"
					variant="outline"
					onClick={() =>
						setStreaming(null)}
				>
					{t("admin.useDefault")}
				</Button>
				{(streaming ?? []).map((entry, index) =>
					(
						<div key={entry.id} className="flex flex-col gap-3 rounded-lg border border-border p-3">
							<div className="text-sm font-medium">{t("admin.streamingEntry", { n: index + 1 })}</div>
							<Field label={t("admin.mode")} hint={t("admin.modeHint")} required>
								<ChoiceSelect
									label={t("admin.mode")}
									invalid={invalidField(failure, `${provider.id}.streaming.${index}.mode`)}
									value={entry.mode}
									options={provider.streamingModes.map((mode) =>
										({ id: mode, label: streamingModeLabel(mode, t) }))}
									onChange={(next) => {
										const mode = provider.streamingModes.find((item) =>
											item === next) ?? provider.defaultStreamingMode;

										setStreaming((current) =>
											(current ?? []).map((item, itemIndex) =>
												itemIndex === index ? { ...item, mode, proxy: defaultStreamingProxy(mode), streamerId: null } : item
											)
										);
									}}
								/>
							</Field>
							<Field label={t("admin.generalProxy")} hint={streamingProxyHint(entry.mode, t)}>
								<ChoiceSelect
									label={t("admin.generalProxy")}
									invalid={invalidField(failure, `${provider.id}.streaming.${index}.proxy`)}
									value={entry.proxy}
									options={[
										...(entry.mode === "volna" || entry.mode === "ydls" ? [{ id: "inherit-instance", label: t("admin.inheritInstance") }] : []),
										{ id: "inherit-service", label: t("admin.inheritService") },
										{ id: "inherit-global", label: t("admin.inheritGeneral") },
										...proxyChoices(config, false, entry.mode === "yt-dlp" ? "any" : "js")
											.map((choice) =>
												({ id: choice.id, label: choiceText(choice, t) }))
									]}
									onChange={(next) =>
										setStreaming((current) =>
											(current ?? []).map((item, itemIndex) =>
												itemIndex === index ? { ...item, proxy: next } : item
											)
										)}
								/>
							</Field>
							{entry.mode === "ydls" || entry.mode === "volna"
								? (
									<Field label={t("admin.streamer")} hint={t(entry.mode === "volna" ? "admin.volnaPickHint" : "admin.streamerPickHint")} required>
										<ChoiceSelect
											label={t("admin.streamer")}
											invalid={invalidField(failure, `${provider.id}.streaming.${index}.streamerId`)}
											value={entry.streamerId ?? ""}
											placeholder={t("admin.streamer")}
											options={(entry.mode === "volna"
												? volnaServers
												: config.streamers.filter((item) =>
													item.kind === "ydls")).map((streamer) =>
												({ id: streamer.id, label: streamer.name }))}
											onChange={(next) =>
												setStreaming((current) =>
													(current ?? []).map((item, itemIndex) =>
														itemIndex === index ? { ...item, streamerId: next } : item
													)
												)}
										/>
									</Field>
								)
								: null}
							<p className="text-sm text-muted-foreground">{t("admin.effective", { proxy: effectiveLabel(entry.effective, t) })}</p>
							<Button
								type="button"
								variant="outline"
								onClick={() =>
									setStreaming((current) =>
										(current ?? []).filter((_, itemIndex) =>
											itemIndex !== index))}
							>
								{t("admin.delete")}
							</Button>
						</div>
					))}
				<Button
					type="button"
					variant="outline"
					onClick={() =>
						setStreaming((current) =>
							[
								...(current ?? []),
								{
									id: crypto.randomUUID(),
									mode: defaultMode,
									proxy: defaultStreamingProxy(defaultMode),
									streamerId: defaultVolnaServers[0]?.id ?? null,
									effective: defaultVolnaServers[0]?.streamingEffective ?? provider.streamingEffective
								}
							])}
				>
					{t("admin.add")}
				</Button>
			</SettingsSection>
			<Button
				type="button"
				onClick={() =>
					save(() =>
						callAction("saveSource", {
							id: provider.id,
							enabled,
							proxy,
							artworkProxy,
							streamingProxy,
							token: provider.id === "yandex" ? secret : undefined,
							clearToken: provider.id === "yandex" ? clearSecret : undefined,
							clientId: provider.id === "spotify" ? clientId : undefined,
							clientSecret: provider.id === "spotify" ? secret : undefined,
							clearClientSecret: provider.id === "spotify" ? clearSecret : undefined,
							refreshToken: provider.id === "spotify" ? refresh : undefined,
							clearRefreshToken: provider.id === "spotify" ? clearRefresh : undefined,
							streaming,
							metadataSource,
							localVolnaMatch: provider.id === "spotify" ? localVolnaMatch : undefined
						})
					)}
			>
				{t("admin.save")}
			</Button>
		</>
	);
};

const providerLabel = (id: MusicSourceId): string =>
	`provider.${id}`;

const streamingModeLabel = (mode: PublicStreaming["mode"], t: ReturnType<typeof usePluginT>): string => {
	if (mode === "raw-link")
		return t("admin.modeRawLink");

	if (mode === "ydls")
		return "YDLS";

	if (mode === "volna")
		return "Volna";

	return "yt-dlp";
};

const streamingProxyHint = (mode: PublicStreaming["mode"], t: ReturnType<typeof usePluginT>): string => {
	if (mode === "volna")
		return t("admin.volnaProxyHint");

	if (mode === "raw-link")
		return t("admin.rawProxyHint");

	if (mode === "ydls")
		return t("admin.ydlsProxyHint");

	return t("admin.ytdlpProxyHint");
};

const SourcesTab = () => {
	const { config, error, failure, save, t } = useAdminConfig();

	if (!config)
		return <AdminFrame title={t("admin.tabSources")}>{error}</AdminFrame>;

	return (
		<AdminFrame title={t("admin.tabSources")}>
			<Tabs defaultValue={config.providers[0]?.id}>
				<TabsList aria-label={t("admin.pickService")}>
					{config.providers.map((provider) =>
						(
							<TabsTrigger key={provider.id} value={provider.id}>{t(providerLabel(provider.id))}</TabsTrigger>
						))}
				</TabsList>
				<p className="text-sm text-muted-foreground">{t("admin.pickServiceHint")}</p>
				{config.providers.map((provider) =>
					(
						<TabsContent key={provider.id} value={provider.id}>
							<div className="flex flex-col gap-4">
								<SourceCard provider={provider} config={config} save={save} failure={failure} />
							</div>
						</TabsContent>
					))}
			</Tabs>
			{error ? <p role="alert">{error}</p> : null}
		</AdminFrame>
	);
};

type DiagnosticProvider = MusicSourceId;

type DiagnosticRow = {
	id: DiagnosticStepId;
	phase: "wait" | "run" | "done";
	ok: boolean;
	lines: { id: string; key: string; params?: Record<string, string | number> }[];
};

const STEP_TITLE: Record<DiagnosticStepId, string> = {
	disabled: "diag.step.disabled",
	connection: "diag.step.connection",
	auth: "diag.step.auth",
	api: "diag.step.api",
	match: "diag.step.match",
	stream: "diag.step.stream"
};

const spotifyNeedsMatch = (config: PublicConfig): boolean => {
	const spotify = config.providers.find((item) =>
		item.id === "spotify");

	if (!spotify)
		return true;

	const metadata = spotify.metadataSource === "inherit" ? config.globalMetadataSource : spotify.metadataSource;
	const defaultModes = Array.isArray(metadata) && metadata.length > 0 ? ["volna"] : [spotify.defaultStreamingMode];

	const modes = spotify.streaming?.map((entry) =>
		entry.mode) ?? defaultModes;

	return spotify.localVolnaMatch || modes.some((mode) =>
		mode !== "volna");
};

const diagnosticPlan = (provider: DiagnosticProvider, enabled: boolean, config: PublicConfig): DiagnosticStepId[] => {
	const steps: DiagnosticStepId[] = [];

	if (!enabled)
		steps.push("disabled");

	steps.push("connection");

	if (provider === "spotify" || provider === "yandex")
		steps.push("auth");

	steps.push("api");

	if (provider === "spotify" && spotifyNeedsMatch(config))
		steps.push("match");

	steps.push("stream");

	return steps;
};

const DiagnosticTab = () => {
	const { config, error, t } = useAdminConfig();
	const [provider, setProvider] = useState<DiagnosticProvider>("youtube");
	const [running, setRunning] = useState(false);
	const [rows, setRows] = useState<DiagnosticRow[] | null>(null);
	const generationRef = useRef(0);

	const finishRow = (token: number, index: number, ok: boolean, lines: UserText[]) => {
		if (generationRef.current !== token)
			return;

		setRows(
			(current) =>
				current?.map((row, rowIndex) =>
					(rowIndex === index
						? { ...row, phase: "done", ok, lines: lines.map((line) =>
							({ ...line, id: crypto.randomUUID() })) }
						: row)) ?? current
		);
	};

	return (
		<AdminFrame title={t("admin.tabDiagnostic")}>
			<SettingsSection title={t("diag.service")} description={t("diag.serviceHint")}>
				<Field label={t("diag.service")} required>
					<ChoiceSelect
						id="akoola-diagnostic-service"
						label={t("diag.service")}
						value={provider}
						options={(["youtube", "spotify", "soundcloud", "yandex"] as const).map((id) =>
							({
								id,
								label: t(providerLabel(id))
							}))}
						onChange={(next) => {
							if (next !== "youtube" && next !== "spotify" && next !== "soundcloud" && next !== "yandex")
								return;

							generationRef.current += 1;
							setRunning(false);
							setProvider(next);
							setRows(null);
						}}
					/>
				</Field>
				<Button
					type="button"
					disabled={running || !config}
					onClick={() => {
						if (!config)
							return;

						const saved = config.providers.find((item) =>
							item.id === provider);

						const steps = diagnosticPlan(provider, saved?.enabled !== false, config);
						const token = generationRef.current + 1;

						generationRef.current = token;
						setRunning(true);
						setRows(
							steps.map((id, index) =>
								({
									id,
									phase: index === 0 ? "run" : "wait",
									ok: false,
									lines: []
								}))
						);

						void (async () => {
							let mediaUrl: string | null = null;
							let trackId: string | null = null;

							for (let index = 0; index < steps.length; index += 1) {
								if (generationRef.current !== token)
									return;

								const id = steps[index];

								if (!id)
									continue;

								setRows(
									(current) =>
										current?.map((row, rowIndex) =>
											(rowIndex === index ? { ...row, phase: "run" } : row)) ?? current
								);

								try {
									const result
										= id === "disabled"
											? {
												step: {
													ok: false,
													title: { key: "diag.step.disabled" },
													lines: [{ key: "diag.disabled" }]
												},
												mediaUrl: null,
												trackId: null
											}
											: await callAction("runDiagnostic", { provider, step: id, mediaUrl, trackId });

									if (result.mediaUrl)
										mediaUrl = result.mediaUrl;

									if (result.trackId)
										trackId = result.trackId;

									finishRow(token, index, result.step.ok, result.step.lines);
								} catch (reason) {
									const raw = reason instanceof Error ? reason.message : "";
									const parsed = parseUserText(raw);

									finishRow(
										token,
										index,
										false,
										parsed
											? [{ key: parsed.key, params: parsed.params }]
											: [{ key: "diag.detail", params: { detail: raw.slice(0, 400) || "Error" } }]
									);
								}
							}

							if (generationRef.current === token)
								setRunning(false);
						})();
					}}
				>
					{running ? t("diag.running") : t("diag.run")}
				</Button>
				{rows
					? (
						<div className="flex flex-col gap-3 rounded-lg border border-border p-3" role="status">
							{rows.map((row) =>
								(
									<div key={row.id}>
										<div className="text-sm font-medium">
											{t(row.phase === "run" ? "diag.mark.run" : row.phase === "wait" ? "diag.mark.wait" : row.ok ? "diag.mark.ok" : "diag.mark.fail")}
											{" "}
											{t(STEP_TITLE[row.id])}
										</div>
										{row.phase === "run" ? <p className="text-sm text-muted-foreground">{t("diag.checking")}</p> : null}
										{row.phase === "done"
											? row.lines.map((line) =>
												(
													<p key={line.id} className="text-sm text-muted-foreground">
														{t(line.key, line.params ?? {})}
													</p>
												))
											: null}
									</div>
								))}
						</div>
					)
					: null}
			</SettingsSection>
			{error ? <p role="alert">{error}</p> : null}
		</AdminFrame>
	);
};

const UsqueSection = () => {
	const { config, error, reload, run, save, t } = useAdminConfig();
	const [status, setStatus] = useState<UsqueStatus | null>(null);
	const [message, setMessage] = useState("");
	const [busy, setBusy] = useState(false);
	const [enabled, setEnabled] = useState(false);
	const [proxyType, setProxyType] = useState<"http" | "socks5">("http");
	const [mode, setMode] = useState<"standard" | "l4">("standard");
	const [transport, setTransport] = useState<"h3" | "h2">("h3");
	const [sni, setSni] = useState("");
	const [endpointAddress, setEndpointAddress] = useState("");
	const [endpointPort, setEndpointPort] = useState("");
	const [listenPort, setListenPort] = useState("");
	const [authEnabled, setAuthEnabled] = useState(false);
	const [registrationProxy, setRegistrationProxy] = useState("direct");
	const [username, setUsername] = useState("");
	const [password, setPassword] = useState("");

	const refresh = useCallback(() => {
		void callAction("getUsqueStatus").then(setStatus).catch(() => {});
	}, []);

	useEffect(() => {
		refresh();

		const timer = setInterval(refresh, 5000);

		return () =>
			clearInterval(timer);
	}, [refresh]);

	useEffect(() => {
		if (!config)
			return;

		const value = config.usque;

		setEnabled(value.enabled);
		setProxyType(value.proxyType);
		setMode(value.mode);
		setTransport(value.transport);
		setSni(value.sni);
		setEndpointAddress(value.endpointAddress);
		setEndpointPort(value.endpointPort?.toString() ?? "");
		setListenPort(value.listenPort?.toString() ?? "");
		setAuthEnabled(value.authConfigured);
		setRegistrationProxy(value.registrationProxy);
	}, [config]);

	if (!status || !config)
		return null;

	const showError = (reason: unknown) => {
		const parsed = parseUserText(messageOf(reason));

		setMessage(parsed ? t(parsed.key, parsed.params ?? {}) : t("error.generic"));
	};

	const runStatusAction = async (action: () => Promise<{ message: { key: string; params?: Record<string, string | number> }; status: UsqueStatus }>) => {
		setBusy(true);

		try {
			const result = await action();

			setStatus(result.status);
			setMessage(t(result.message.key, result.message.params ?? {}));
		} catch (reason) {
			showError(reason);
		} finally {
			setBusy(false);
		}
	};

	const parsePort = (value: string): number | null => {
		if (!value.trim())
			return null;

		if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535)
			throw new Error(t("usque.invalidPort"));

		return Number(value);
	};

	if (!status.installed)
		return (
			<SettingsSection title={t("usque.title")} description={t("usque.description")}>
				<div className="grid gap-2 text-sm sm:grid-cols-2">
					<p>
						{t("usque.version")}
						:
						{" "}
						{t("usque.unknown")}
					</p>
					<p>
						{t("usque.registration")}
						:
						{" "}
						{t(status.registered ? "usque.registeredStatus" : "usque.unregisteredStatus")}
					</p>
					<p>
						{t("usque.process")}
						:
						{" "}
						{t(`usque.process.${status.process}`)}
					</p>
					<p>
						{t("usque.connection")}
						:
						{" "}
						{t(`usque.connection.${status.connection}`)}
					</p>
				</div>
				<p className="text-sm text-muted-foreground">{t("usque.installHint")}</p>
			</SettingsSection>
		);

	return (
		<SettingsSection title={t("usque.title")} description={t("usque.description")}>
			<div className="grid gap-2 text-sm sm:grid-cols-2">
				<p>
					{t("usque.version")}
					:
					{" "}
					{status.version ?? t("usque.unknown")}
				</p>
				<p>
					{t("usque.registration")}
					:
					{" "}
					{t(status.registered ? "usque.registeredStatus" : "usque.unregisteredStatus")}
				</p>
				<p>
					{t("usque.process")}
					:
					{" "}
					{t(`usque.process.${status.process}`)}
				</p>
				<p>
					{t("usque.connection")}
					:
					{" "}
					{t(`usque.connection.${status.connection}`)}
				</p>
			</div>
			<Field label={t("usque.enabled")} hint={t("usque.enabledHint")}>
				<Switch checked={enabled} onCheckedChange={setEnabled} aria-label={t("usque.enabled")} />
			</Field>
			<Field label={t("usque.proxyType")}>
				<ChoiceSelect
					label={t("usque.proxyType")}
					value={proxyType}
					options={[
						{ id: "http", label: t("usque.http") }, { id: "socks5", label: t("usque.socks5") }
					]}
					onChange={(value) =>
						setProxyType(value === "socks5" ? "socks5" : "http")}
				/>
			</Field>
			<Field label={t("usque.mode")} hint={t("usque.modeHint")}>
				<ChoiceSelect
					label={t("usque.mode")}
					value={mode}
					options={[
						{ id: "standard", label: t("usque.standard") }, { id: "l4", label: t("usque.l4") }
					]}
					onChange={(value) => {
						const next = value === "l4" ? "l4" : "standard";

						setMode(next);

						if (next === "l4")
							setTransport("h3");
					}}
				/>
			</Field>
			<Field label={t("usque.transport")} hint={mode === "l4" ? t("usque.l4TransportHint") : undefined}>
				<ChoiceSelect
					label={t("usque.transport")}
					value={transport}
					disabled={mode === "l4" || !status.supportsHttp2}
					options={[
						{ id: "h3", label: t("usque.h3") }, { id: "h2", label: t("usque.h2") }
					]}
					onChange={(value) =>
						setTransport(value === "h2" ? "h2" : "h3")}
				/>
			</Field>
			<Field label={t("usque.sni")} hint={t("usque.defaultHint")}>
				<Input
					value={sni}
					disabled={mode === "l4" || !status.supportsSni}
					onChange={(event) =>
						setSni(event.target.value)}
					aria-label={t("usque.sni")}
					placeholder={t("usque.upstreamDefault")}
				/>
			</Field>
			<Field label={t("usque.endpointAddress")} hint={t("usque.endpointHint")}>
				<Input
					value={endpointAddress}
					onChange={(event) =>
						setEndpointAddress(event.target.value)}
					aria-label={t("usque.endpointAddress")}
					placeholder={t("usque.upstreamDefault")}
				/>
			</Field>
			<Field label={t("usque.endpointPort")} hint={t("usque.defaultHint")}>
				<Input
					type="number"
					min={1}
					max={65535}
					value={endpointPort}
					onChange={(event) =>
						setEndpointPort(event.target.value)}
					aria-label={t("usque.endpointPort")}
					placeholder="443"
				/>
			</Field>
			<Field label={t("usque.listenPort")} hint={t("usque.listenHint")}>
				<Input
					type="number"
					min={1}
					max={65535}
					value={listenPort}
					onChange={(event) =>
						setListenPort(event.target.value)}
					aria-label={t("usque.listenPort")}
					placeholder={proxyType === "http" ? "8000" : "1080"}
				/>
			</Field>
			<CheckField id="akoola-usque-auth" label={t("usque.auth")} hint={t("usque.authHint")} checked={authEnabled} onChange={setAuthEnabled} />
			{authEnabled
				? (
					<div className="grid gap-3 sm:grid-cols-2">
						<Field label={t("usque.username")}>
							<Input
								value={username}
								onChange={(event) =>
									setUsername(event.target.value)}
								autoComplete="off"
								placeholder={config.usque.authConfigured ? t("usque.savedSecret") : ""}
							/>
						</Field>
						<Field label={t("usque.password")}>
							<Input
								type="password"
								value={password}
								onChange={(event) =>
									setPassword(event.target.value)}
								autoComplete="new-password"
								placeholder={config.usque.authConfigured ? t("usque.savedSecret") : ""}
							/>
						</Field>
					</div>
				)
				: null}
			<Field label={t("usque.registrationProxy")} hint={t("usque.registrationProxyHint")}>
				<ChoiceSelect
					label={t("usque.registrationProxy")}
					value={registrationProxy}
					onChange={setRegistrationProxy}
					options={proxyChoices(config, false, "any").filter((choice) =>
						choice.id !== config.usque.proxyId).map((choice) =>
						({ id: choice.id, label: choiceText(choice, t) }))}
				/>
			</Field>
			<Button
				type="button"
				disabled={busy || status.downloading}
				onClick={() => {
					void (async () => {
						try {
							const result = await save(() =>
								callAction("saveUsque", {
									enabled, registrationProxy, proxyType, mode, transport, sni, endpointAddress,
									endpointPort: parsePort(endpointPort), listenPort: parsePort(listenPort),
									username: authEnabled ? username : undefined,
									password: authEnabled ? password : undefined,
									clearAuth: !authEnabled
								}));

							if (result) {
								setUsername("");
								setPassword("");
								refresh();
							}
						} catch (reason) {
							showError(reason);
						}
					})();
				}}
			>
				{t("admin.save")}
			</Button>
			<div className="flex flex-wrap gap-2 border-t border-border pt-4">
				<Button
					type="button"
					variant="outline"
					disabled={busy || status.process !== "running"}
					onClick={() => {
						setBusy(true);
						void callAction("testUsque").then((result) => {
							setMessage(t(result.message.key, result.message.params ?? {}));
							refresh();
						}, showError).finally(() =>
							setBusy(false));
					}}
				>
					{t("usque.test")}
				</Button>
				<Button
					type="button"
					variant="outline"
					disabled={busy || !status.installed || !status.registered || !enabled}
					onClick={() => {
						void run(() =>
							callAction("addWarpProxy")).then((result) => {
							if (result)
								setMessage(t("usque.proxyAdded"));
						});
					}}
				>
					{t("usque.addProxy")}
				</Button>
				<Button
					type="button"
					variant="outline"
					disabled={busy || !status.installed || status.registered}
					onClick={() => {
						void runStatusAction(() =>
							callAction("registerUsque"));
					}}
				>
					{t("usque.register")}
				</Button>
				<Button
					type="button"
					variant="outline"
					disabled={busy || !status.installed || !status.registered}
					onClick={() => {
						void runStatusAction(() =>
							callAction("unregisterUsque"));
					}}
				>
					{t("usque.unregister")}
				</Button>
				<Button
					type="button"
					variant="destructive"
					disabled={busy || status.downloading}
					onClick={() => {
						if (!window.confirm(t("usque.uninstallConfirm")))
							return;

						setBusy(true);
						void callAction("uninstallUsque", { confirm: true }).then((result) => {
							setStatus(result.status);
							reload();
							setMessage(t(result.message.key));
						}, showError).finally(() =>
							setBusy(false));
					}}
				>
					{t("usque.uninstall")}
				</Button>
			</div>
			{message ? <p role="status" className="text-sm">{message}</p> : null}
			{error ? <p role="alert" className="text-sm">{error}</p> : null}
		</SettingsSection>
	);
};

const YdlsTab = () =>
	<StreamersTab kind="ydls" />;

const VolnaTab = () =>
	<StreamersTab kind="volna" />;

const tabs = [
	{ id: "general", label: "General", component: GeneralTab },
	{ id: "sources", label: "Services", component: SourcesTab },
	{ id: "proxies", label: "Proxies", component: ProxiesTab },
	{ id: "streamers", label: "YDLS", component: YdlsTab },
	{ id: "volna", label: "Volna", component: VolnaTab },
	{ id: "diagnostic", label: "Diagnostic", component: DiagnosticTab },
	{ id: "backup", label: i18n.t("backup.tab"), component: BackupTab }
];

export { tabs };
export type { MusicSourceId };
