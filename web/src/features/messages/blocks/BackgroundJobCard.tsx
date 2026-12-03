import { useI18n, useT } from "../../../i18n";

/** 后台 bash 任务（bg_task）完成后的结果卡：命令 / 退出码 / 截断原因 / 日志路径。 */
export function BackgroundJobCard({
	details,
}: {
	details: {
		jobId?: string;
		ok?: boolean;
		exitCode?: number | null;
		reason?: string;
		reasonText?: string;
		reasonEn?: string;
		command?: string;
		logPath?: string;
		tail?: string;
	};
}) {
	const t = useT();
	const { locale } = useI18n();
	const ok = details.ok ?? details.exitCode === 0;
	const reason = locale.startsWith("zh")
		? details.reasonText || details.reasonEn || details.reason
		: details.reasonEn || details.reasonText || details.reason;
	return (
		<div className="bashblock">
			<div className="bashblock-command">
				<span className="bashblock-prompt">$</span>
				<code>{details.command || details.jobId}</code>
				<span className={`bashblock-exit ${ok ? "ok" : "err"}`}>{ok ? t("done") : t("error")}</span>
				{details.exitCode !== undefined && details.exitCode !== null && (
					<span className={`bashblock-exit ${ok ? "ok" : "err"}`}>{t("exitCode", { code: details.exitCode })}</span>
				)}
			</div>
			{reason && <div className="trunc-note">{reason}</div>}
			{details.tail && <pre className="bashblock-output">{details.tail}</pre>}
			{details.logPath && <div className="trunc-note mono">{details.logPath}</div>}
		</div>
	);
}
