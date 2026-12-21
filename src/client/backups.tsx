import { useEffect, useState } from "react";
import { useToast } from "@sharkord/plugin-sdk/client";
import { Button, Group, Input, SettingsSection, Switch } from "@sharkord/ui";
import type { TSharkord } from "../contract";
import { MAX_BACKUP_BYTES } from "../backup";
import { parseUserText, userError } from "../i18n/text";
import { usePluginT } from "./i18n";
import { callAction } from "./store";

const BackupTab = () => {
	const t = usePluginT();
	const toast = useToast();
	const [owner, setOwner] = useState<boolean | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [message, setMessage] = useState("");
	const [includeSecrets, setIncludeSecrets] = useState(false);
	const [exportPassword, setExportPassword] = useState("");
	const [confirmPassword, setConfirmPassword] = useState("");
	const [file, setFile] = useState<File | null>(null);
	const [importPassword, setImportPassword] = useState("");
	const [preview, setPreview] = useState<TSharkord["actions"]["previewSettingsImport"]["response"] | null>(null);

	useEffect(() => {
		let active = true;

		void callAction("getBackupAccess").then((result) => {
			if (active)
				setOwner(result.owner);
		}).catch(() => {
			if (active)
				setOwner(false);
		});

		return () => {
			active = false;
		};
	}, []);

	const run = async (work: () => Promise<void>) => {
		setBusy(true);
		setError("");
		setMessage("");

		try {
			await work();
		} catch (reason) {
			const parsed = parseUserText(reason instanceof Error ? reason.message : "");

			setError(t(parsed?.key ?? "error.generic", parsed?.params ?? {}));
		} finally {
			setBusy(false);
		}
	};

	return (
		<div className="mx-auto flex w-full max-w-3xl flex-col gap-4 p-4">
			<h2 className="text-lg font-semibold">{t("backup.tab")}</h2>
			{owner === null ? <p role="status">{t("backup.checkingAccess")}</p> : null}
			{owner === false && (
				<SettingsSection title={t("backup.ownerOnlyTitle")}>
					<div className="flex items-center gap-2 text-muted-foreground">
						<svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
							<rect x="4" y="10" width="16" height="11" rx="2" />
							<path d="M8 10V6a4 4 0 0 1 8 0v4" />
						</svg>
						<p>{t("backup.ownerOnly")}</p>
					</div>
				</SettingsSection>
			)}
			{owner === true && (
				<>
					<SettingsSection title={t("backup.export")} description={t("backup.exportHint")}>
						<Group label={t("backup.includeSecrets")} description={t("backup.secretsHint")}>
							<Switch
								checked={includeSecrets}
								disabled={busy}
								aria-label={t("backup.includeSecrets")}
								onCheckedChange={(checked) => {
									setIncludeSecrets(checked);
									setExportPassword("");
									setConfirmPassword("");
								}}
							/>
						</Group>
						{includeSecrets && (
							<>
								<Group label={t("backup.password")} description={t("backup.passwordHint")}>
									<Input
										type="password"
										autoComplete="new-password"
										value={exportPassword}
										disabled={busy}
										aria-label={t("backup.password")}
										onChange={(event) =>
											setExportPassword(event.target.value)}
									/>
								</Group>
								<Group label={t("backup.confirmPassword")}>
									<Input
										type="password"
										autoComplete="new-password"
										value={confirmPassword}
										disabled={busy}
										aria-label={t("backup.confirmPassword")}
										onChange={(event) =>
											setConfirmPassword(event.target.value)}
									/>
								</Group>
							</>
						)}
						<Button
							type="button"
							className="w-full"
							disabled={busy || (includeSecrets && (exportPassword.length < 8 || exportPassword !== confirmPassword))}
							onClick={() => {
								void run(async () => {
									const result = await callAction("exportSettings", { includeSecrets, password: includeSecrets ? exportPassword : undefined });

									const contents = Uint8Array.from(atob(result.data), (character) =>
										character.charCodeAt(0));

									const url = URL.createObjectURL(new Blob([contents]));
									const link = document.createElement("a");

									link.href = url;
									link.download = result.filename;
									document.body.append(link);
									link.click();
									link.remove();
									window.setTimeout(() =>
										URL.revokeObjectURL(url), 1000);
									setExportPassword("");
									setConfirmPassword("");
									setMessage(t("backup.exported"));
								});
							}}
						>
							{t("backup.download")}
						</Button>
					</SettingsSection>
					<SettingsSection title={t("backup.import")} description={t("backup.importHint")}>
						<p className="text-sm text-muted-foreground">{t("backup.usqueHint")}</p>
						<Group label={t("backup.file")} description={t("backup.fileHint", { size: MAX_BACKUP_BYTES / 1024 })}>
							<Input
								type="file"
								accept=".gz,.enc"
								disabled={busy}
								aria-label={t("backup.file")}
								onChange={(event) => {
									setFile(event.target.files?.[0] ?? null);
									setPreview(null);
									setImportPassword("");
								}}
							/>
						</Group>
						<Group label={t("backup.password")} description={t("backup.importPasswordHint")}>
							<Input
								type="password"
								autoComplete="off"
								value={importPassword}
								disabled={busy}
								aria-label={t("backup.password")}
								onChange={(event) => {
									setImportPassword(event.target.value);
									setPreview(null);
								}}
							/>
						</Group>
						<Button
							type="button"
							className="w-full"
							variant="outline"
							disabled={busy || !file}
							onClick={() => {
								setPreview(null);
								void run(async () => {
									if (!file || file.size > MAX_BACKUP_BYTES)
										throw userError("backup.tooLarge");

									const bytes = new Uint8Array(await file.arrayBuffer());

									const data = btoa(Array.from(bytes, (byte) =>
										String.fromCharCode(byte)).join(""));

									setPreview(await callAction("previewSettingsImport", { data, password: importPassword }));
									setImportPassword("");
								});
							}}
						>
							{t("backup.preview")}
						</Button>
						{preview && (
							<div className="flex flex-col gap-3 rounded border border-border p-3">
								<p>{t("backup.summary", { version: preview.pluginVersion, date: preview.createdAt, proxies: preview.proxies, streamers: preview.streamers })}</p>
								<p>{t(preview.includesSecrets ? "backup.fullImport" : "backup.safeImport")}</p>
								<Button
									type="button"
									variant="destructive"
									className="w-full"
									disabled={busy}
									onClick={() => {
										void run(async () => {
											await callAction("importSettings", { id: preview.id });
											setPreview(null);
											setMessage(t("backup.imported"));
											toast.success(t("admin.saved"));
										});
									}}
								>
									{t("backup.apply")}
								</Button>
							</div>
						)}
					</SettingsSection>
				</>
			)}
			{busy ? <p role="status">{t("backup.working")}</p> : null}
			{message ? <p role="status">{message}</p> : null}
			{error ? <p role="alert">{error}</p> : null}
		</div>
	);
};

export { BackupTab };
