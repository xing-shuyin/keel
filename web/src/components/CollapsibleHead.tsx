import type { KeyboardEvent, MouseEventHandler, ReactNode } from "react";
import { FiChevronDown, FiChevronRight } from "react-icons/fi";

export function CollapsibleHead({
	open,
	onToggle,
	headClassName,
	titleText,
	icon,
	iconClassName,
	titleClassName,
	toggleClassName,
	toggle,
	onHeadContextMenu,
	interactive = true,
	children,
	after,
}: {
	open: boolean;
	onToggle: () => void;
	headClassName: string;
	titleText: string;
	icon: ReactNode;
	iconClassName?: string;
	titleClassName?: string;
	toggleClassName?: string;
	toggle?: ReactNode;
	onHeadContextMenu?: MouseEventHandler<HTMLDivElement>;
	/**
	 * 卡头本身能不能展开。默认 true（工具调用、思考块、压缩卡）。
	 * 没有正文的卡（附件引用 / 画布 / 终端）传 false：`role="button"` + `aria-expanded`
	 * 只能留给真能开合的东西，否则读屏和键盘用户会点一个「按了没反应」的按钮。
	 */
	interactive?: boolean;
	children: ReactNode;
	after?: ReactNode;
}) {
	// 不可展开的卡头没有可开合的东西：不挂 role/tabIndex/aria-expanded，也别接点击。
	// `data-disclosure` 仍留在节点上——它只被「点击开合后别自动吸底」的滚动钩子读取，
	// 没有点击处理时永远不会生效（保留下是防止覆盖工具调用/思考/压缩卡的既有契约）。
	const interactionProps = interactive
		? {
				role: "button" as const,
				tabIndex: 0,
				"aria-expanded": open,
				onClick: onToggle,
				onContextMenu: onHeadContextMenu,
				onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => {
					if (e.target !== e.currentTarget) return;
					if (e.key === "Enter" || e.key === " ") {
						e.preventDefault();
						onToggle();
					}
				},
			}
		: {};
	return (
		<div className={`chead ${headClassName}`} data-disclosure="" title={titleText} {...interactionProps}>
			{toggle === undefined && interactive ? (
				<button
					type="button"
					className={toggleClassName ? `chead-toggle ${toggleClassName}` : "chead-toggle"}
					title={titleText}
					aria-label={titleText}
					aria-expanded={open}
					onClick={(e) => {
						e.stopPropagation();
						onToggle();
					}}
				>
					{open ? <FiChevronDown /> : <FiChevronRight />}
				</button>
			) : (
				toggle
			)}
			<span className={iconClassName ? `chead-icon ${iconClassName}` : "chead-icon"}>{icon}</span>
			<span className={titleClassName ? `chead-title ${titleClassName}` : "chead-title"}>{children}</span>
			{after}
		</div>
	);
}
