import { useEffect, useState } from "react";
import { FiCheck, FiEdit2, FiRefreshCw, FiRotateCcw, FiX } from "react-icons/fi";
import { appSend } from "../app-globals";
import { useT } from "../i18n";
import type { CliDiscoveredModel, CliEngineDiscoveryState, CliModelOverride, EngineId } from "../types";

const CLI_ENGINES: { id: EngineId; label: string }[] = [
	{ id: "codex", label: "Codex" },
	{ id: "agy", label: "Antigravity" },
	{ id: "claude", label: "Claude" },
	{ id: "opencode", label: "OpenCode" },
	{ id: "dsh", label: "DSH" },
];

interface OverrideDraft {
	modelId: string;
	name: string;
	contextWindow: string;
	supportedThinkingLevels: string;
	defaultThinkingLevel: string;
	vision: boolean;
}

function formatContext(m: CliDiscoveredModel, unknownLabel: string): string {
	if (typeof m.contextWindow === "number" && m.contextWindow > 0) {
		return m.contextWindow >= 1000 ? `${Math.round(m.contextWindow / 1000)}k` : String(m.contextWindow);
	}
	return unknownLabel;
}

/**
 * CLI 引擎模型自动发现与用户覆盖管理面板（#1033）。
 */
export function CliModelDiscoverySection({
	activeEngine,
	discoveryByEngine,
}: {
	activeEngine?: string;
	discoveryByEngine?: Record<string, CliEngineDiscoveryState>;
}) {
	const t = useT();
	const initial = CLI_ENGINES.some((e) => e.id === activeEngine) ? (activeEngine as EngineId) : "codex";
	const [selectedEngine, setSelectedEngine] = useState<EngineId>(initial);
	const [refreshing, setRefreshing] = useState(false);
	const [draft, setDraft] = useState<OverrideDraft | null>(null);

	const state = discoveryByEngine?.[selectedEngine];

	useEffect(() => {
		setRefreshing(true);
		appSend({ type: "list_cli_model_discovery", engine: selectedEngine, refresh: false });
	}, [selectedEngine]);

	useEffect(() => {
		if (state) setRefreshing(false);
	}, [state]);

	const triggerRefresh = () => {
		setRefreshing(true);
		appSend({ type: "list_cli_model_discovery", engine: selectedEngine, refresh: true });
	};

	const openEditor = (m: CliDiscoveredModel) => {
		const ov = state?.overrides?.[m.id];
		setDraft({
			modelId: m.id,
			name: ov?.name ?? m.name,
			contextWindow:
				typeof (ov?.contextWindow ?? m.contextWindow) === "number" ? String(ov?.contextWindow ?? m.contextWindow) : "",
			supportedThinkingLevels: (ov?.supportedThinkingLevels ?? m.supportedThinkingLevels ?? []).join(", "),
			defaultThinkingLevel: ov?.defaultThinkingLevel ?? m.defaultThinkingLevel ?? "",
			vision: Boolean((ov?.input ?? m.input)?.includes("image") ?? m.vision),
		});
	};

	const saveOverride = () => {
		if (!draft) return;
		const ctxNum = Number(draft.contextWindow.trim());
		const levels = draft.supportedThinkingLevels
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean);
		const override: CliModelOverride = {
			...(draft.name.trim() ? { name: draft.name.trim() } : {}),
			...(Number.isFinite(ctxNum) && ctxNum > 0 ? { contextWindow: Math.floor(ctxNum) } : {}),
			...(levels.length > 0 ? { supportedThinkingLevels: levels } : {}),
			...(draft.defaultThinkingLevel.trim() ? { defaultThinkingLevel: draft.defaultThinkingLevel.trim() } : {}),
			input: draft.vision ? ["text", "image"] : ["text"],
		};
		appSend({
			type: "set_cli_model_override",
			engine: selectedEngine,
			modelId: draft.modelId,
			override,
		});
		setDraft(null);
	};

	const clearOverride = (modelId: string) => {
		appSend({
			type: "set_cli_model_override",
			engine: selectedEngine,
			modelId,
			override: null,
		});
		if (draft?.modelId === modelId) setDraft(null);
	};

	const statusLabel = (s: CliEngineDiscoveryState["status"] | undefined) => {
		switch (s) {
			case "ok":
				return t("cliDiscoveryStatusOk");
			case "stale":
				return t("cliDiscoveryStatusStale");
			case "error":
				return t("cliDiscoveryStatusError");
			default:
				return t("cliDiscoveryStatusEmpty");
		}
	};

	return (
		<div
			className="cli-discovery-panel"
			style={{ padding: "12px 16px", display: "flex", flexDirection: "column", gap: 12 }}
		>
			<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
				<div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
					{CLI_ENGINES.map((eng) => (
						<button
							key={eng.id}
							type="button"
							className={`btn sm ${selectedEngine === eng.id ? "primary" : ""}`}
							onClick={() => {
								setDraft(null);
								setSelectedEngine(eng.id);
							}}
						>
							{eng.label}
						</button>
					))}
				</div>
				<button type="button" className="btn sm" disabled={refreshing} onClick={triggerRefresh}>
					<FiRefreshCw className={refreshing ? "spin" : ""} />
					<span>{refreshing ? t("loading") : t("refreshModels")}</span>
				</button>
			</div>

			<div
				style={{
					fontSize: "var(--fs-12)",
					color: "var(--text-dim)",
					display: "flex",
					gap: 12,
					flexWrap: "wrap",
					alignItems: "center",
				}}
			>
				<span>
					{t("cliDiscoveryStatusLabel")}: <strong>{statusLabel(state?.status)}</strong>
				</span>
				{state?.updatedAt ? (
					<span>
						{t("cliDiscoveryUpdatedAt")}: {new Date(state.updatedAt).toLocaleString()}
					</span>
				) : null}
				{state?.error ? <span style={{ color: "var(--red)" }}>{state.error}</span> : null}
			</div>

			{/* #1300：技术路径与原始错误收进可展开的诊断详情，平时不占版面 */}
			{state?.diagnostics &&
			(state.diagnostics.cachePath || state.diagnostics.cacheError || state.diagnostics.source) ? (
				<details className="cli-discovery-diagnostics" style={{ fontSize: "var(--fs-11-5)", color: "var(--text-dim)" }}>
					<summary style={{ cursor: "pointer" }}>{t("cliDiscoveryDiagnostics")}</summary>
					<div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 2, fontFamily: "var(--mono)" }}>
						{state.diagnostics.source ? <span>source: {state.diagnostics.source}</span> : null}
						{state.diagnostics.cacheFailureKind ? <span>kind: {state.diagnostics.cacheFailureKind}</span> : null}
						{state.diagnostics.cachePath ? <span>path: {state.diagnostics.cachePath}</span> : null}
						{state.diagnostics.cacheError ? <span>error: {state.diagnostics.cacheError}</span> : null}
					</div>
				</details>
			) : null}

			<div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
				{(state?.models ?? []).length === 0 ? (
					<div style={{ padding: 16, textAlign: "center", color: "var(--text-faint)", fontSize: "var(--fs-12)" }}>
						{t("noModels")}
					</div>
				) : (
					(state?.models ?? []).map((m) => {
						const hasOverride = Boolean(state?.overrides?.[m.id]);
						const isEditing = draft?.modelId === m.id;
						return (
							<div
								key={m.id}
								style={{
									border: "1px solid var(--border-soft)",
									borderRadius: 8,
									padding: "10px 12px",
									background: "var(--bg-elev1)",
									display: "flex",
									flexDirection: "column",
									gap: 8,
								}}
							>
								<div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
									<div style={{ minWidth: 0 }}>
										<div
											style={{
												fontWeight: 500,
												fontSize: "var(--fs-13)",
												display: "flex",
												alignItems: "center",
												gap: 6,
												flexWrap: "wrap",
											}}
										>
											<span>{m.name}</span>
											<span style={{ fontFamily: "var(--mono)", fontSize: "var(--fs-11)", color: "var(--text-faint)" }}>
												{m.id}
											</span>
											<span className="pill sm">{m.discoverySource ?? "discovered"}</span>
										</div>
										<div
											style={{
												fontSize: "var(--fs-11-5)",
												color: "var(--text-dim)",
												marginTop: 4,
												display: "flex",
												gap: 10,
												flexWrap: "wrap",
											}}
										>
											<span>
												{t("contextWindowLabel")}: {formatContext(m, t("cliDiscoveryUnknown"))} (
												{m.contextWindowSource ?? "unknown"})
											</span>
											<span>
												{t("thinkingLevelsLabel")}:{" "}
												{m.supportedThinkingLevels?.length
													? m.supportedThinkingLevels.join(", ")
													: t("cliDiscoveryUnknown")}
											</span>
											{m.defaultThinkingLevel ? (
												<span>
													{t("defaultLabel")}: {m.defaultThinkingLevel}
												</span>
											) : null}
										</div>
									</div>
									<div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
										<button
											type="button"
											className="btn sm"
											onClick={() => openEditor(m)}
											title={t("cliDiscoveryOverride")}
										>
											<FiEdit2 />
										</button>
										{hasOverride && (
											<button
												type="button"
												className="btn sm"
												onClick={() => clearOverride(m.id)}
												title={t("cliDiscoveryResetOverride")}
											>
												<FiRotateCcw />
											</button>
										)}
									</div>
								</div>

								{isEditing && draft && (
									<div style={{ borderTop: "1px solid var(--border-soft)", paddingTop: 8, display: "grid", gap: 8 }}>
										<label style={{ display: "grid", gap: 4, fontSize: "var(--fs-12)" }}>
											<span>{t("displayNameLabel")}</span>
											<input
												type="text"
												value={draft.name}
												onChange={(e) => setDraft({ ...draft, name: e.target.value })}
											/>
										</label>
										<label style={{ display: "grid", gap: 4, fontSize: "var(--fs-12)" }}>
											<span>{t("contextWindowLabel")}</span>
											<input
												type="number"
												min={1024}
												placeholder="200000"
												value={draft.contextWindow}
												onChange={(e) => setDraft({ ...draft, contextWindow: e.target.value })}
											/>
										</label>
										<label style={{ display: "grid", gap: 4, fontSize: "var(--fs-12)" }}>
											<span>{t("thinkingLevelsLabel")}</span>
											<input
												type="text"
												placeholder="low, medium, high, xhigh"
												value={draft.supportedThinkingLevels}
												onChange={(e) => setDraft({ ...draft, supportedThinkingLevels: e.target.value })}
											/>
										</label>
										<label style={{ display: "grid", gap: 4, fontSize: "var(--fs-12)" }}>
											<span>{t("defaultLabel")}</span>
											<input
												type="text"
												placeholder="medium"
												value={draft.defaultThinkingLevel}
												onChange={(e) => setDraft({ ...draft, defaultThinkingLevel: e.target.value })}
											/>
										</label>
										<label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: "var(--fs-12)" }}>
											<input
												type="checkbox"
												checked={draft.vision}
												onChange={(e) => setDraft({ ...draft, vision: e.target.checked })}
											/>
											<span>{t("vision")}</span>
										</label>
										<div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
											<button type="button" className="btn sm" onClick={() => setDraft(null)}>
												<FiX /> {t("cancel")}
											</button>
											<button type="button" className="btn sm primary" onClick={saveOverride}>
												<FiCheck /> {t("save")}
											</button>
										</div>
									</div>
								)}
							</div>
						);
					})
				)}
			</div>
		</div>
	);
}
