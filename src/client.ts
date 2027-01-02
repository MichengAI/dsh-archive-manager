import type { ClientContext, Workspaces, RegistryCalls } from "./client-compat.js";
import type { ArchiveDeleteTarget } from "./client-types.js";
import { record, errorMessage, errorCode } from "./contracts.js";
import type { Schema } from "./contracts.js";
import type { ClientSession, ClientWorkspace, Observable, PendingHook, StatusHook, StatusMap, BatchTarget, DeletedBatch, ArchivedGroup, ArchiveProps, ArchiveBatchResult, ArchiveRetry, Translate, BatchProgress, OrganizeKind } from "./client-types.js";
import type { NavigationSource } from "./archive-experience.js";
import type { RemoteResult } from "./client-compat.js";
import type { ReactNode, RefObject, AriaAttributes, HTMLAttributes } from "react";
import { createDiscoveryTools, discoveryCss, discoveryZh, discoveryEn, discoveryRu, discoveryJa, discoveryEs, discoveryFr, discoveryDe, discoveryPt } from "./archive-discovery-ui.js";
import { copySessionText, discoveryInvocations, matchesUpdatedRange, validUpdatedRange } from "./archive-discovery.js";
import { cacheRebuildInvocations } from "./cache-rebuild-contract.js";
import { deletedWorkspaceInvocations } from "./deleted-workspace-contract.js";
import type { DeletedWorkspaceDiagnosis, DeletedWorkspaceResidual } from "./deleted-workspace-contract.js";
import { workspaceArchiveInvocations } from "./workspace-archive-contract.js";
import type { ArchivedWorkspacesState, ReattachableWorkspaceGroup, ReattachableWorkspacesDiagnosis, RestoreWorkspaceHistoryResult } from "./workspace-archive-contract.js";
import { createArchivedWorkspaceStore, partitionWorkspaceRowVisibility, shouldHideGroupSection, collectWorkspaceActiveSessionIds, visibleWorkspaceSessionCount } from "./workspace-archive-client.js";
import type { ArchivedWorkspaceStore, SessionActivityCandidate, SessionStatusActivityCandidate } from "./workspace-archive-client.js";
import { createCacheRebuildController } from "./cache-rebuild-client.js";
import type { CacheRepairState } from "./cache-rebuild-client.js";
import { allowArchivedNavigation, openArchivedConversation, formatArchiveNavigationError, ArchiveNavigationError, currentSessionId, captureDeleteViewState, clearDeletedSessionView } from "./archive-experience.js";
import { setupSidebarEntry, ArchiveBundleConfigCard, ArchiveBundleConfigCardWrapper } from "./sidebar-entry.js";
import type { FavoriteStarMode } from "./plugin-settings.js";
import { resolveApiUrl } from "./api-base.js";
import { favoriteInvocations, idleArchiveCandidate, createSessionOrganizer, runSessionBatch } from "./archive-organizer.js";
import { createOrganizerPanel, organizerZh, organizerEn, organizerRu, organizerJa, organizerEs, organizerFr, organizerDe, organizerPt } from "./archive-organizer-ui.js";
import { createPortal } from "react-dom";
import { SelectionCheckbox } from "./plugin-ui.js";
type HostRequire = Parameters<Window["__ModuleLoader__"]["load"]>[0]["factory"] extends (require: infer Require) => unknown ? Require : never;
export function startArchiveClient(require: HostRequire) {
		var module: { exports: Record<string, unknown> } = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react_jsx_runtime = require("react/jsx-runtime");
		let react = require("react");
		let _deepseek_ai_dsh_client_ui_primitives = require("@deepseek-ai/dsh-client-ui-primitives");
		/** 宿主是否提供原生上下文菜单服务：提供时 slot 版会话菜单项让位给原生注册，避免同一操作出现两次。
		 * 只依赖注入进来的 get，便于自测覆盖「服务缺失 / register 非函数 / get 抛错」三种降级路径。
		 */
		function hasNativeContextMenuService(get: (name: "contextMenus") => unknown): boolean {
			try {
				const service = get("contextMenus") as { register?: unknown } | null | undefined;
				return typeof service?.register === "function";
			} catch {
				return false;
			}
		}
		/** 宿主提供原生工作区批量归档时隐藏插件右键归档项，避免同位置出现重复操作。 */
		function hasNativeWorkspaceArchive(workspaces: Pick<Workspaces, "archiveAllSessions"> | null | undefined): boolean {
			return typeof workspaces?.archiveAllSessions === "function";
		}
		/**
		 * 宿主工作区快照声明布尔型 `capabilities.sessionDelete`（0.4.1-alpha.2+）时由宿主接管删除入口：
		 * - `true`：宿主原生菜单已提供删除，隐藏插件项避免双菜单；
		 * - `false`：宿主持久化不支持删除（或首帧基线未到达），隐藏插件项避免必败按钮并保持与宿主一致；
		 * - 缺失或非布尔值（老宿主或异常快照）：返回 `false`，继续显示插件删除项。
		 */
		function hasNativeSessionDelete(workspaces: { list?: { getSnapshot?: () => unknown } } | null | undefined): boolean {
			try {
				const snapshot = workspaces?.list?.getSnapshot?.() as { capabilities?: { sessionDelete?: unknown } } | null | undefined;
				return typeof snapshot?.capabilities?.sessionDelete === "boolean";
			} catch {
				return false;
			}
		}
		/**
		 * 移动会话菜单依赖宿主 MenuSurface 与 MenuItemButton。
		 * MenuSurface 是 forwardRef 组件（运行时是对象而不是函数），所以只判空、不做 typeof。
		 * 宿主拿不到这些原语时整条菜单不显示，不提供自绘降级。
		 */
		function hasMoveMenuPrimitives(): boolean {
			// 按“宿主可能没有导出”的形状取用，避免类型声明把判空短路掉
			const primitives = _deepseek_ai_dsh_client_ui_primitives as { MenuSurface?: unknown; MenuItemButton?: unknown } | undefined;
			return Boolean(primitives?.MenuSurface && primitives?.MenuItemButton);
		}
		/** 可移动目标：排除会话当前所在的工作区，选中自己只会是空操作 */
		function movableWorkspaces<T extends { sessionIds?: readonly string[] }>(items: readonly T[], sessionId: string): readonly T[] {
			return items.filter((workspace) => !workspace.sessionIds?.includes(sessionId));
		}
		function SettingsModal({ open, onClose, title, description, footer, children, className, width, portalToBody = false, closeLabel, t }: { open: boolean; onClose(): void; title: ReactNode; description?: ReactNode; footer?: ReactNode; children?: ReactNode; className?: string; width?: number; portalToBody?: boolean; closeLabel?: string; t: Translate }) {
			const anchor = react.useRef<HTMLSpanElement>(null);
			// 设置壳会把 body 下的外部分支标成 inert。宿主 Modal 固定挂到 body，
			// 所以这里自己门户到所属归档页；没有归档页时才回退 body。宽版预览浮层使用 portalToBody 直挂 body 脱离局部包含块。
			const getContainer = react.useCallback(() => anchor.current?.closest<HTMLElement>(".dsham_settings") ?? document.body, []);
			const [container, setContainer] = react.useState<HTMLElement | null>(null);
			react.useEffect(() => {
				if (!open) { setContainer(null); return; }
				setContainer(portalToBody ? (typeof document !== "undefined" ? document.body : null) : getContainer());
			}, [open, getContainer, portalToBody]);
			react.useEffect(() => {
				if (!open) return;
				const onKey = (event: KeyboardEvent) => {
					if (event.key !== "Escape") return;
					event.preventDefault();
					event.stopPropagation();
					if ("stopImmediatePropagation" in event && typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation();
					onClose();
				};
				window.addEventListener("keydown", onKey, true);
				return () => window.removeEventListener("keydown", onKey, true);
			}, [open, onClose]);
			const resolvedCloseLabel = closeLabel || t("common.close");
			const dialog = (0, react_jsx_runtime.jsxs)("div", { className: "dsham_modalRoot", role: "presentation", children: [
				(0, react_jsx_runtime.jsx)("div", { className: "dsham_modalMask", onClick: onClose }),
				(0, react_jsx_runtime.jsxs)("div", { role: "dialog", "aria-modal": true, "aria-label": typeof title === "string" ? title : undefined, className: clsx("dsham_modalDialog", className), style: { width: width ?? 560 }, children: [
					(0, react_jsx_runtime.jsxs)("div", { className: "dsham_modalHeader", children: [
						(0, react_jsx_runtime.jsx)("h2", { title: typeof title === "string" ? title : undefined, children: title }),
						(0, react_jsx_runtime.jsx)("button", {
							type: "button",
							className: "dsham_modalClose",
							onClick: onClose,
							"aria-label": resolvedCloseLabel,
							title: resolvedCloseLabel,
							children: (0, react_jsx_runtime.jsx)("svg", {
								viewBox: "0 0 16 16",
								width: 14,
								height: 14,
								fill: "none",
								stroke: "currentColor",
								strokeWidth: 1.5,
								strokeLinecap: "round",
								"aria-hidden": "true",
								children: (0, react_jsx_runtime.jsx)("path", { d: "M3.5 3.5l9 9M12.5 3.5l-9 9" })
							})
						})
					] }),
					description != null && (0, react_jsx_runtime.jsx)("p", { children: description }),
					children != null && (0, react_jsx_runtime.jsx)("div", { className: "dsham_modalBody", children }),
					footer != null && (0, react_jsx_runtime.jsx)("div", { className: "dsham_modalFooter", children: footer })
				] })
			] });
			return (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
				(0, react_jsx_runtime.jsx)(SettingsModalAnchor, { refObject: anchor, getContainer }),
				open && container ? createPortal(dialog, container) : null
			] });
		}
		function SettingsModalAnchor({ refObject, getContainer }: { refObject: RefObject<HTMLSpanElement>; getContainer(): HTMLElement }) {
			return (0, react_jsx_runtime.jsx)("span", { hidden: true, ref: refObject, "data-get-container": getContainer });
		}
		function settingsButton({ variant = "outline", icon, children, className, disabled, title, onClick, "aria-label": ariaLabel, "aria-pressed": ariaPressed, "aria-expanded": ariaExpanded, "aria-haspopup": ariaHaspopup }: { variant?: "primary" | "ghost" | "outline" | "toolbar"; icon?: ReactNode; className?: string; disabled?: boolean; title?: string; onClick?: () => void; "aria-label"?: string; "aria-pressed"?: boolean; "aria-expanded"?: boolean; "aria-haspopup"?: AriaAttributes["aria-haspopup"]; children?: ReactNode }) {
			return (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button, {
				variant,
				size: "sm",
				className,
				disabled,
				title,
				onClick,
				"aria-label": ariaLabel,
				"aria-pressed": ariaPressed,
				"aria-expanded": ariaExpanded,
				"aria-haspopup": ariaHaspopup,
				icon,
				children
			});
		}
		function modalFooterButton({ variant = "outline", danger = false, disabled, onClick, children }: { variant?: "primary" | "outline"; danger?: boolean; disabled?: boolean; onClick?: () => void; children?: ReactNode }) {
			return (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button, {
				variant: danger ? "outline" : variant,
				className: danger ? "dsham_btnDanger" : undefined,
				disabled,
				onClick,
				children
			});
		}
		function tabsShell(locked: boolean, children: ReactNode) {
			const props: { className?: string; inert?: ""; children: ReactNode } = { className: locked ? "dsham_archiveTabsLocked" : undefined, children };
			if (locked) props.inert = "";
			return props as HTMLAttributes<HTMLDivElement> & { children: ReactNode };
		}
		const OrganizerPanel = createOrganizerPanel(react, _deepseek_ai_dsh_client_ui_primitives.Button);
        const { HighlightedText, useArchiveSearch, useArchivePreview, DiscoveryFilters, SearchStatus, PreviewContent } = createDiscoveryTools(react, { Button: _deepseek_ai_dsh_client_ui_primitives.Button, SegmentedControl: _deepseek_ai_dsh_client_ui_primitives.SegmentedControl });
		//#region dsh-archive-manager: typert remote contribution + archived styling
		/**
		* Strict codec shims for the archive-manager Remote descriptors. The
		* client typert gateway requires `mode: "strict"` codecs whose schema
		* exposes a `parse()` function; plain functions satisfy the contract
		* without shipping a second zod copy into this bundle.
		*/
		const sessionIdSchema = {
			parse(value: unknown) {
				if (typeof value !== "string" || value.length === 0) throw new TypeError(`sessionId must be a non-empty string, got ${String(value)}`);
				return value;
			}
		};
		const archivedSetSchema = {
			parse(input: unknown) {
				const value = record(input);
				if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError("result must be an object");
				const ids = value.archivedSessionIds;
				if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) throw new TypeError("archivedSessionIds must be a string array");
				return value;
			}
		};
		const deletedSchema = {
			parse(input: unknown) {
				const value = record(input);
				if (typeof value !== "object" || value === null || Array.isArray(value) || value.deleted !== true) throw new TypeError("deleted must be true");
				return value;
			}
		};
		const archivedBatchTargetSchema = {
			parse(input: unknown) {
				const value = record(input);
				if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError("target must be an object");
				if (value.scope === "all" || value.scope === "ungrouped") return value;
				if (value.scope === "workspace" && typeof value.workspaceId === "string" && value.workspaceId.length > 0) return value;
				if (value.scope === "sessions" && Array.isArray(value.sessionIds) && value.sessionIds.length > 0 && value.sessionIds.every((id) => typeof id === "string" && id.length > 0)) return value;
				throw new TypeError("target.scope must be all, ungrouped, workspace with a non-empty workspaceId, or sessions with non-empty sessionIds");
			}
		};
		const deletedBatchSchema = {
			parse(input: unknown) {
				const value = record(input);
				if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError("result must be an object");
				for (const key of ["requestedSessionIds", "deletedSessionIds", "skippedSessionIds"]) {
					if (!Array.isArray(value[key]) || (value[key] as unknown[]).some((id) => typeof id !== "string")) throw new TypeError(`${key} must be a string array`);
				}
				if (!Array.isArray(value.failures) || value.failures.some((failure) => typeof failure !== "object" || failure === null || typeof failure.sessionId !== "string" || typeof failure.message !== "string")) throw new TypeError("failures must contain sessionId/message objects");
				return value;
			}
		};
		const archivedSessionMetadataSchema = {
			parse(input: unknown) {
				const value = record(input);
				if (typeof value !== "object" || value === null || Array.isArray(value) || !Array.isArray(value.items)) throw new TypeError("result.items must be an array");
				if (value.items.some((item) => typeof item !== "object" || item === null || typeof item.sessionId !== "string" || typeof item.createdAt !== "number" || !Number.isFinite(item.createdAt))) throw new TypeError("items must contain sessionId/createdAt objects");
				return value;
			}
		};
		const sessionMoveInputSchema = {
			parse(value: unknown) {
				const val = record(value);
				if (!val || typeof val.sessionId !== "string" || !val.sessionId || typeof val.targetWorkspaceId !== "string" || !val.targetWorkspaceId) {
					throw new TypeError("sessionId and targetWorkspaceId must be non-empty strings");
				}
				return { sessionId: val.sessionId, targetWorkspaceId: val.targetWorkspaceId };
			}
		};
		const sessionMoveResultSchema = {
			parse(value: unknown) {
				const val = record(value);
				if (!val || val.ok !== true) throw new TypeError("session move result must be ok: true");
				return val;
			}
		};
		/** alpha.1 读 schema.parse；alpha.2 只接受 create()。 */
		function strictCodec(typeSymbol: string, schema: Schema<unknown>) {
			return { mode: "strict", typeSymbol, create: () => schema, schema };
		}
		/**
		* 客户端通过 `ctx.remote.$mount` 注册 workspaceRegistry 的远程方法。
		* 调用走 typert gateway SRC 路径，不影响既有 `/api/workspace.*` 网关。
		*/
		const ARCHIVE_MANAGER_REMOTE = {
			package: "@michengai/dsh-archive-manager",
			descriptors: [
				...favoriteInvocations(),
				...discoveryInvocations(),
				...cacheRebuildInvocations(),
				...deletedWorkspaceInvocations(),
				...workspaceArchiveInvocations(),
				{
					id: "@michengai/dsh-archive-manager#workspaceRegistry/unarchiveSession",
					service: "workspaceRegistry",
					namespace: "workspaceRegistry",
					method: "unarchiveSession",
					invocation: { kind: "direct" },
					parameters: [{
						name: "sessionId",
						wire: "sessionId",
						source: "json",
						codec: strictCodec("@deepseek-ai/dsh-session/types#SessionId", sessionIdSchema)
					}],
					result: strictCodec("@michengai/dsh-archive-manager/types#ArchivedSessionIds", archivedSetSchema),
					sourceLocation: { file: "@michengai/dsh-archive-manager/lib/workspace.js", line: 1, column: 1 }
				},
				{
					id: "@michengai/dsh-archive-manager#workspaceRegistry/deleteManagedSession",
					service: "workspaceRegistry",
					namespace: "workspaceRegistry",
					method: "deleteManagedSession",
					invocation: { kind: "direct" },
					parameters: [{
						name: "sessionId",
						wire: "sessionId",
						source: "json",
						codec: strictCodec("@deepseek-ai/dsh-session/types#SessionId", sessionIdSchema)
					}],
					result: strictCodec("@michengai/dsh-archive-manager/types#Deleted", deletedSchema),
					sourceLocation: { file: "@michengai/dsh-archive-manager/lib/workspace.js", line: 1, column: 1 }
				},
				{
					id: "@michengai/dsh-archive-manager#workspaceRegistry/deleteArchivedSessions",
					service: "workspaceRegistry",
					namespace: "workspaceRegistry",
					method: "deleteArchivedSessions",
					invocation: { kind: "direct" },
					parameters: [{
						name: "target",
						wire: "target",
						source: "json",
						codec: strictCodec("@michengai/dsh-archive-manager/types#ArchivedBatchTarget", archivedBatchTargetSchema)
					}],
					result: strictCodec("@michengai/dsh-archive-manager/types#DeletedBatch", deletedBatchSchema),
					sourceLocation: { file: "@michengai/dsh-archive-manager/lib/workspace.js", line: 1, column: 1 }
				},
				{
					id: "@michengai/dsh-archive-manager#workspaceRegistry/archivedSessionMetadata",
					service: "workspaceRegistry",
					namespace: "workspaceRegistry",
					method: "archivedSessionMetadata",
					invocation: { kind: "direct" },
					parameters: [],
					result: strictCodec("@michengai/dsh-archive-manager/types#ArchivedSessionMetadata", archivedSessionMetadataSchema),
					sourceLocation: { file: "@michengai/dsh-archive-manager/lib/workspace.js", line: 1, column: 1 }
				},
				{
					id: "@michengai/dsh-archive-manager#workspaceRegistry/diagnoseOrphanSubagents",
					service: "workspaceRegistry",
					namespace: "workspaceRegistry",
					method: "diagnoseOrphanSubagents",
					invocation: { kind: "direct" },
					parameters: [],
					result: strictCodec("@michengai/dsh-archive-manager/types#OrphanSubagentDiagnosis", {
						parse(value: unknown) {
							const val = record(value);
							if (!val || typeof val.count !== "number" || !Array.isArray(val.items) || typeof val.totalSizeBytes !== "number") {
								throw new TypeError("invalid orphan subagent diagnosis");
							}
							return val;
						}
					}),
					sourceLocation: { file: "@michengai/dsh-archive-manager/lib/workspace.js", line: 1, column: 1 }
				},
				{
					id: "@michengai/dsh-archive-manager#workspaceRegistry/cleanOrphanSubagents",
					service: "workspaceRegistry",
					namespace: "workspaceRegistry",
					method: "cleanOrphanSubagents",
					invocation: { kind: "direct" },
					parameters: [{
						name: "target",
						wire: "target",
						source: "json",
						acceptsUndefined: true,
						codec: strictCodec("@michengai/dsh-archive-manager/types#CleanOrphanTarget", {
							parse(v: unknown) {
								if (v === undefined || v === null) return {};
								const val = record(v);
								if (!val) throw new TypeError("target must be an object");
								if (val.sessionIds !== undefined && (!Array.isArray(val.sessionIds) || val.sessionIds.some(id => typeof id !== "string"))) {
									throw new TypeError("sessionIds must be an array of strings");
								}
								return val;
							}
						})
					}],
					result: strictCodec("@michengai/dsh-archive-manager/types#CleanOrphanResult", {
						parse(value: unknown) {
							const val = record(value);
							if (!val || !Array.isArray(val.cleanedSessionIds) || !Array.isArray(val.skippedSessionIds) || !Array.isArray(val.failures)) {
								throw new TypeError("invalid orphan subagent clean result");
							}
							return val;
						}
					}),
					sourceLocation: { file: "@michengai/dsh-archive-manager/lib/workspace.js", line: 1, column: 1 }
				},
				{
					id: "@michengai/dsh-archive-manager#workspaceRegistry/moveSessionToWorkspace",
					service: "workspaceRegistry",
					namespace: "workspaceRegistry",
					method: "moveSessionToWorkspace",
					invocation: { kind: "direct" },
					parameters: [{
						name: "input",
						wire: "input",
						source: "json",
						codec: strictCodec("@michengai/dsh-archive-manager/types#SessionMoveInput", sessionMoveInputSchema)
					}],
					result: strictCodec("@michengai/dsh-archive-manager/types#SessionMoveResult", sessionMoveResultSchema),
					sourceLocation: { file: "@michengai/dsh-archive-manager/lib/workspace.js", line: 1, column: 1 }
				},
			]
		};
		/**
		 * 注入插件自己的样式表；同标识已存在就跳过（重复注册、热重载都安全）。
		 * @param name - `data-plugin-css` 标识，同时作为 style 归属标记。
		 * @param css - 样式文本。
		 */
		function ensurePluginStyle(name: string, css: string) {
			if (typeof document === "undefined") return;
			const existing = document.querySelector<HTMLStyleElement>("style[data-plugin-css=" + JSON.stringify(name) + "]");
			if (existing !== null) {
				if (existing.textContent !== css) existing.textContent = css;
				return;
			}
			const tag = document.createElement("style");
			tag.dataset.plugin = "@michengai/dsh-archive-manager";
			tag.dataset.pluginCss = name;
			tag.textContent = css;
			document.head.appendChild(tag);
		}
		function removePluginStyle(name: string) {
			if (typeof document === "undefined" || typeof document.querySelector !== "function") return;
			const tag = document.querySelector("style[data-plugin-css=" + JSON.stringify(name) + "]");
			tag?.remove?.();
		}
		/** 危险操作确认按钮统一红色描边。宿主哈希类名随版本变，不再引用。 */
		const DANGER_BUTTON_CSS = ".dsham_btnDanger:not(:disabled){color:var(--dsw-alias-state-error-primary,#ef7272);border-color:var(--dsw-alias-state-error-primary,#ef7272)}";
		ensurePluginStyle("dsh-archive-manager/DangerButton.css", DANGER_BUTTON_CSS);
		/** 图标按钮类同时用于设置页宿主按钮和侧栏原生按钮，必须全局注入，否则侧栏先于设置页渲染时没有样式。 */
		const ICON_ACTION_CSS = ".dsham_iconAction{display:inline-flex!important;align-items:center!important;justify-content:center!important;box-sizing:border-box!important;width:22px!important;min-width:22px!important;height:22px!important;padding:0!important;border:0.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm,8px)!important;background:transparent;color:var(--dsw-alias-label-secondary)}.dsham_iconAction:not(:disabled):hover{color:var(--dsw-alias-link,#4176e6)!important;border-color:var(--dsw-alias-link,#4176e6)!important}.dsham_iconAction.dsham_iconDanger{color:var(--dsw-alias-state-error-primary,#ef7272)!important;border-color:var(--dsw-alias-state-error-primary,#ef7272)!important}.dsham_iconAction.dsham_iconDanger:not(:disabled):hover{color:var(--dsw-alias-state-error-primary,#ef7272)!important;border-color:var(--dsw-alias-state-error-primary,#ef7272)!important}.dsham_iconAction svg{width:16px!important;height:16px!important;flex:none!important}";
		ensurePluginStyle("dsh-archive-manager/IconAction.css", ICON_ACTION_CSS);
		/** 模态与确认卡片基础样式全局注入，防止侧栏触发删除时因未进过设置页而无样式。 */
		const ARCHIVE_MODAL_CSS = ".dsham_modalRoot{position:fixed;inset:0;z-index:1200;display:grid;place-items:center;padding:24px}.dsham_modalMask{position:absolute;inset:0;background:var(--dsw-alias-bg-mask-1,rgb(0 0 0 / 45%));backdrop-filter:var(--dsw-mask-blur,blur(16px));-webkit-backdrop-filter:var(--dsw-mask-blur,blur(16px))}.dsham_modalDialog{position:relative;display:flex;flex-direction:column;gap:12px;box-sizing:border-box;max-width:calc(100vw - 48px);max-height:min(85vh,760px);padding:22px 24px 20px;overflow:hidden;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.2));border-radius:var(--dsw-radius-panel,28px);background-color:var(--dsw-alias-surface-overlay,var(--dsw-alias-bg-base,Canvas));background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-surface-overlay,Canvas));backdrop-filter:var(--dsw-menu-backdrop-filter,blur(40px) saturate(150%));-webkit-backdrop-filter:var(--dsw-menu-backdrop-filter,blur(40px) saturate(150%));color:var(--dsw-alias-label-primary);box-shadow:var(--dsw-elevation-prominent,0 16px 40px rgb(0 0 0 / 24%))}.dsham_modalHeader{display:flex;align-items:center;justify-content:space-between;gap:12px;flex:none}.dsham_modalHeader h2,.dsham_modalDialog h2{margin:0;font-size:16px;line-height:24px;font-weight:600;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:0}.dsham_modalClose{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;width:28px;height:28px;padding:0;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;flex:none;transition:background-color .15s ease,color .15s ease}.dsham_modalClose:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}.dsham_modalClose svg{display:block;width:14px;height:14px}.dsham_modalDialog>p{margin:0;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px}.dsham_modalBody{display:flex;flex-direction:column;gap:12px;flex:1 1 auto;min-height:0;overflow:auto;overscroll-behavior:contain}.dsham_modalFooter{display:flex;flex:none;align-items:center;justify-content:flex-end;gap:8px}.dsham_modalWide{width:min(900px,calc(100vw - 48px))!important;max-height:min(88vh,820px)!important}.dsham_modalWide .dsham_modalBody{overflow:hidden}.dsham_modalWide .dsham_previewMessages{max-height:none;flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain}.dsham_modalBody [role=\"status\"]{display:grid;gap:8px;font-size:12px;color:var(--dsw-alias-label-secondary)}.dsham_modalBody progress{width:100%}";
		ensurePluginStyle("dsh-archive-manager/Modal.css", ARCHIVE_MODAL_CSS);
		/** 侧边栏行内就地确认卡片样式：完全对齐官方原生 MenuSurface 材质与无箭头悬浮设计 */
		const SIDEBAR_POPOVER_CSS = ".dsham_sidebarCardRoot{position:fixed;inset:0;z-index:1200;pointer-events:none}.dsham_sidebarCardBackdrop{position:fixed;inset:0;pointer-events:auto;background:transparent}.dsham_sidebarCard{position:fixed;pointer-events:auto;box-sizing:border-box;width:290px;max-height:calc(100vh - 32px);overflow-y:auto;padding:16px 18px 14px;border-radius:var(--dsw-radius-lg,14px);background:var(--dsw-menu-surface-fill);backdrop-filter:var(--dsw-menu-backdrop-filter,blur(40px) saturate(150%));-webkit-backdrop-filter:var(--dsw-menu-backdrop-filter,blur(40px) saturate(150%));border:none;box-shadow:var(--dsw-elevation-prominent);color:var(--dsw-alias-label-primary);display:flex;flex-direction:column;gap:8px}.dsham_sidebarCardTitle{margin:0;font-size:14px;font-weight:600;line-height:20px;color:var(--dsw-alias-label-primary)}.dsham_sidebarCardDesc{margin:0;font-size:13px;line-height:18px;color:var(--dsw-alias-label-secondary)}.dsham_sidebarCardError{margin-top:2px;font-size:12px;line-height:16px;color:var(--dsw-alias-state-error-primary,#ef7272);white-space:pre-line}.dsham_sidebarCardFooter{display:flex;align-items:center;justify-content:flex-end;gap:8px;margin-top:10px}.dsham_sidebarCardBtn{border:none;background:transparent;padding:5px 12px;border-radius:var(--dsw-radius-sm,6px);font:inherit;font-size:13px;font-weight:500;line-height:18px;cursor:pointer;transition:background-color .15s ease,opacity .15s ease}.dsham_sidebarCardBtnCancel{color:var(--dsw-alias-label-primary)}.dsham_sidebarCardBtnCancel:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}.dsham_sidebarCardBtnDanger{color:var(--dsw-alias-state-error-primary,#ef7272)}.dsham_sidebarCardBtnDanger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger,#f25a5a26)}.dsham_sidebarCardBtn:disabled{opacity:.4;cursor:default}";
		ensurePluginStyle("dsh-archive-manager/SidebarPopover.css", SIDEBAR_POPOVER_CSS);
		/**
		 * 移动会话二级悬浮菜单样式：容器本身交给宿主 MenuSurface 原语（材质、毛玻璃、锚点与 macOS 底衬都由宿主负责），
		 * 这里只补定位、滚动方式与无 MenuItemButton 时的回退按钮样式，避免自绘材质与宿主主题脱节。
		 */
		const MOVE_SUBMENU_CSS = `.dsham_moveSessionWrap{position:relative}
.dsham_moveSubmenu{position:fixed;z-index:1100;min-width:160px;max-width:280px;box-sizing:border-box;overflow-y:auto;overscroll-behavior:contain;padding:4px;display:flex;flex-direction:column;gap:0;border:none;border-radius:var(--dsw-radius-lg,14px);box-shadow:var(--dsw-elevation-prominent,0 6px 20px rgba(0,0,0,.45));color:var(--dsw-alias-label-primary,#ededed);isolation:isolate}
.dsham_moveSubmenu::before{content:'';position:absolute;top:0;bottom:0;left:-6px;width:8px}
.dsham_moveSubmenu[data-dsham-side="left"]::before{left:auto;right:-6px}
.dsham_moveSubmenu::-webkit-scrollbar{width:0px;height:0px;display:none}
.dsham_moveSubmenu{scrollbar-width:none;-ms-overflow-style:none}
.dsham_moveSubmenuEmpty{padding:8px 10px;font-size:12px;color:var(--dsw-alias-label-tertiary,#888)}`;
		ensurePluginStyle("dsh-archive-manager/MoveSubmenu.css", MOVE_SUBMENU_CSS);
		/** 工作区右键菜单：归档工作区与官方删除工作区紧贴在同一区域，消除两者之间的分割线 */
		const WORKSPACE_MENU_GROUP_CSS = "div:has([data-dsham-archive-icon]) + div[role=\"separator\"],div:has([data-dsham-archive-icon]) + div[class*=\"separator\"],div:has(svg[data-dsham-archive-icon]) + div[role=\"separator\"],div:has(svg[data-dsham-archive-icon]) + [class*=\"separator\"]{display:none!important}";
		ensurePluginStyle("dsh-archive-manager/WorkspaceMenuGroup.css", WORKSPACE_MENU_GROUP_CSS);
		/**
		 * 收藏星住在一个**独立容器**里，容器紧跟在宿主的前导格（`_slot`，状态点/定时标记）之后：
		 * 前导格永远是 16px，所以容器的起点恒定，不管格子里是空的还是转圈图标，星的位置都不变。
		 * 未收藏且未悬停时容器 `display:none`（不占任何宽度）；已收藏或悬停本行时容器出现，
		 * 星在里面 16×16 命中区 / 14px 图标，两种状态同一个元素。
		 */
		/** 星形路径：DOM 注入、菜单行克隆和 React 菜单项共用一份，避免三处漂移。 */
		const STAR_PATH = "M8 1.75l1.934 3.918 4.324.628-3.129 3.05.738 4.306L8 11.618l-3.867 2.034.738-4.306-3.129-3.05 4.324-.628L8 1.75z";
		/**
		 * 星标 SVG 字符串。
		 * @param filled - 已收藏为实心，否则描边。
		 * @returns 14×14 的 svg 标记。
		 */
		function starSvg(filled: boolean): string {
			return filled
				? '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="' + STAR_PATH + '"/></svg>'
				: '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" aria-hidden="true"><path d="' + STAR_PATH + '"/></svg>';
		}
		/**
		 * 检测会话前导插槽内是否包含非空闲的活跃状态指示器（如运行中 spinner 或审批警告点）。
		 * 宿主在 primaryStatus.state !== "idle" 时会在前导格渲染带 [data-state] 属性的 StateDot。
		 */
		function resolveRowHasStatus(cell: Element | null): boolean {
			return Boolean(cell?.querySelector("[data-state]"));
		}
		const ROW_FAVORITE_BASE_CSS = "[data-row-key^='session:']{position:relative}"
			+ ".dsham_starSlot{display:none;position:absolute;left:calc(8px + var(--dsh-workspace-indent,0px));inset-inline-start:calc(8px + var(--dsh-workspace-indent,0px));top:50%;transform:translateY(-50%);align-items:center;justify-content:center;box-sizing:border-box;width:16px;height:20px;z-index:1;pointer-events:none}"
			+ ".dsham_starSlot[data-favorited='true']{display:inline-flex;pointer-events:auto}"
			+ "[data-row-key^='session:'][data-dsham-favorited='true']:not([data-dsham-has-status='true'])>span:first-child:not(:has([data-state])){opacity:0}"
			+ "[data-row-key^='session:'][data-dsham-has-status='true']>span:first-child,[data-row-key^='session:']>span:first-child:has([data-state]){opacity:1}"
			+ "[data-row-key^='session:'][data-dsham-has-status='true'] .dsham_starSlot,[data-row-key^='session:']:has(>span:first-child [data-state]) .dsham_starSlot{width:10px;height:10px;top:auto;bottom:3px;left:calc(15px + var(--dsh-workspace-indent,0px));inset-inline-start:calc(15px + var(--dsh-workspace-indent,0px));transform:none}"
			+ "[data-row-key^='session:'][data-dsham-has-status='true'] .dsham_rowStar,[data-row-key^='session:']:has(>span:first-child [data-state]) .dsham_rowStar{width:10px;height:10px}"
			+ "[data-row-key^='session:'][data-dsham-has-status='true'] .dsham_rowStar svg,[data-row-key^='session:']:has(>span:first-child [data-state]) .dsham_rowStar svg{width:10px;height:10px;filter:drop-shadow(0 0 1px rgba(0,0,0,0.85))}"
			+ ".dsham_rowStar{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;width:16px;height:16px;padding:0;border:0;background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer;flex:none;border-radius:var(--dsw-radius-xs,4px)}"
			+ ".dsham_starSlot[data-favorited='true'] .dsham_rowStar{color:#e8b931}"
			+ ".dsham_rowStar svg{display:block;width:16px;height:16px;flex:none}";
		const ROW_FAVORITE_HOVER_CSS = "[data-row-key^='session:']:hover .dsham_starSlot{display:inline-flex;pointer-events:auto}"
			+ "[data-row-key^='session:']:hover>span:first-child:not(:has([data-state])){opacity:0}";
		ensurePluginStyle("dsh-archive-manager/RowFavorite.css", ROW_FAVORITE_BASE_CSS);
		/**
		 * 主界面「只看收藏」筛选：官方视图选项菜单是一份普通数组、没有插槽，
		 * 所以沿用本插件既有的 DOM 做法——按文案找到「仅显示已归档」那一行后克隆它，
		 * 插入一行自己的开关；列表侧只给非收藏行打隐藏属性，不改任何数据。
		 */
		const WORKSPACE_FAVORITES_ONLY_KEY = "dsh-archive-manager:workspace-favorites-only";
		const FAVORITES_HIDDEN_ATTR = "data-dsham-favorites-hidden";
		const FAVORITES_ONLY_MARKER = "data-dsham-favorites-only";
		const ROW_STAR_CLASS = "dsham_rowStar";
		const ROW_STAR_SLOT_CLASS = "dsham_starSlot";
		/** 官方 onlyArchived 行的全部 8 门语言文案，用来在视图选项菜单里定位筛选分组。 */
		const ONLY_ARCHIVED_TEXTS = [
			"仅显示已归档",
			"Archived only",
			"アーカイブのみ",
			"Sólo archivado",
			"Archivé uniquement",
			"Nur archiviert",
			"Только в архиве",
			"Somente arquivado",
			"Только архивные"
		];
		/** 工作区右键「筛选会话」二级菜单的跟随全局文案（各语言），用于排除右键/子菜单 */
		const FOLLOW_GLOBAL_TEXTS = [
			"跟随全局",
			"Follow global",
			"跟隨全域",
			"跟隨全局",
			"全体に従う",
			"Global folgen",
			"Suivre le global",
			"Seguir global",
			"Следовать глобальным"
		];
		const FAVORITES_FILTER_CSS = "[data-dsham-favorites-hidden='true']{display:none!important}" + "button[data-dsham-favorites-only='true'][data-active='true']::after{content:\"\\2713\";margin-left:auto;padding-left:12px;font-size:12px;line-height:1;color:var(--dsw-alias-state-business-primary,#3b82f6)}";
		ensurePluginStyle("dsh-archive-manager/FavoritesFilter.css", FAVORITES_FILTER_CSS);
		function readWorkspaceFavoritesOnly(): boolean {
			try { return window.localStorage.getItem(WORKSPACE_FAVORITES_ONLY_KEY) === "1"; }
			catch { return false; }
		}
		function writeWorkspaceFavoritesOnly(value: boolean) {
			try { window.localStorage.setItem(WORKSPACE_FAVORITES_ONLY_KEY, value ? "1" : "0"); }
			catch { /* 隐私模式下 localStorage 不可写：筛选只在本次会话生效。 */ }
		}
		/**
		 * 计算侧栏行在「只看收藏」下的可见性。空白占位会话（新会话行）不参与收藏，
		 * 但保留可见，否则打开筛选后连新建入口都没了。
		 * @param rows - 按 DOM 顺序排列的 `data-row-key` 值。
		 * @param options - 收藏集合与当前会话摘要。
		 * @returns 与 rows 等长的可见性数组。
		 */
		function favoritesOnlyVisibility(rows: readonly string[], options: { favorites: ReadonlySet<string>; sessions?: Record<string, { blank?: boolean } | undefined>; groupHasFavorite?: (groupKey: string) => boolean }): boolean[] {
			const visibleSession = (sessionId: string) => options.favorites.has(sessionId) || options.sessions?.[sessionId]?.blank === true;
			const groupHasVisible = new Map<string, boolean>();
			let currentGroup: string | null = null;
			for (const key of rows) {
				if (key.startsWith("workspace:")) {
					currentGroup = key;
					groupHasVisible.set(key, false);
					continue;
				}
				if (key.startsWith("session:") && currentGroup !== null && visibleSession(key.slice("session:".length))) groupHasVisible.set(currentGroup, true);
			}
			return rows.map((key) => {
				if (key.startsWith("session:")) return visibleSession(key.slice("session:".length));
				if (key.startsWith("workspace:")) return groupHasVisible.get(key) === true || options.groupHasFavorite?.(key.slice("workspace:".length)) === true;
				// 溢出项（展开其余 N 个）会重新露出被筛掉的会话，筛选期间一律收起。
				if (key.startsWith("overflow:")) return false;
				return true;
			});
		}
		/**
		 * 折叠组里的收藏可能还没渲染成行，用工作区快照判断「这一组里有没有收藏」。
		 * @param favorites - 当前收藏集合。
		 * @param items - 工作区快照（含各自的 sessionIds）。
		 * @returns 判断分组键（workspaceId 或 `ungrouped`）是否含收藏。
		 */
		function favoriteGroupPredicate(favorites: ReadonlySet<string>, items: readonly ClientWorkspace[]): (groupKey: string) => boolean {
			const withFavorite = new Map<string, boolean>();
			const grouped = new Set<string>();
			for (const workspace of items) {
				let found = false;
				for (const sessionId of workspace.sessionIds) {
					grouped.add(sessionId);
					if (favorites.has(sessionId)) found = true;
				}
				withFavorite.set(workspace.workspaceId, found);
			}
			let ungrouped = false;
			for (const sessionId of favorites) if (!grouped.has(sessionId)) { ungrouped = true; break; }
			return (groupKey) => (groupKey === "" || groupKey === "ungrouped") ? ungrouped : withFavorite.get(groupKey) === true;
		}
		/**
		 * 主界面「只看收藏」：在官方「视图选项 → 筛选会话」里插入一行开关，打开后
		 * 侧栏只保留收藏的会话（空白的新会话占位仍然可见）。筛选只改 DOM 可见性，
		 * 不动会话、不动归档集合，关掉开关立刻还原。
		 * @param ctx - 客户端根上下文（读会话摘要、订阅列表变更）。
		 * @param favoriteRow - 共享收藏存储。
		 * @param t - 本插件命名空间的文案。
		 * @returns 开关状态、订阅与销毁句柄。
		 */
		function setupWorkspaceFavoritesOnly(ctx: ClientContext, favoriteRow: FavoriteRowStore, translate: () => Translate, getStarMode?: () => FavoriteStarMode | boolean, isArchivedWorkspace?: (workspaceId: string) => boolean) {
			const noop = {
				dispose: () => {},
				setFavoriteStarEnabled: (_: boolean) => {},
				isFavoriteStarEnabled: () => true,
				setFavoriteStarMode: (_: FavoriteStarMode) => {},
				getFavoriteStarMode: () => "all" as FavoriteStarMode,
			};
			if (typeof document === "undefined" || typeof document.addEventListener !== "function" || typeof MutationObserver === "undefined") return noop;
			let enabled = readWorkspaceFavoritesOnly();
			const resolveStarMode = (val: unknown): FavoriteStarMode => {
				if (val === "all" || val === "favorites" || val === "none") return val;
				if (val === false) return "none";
				return "all";
			};
			let starMode: FavoriteStarMode = typeof getStarMode === "function" ? resolveStarMode(getStarMode()) : "all";
			let disposed = false;
			let passQueued = false;
			const updateStarStyle = () => {
				if (starMode === "all") {
					ensurePluginStyle("dsh-archive-manager/RowFavorite.css", ROW_FAVORITE_BASE_CSS + ROW_FAVORITE_HOVER_CSS);
				} else if (starMode === "favorites") {
					ensurePluginStyle("dsh-archive-manager/RowFavorite.css", ROW_FAVORITE_BASE_CSS);
				} else {
					removePluginStyle("dsh-archive-manager/RowFavorite.css");
				}
			};
			updateStarStyle();
			const onStarToggle = (event: Event) => {
				const custom = event as CustomEvent<{ mode?: FavoriteStarMode; enabled?: boolean }>;
				if (custom?.detail?.mode === "all" || custom?.detail?.mode === "favorites" || custom?.detail?.mode === "none") {
					starMode = custom.detail.mode;
				} else if (typeof custom?.detail?.enabled === "boolean") {
					starMode = custom.detail.enabled ? "all" : "none";
				} else if (typeof getStarMode === "function") {
					starMode = resolveStarMode(getStarMode());
				}
				updateStarStyle();
				schedulePass();
			};
			if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
				window.addEventListener("dsham-favorite-star-toggle", onStarToggle);
			}
			/** 每次筛选最多点开多少组折叠：点一次宿主只展开 5 条，超大组需要多轮，这里兜住失控。 */
			let expansionClicks = 0;
			const MAX_EXPANSION_CLICKS = 200;
			/** 上一次展开尝试；下一次渲染没多出行就说明宿主没展开，别再点同一组。 */
			let lastExpansion: { key: string; rows: number } | null = null;
			const stalledGroups = /* @__PURE__ */ new Set<string>();
			/**
			 * 星标放在宿主前导格之后的独立容器里：前导格恒为 16px，所以容器起点固定，
			 * 格子里有转圈图标/状态点也不会让星标左右移动。未收藏且未悬停时容器不渲染（零占位），
			 * 已收藏或悬停本行时容器出现，星在里面常驻，尺寸始终一致。
			 */
			const ensureRowStars = (rows: readonly HTMLElement[]) => {
				if (starMode === "none") {
					for (const row of rows) {
						const holder = Array.from(row.children).find((child): child is HTMLElement => child.classList.contains(ROW_STAR_SLOT_CLASS));
						holder?.remove();
						row.removeAttribute("data-dsham-favorited");
						row.removeAttribute("data-dsham-has-status");
					}
					return;
				}
				const snapshot = favoriteRow.getSnapshot();
				for (const row of rows) {
					const key = row.getAttribute("data-row-key") ?? "";
					if (!key.startsWith("session:")) continue;
					const sessionId = key.slice("session:".length);
					let holder = Array.from(row.children).find((child): child is HTMLElement => child.classList.contains(ROW_STAR_SLOT_CLASS)) ?? null;
					const cell = Array.from(row.children).find((child) => child.tagName === "SPAN" && Array.from(child.classList).some((name) => name === "slot" || name.endsWith("_slot"))) ?? null;
					if (cell === null) {
						holder?.remove();
						row.removeAttribute("data-dsham-favorited");
						row.removeAttribute("data-dsham-has-status");
						continue;
					}
					if (!snapshot.ready) {
						holder?.remove();
						row.removeAttribute("data-dsham-favorited");
						row.removeAttribute("data-dsham-has-status");
						continue;
					}
					const favorited = snapshot.ids.has(sessionId);
					if (starMode === "favorites" && !favorited) {
						holder?.remove();
						row.removeAttribute("data-dsham-favorited");
						row.removeAttribute("data-dsham-has-status");
						continue;
					}
					if (holder !== null && (holder.parentElement !== row || holder.nextElementSibling !== null)) {
						row.appendChild(holder);
					}
					if (holder === null) {
						holder = document.createElement("span");
						holder.className = ROW_STAR_SLOT_CLASS;
						row.appendChild(holder);
					}
					holder.dataset.sessionId = sessionId;
					const hasStatus = resolveRowHasStatus(cell);
					if (hasStatus) row.setAttribute("data-dsham-has-status", "true");
					else row.removeAttribute("data-dsham-has-status");
					let star = holder.querySelector<HTMLButtonElement>("." + ROW_STAR_CLASS);
					if (star === null) {
						star = document.createElement("button");
						star.type = "button";
						star.className = ROW_STAR_CLASS;
						star.addEventListener("click", (event) => {
							event.preventDefault();
							event.stopPropagation();
							void favoriteRow.toggle(holder?.dataset.sessionId ?? "");
						});
						holder.appendChild(star);
					}
					if (favorited) row.setAttribute("data-dsham-favorited", "true");
					else row.removeAttribute("data-dsham-favorited");
					if (holder.dataset.favorited === String(favorited)) continue;
					const label = translate()(favorited ? "organizer.unfavorite" : "organizer.favorite");
					holder.dataset.favorited = String(favorited);
					star.setAttribute("aria-pressed", String(favorited));
					star.setAttribute("aria-label", label);
					star.title = label;
					star.innerHTML = starSvg(favorited);
				}
			};
			const applyVisibility = (rows: readonly HTMLElement[]) => {
				const snapshot = favoriteRow.getSnapshot();
				if (!enabled || !snapshot.ready) {
					for (const row of rows) if (row.hasAttribute(FAVORITES_HIDDEN_ATTR)) row.removeAttribute(FAVORITES_HIDDEN_ATTR);
					expansionClicks = 0;
					lastExpansion = null;
					stalledGroups.clear();
					return;
				}
				const keys = rows.map((row) => row.getAttribute("data-row-key") ?? "");
				// 折叠组里的收藏可能还没渲染成行：用快照补一次分组判定，避免误判整组为空。
				const groupHasFavorite = favoriteGroupPredicate(snapshot.ids, ctx.workspaces.list?.getSnapshot?.()?.items ?? []);
				const visible = favoritesOnlyVisibility(keys, {
					favorites: snapshot.ids,
					sessions: ctx.sessions.list?.getSnapshot?.()?.byId,
					groupHasFavorite
				});
				// 折叠会吞掉「第 6 条以后」的收藏：先点开这一组的溢出按钮，再隐藏非收藏行。
				if (lastExpansion !== null) {
					if (rows.length <= lastExpansion.rows) stalledGroups.add(lastExpansion.key);
					lastExpansion = null;
				}
				let expanding = false;
				if (expansionClicks < MAX_EXPANSION_CLICKS) {
					for (let index = 0; index < rows.length; index += 1) {
						const row = rows[index];
						const key = keys[index];
						if (!key.startsWith("overflow:") || row.getAttribute("aria-expanded") !== "false") continue;
						const groupKey = key.slice("overflow:".length);
						if (stalledGroups.has(groupKey) || isArchivedWorkspace?.(groupKey) || !groupHasFavorite(groupKey)) continue;
						try {
							(row as HTMLButtonElement).click();
							expansionClicks += 1;
							lastExpansion = { key: groupKey, rows: rows.length };
							expanding = true;
						}
						catch (reason) { console.warn("archive-manager: favorites-only expand failed", reason); }
						break;
					}
				}
				for (let index = 0; index < rows.length; index += 1) {
					const row = rows[index];
					if (visible[index]) {
						if (row.hasAttribute(FAVORITES_HIDDEN_ATTR)) row.removeAttribute(FAVORITES_HIDDEN_ATTR);
					}
					else row.setAttribute(FAVORITES_HIDDEN_ATTR, "true");
				}
				if (expanding) schedulePass();
			};
			const isContextMenuOrSubmenu = (menu: HTMLElement): boolean => {
				if (typeof menu.matches === "function" && menu.matches('[data-context-menu], [data-contextual]')) return true;
				if (menu.hasAttribute("data-context-menu") || menu.hasAttribute("data-contextual")) return true;
				if (Boolean(menu.closest?.('[data-context-menu], [data-contextual]'))) return true;
				if (menu.hasAttribute("data-submenu-layout")) return true;
				if (typeof menu.style?.getPropertyValue === "function" && menu.style.getPropertyValue("--dsh-submenu-parent") !== "") return true;
				if (/(?:^|\s|_)submenu(?:$|\s|_)/i.test(menu.className)) return true;
				if (Boolean(menu.parentElement?.closest?.('[role="menu"]'))) return true;
				if (Boolean(menu.querySelector?.("button[data-menu-back]"))) return true;
				const hasFollowGlobal = Array.from(menu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')).some((btn) => {
					const text = btn.textContent ?? "";
					return FOLLOW_GLOBAL_TEXTS.some((item) => text.includes(item));
				});
				if (hasFollowGlobal) return true;
				return false;
			};
			const buildMenuRow = (anchor: HTMLButtonElement): HTMLDivElement | null => {
				const wrap = anchor.parentElement;
				if (wrap === null || wrap.getAttribute("role") === "menu" || wrap.getAttribute("role") === "menubar") return null;
				const clone = wrap.cloneNode(true) as HTMLDivElement;
				const button = clone.querySelector<HTMLButtonElement>('button[role="menuitem"]');
				if (button === null) return null;
				const spans = Array.from(button.querySelectorAll<HTMLElement>("span"));
				const icon = spans[0] ?? null;
				const label = spans[spans.length - 1] ?? null;
				if (icon !== null) icon.innerHTML = starSvg(false);
				if (label !== null) label.textContent = translate()("organizer.favoritesOnly");
				// 宿主的勾选图标是 CSS Module 类名，克隆不到就用自己的 ::after 勾号。
				for (const svg of Array.from(button.querySelectorAll("svg"))) if (svg.closest("span") === null) svg.remove();
				button.setAttribute(FAVORITES_ONLY_MARKER, "true");
				button.setAttribute("role", "menuitemcheckbox");
				button.dataset.active = String(enabled);
				button.setAttribute("aria-checked", String(enabled));
				button.setAttribute("aria-label", translate()("organizer.favoritesOnly"));
				button.onclick = (event: MouseEvent) => {
					event.preventDefault();
					event.stopPropagation();
					toggle();
					document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
				};
				return clone;
			};
			const injectMenuRows = () => {
				if (disposed) return;
				for (const button of Array.from(document.querySelectorAll<HTMLButtonElement>("button[" + FAVORITES_ONLY_MARKER + "]"))) {
					// 菜单没关就走完一轮时，桌面上的勾选也要跟上当前状态。
					button.dataset.active = String(enabled);
					button.setAttribute("aria-checked", String(enabled));
				}
				for (const menu of Array.from(document.querySelectorAll<HTMLElement>('[role="menu"]'))) {
					if (isContextMenuOrSubmenu(menu)) continue;
					const anchor = Array.from(menu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')).find((item) => {
						if (item.closest?.('[role="menu"]') !== menu) return false;
						const text = item.textContent ?? "";
						return ONLY_ARCHIVED_TEXTS.some((target) => text.includes(target));
					});
					if (anchor === undefined) continue;
					if (menu.querySelector("[" + FAVORITES_ONLY_MARKER + "]") !== null) continue;
					const wrap = anchor.parentElement;
					if (wrap === null || wrap === menu || wrap.getAttribute("role") === "menu" || wrap.getAttribute("role") === "menubar") continue;
					if (wrap.parentElement === null || (typeof menu.contains === "function" && !menu.contains(wrap.parentElement))) continue;
					const row = buildMenuRow(anchor);
					if (row !== null) wrap.parentElement?.insertBefore(row, wrap.nextSibling);
				}
			};
			let passTimer: ReturnType<typeof setTimeout> | null = null;
			let passRaf: number | null = null;
			const schedulePass = () => {
				if (passQueued || disposed) return;
				passQueued = true;
				const run = () => {
					passQueued = false;
					passTimer = null;
					passRaf = null;
					if (disposed || typeof document === "undefined") return;
					const rows = Array.from(document.querySelectorAll<HTMLElement>("[data-row-key]"));
					injectMenuRows();
					ensureRowStars(rows);
					applyVisibility(rows);
					if (!favoriteRow.getSnapshot().ready) scheduleRetry();
				};
				if (typeof requestAnimationFrame === "function") passRaf = requestAnimationFrame(run);
				else passTimer = setTimeout(run, 16);
			};
			const toggle = () => {
				enabled = !enabled;
				retriesLeft = 20;
				retriesExhaustedWarned = false;
				expansionClicks = 0;
				lastExpansion = null;
				stalledGroups.clear();
				writeWorkspaceFavoritesOnly(enabled);
				schedulePass();
			};
			/** 客户端启动时 remote 还没挂上，第一次读收藏会失败：稍后重试，别把空集合当成结果。 */
			let retryTimer: ReturnType<typeof setTimeout> | null = null;
			let retriesLeft = 20;
			let retriesExhaustedWarned = false;
			const scheduleRetry = () => {
				if (retryTimer !== null || disposed) return;
				if (retriesLeft <= 0) {
					if (!retriesExhaustedWarned && !favoriteRow.getSnapshot().ready) {
						retriesExhaustedWarned = true;
						console.warn("archive-manager: favorites failed to initialize after retries; remote service remained unavailable");
					}
					return;
				}
				retriesLeft -= 1;
				retryTimer = setTimeout(() => {
					retryTimer = null;
					void favoriteRow.ensure(true);
					schedulePass();
				}, 600);
			};
			const observer = observeBodyMutations('[data-row-key], [role="menu"]', schedulePass);
			// 行组件挂载前就把收藏读进来，避免开关先出现、列表还是空状态。
			favoriteRow.ensure().catch(() => {});
			const unsubscribers = [
				favoriteRow.subscribe(() => schedulePass()),
				typeof ctx.sessions.list?.subscribe === "function" ? ctx.sessions.list.subscribe(() => schedulePass()) : null,
				typeof ctx.workspaces.list?.subscribe === "function" ? ctx.workspaces.list.subscribe(() => schedulePass()) : null
			].filter((unsubscribe): unsubscribe is () => void => typeof unsubscribe === "function");
			schedulePass();
			return {
				dispose() {
					disposed = true;
					if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
						window.removeEventListener("dsham-favorite-star-toggle", onStarToggle);
					}
					observer.disconnect();
					for (const unsubscribe of unsubscribers) unsubscribe();
					for (const row of Array.from(document.querySelectorAll<HTMLElement>("[" + FAVORITES_HIDDEN_ATTR + "]"))) row.removeAttribute(FAVORITES_HIDDEN_ATTR);
					for (const button of Array.from(document.querySelectorAll<HTMLElement>("[" + FAVORITES_ONLY_MARKER + "]"))) button.parentElement?.remove();
					for (const star of Array.from(document.querySelectorAll<HTMLElement>("." + ROW_STAR_SLOT_CLASS))) star.remove();
					for (const row of Array.from(document.querySelectorAll<HTMLElement>("[data-dsham-favorited]"))) row.removeAttribute("data-dsham-favorited");
					for (const row of Array.from(document.querySelectorAll<HTMLElement>("[data-dsham-has-status]"))) row.removeAttribute("data-dsham-has-status");
					if (passTimer !== null) { clearTimeout(passTimer); passTimer = null; }
					if (passRaf !== null && typeof cancelAnimationFrame === "function") { cancelAnimationFrame(passRaf); passRaf = null; }
					if (retryTimer !== null) { clearTimeout(retryTimer); retryTimer = null; }
				},
				setFavoriteStarEnabled(next: boolean) {
					starMode = next ? "all" : "none";
					updateStarStyle();
					schedulePass();
				},
				isFavoriteStarEnabled: () => starMode !== "none",
				setFavoriteStarMode(next: FavoriteStarMode) {
					starMode = next;
					updateStarStyle();
					schedulePass();
				},
				getFavoriteStarMode: () => starMode,
			};
		}
		/** 收藏集合在客户端只保留一份：主界面星标、归档面板和批量操作读的是同一份状态。 */
		interface FavoriteRowState {
			ready: boolean;
			ids: ReadonlySet<string>;
			pending: ReadonlySet<string>;
		}
		interface FavoriteRowApi {
			favoriteSessions(): Promise<{ favoriteSessionIds: string[] }>;
			setSessionFavorite(input: { sessionId: string; favorite: boolean }): Promise<{ favoriteSessionIds: string[] }>;
		}
		function isServiceUnavailableReason(reason: unknown): boolean {
			if (reason && typeof reason === "object" && "code" in reason && (reason as { code: unknown }).code === "SERVICE_UNAVAILABLE") return true;
			const msg = reason instanceof Error ? reason.message : String(reason);
			return msg.includes("尚未就绪") || msg.includes("service.unavailable") || msg.toLowerCase().includes("not ready") || msg.toLowerCase().includes("unavailable");
		}
		interface FavoriteRowStore {
			bind(api: FavoriteRowApi): void;
			subscribe(listener: () => void): () => void;
			getSnapshot(): FavoriteRowState;
			ensure(force?: boolean): Promise<void>;
			adopt(favoriteSessionIds: readonly string[]): void;
			toggle(sessionId: string): Promise<void>;
		}
		/**
		 * 主界面星标与归档面板共用的收藏存储：一次读取、乐观写入、失败回滚。
		 * 写入永远走归档管理器自己的 favoriteSessions / setSessionFavorite 接口，
		 * 不新开收藏来源，也不改宿主的 workspaceRegistry。
		 * @returns 可绑定接口、可订阅的收藏存储。
		 */
		function createFavoriteRowStore(): FavoriteRowStore {
			let api: FavoriteRowApi | undefined;
			let state: FavoriteRowState = { ready: false, ids: /* @__PURE__ */ new Set<string>(), pending: /* @__PURE__ */ new Set<string>() };
			let loading: Promise<void> | undefined;
			/** 读取失败后的退避时间点：remote 挂载前的一次失败不能永久锁死收藏状态。 */
			let retryAt = 0;
			const listeners = /* @__PURE__ */ new Set<() => void>();
			const publish = (next: FavoriteRowState) => {
				state = next;
				for (const listener of listeners) {
					try { listener(); }
					catch (reason) { console.warn("archive-manager: favorite listener failed", reason); }
				}
			};
			const adopt = (favoriteSessionIds: readonly string[], settledSessionId?: string) => {
				const nextIds = new Set(favoriteSessionIds);
				// 如果当前还有正在飞行中的其他 pending 操作，保持其乐观状态叠加在服务端结果上
				for (const pendingId of state.pending) {
					if (pendingId === settledSessionId) continue;
					if (state.ids.has(pendingId)) nextIds.add(pendingId);
					else nextIds.delete(pendingId);
				}
				const nextPending = new Set(state.pending);
				if (settledSessionId !== undefined) {
					nextPending.delete(settledSessionId);
				} else if (state.pending.size === 0) {
					nextPending.clear();
				}
				const sameIds = state.ids.size === nextIds.size && [...nextIds].every((id) => state.ids.has(id));
				const samePending = state.pending.size === nextPending.size && [...nextPending].every((id) => state.pending.has(id));
				if (sameIds && samePending && state.ready) return;
				publish({ ready: true, ids: nextIds, pending: nextPending });
			};
			const store: FavoriteRowStore = {
				bind(next) { api = next; },
				subscribe(listener) {
					listeners.add(listener);
					return () => { listeners.delete(listener); };
				},
				getSnapshot: () => state,
				adopt: (favoriteSessionIds) => adopt(favoriteSessionIds),
				ensure(force?: boolean) {
					if (api === undefined || state.ready) return Promise.resolve();
					if (loading !== undefined) {
						if (!force) return loading;
						return loading.catch(() => {}).then(() => {
							if (state.ready) return;
							return store.ensure(true);
						});
					}
					if (force) retryAt = 0;
					if (Date.now() < retryAt) return Promise.resolve();
					loading = api.favoriteSessions().then((value) => { adopt(value.favoriteSessionIds); }).catch((reason) => {
						// 客户端启动时 remote 往往还没挂上：这次失败不能当成「没有收藏」，保持未就绪等待重试。
						retryAt = Date.now() + 600;
						if (!isServiceUnavailableReason(reason)) {
							console.warn("archive-manager: load favorites failed, will retry", reason);
						}
					}).finally(() => { loading = undefined; });
					return loading;
				},
				async toggle(sessionId) {
					if (api === undefined || !state.ready || state.pending.has(sessionId)) return;
					const wasFavorite = state.ids.has(sessionId);
					const favorite = !wasFavorite;
					const optimistic = new Set(state.ids);
					if (favorite) optimistic.add(sessionId);
					else optimistic.delete(sessionId);
					const pending = new Set(state.pending);
					pending.add(sessionId);
					publish({ ready: true, ids: optimistic, pending });
					try {
						const value = await api.setSessionFavorite({ sessionId, favorite });
						if (!Array.isArray(value?.favoriteSessionIds)) throw new TypeError("favorite response is missing favoriteSessionIds");
						adopt(value.favoriteSessionIds, sessionId);
					} catch (reason) {
						console.warn("archive-manager: sidebar favorite toggle failed", reason);
						// 差量反向回滚：只针对当前失败的 sessionId 回滚为 wasFavorite，不冲掉并发的其他成功项
						const nextIds = new Set(state.ids);
						if (wasFavorite) nextIds.add(sessionId);
						else nextIds.delete(sessionId);
						const settled = new Set(state.pending);
						settled.delete(sessionId);
						publish({ ready: true, ids: nextIds, pending: settled });
					}
				}
			};
			return store;
		}
		//#endregion
		/** GitHub 品牌标识未由宿主图标库提供，内联以保持离线可用和主题适配。 */
		function GithubMark16() {
			return (0, react_jsx_runtime.jsx)("svg", { viewBox: "0 0 16 16", width: 16, height: 16, "aria-hidden": true, focusable: "false", children: (0, react_jsx_runtime.jsx)("path", { fill: "currentColor", d: "M8 0a8 8 0 0 0-2.53 15.59c.4.074.547-.173.547-.385 0-.19-.007-.693-.01-1.36-2.226.484-2.695-1.073-2.695-1.073-.364-.924-.89-1.17-.89-1.17-.726-.496.055-.486.055-.486.803.056 1.225.824 1.225.824.714 1.223 1.872.87 2.328.665.072-.517.28-.87.508-1.07-1.777-.202-3.645-.888-3.645-3.956 0-.874.31-1.588.823-2.148-.083-.202-.357-1.017.078-2.12 0 0 .672-.215 2.2.82A7.65 7.65 0 0 1 8 4.8c.68.003 1.365.092 2.004.27 1.527-1.035 2.197-.82 2.197-.82.437 1.103.162 1.918.08 2.12.513.56.822 1.274.822 2.148 0 3.076-1.872 3.752-3.654 3.95.288.248.544.735.544 1.482 0 1.07-.01 1.932-.01 2.195 0 .214.144.463.55.384A8.001 8.001 0 0 0 8 0Z" }) });
		}
		function FeedbackIcon() {
			const primitives = _deepseek_ai_dsh_client_ui_primitives as Record<string, unknown>;
			const IconComponent = (primitives.IconListPenOutlineMedium || primitives.IconListPenOutlineRegular || primitives.IconEditOutlineRegular) as React.ComponentType<{ size?: number }>;
			return (0, react_jsx_runtime.jsx)(IconComponent, { size: 14 });
		}
		/**
		* 归档管理设置页：集中处理筛选、多选、恢复、删除和原生会话导航。
		*/
		function ArchivedSessionsSection({ archiveSessions, archiveSession, sessionStore, workspaceStore, unarchiveSession, deleteSession, unarchiveSessions, deleteArchivedSessions, archivedSessionMetadata, openConversation, focusSessionWorkspace, viewState, close, t, diagnoseOrphanSubagents, cleanOrphanSubagents, diagnoseDeletedWorkspaces, cleanDeletedWorkspaces, diagnoseReattachableWorkspaces, restoreWorkspaceHistory, archivedWorkspaceSync, diagnoseSessionCaches, rebuildSessionCaches, refreshCacheLists, searchSessionContent, searchArchivedContent, previewArchivedSession, favoriteSessions, setSessionFavorite, favoriteSync, organizeBatch, useSessionPendingInteraction, useSessionStatus }: ArchiveProps) {
			const sessions = (0, react.useSyncExternalStore)(sessionStore.subscribe, sessionStore.getSnapshot);
			const workspaceState = (0, react.useSyncExternalStore)(workspaceStore.subscribe, workspaceStore.getSnapshot);
			const archivedWorkspacesFallback = (0, react.useMemo)(() => ({ ready: false, ids: /* @__PURE__ */ new Set<string>(), entries: /* @__PURE__ */ new Map<string, number>(), list: [] as ArchivedWorkspacesState["archivedWorkspaces"] }), []);
			const subscribeArchivedWorkspace = (0, react.useMemo)(
				() => (listener: () => void) => archivedWorkspaceSync ? archivedWorkspaceSync.subscribe(listener) : () => {},
				[archivedWorkspaceSync],
			);
			const archivedWorkspaceState = (0, react.useSyncExternalStore)(
				subscribeArchivedWorkspace,
				() => archivedWorkspaceSync ? archivedWorkspaceSync.getSnapshot() : archivedWorkspacesFallback,
			);
			const [archiveTab, setArchiveTab] = (0, react.useState)("archived");
			const isArchived = archiveTab === "archived";
			const isWorkspacesTab = archiveTab === "workspaces";
			const [archiveTarget, setArchiveTarget] = (0, react.useState)<string[] | null>(null);
			const [archiveGroup, setArchiveGroup] = (0, react.useState)<ArchivedGroup | null>(null);
			const [stopArchive, setStopArchive] = (0, react.useState)<{ sessionId: string; title: string; kinds: string } | null>(null);
			const requestArchive = (ids: string[], group: ArchivedGroup | null = null) => { setError(null); setNotice(null); setIdleRequest(false); setArchiveGroup(group); setArchiveTarget(ids); };
			const closeArchive = () => { if (!busy) { setArchiveTarget(null); setArchiveGroup(null); setError(null); } };
			const archiveBusy = (0, react.useRef)(false);
			const [deleteTarget, setDeleteTarget] = (0, react.useState)<ArchiveDeleteTarget | null>(null);
			const deleteLock = (0, react.useRef)(false);
			const [busy, setBusy] = (0, react.useState)(false);
			const [error, setError] = (0, react.useState)<string | null>(null);
			const [notice, setNotice] = (0, react.useState)<string | null>(null);
			const requestDelete = (target: ArchiveDeleteTarget) => { setError(null); setNotice(null); setDeleteTarget(target); };
			const [query, setQuery] = (0, react.useState)(viewState?.query ?? "");
			const [project, setProject] = (0, react.useState)(viewState?.project ?? "all");
			const [sortBy, setSortBy] = (0, react.useState)(viewState?.sortBy ?? "updated");
			const [createdAtById, setCreatedAtById] = (0, react.useState)<Record<string, number>>({});
			const [unarchivingSessionIds, setUnarchivingSessionIds] = (0, react.useState)(() => /* @__PURE__ */ new Set<string>());
			const unarchivingSessionIdsRef = (0, react.useRef)(/* @__PURE__ */ new Set<string>());
			const [selectedSessionIds, setSelectedSessionIds] = (0, react.useState)<string[]>([]);
			const [favoriteIds, setFavoriteIds] = (0, react.useState)<string[]>([]);
			const [favoritesReady, setFavoritesReady] = (0, react.useState)(false);
			const [favoriteBusy, setFavoriteBusy] = (0, react.useState)(false);
			const favoriteLock = (0, react.useRef)(false);
			const [favoritesOnly, setFavoritesOnly] = (0, react.useState)(false);
			const [searchScope, setSearchScope] = react.useState("content");
            const [dateFrom, setDateFrom] = react.useState("");
            const [dateTo, setDateTo] = react.useState("");
            const [collapsedGroups, setCollapsedGroups] = (0, react.useState)(() => new Set<string>());
			const [idleDays, setIdleDays] = (0, react.useState)("30");
			const [idleRequest, setIdleRequest] = (0, react.useState)(false);
			const [batchProgress, setBatchProgress] = (0, react.useState)<BatchProgress | null>(null);
			const [batchResult, setBatchResult] = (0, react.useState)<ArchiveBatchResult | null>(null);
			const [lastArchive, setLastArchive] = (0, react.useState)<string[]>([]);
			const batchLock = (0, react.useRef)(false);
			const retryBatch = (0, react.useRef)<ArchiveRetry | null>(null);
			const deleteBatchRun = (0, react.useRef)(0);
			const uiFacts = useSessionUiFacts(useSessionPendingInteraction ?? useEmptySessionPendingInteraction, useSessionStatus ?? useEmptySessionStatus, typeof useSessionStatus === "function");
			const pendingRef = (0, react.useRef)(uiFacts.pending);
			pendingRef.current = uiFacts.pending;
			const favoriteSet = (0, react.useMemo)(() => new Set(favoriteIds), [favoriteIds]);
			const loadFavorites = async () => {
				if (!favoriteSessions) return;
				try { const result = await favoriteSessions(); setFavoriteIds(result.favoriteSessionIds); setFavoritesReady(true); favoriteSync?.adopt(result.favoriteSessionIds); }
				catch (reason) { setFavoritesReady(false); setError(errorMessage(reason)); }
			};
			(0, react.useEffect)(() => { let active = true; if (favoriteSessions) favoriteSessions().then((value) => { if (active) { setFavoriteIds(value.favoriteSessionIds); setFavoritesReady(true); favoriteSync?.adopt(value.favoriteSessionIds); } }).catch((reason) => { if (active) setError(errorMessage(reason)); }); return () => { active = false; }; }, [favoriteSessions]);
			// 主界面星标与面板共用一份收藏：行内点星后面板立刻跟上，反之亦然。
			(0, react.useEffect)(() => {
				if (!favoriteSync) return;
				return favoriteSync.subscribe(() => {
					const snapshot = favoriteSync.getSnapshot();
					if (!snapshot.ready) return;
					setFavoriteIds([...snapshot.ids]);
					setFavoritesReady(true);
				});
			}, [favoriteSync]);
			const toggleFavorite = async (sessionId: string) => {
				if (favoriteLock.current || busy || !favoritesReady) return;
				favoriteLock.current = true; setFavoriteBusy(true); setError(null);
				try { const value = await setSessionFavorite({ sessionId, favorite: !favoriteSet.has(sessionId) }); setFavoriteIds(value.favoriteSessionIds); favoriteSync?.adopt(value.favoriteSessionIds); }
				catch (reason) { setError(errorMessage(reason)); }
				finally { favoriteLock.current = false; setFavoriteBusy(false); }
			};
			const executeBatch = async (kind: OrganizeKind, ids: string[], { idle = false, retry = false } = {}) => {
				if (batchLock.current || favoriteLock.current || unarchivingSessionIdsRef.current.size > 0 || !organizeBatch) return;
				batchLock.current = true; setBusy(true); setError(null); setNotice(null); setBatchResult(null);
				if (kind === "archive" && !retry) setLastArchive([]);
				try {
					const result = await organizeBatch(kind, ids, { idleDays: idle ? Number(idleDays) : undefined, getPending: () => pendingRef.current, onProgress: (progress) => {
						setBatchProgress(progress);
						// 列表刷新可能很慢。条目已经处理完就关掉确认框，不要把窗口留在 15/15。
						if (kind === "archive" && progress.total > 0 && progress.done >= progress.total) {
							setArchiveTarget(null);
							setArchiveGroup(null);
							setIdleRequest(false);
						}
					} });
					setBatchResult({ ...result, kind, tab: archiveTab });
					retryBatch.current = result.remaining.length ? { kind, ids: result.remaining, idle } : null;
					if (kind === "archive") setLastArchive((previous) => [...new Set([...previous, ...result.succeeded])]);
					if (kind === "undo" || kind === "restore" || kind === "delete") setLastArchive((previous) => previous.filter((id) => !result.succeeded.includes(id) && !result.skipped.includes(id)));
					setSelectedSessionIds((previous) => previous.filter((id) => !result.succeeded.includes(id) && !result.skipped.includes(id)));
					if (kind === "delete") setFavoriteIds((previous) => previous.filter((id) => !result.succeeded.includes(id)));
					return result;
				} catch (reason) { setError(errorMessage(reason)); }
				finally { batchLock.current = false; setBusy(false); setBatchProgress(null); }
			};
			const [orphanInfo, setOrphanInfo] = (0, react.useState)<{ count: number; items: { sessionId: string; parentSessionId: string; createdAt: number; sizeBytes: number }[]; totalSizeBytes: number } | null>(null);
			const [cacheRepair, setCacheRepair] = (0, react.useState)<CacheRepairState>({ diagnosis: { count: 0, items: [] }, busy: false, progress: null, result: null, error: null, refreshError: null });
			const cacheController = (0, react.useRef)<ReturnType<typeof createCacheRebuildController> | null>(null);
			const diagnosedCacheArchivedIds = (0, react.useRef)<readonly string[] | null>(null);
			(0, react.useEffect)(() => {
				if (!diagnoseSessionCaches || !rebuildSessionCaches || !refreshCacheLists) return;
				const controller = createCacheRebuildController({ diagnose: diagnoseSessionCaches, rebuild: rebuildSessionCaches, refresh: refreshCacheLists });
				cacheController.current = controller;
				const off = controller.subscribe(() => {
					setCacheRepair(controller.snapshot());
				});
				diagnosedCacheArchivedIds.current = workspaceState.archivedSessionIds;
				void controller.load();
				return () => { off(); controller.dispose(); cacheController.current = null; };
			}, [diagnoseSessionCaches, rebuildSessionCaches, refreshCacheLists]);
			(0, react.useEffect)(() => {
				// 归档名单在批量删除中会逐条变化。忙碌时跳过；结束后仅当归档名单相对上次诊断确有变化时才补查，避免缓存重建等 busy 复位时重复扫描。
				if (busy || !cacheController.current || cacheController.current.snapshot().busy) return;
				if (diagnosedCacheArchivedIds.current === workspaceState.archivedSessionIds) return;
				diagnosedCacheArchivedIds.current = workspaceState.archivedSessionIds;
				void cacheController.current.load();
			}, [workspaceState.archivedSessionIds, busy]);
			const runCacheRebuild = async (retry = false) => {
				if (busy || batchLock.current || !cacheController.current || cacheController.current.snapshot().busy) return;
				batchLock.current = true; setBusy(true);
				try { await cacheController.current.run(retry); }
				finally { batchLock.current = false; if (navigationActive.current) setBusy(false); }
			};
			const [orphanCleaning, setOrphanCleaning] = (0, react.useState)(false);
			const diagnosedOrphanDeps = (0, react.useRef)<{ fn: ArchiveProps["diagnoseOrphanSubagents"]; ids: readonly string[] } | null>(null);
			const loadOrphans = (isCancelled?: () => boolean, onLoaded?: () => void) => {
				if (typeof diagnoseOrphanSubagents === "function") {
					diagnoseOrphanSubagents().then((info) => {
						if (!isCancelled?.() && navigationActive.current) {
							onLoaded?.();
							setOrphanInfo(info);
						}
					}).catch((err) => {
						if (!isCancelled?.()) console.warn("archive-manager: diagnose orphan subagents failed", err);
					});
				}
			};
			(0, react.useEffect)(() => {
				// 归档名单在批量删除中会逐条变化。忙碌时跳过；结束后仅当函数或归档名单相对上次完成诊断确有变化时才补查。
				if (busy || typeof diagnoseOrphanSubagents !== "function") return;
				const targetIds = workspaceState.archivedSessionIds;
				const prev = diagnosedOrphanDeps.current;
				if (prev && prev.fn === diagnoseOrphanSubagents && prev.ids === targetIds) return;
				let cancelled = false;
				loadOrphans(() => cancelled, () => {
					diagnosedOrphanDeps.current = { fn: diagnoseOrphanSubagents, ids: targetIds };
				});
				return () => { cancelled = true; };
			}, [diagnoseOrphanSubagents, workspaceState.archivedSessionIds, busy]);

			const cleanOrphans = async () => {
				if (orphanCleaning || typeof cleanOrphanSubagents !== "function") return;
				setOrphanCleaning(true); setError(null); setNotice(null);
				try {
					const res = await cleanOrphanSubagents({});
					if (res.cleanedSessionIds.length > 0 || res.skippedSessionIds.length > 0) {
						loadOrphans();
					}
					if (res.failures.length > 0) {
						setNotice(null);
						setError(formatBatchFailures(res.failures, t));
					} else if (res.cleanedSessionIds.length > 0) {
						setError(null);
						setNotice(t("organizer.orphanCleanSuccess", { n: res.cleanedSessionIds.length }));
					}
				} catch (error) {
					setError(errorMessage(error));
				} finally {
					setOrphanCleaning(false);
				}
			};
			const [deletedWorkspaces, setDeletedWorkspaces] = (0, react.useState)<DeletedWorkspaceDiagnosis | null>(null);
			const [reattachableWorkspaces, setReattachableWorkspaces] = (0, react.useState)<ReattachableWorkspacesDiagnosis | null>(null);
			const [deletedWorkspaceCleaning, setDeletedWorkspaceCleaning] = (0, react.useState)(false);
			const [workspaceOpBusyId, setWorkspaceOpBusyId] = (0, react.useState)<string | null>(null);
			const [deletedWorkspaceTarget, setDeletedWorkspaceTarget] = (0, react.useState)<{ kind: "single"; item: DeletedWorkspaceResidual } | { kind: "missing"; items: DeletedWorkspaceResidual[] } | null>(null);
			const diagnosedDeletedWorkspaceDeps = (0, react.useRef)<{ fn: ArchiveProps["diagnoseDeletedWorkspaces"]; rfn: ArchiveProps["diagnoseReattachableWorkspaces"]; workspaces: readonly ClientWorkspace[]; ids: readonly string[] } | null>(null);
			const loadDeletedWorkspaces = (isCancelled?: () => boolean, onLoaded?: () => void) => {
				if (typeof diagnoseDeletedWorkspaces === "function") {
					diagnoseDeletedWorkspaces().then((info) => {
						if (!isCancelled?.() && navigationActive.current) {
							onLoaded?.();
							setDeletedWorkspaces(info);
						}
					}).catch((err) => {
						if (!isCancelled?.()) console.warn("archive-manager: diagnose deleted workspaces failed", err);
					});
				}
				if (typeof diagnoseReattachableWorkspaces === "function") {
					diagnoseReattachableWorkspaces().then((info) => {
						if (!isCancelled?.() && navigationActive.current) {
							onLoaded?.();
							setReattachableWorkspaces(info);
						}
					}).catch((err) => {
						if (!isCancelled?.()) console.warn("archive-manager: diagnose reattachable workspaces failed", err);
					});
				}
			};
			(0, react.useEffect)(() => {
				if (busy || (typeof diagnoseDeletedWorkspaces !== "function" && typeof diagnoseReattachableWorkspaces !== "function")) return;
				const prev = diagnosedDeletedWorkspaceDeps.current;
				if (prev && prev.fn === diagnoseDeletedWorkspaces && prev.rfn === diagnoseReattachableWorkspaces && prev.workspaces === workspaceState.items && prev.ids === workspaceState.archivedSessionIds) return;
				let cancelled = false;
				loadDeletedWorkspaces(() => cancelled, () => {
					diagnosedDeletedWorkspaceDeps.current = { fn: diagnoseDeletedWorkspaces, rfn: diagnoseReattachableWorkspaces, workspaces: workspaceState.items, ids: workspaceState.archivedSessionIds };
				});
				return () => { cancelled = true; };
			}, [diagnoseDeletedWorkspaces, diagnoseReattachableWorkspaces, workspaceState.items, workspaceState.archivedSessionIds, busy]);
			const restoreArchivedWorkspaceOne = async (workspaceId: string, title: string) => {
				if (busy || workspaceOpBusyId !== null || !archivedWorkspaceSync) return;
				setWorkspaceOpBusyId(`unarchive:${workspaceId}`);
				setError(null);
				setNotice(null);
				try {
					await archivedWorkspaceSync.unarchive(workspaceId);
					if (navigationActive.current) {
						setNotice(t("archives.workspacesRestoreSuccess", { name: title }));
					}
				} catch (reason) {
					if (navigationActive.current) setError(errorMessage(reason));
				} finally {
					if (navigationActive.current) setWorkspaceOpBusyId(null);
				}
			};
			const restoreHistoryDir = async (cwd: string, mode: "reattach" | "restore", title: string) => {
				if (busy || workspaceOpBusyId !== null || typeof restoreWorkspaceHistory !== "function") return;
				setWorkspaceOpBusyId(`${mode}:${cwd}`);
				setError(null);
				setNotice(null);
				try {
					const res = await restoreWorkspaceHistory({ cwd });
					if (!navigationActive.current) return;
					loadDeletedWorkspaces();
					const restoredCount = res.restoredSessionIds.length;
					const failedCount = res.failedSessionIds?.length ?? 0;
					if (failedCount > 0) {
						if (mode === "reattach") {
							setError(
								restoredCount > 0
									? t("archives.workspacesReattachPartial", { name: title, restored: restoredCount, failed: failedCount })
									: t("archives.workspacesReattachFailed", { name: title, n: failedCount }),
							);
						} else {
							setError(
								restoredCount > 0
									? t("archives.workspacesRestoreHistoryPartial", { name: title, restored: restoredCount, failed: failedCount })
									: t("archives.workspacesRestoreHistoryFailed", { name: title, n: failedCount }),
							);
						}
					} else if (mode === "reattach") {
						setNotice(t("archives.workspacesReattachSuccess", { name: title, n: restoredCount }));
					} else {
						setNotice(t("archives.workspacesRestoreHistorySuccess", { name: title, n: restoredCount }));
					}
				} catch (reason) {
					if (navigationActive.current) setError(errorMessage(reason));
				} finally {
					if (navigationActive.current) setWorkspaceOpBusyId(null);
				}
			};
			const closeDeletedWorkspaceModal = () => {
				if (!busy && !deletedWorkspaceCleaning) setDeletedWorkspaceTarget(null);
			};
			(0, react.useEffect)(() => {
				if (deletedWorkspaceTarget === null) return;
				const onKeyDown = (event: KeyboardEvent) => {
					if (event.key !== "Escape") return;
					event.preventDefault();
					event.stopPropagation();
					if ("stopImmediatePropagation" in event && typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation();
					if (!busy && !deletedWorkspaceCleaning) setDeletedWorkspaceTarget(null);
				};
				window.addEventListener("keydown", onKeyDown, true);
				return () => window.removeEventListener("keydown", onKeyDown, true);
			}, [deletedWorkspaceTarget, busy, deletedWorkspaceCleaning]);
			const requestCleanDeletedWorkspace = (target: { kind: "single"; item: DeletedWorkspaceResidual } | { kind: "missing"; items: DeletedWorkspaceResidual[] }) => {
				setError(null);
				setNotice(null);
				setDeletedWorkspaceTarget(target);
			};
			const confirmCleanDeletedWorkspace = async () => {
				if (busy || batchLock.current || deletedWorkspaceCleaning || deletedWorkspaceTarget === null || typeof cleanDeletedWorkspaces !== "function") return;
				const cwds = deletedWorkspaceTarget.kind === "single"
					? [deletedWorkspaceTarget.item.cwd]
					: deletedWorkspaceTarget.items.map((item) => item.cwd);
				if (cwds.length === 0) {
					setDeletedWorkspaceTarget(null);
					return;
				}
				batchLock.current = true;
				setBusy(true);
				setDeletedWorkspaceCleaning(true);
				setError(null);
				setNotice(null);
				try {
					const res = await cleanDeletedWorkspaces({ cwds });
					if (!navigationActive.current) return;
					if (res.cleanedSessionIds.length > 0) {
						const cleaned = new Set(res.cleanedSessionIds);
						setLastArchive((previous) => previous.filter((id) => !cleaned.has(id)));
						setSelectedSessionIds((current) => current.filter((id) => !cleaned.has(id)));
						setFavoriteIds((previous) => previous.filter((id) => !cleaned.has(id)));
					}
					if (res.cleanedSessionIds.length > 0 || res.skippedCwds.length > 0 || res.failures.length > 0) {
						loadDeletedWorkspaces();
						loadOrphans();
						void cacheController.current?.load();
					}
					if (res.failures.length > 0) {
						setError(res.failures.map((failure) => (
							failure.code === "ACTIVE_SESSION"
								? t("organizer.deletedWorkspaceActiveFailure", { cwd: failure.cwd, count: failure.activeCount ?? 1 })
								: `${failure.cwd}: ${failure.message}`
						)).join("; "));
					} else if (res.cleanedSessionIds.length > 0) {
						setNotice(t("organizer.deletedWorkspaceCleanSuccess", { sessions: res.cleanedSessionIds.length, workspaces: res.cleanedCwds.length }));
					} else {
						setNotice(t("organizer.deletedWorkspaceCleanSkipped"));
					}
					setDeletedWorkspaceTarget(null);
				} catch (reason) {
					if (navigationActive.current) setError(errorMessage(reason));
				} finally {
					batchLock.current = false;
					if (navigationActive.current) {
						setDeletedWorkspaceCleaning(false);
						setBusy(false);
					}
				}
			};
			const navigationActive = (0, react.useRef)(true);
			const navigationPending = (0, react.useRef)(false);
			(0, react.useEffect)(() => { navigationActive.current = true; return () => { navigationActive.current = false; }; }, []);
			const viewConversation = async (session: { id: string }, restore = false) => {
				if (busy || navigationPending.current) return;
				navigationPending.current = true; setBusy(true); setError(null);
				let restored = false;
				try {
					// close 由 settings.section 的壳通过 renderSlot 传入，不属于 inject；主面板切换不会关闭设置遮罩。
					await openArchivedConversation({
						prepare: restore ? async (id) => { await focusSessionWorkspace?.(id); } : undefined,
						restore: async (id) => {
							await unarchiveSession(id);
							restored = true;
							const ownerWs = workspaceState.items.find((w) => w.sessionIds.includes(id));
							if (ownerWs !== undefined && archivedWorkspaceState.ids.has(ownerWs.workspaceId) && archivedWorkspaceSync) {
								await archivedWorkspaceSync.unarchive(ownerWs.workspaceId).catch(() => {});
							}
						},
						open: async (id) => {
							await openConversation(id);
							if (navigationActive.current) close?.();
						}
					}, session.id, restore, () => navigationActive.current);
				} catch (reason) {
					if (!navigationActive.current) return;
					// 恢复已成功但没打开时，会话已离开「已归档」；切到未归档并定位到原工作区，避免看起来像丢失。
					if (restored) {
						setArchiveTab("unarchived");
						const group = groups.find((item) => item.sessions.some((row) => row.id === session.id));
						if (group !== undefined) setProject(group.key);
					}
					setError(formatArchiveNavigationError(reason, t));
				}
				finally { navigationPending.current = false; if (navigationActive.current) setBusy(false); }
			};
			(0, react.useEffect)(() => { if (viewState) Object.assign(viewState, { query, project, sortBy }); }, [query, project, sortBy, viewState]);
			const eligibleIds = (0, react.useMemo)(() => isArchived ? workspaceState.archivedSessionIds : unarchivedSessionIds(sessions.byId, workspaceState.archivedSessionIds), [isArchived, sessions.byId, workspaceState.archivedSessionIds]);
			const groups = (0, react.useMemo)(() => deriveArchivedGroups(sessions.byId, workspaceState.items, eligibleIds, t("group.ungrouped")), [sessions.byId, workspaceState, eligibleIds, t]);
			const archivedGroupBatches = (0, react.useMemo)(() => isArchived ? deriveArchivedGroupBatches(workspaceState.archivedSessionIds, workspaceState.items, sessions.byId) : null, [isArchived, workspaceState.archivedSessionIds, workspaceState.items, sessions.byId]);
			const switchTab = (tab: string) => {
				if (busy || unarchivingSessionIdsRef.current.size > 0) return;
				preview.close();
				setArchiveTab(tab); setSelectedSessionIds([]); setArchiveTarget(null); setArchiveGroup(null); setError(null); setNotice(null); setProject("all"); setQuery("");
				if (tab !== "archived" && sortBy === "archived") setSortBy("updated");
			};
			const performArchive = async (ids: string[] | null, idle = false) => {
				if (archiveBusy.current || busy || !ids?.length) return;
				if (organizeBatch) {
					archiveBusy.current = true;
					try {
						const result = await executeBatch("archive", ids, { idle });
						const active = result?.failures.map((failure) => activeArchiveFromMessage(failure.sessionId, failure.message)).find((item) => item !== undefined);
						if (active !== undefined && typeof archiveSession === "function") {
							const session = sessions.byId[active.sessionId];
							setStopArchive({ sessionId: active.sessionId, title: session === undefined ? active.sessionId : displayTitle(session, t), kinds: active.kinds.join(", ") });
							setArchiveTarget(null); setArchiveGroup(null); setError(null);
							return;
						}
						if (result) { setArchiveTarget(null); setArchiveGroup(null); setIdleRequest(false); }
					} finally { archiveBusy.current = false; }
					return;
				}
				archiveBusy.current = true; setBusy(true); setError(null); setNotice(null);
				try {
					const result = await archiveSessions(ids);
					setArchiveTarget(null); setArchiveGroup(null);
					if (result.archivedSessionIdsAdded.length > 0) setNotice(t("archives.archiveSuccess", { n: result.archivedSessionIdsAdded.length }));
					if (result.failures && result.failures.length > 0) setError(formatBatchFailures(result.failures, t));
					else {
						setSelectedSessionIds([]);
						setArchiveTab("archived");
						setProject("all");
						setQuery("");
					}
				} catch (reason) {
					const active = activeSessionRefusal(reason);
					if (active !== undefined && typeof archiveSession === "function") {
						const session = sessions.byId[active.sessionId];
						setStopArchive({ sessionId: active.sessionId, title: session === undefined ? active.sessionId : displayTitle(session, t), kinds: active.kinds.join(", ") });
						setArchiveTarget(null); setArchiveGroup(null); setError(null);
					} else {
						const kinds = activeSessionActivity(reason);
						setError(kinds === undefined ? t("archives.archiveBatchFailed", { detail: reason instanceof Error ? reason.message : String(reason) }) : t("archives.archiveActive", { kinds: kinds.join(", ") }));
					}
				}
				finally { archiveBusy.current = false; setBusy(false); }
			};
			const confirmArchive = () => performArchive(archiveTarget, idleRequest);
			const copyId = async (session: ClientSession) => {
				setError(null); setNotice(null);
				try {
					await copySessionText(session.id);
					if (navigationActive.current) setNotice(t("details.copied"));
				} catch (reason) { if (navigationActive.current) setError(typeof errorCode(reason) === "string" && String(errorCode(reason)).startsWith("copy.") ? t(String(errorCode(reason))) : errorMessage(reason)); }
			};
			const sortedGroups = (0, react.useMemo)(() => sortArchivedGroups(groups, sortBy, createdAtById, t, isArchived ? workspaceState.archivedSessionIds : undefined), [groups, sortBy, createdAtById, t, isArchived, workspaceState.archivedSessionIds]);
			(0, react.useEffect)(() => {
				// 归档名单在批量删除中会逐条变化。忙碌时不重读，结束后再补一次。
				if (busy) return;
				let cancelled = false;
				archivedSessionMetadata().then((result) => {
					if (!cancelled) setCreatedAtById(Object.fromEntries(result.items.map((item) => [item.sessionId, item.createdAt])));
				}).catch(() => {
					if (!cancelled) setCreatedAtById({});
				});
				return () => {
					cancelled = true;
				};
			}, [archivedSessionMetadata, workspaceState.archivedSessionIds, busy]);
			(0, react.useEffect)(() => {
				if (project !== "all" && !groups.some((group) => group.key === project)) setProject("all");
			}, [groups, project]);
			const invalidDate = !validUpdatedRange(dateFrom, dateTo);
            const candidateGroups = sortedGroups.filter(group => project === "all" || project === group.key).map(group => ({ ...group, sessions: group.sessions.filter(session => (!favoritesOnly || favoriteSet.has(session.id)) && matchesUpdatedRange(session.updatedAt, dateFrom, dateTo)) })).filter(group => group.sessions.length);
            const contentEnabled = !isWorkspacesTab && searchScope === "content" && !invalidDate;
            const contentSearch = useArchiveSearch(candidateGroups.flatMap(group => group.sessions.map(session => session.id)), query, contentEnabled, searchSessionContent ?? searchArchivedContent);
            const contentMatches = new Map(contentSearch.items.map(item => [item.sessionId, item]));
            const preview = useArchivePreview(previewArchivedSession, isArchived ? workspaceState.archivedSessionIds : []);
            const normalizedQuery = query.trim().toLocaleLowerCase();
            const filteredGroups = candidateGroups.map(group => ({ ...group, sessions: group.sessions.filter(session => !normalizedQuery || displayTitle(session, t).toLocaleLowerCase().includes(normalizedQuery) || contentMatches.has(session.id)) })).filter(group => group.sessions.length);
            const idleCandidates = favoritesReady ? filteredGroups.flatMap((group) => group.sessions).filter((session) => idleArchiveCandidate(session, { days: Number(idleDays), favorites: favoriteSet, currentId: currentSessionId(sessions), pending: uiFacts.pending })).map((session) => session.id) : [];
			const visibleSessionIds = (0, react.useMemo)(() => archivedSessionIdsInGroups(filteredGroups), [filteredGroups]);
			const selectedSessionIdSet = (0, react.useMemo)(() => new Set(selectedSessionIds), [selectedSessionIds]);
			const undoableArchiveCount = (0, react.useMemo)(() => {
				const archived = new Set(workspaceState.archivedSessionIds);
				return lastArchive.reduce((count, id) => count + (archived.has(id) ? 1 : 0), 0);
			}, [lastArchive, workspaceState.archivedSessionIds]);
			const selectedVisibleCount = visibleSessionIds.filter((sessionId) => selectedSessionIdSet.has(sessionId)).length;
			const allVisibleSelected = visibleSessionIds.length > 0 && selectedVisibleCount === visibleSessionIds.length;
			(0, react.useEffect)(() => {
				setSelectedSessionIds((current) => pruneArchivedSelection(current, eligibleIds));
			}, [eligibleIds]);
			const toggleSessionSelection = (sessionId: string, checked: boolean) => {
				setSelectedSessionIds((current) => toggleArchivedSelection(current, [sessionId], checked));
			};
			const toggleVisibleSelection = (checked: boolean) => {
				setSelectedSessionIds((current) => toggleArchivedSelection(current, visibleSessionIds, checked));
			};
			const onUnarchive = (sessionId: string) => {
				if (busy || unarchivingSessionIdsRef.current.has(sessionId)) return;
				unarchivingSessionIdsRef.current.add(sessionId);
				setUnarchivingSessionIds(new Set(unarchivingSessionIdsRef.current));
				setError(null);
				setNotice(null);
				unarchiveSession(sessionId).catch((reason) => {
					setError(formatUnarchiveError(reason, t));
				}).finally(() => {
					unarchivingSessionIdsRef.current.delete(sessionId);
					setUnarchivingSessionIds(new Set(unarchivingSessionIdsRef.current));
				});
			};
			const onBatchUnarchive = async (target: BatchTarget) => {
				if (busy) return;
				if (organizeBatch) {
					const ids = deriveArchivedBatchIds(workspaceState.archivedSessionIds, workspaceState.items, target, sessions.byId);
					const result = await executeBatch("restore", ids);
					return result && { unarchivedSessionIds: result.succeeded };
				}
				setBusy(true);
				setError(null);
				setNotice(null);
				try {
					const result = await unarchiveSessions(target);
					if (result.unarchivedSessionIds.length > 0) setNotice(t("archives.restoreSuccess", { n: result.unarchivedSessionIds.length }));
					if (result.failures && result.failures.length > 0) setError(formatBatchFailures(result.failures, t, formatUnarchiveError));
					return result;
				} catch (reason) {
					setError(t("archives.restoreBatchFailed", { detail: reason instanceof Error ? reason.message : String(reason) }));
				} finally {
					setBusy(false);
				}
			};
			const onSelectedUnarchive = async () => {
				if (selectedSessionIds.length === 0) return;
				const result = await onBatchUnarchive({ scope: "sessions", sessionIds: selectedSessionIds });
				if (result !== void 0) {
					const restored = new Set(result.unarchivedSessionIds);
					setSelectedSessionIds((current) => current.filter((sessionId) => !restored.has(sessionId)));
				}
			};
			const closeDelete = () => {
				if (!busy) setDeleteTarget(null);
			};
			(0, react.useEffect)(() => {
				if (deleteTarget === null) return;
				const onKeyDown = (event: KeyboardEvent) => {
					if (event.key !== "Escape") return;
					event.preventDefault();
					event.stopPropagation();
					if ("stopImmediatePropagation" in event && typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation();
					if (!busy) setDeleteTarget(null);
				};
				window.addEventListener("keydown", onKeyDown, true);
				return () => window.removeEventListener("keydown", onKeyDown, true);
			}, [deleteTarget, busy]);
			const confirmDelete = async () => {
				if (busy || deleteLock.current || deleteTarget === null) return;
				// 批量删除恒定走宿主的一次作用域调用。organizeBatch 恒为真，旧守卫因此永远走逐条 deleteSession。
				if (deleteTarget.kind !== "batch") {
					deleteLock.current = true;
					setBusy(true);
					setError(null);
					setNotice(null);
					try {
						await deleteSession(deleteTarget.session.id);
						setDeleteTarget(null);
					} catch (reason) {
						setError(formatDeleteError(reason, t));
					} finally {
						deleteLock.current = false;
						setBusy(false);
					}
					return;
				}
				if (batchLock.current || favoriteLock.current || unarchivingSessionIdsRef.current.size > 0) return;
				const { target } = deleteTarget;
				if (target.scope === "sessions" && deriveArchivedBatchIds(workspaceState.archivedSessionIds, workspaceState.items, target, sessions.byId).length === 0) {
					setDeleteTarget(null);
					return;
				}
				batchLock.current = true;
				setBusy(true);
				setError(null);
				setNotice(null);
				setBatchResult(null);
				setBatchProgress(null);
				const runId = ++deleteBatchRun.current;
				let pendingRefreshError: string | null = null;
				try {
					const result = await deleteArchivedSessions(target, {
						onRefreshError: (refreshError) => {
							if (!navigationActive.current || deleteBatchRun.current !== runId || !refreshError) return;
							pendingRefreshError = refreshError;
							setBatchResult((current) => (current && current.kind === "delete" ? { ...current, refreshError } : current));
						},
					});
					if (!navigationActive.current) return;
					const feedback = archivedDeleteFeedback(result, t);
					if (feedback.kind === "error") setError(feedback.message);
					else setNotice(feedback.message);
					const completed = new Set([...result.deletedSessionIds, ...result.skippedSessionIds]);
					setLastArchive((previous) => previous.filter((id) => !completed.has(id)));
					setSelectedSessionIds((current) => current.filter((sessionId) => !completed.has(sessionId)));
					setFavoriteIds((previous) => previous.filter((id) => !completed.has(id)));
					const remaining = result.failures.map((failure) => failure.sessionId);
					retryBatch.current = remaining.length > 0 ? { kind: "delete", ids: remaining, idle: false } : null;
					setBatchResult({
						requested: result.requestedSessionIds,
						succeeded: result.deletedSessionIds,
						skipped: result.skippedSessionIds,
						failures: result.failures,
						remaining,
						refreshError: pendingRefreshError,
						kind: "delete",
						tab: archiveTab,
					});
					setDeleteTarget(null);
				} catch (reason) {
					if (navigationActive.current) setError(formatDeleteError(reason, t));
				} finally {
					batchLock.current = false;
					if (navigationActive.current) setBusy(false);
				}
			};
			const batchScope = deleteTarget?.kind === "batch" ? (deleteTarget.displayScope ?? deleteTarget.target.scope) : null;
			const deleteDialogTitle = batchScope === "ungrouped" ? t("archives.deleteUngroupedTitle") : batchScope === "workspace" ? t("archives.deleteProjectTitle", { name: deleteTarget?.kind === "batch" ? deleteTarget.title : "" }) : batchScope === "sessions" ? t("archives.deleteSelectedTitle") : t("deleteSession.title");
			const deleteDialogDescription = deleteTarget === null ? void 0 : batchScope === "ungrouped" ? t("archives.deleteUngroupedDesc", { n: deleteTarget.kind === "batch" ? deleteTarget.count : 0 }) : batchScope === "workspace" ? t("archives.deleteProjectDesc", { name: deleteTarget?.kind === "batch" ? deleteTarget.title : "", n: deleteTarget.kind === "batch" ? deleteTarget.count : 0 }) : batchScope === "sessions" ? t("archives.deleteSelectedDesc", { n: deleteTarget.kind === "batch" ? deleteTarget.count : 0 }) : t("deleteSession.desc", { name: displayTitle(deleteTarget.kind === "session" ? deleteTarget.session : {}, t) });
			const deleteConfirmLabel = batchScope === "ungrouped" ? t("archives.deleteUngroupedConfirm") : batchScope === "workspace" ? t("archives.deleteProjectConfirm") : batchScope === "sessions" ? t("archives.deleteSelectedConfirm") : t("deleteSession.title");
			const archivedWsCards = (0, react.useMemo)(() => {
				const byWorkspaceId = new Map(workspaceState.items.map((item) => [item.workspaceId, item]));
				const archivedSet = new Set(workspaceState.archivedSessionIds);
				return archivedWorkspaceState.list
					.map((entry) => {
						const ws = byWorkspaceId.get(entry.workspaceId);
						if (ws === undefined) return null;
						const title = ws.title || ws.path || ws.workspaceId;
						const path = ws.path || ws.cwd || "";
						return {
							workspaceId: ws.workspaceId,
							title,
							path,
							archivedAt: entry.archivedAt,
							sessionCount: visibleWorkspaceSessionCount(ws, sessions.byId, archivedSet),
						};
					})
					.filter((item): item is NonNullable<typeof item> => item !== null)
					.sort((a, b) => b.archivedAt - a.archivedAt);
			}, [archivedWorkspaceState.list, workspaceState.items, workspaceState.archivedSessionIds, sessions.byId]);
			const normalizedWsFilter = query.trim().toLowerCase();
			const filteredArchivedWsCards = (0, react.useMemo)(() => !normalizedWsFilter
				? archivedWsCards
				: archivedWsCards.filter((item) => item.title.toLowerCase().includes(normalizedWsFilter) || item.path.toLowerCase().includes(normalizedWsFilter)),
			[archivedWsCards, normalizedWsFilter]);
			const filteredReattachableItems = (0, react.useMemo)(() => {
				const list = reattachableWorkspaces?.items ?? [];
				return !normalizedWsFilter ? list : list.filter((item) => item.title.toLowerCase().includes(normalizedWsFilter) || item.cwd.toLowerCase().includes(normalizedWsFilter));
			}, [reattachableWorkspaces, normalizedWsFilter]);
			const filteredDeletedItems = (0, react.useMemo)(() => {
				const list = deletedWorkspaces?.items ?? [];
				return !normalizedWsFilter ? list : list.filter((item) => item.title.toLowerCase().includes(normalizedWsFilter) || item.cwd.toLowerCase().includes(normalizedWsFilter));
			}, [deletedWorkspaces, normalizedWsFilter]);
			const missingFilteredDeletedItems = (0, react.useMemo)(() => filteredDeletedItems.filter((item) => !item.directoryExists && !item.hasActive), [filteredDeletedItems]);
			const formatWorkspaceArchivedTime = (ms: number) => {
				if (!Number.isFinite(ms) || ms <= 0) return "";
				const date = new Date(ms);
				const datePart = t("date.ymd", { y: date.getFullYear(), m: date.getMonth() + 1, d: date.getDate() });
				const timePart = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
				return t("archives.workspacesArchivedTime", { time: `${datePart} ${timePart}` });
			};
			const formatWsBytes = (bytes?: number) => {
				if (!bytes || bytes <= 0) return "0 B";
				if (bytes < 1024) return `${bytes} B`;
				if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
				return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
			};

			return (0, react_jsx_runtime.jsxs)("section", {
				className: "dsham_settings",
				"aria-label": t("archives.title"),
				children: [(0, react_jsx_runtime.jsx)("style", { children: ARCHIVE_TABS_CSS + ARCHIVE_SETTINGS_CSS + ARCHIVE_SETTINGS_BATCH_CSS + ARCHIVE_SETTINGS_EXTERNAL_LINK_CSS + ARCHIVE_SETTINGS_SELECTION_CSS }), (0, react_jsx_runtime.jsxs)("div", {
					// 设置页使用独立布局容器，避免被 Codex UI 的会话 header 页签适配器识别。
					className: "dsham_settingsHeader",
					children: [(0, react_jsx_runtime.jsxs)("div", {
					className: "dsham_settingsHeaderCard",
					children: [(0, react_jsx_runtime.jsxs)("div", { className: "dsham_settingsTitleRow", children: [(0, react_jsx_runtime.jsx)("h2", { children: t("archives.title") }), (0, react_jsx_runtime.jsxs)("div", { className: "dsham_settingsLinks", children: [(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button, { variant: "outline", size: "sm", "aria-label": t("archives.viewProject"), icon: (0, react_jsx_runtime.jsx)(GithubMark16, {}), onClick: () => window.open("https://github.com/MichengAI/dsh-archive-manager", "_blank", "noreferrer"), children: t("archives.viewProject") }), (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button, { variant: "outline", size: "sm", "aria-label": t("archives.feedback"), icon: (0, react_jsx_runtime.jsx)(FeedbackIcon, {}), onClick: () => window.open("https://github.com/MichengAI/dsh-archive-manager/issues", "_blank", "noreferrer"), children: t("archives.feedback") })] })] }), (0, react_jsx_runtime.jsx)("p", { className: "dsham_settingsIntro", children: t("archives.description") })]
					}), react.createElement("div", tabsShell(busy || unarchivingSessionIds.size > 0, (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.SegmentedTabs, {
						className: "dsham_archiveTabs", label: t("archives.title"), value: isWorkspacesTab ? "workspaces" : isArchived ? "archived" : "unarchived", onChange: (value: string) => switchTab(value === "workspaces" ? "workspaces" : value === "unarchived" ? "unarchived" : "archived"),
					items: [
						{
							value: "archived",
							label: (0, react_jsx_runtime.jsxs)("span", {
								className: "dsham_tabLabel",
								children: [
									(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconArchiveOutlineMedium, { size: 14 }),
									(0, react_jsx_runtime.jsx)("span", { children: t("archives.tab.archived") })
								]
							}),
							id: "dsham-tab-archived",
							panelId: "dsham-archive-panel"
						},
						{
							value: "unarchived",
							label: (0, react_jsx_runtime.jsxs)("span", {
								className: "dsham_tabLabel",
								children: [
									(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconFolderCloseMedium, { size: 14 }),
									(0, react_jsx_runtime.jsx)("span", { children: t("archives.tab.unarchived") })
								]
							}),
							id: "dsham-tab-unarchived",
							panelId: "dsham-archive-panel"
						},
						{
							value: "workspaces",
							label: (0, react_jsx_runtime.jsxs)("span", {
								className: "dsham_tabLabel",
								children: [
									(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconFolderOpenOutlineMedium, { size: 14 }),
									(0, react_jsx_runtime.jsx)("span", { children: t("archives.tab.workspaces") })
								]
							}),
							id: "dsham-tab-workspaces",
							panelId: "dsham-archive-panel"
						}
					]
					})))]
				}), (0, react_jsx_runtime.jsxs)("div", { id: "dsham-archive-panel", role: "region", "aria-label": t(isWorkspacesTab ? "archives.tab.workspaces" : isArchived ? "archives.tab.archived" : "archives.tab.unarchived"), children: [(0, react_jsx_runtime.jsx)("div", {
					className: "dsham_settingsToolbar",
					children: (0, react_jsx_runtime.jsxs)("div", {
						className: "dsham_settingsSearch",
						children: [
							!isWorkspacesTab && (0, react_jsx_runtime.jsx)(ArchiveProjectSelect, {
								id: "dsham-favorite-filter",
								className: "dsham_srOnly",
								tabIndex: -1,
								"aria-hidden": true,
								value: favoritesOnly ? "favorites" : "all",
								options: [{ value: "all", label: t("organizer.allSessions") }, { value: "favorites", label: t("organizer.favoritesOnly") }],
								onChange: (value) => typeof setFavoritesOnly === "function" && setFavoritesOnly(value === "favorites"),
								"aria-label": t("organizer.favoriteFilter")
							}),
							!isWorkspacesTab && (0, react_jsx_runtime.jsx)(ArchiveProjectSelect, {
								id: "dsham-search-scope",
								className: "dsham_srOnly",
								tabIndex: -1,
								"aria-hidden": true,
								value: searchScope,
								options: [{ value: "title", label: t("discovery.titleOnly") }, { value: "content", label: t("discovery.titleAndContent") }],
								onChange: (value) => typeof setSearchScope === "function" && setSearchScope(value),
								"aria-label": t("discovery.scope")
							}),
							(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Input, {
								id: "dsham-search-input",
								className: "dsham_searchField",
								type: "search",
								icon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconSearchOutlineMedium, { size: 16, "aria-hidden": true }),
								autoComplete: "off",
								spellCheck: false,
								maxLength: 200,
								value: query,
								onChange: (event: { target: { value: string } }) => setQuery(event.target.value),
								placeholder: t(contentEnabled ? "discovery.searchPlaceholder" : isWorkspacesTab ? "archives.searchWorkspaces" : isArchived ? "archives.searchPlaceholder" : "archives.searchUnarchived"),
								"aria-label": t(contentEnabled ? "discovery.searchPlaceholder" : isWorkspacesTab ? "archives.searchWorkspaces" : isArchived ? "archives.searchPlaceholder" : "archives.searchUnarchived")
							}),
							!isWorkspacesTab && (0, react_jsx_runtime.jsx)(ArchiveViewSortMenu, {
								id: "dsham-sort-filter",
								t,
								disabled: busy,
								favoritesOnly,
								setFavoritesOnly,
								favoriteBusy: busy || favoriteBusy || !favoritesReady,
								sortBy: (!isArchived && sortBy === "archived") ? "updated" : sortBy,
								setSortBy,
								options: [...(isArchived ? [{ value: "archived", label: t("archives.sortArchived") }] : []), { value: "updated", label: t("archives.sortUpdated") }, { value: "created", label: t("archives.sortCreated") }, { value: "alphabetical", label: t("archives.sortAlphabetical") }]
							}),
							!isWorkspacesTab && (0, react_jsx_runtime.jsx)(ArchiveProjectSelect, {
								id: "dsham-project-filter",
								className: "dsham_projectFilter",
								value: project,
								title: project === "all" ? t("archives.allProjects") : (sortedGroups.find((g) => g.key === project)?.title ?? project),
								options: [{ value: "all", label: t("archives.allProjects") || "所有项目", title: t("archives.allProjects") }, ...sortedGroups.map((group) => ({ value: group.key, label: group.title, title: group.title }))],
								onChange: setProject,
								"aria-label": t("archives.projectFilter")
							}),
							!isWorkspacesTab && react.createElement(DiscoveryFilters, {
								t,
								from: dateFrom,
								to: dateTo,
								onFrom: setDateFrom,
								onTo: setDateTo,
								invalid: invalidDate,
								onClear: () => { setDateFrom(""); setDateTo(""); }
							})
						]
					})
				}), !isWorkspacesTab && react.createElement("style", null, discoveryCss), !isWorkspacesTab && react.createElement(SearchStatus, { state: contentSearch, t }), !isWorkspacesTab && organizeBatch && (0, react_jsx_runtime.jsx)(OrganizerPanel, {
					t, archived: isArchived, busy: busy || favoriteBusy || unarchivingSessionIds.size > 0, ready: favoritesReady,
					days: idleDays, onDays: setIdleDays, count: idleCandidates.length,
					onPreview: () => { requestArchive(idleCandidates); setIdleRequest(true); },
					progress: batchProgress, result: batchResult?.tab === archiveTab ? batchResult : null,
					onRetry: () => { const retry = retryBatch.current; if (retry) { if (retry.kind === "delete") requestDelete({ kind: "batch", target: { scope: "sessions", sessionIds: retry.ids }, count: retry.ids.length }); else executeBatch(retry.kind, retry.ids, { idle: retry.idle, retry: true }); } },
					undoCount: undoableArchiveCount,
					onUndo: () => executeBatch("undo", lastArchive, { retry: true }), onReload: loadFavorites,
					orphanCount: orphanInfo?.count ?? 0,
					cacheCount: cacheRepair.diagnosis.count, cacheRepair,
					onRebuildCaches: () => runCacheRebuild(), onRetryCaches: () => runCacheRebuild(true),
					onReloadCaches: async () => {
						try {
							await refreshCacheLists?.();
							await cacheController.current?.load();
							if ((cacheController.current?.snapshot().diagnosis.count ?? 0) === 0) cacheController.current?.dismiss();
						} catch (reason) { if (navigationActive.current) setError(errorMessage(reason)); }
					},
					onDismissCaches: () => cacheController.current?.dismiss(),
					orphanSizeBytes: orphanInfo?.totalSizeBytes ?? 0,
					orphanCleaning,
					onCleanOrphans: cleanOrphans,
					deletedWorkspaces,
					deletedWorkspaceCleaning,
					onCleanDeletedWorkspace: (item: DeletedWorkspaceResidual) => requestCleanDeletedWorkspace({ kind: "single", item }),
					onCleanMissingDeletedWorkspaces: (items: DeletedWorkspaceResidual[]) => requestCleanDeletedWorkspace({ kind: "missing", items }),
					onRestoreDeletedWorkspace: typeof restoreWorkspaceHistory === "function" ? (item: DeletedWorkspaceResidual) => { void restoreHistoryDir(item.cwd, "restore", item.title); } : undefined
				}), isWorkspacesTab ? (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, {
					children: [
						(0, react_jsx_runtime.jsxs)("section", {
							className: "dsham_settingsGroup",
							children: [
								(0, react_jsx_runtime.jsxs)("div", {
									className: "dsham_settingsGroupHeading",
									children: [
										(0, react_jsx_runtime.jsxs)("h3", {
											className: "dsham_settingsGroupTitle",
											children: [
												(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconArchiveOutlineMedium, { size: 15 }),
												(0, react_jsx_runtime.jsx)("span", { children: t("archives.workspacesArchivedTitle", { n: filteredArchivedWsCards.length }) })
											]
										})
									]
								}),
								filteredArchivedWsCards.length === 0
									? (0, react_jsx_runtime.jsx)("div", { className: "dsham_settingsEmpty", children: t("archives.workspacesArchivedEmpty") })
									: (0, react_jsx_runtime.jsx)("div", {
										className: "dsham_settingsList",
										children: filteredArchivedWsCards.map((item) => (0, react_jsx_runtime.jsxs)("div", {
											className: "dsham_settingsRow",
											children: [
												(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconFolderCloseMedium, { size: 16 }),
												(0, react_jsx_runtime.jsxs)("div", {
													className: "dsham_settingsContent",
													children: [
														(0, react_jsx_runtime.jsx)("div", { style: { fontSize: 13, fontWeight: 600 }, children: item.title }),
														item.path && (0, react_jsx_runtime.jsx)("div", { className: "dsham_wsPath", children: item.path }),
														(0, react_jsx_runtime.jsx)("div", {
															className: "dsham_settingsMeta",
															children: [
																t("archives.workspacesSessionsMeta", { n: item.sessionCount }),
																item.archivedAt > 0 ? " · " + formatWorkspaceArchivedTime(item.archivedAt) : ""
															].join("")
														})
													]
												}),
												(0, react_jsx_runtime.jsx)("div", {
													className: "dsham_settingsActions",
													children: archivedWorkspaceSync && (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button, Object.assign({
														variant: "outline" as const,
														size: "sm" as const,
														disabled: busy || workspaceOpBusyId !== null,
														onClick: () => restoreArchivedWorkspaceOne(item.workspaceId, item.title),
														children: workspaceOpBusyId === `unarchive:${item.workspaceId}` ? t("archives.workspacesRestoring") : t("archives.workspacesRestore")
													}, { "data-dsham-unarchive-workspace": item.workspaceId }))
												})
											]
										}, item.workspaceId))
									})
							]
						}),
						(0, react_jsx_runtime.jsxs)("section", {
							className: "dsham_settingsGroup",
							children: [
								(0, react_jsx_runtime.jsxs)("div", {
									className: "dsham_settingsGroupHeading",
									children: [
										(0, react_jsx_runtime.jsxs)("h3", {
											className: "dsham_settingsGroupTitle",
											children: [
												(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconFolderOpenOutlineMedium, { size: 15 }),
												(0, react_jsx_runtime.jsx)("span", { children: t("archives.workspacesHistoryTitle", { n: filteredReattachableItems.length + filteredDeletedItems.length }) })
											]
										}),
										missingFilteredDeletedItems.length > 0 && typeof cleanDeletedWorkspaces === "function" && (0, react_jsx_runtime.jsx)("div", {
											className: "dsham_settingsGroupMeta",
											children: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button, {
												variant: "outline",
												size: "sm",
												className: "dsham_btnDanger",
												disabled: busy || deletedWorkspaceCleaning || workspaceOpBusyId !== null,
												onClick: () => requestCleanDeletedWorkspace({ kind: "missing", items: missingFilteredDeletedItems }),
												children: t(deletedWorkspaceCleaning ? "organizer.cleaning" : "organizer.deletedWorkspaceCleanMissing", { n: missingFilteredDeletedItems.length })
											})
										})
									]
								}),
								(0, react_jsx_runtime.jsx)("div", {
									style: { padding: "0 10px" },
									children: (0, react_jsx_runtime.jsx)("p", { className: "dsham_wsSectionSub", style: { margin: "8px 0" }, children: t("archives.workspacesHistoryDesc") })
								}),
								filteredReattachableItems.length === 0 && filteredDeletedItems.length === 0
									? (0, react_jsx_runtime.jsx)("div", { className: "dsham_settingsEmpty", children: t("archives.workspacesHistoryEmpty") })
									: (0, react_jsx_runtime.jsxs)("div", {
										className: "dsham_settingsList",
										children: [
											filteredReattachableItems.map((item) => (0, react_jsx_runtime.jsxs)("div", {
												className: "dsham_settingsRow",
												children: [
													(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconFolderOpenOutlineMedium, { size: 16 }),
													(0, react_jsx_runtime.jsxs)("div", {
														className: "dsham_settingsContent",
														children: [
															(0, react_jsx_runtime.jsxs)("div", {
																className: "dsham_deletedWorkspaceHead",
																children: [
																	(0, react_jsx_runtime.jsx)("strong", { style: { fontSize: 13 }, children: item.title }),
																	(0, react_jsx_runtime.jsx)("span", { className: "dsham_deletedWorkspaceBadge", children: t("archives.workspacesReattachBadge", { n: item.unarchivedCount + item.archivedCount }) })
																]
															}),
															(0, react_jsx_runtime.jsx)("div", { className: "dsham_wsPath", children: item.cwd }),
															(0, react_jsx_runtime.jsx)("div", { className: "dsham_settingsMeta", children: t("organizer.deletedWorkspaceMeta", { unarchived: item.unarchivedCount, archived: item.archivedCount, hidden: item.hiddenCount, size: formatWsBytes(item.totalSizeBytes) }) })
														]
													}),
													(0, react_jsx_runtime.jsx)("div", {
														className: "dsham_settingsActions",
														children: typeof restoreWorkspaceHistory === "function" && (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button, Object.assign({
															variant: "outline" as const,
															size: "sm" as const,
															disabled: busy || workspaceOpBusyId !== null,
															onClick: () => restoreHistoryDir(item.cwd, "reattach", item.title),
															children: workspaceOpBusyId === `reattach:${item.cwd}` ? t("archives.workspacesRestoring") : t("archives.workspacesReattach")
														}, { "data-dsham-reattach-workspace": item.workspaceId }))
													})
												]
											}, `reattach:${item.workspaceId}`)),
											filteredDeletedItems.map((item) => (0, react_jsx_runtime.jsxs)("div", {
												className: "dsham_settingsRow",
												children: [
													(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconFolderCloseMedium, { size: 16 }),
													(0, react_jsx_runtime.jsxs)("div", {
														className: "dsham_settingsContent",
														children: [
															(0, react_jsx_runtime.jsxs)("div", {
																className: "dsham_deletedWorkspaceHead",
																children: [
																	(0, react_jsx_runtime.jsx)("strong", { style: { fontSize: 13 }, children: item.title }),
																	(0, react_jsx_runtime.jsx)("span", { className: "dsham_deletedWorkspaceBadge" + (item.directoryExists ? "" : " is-missing"), children: t(item.directoryExists ? "organizer.deletedWorkspacePresentBadge" : "organizer.deletedWorkspaceMissingBadge") }),
																	item.hasActive && (0, react_jsx_runtime.jsx)("span", { className: "dsham_deletedWorkspaceBadge is-active", children: t("organizer.deletedWorkspaceActiveBadge") })
																]
															}),
															(0, react_jsx_runtime.jsx)("div", { className: "dsham_wsPath", children: item.cwd }),
															(0, react_jsx_runtime.jsx)("div", { className: "dsham_settingsMeta", children: t("organizer.deletedWorkspaceMeta", { unarchived: item.unarchivedCount, archived: item.archivedCount, hidden: item.hiddenCount, size: formatWsBytes(item.totalSizeBytes) }) })
														]
													}),
													(0, react_jsx_runtime.jsxs)("div", {
														className: "dsham_deletedWorkspaceActions",
														children: [
															item.directoryExists && (item.unarchivedCount + item.archivedCount > 0) && typeof restoreWorkspaceHistory === "function" && (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button, Object.assign({
																variant: "outline" as const,
																size: "sm" as const,
																disabled: busy || deletedWorkspaceCleaning || workspaceOpBusyId !== null,
																onClick: () => restoreHistoryDir(item.cwd, "restore", item.title),
																children: workspaceOpBusyId === `restore:${item.cwd}` ? t("archives.workspacesRestoring") : t("archives.workspacesRestore")
															}, { "data-dsham-restore-history-cwd": item.cwd })),
															typeof cleanDeletedWorkspaces === "function" && (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Button, {
																variant: "outline",
																size: "sm",
																className: "dsham_btnDanger",
																disabled: busy || deletedWorkspaceCleaning || item.hasActive || workspaceOpBusyId !== null,
																title: item.hasActive ? t("organizer.deletedWorkspaceActiveHint") : undefined,
																onClick: () => requestCleanDeletedWorkspace({ kind: "single", item }),
																children: t(deletedWorkspaceCleaning ? "organizer.cleaning" : "organizer.deletedWorkspaceCleanOne")
															})
														]
													})
												]
											}, `deleted:${item.cwd}`))
										]
									})
							]
						})
					]
				}) : (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, {
					children: [groups.length > 0 && (0, react_jsx_runtime.jsx)(ArchiveSelectionToolbar, {
					selectedCount: selectedSessionIds.length,
					hiddenCount: selectedSessionIds.length - selectedVisibleCount,
					allVisibleSelected, selectedVisibleCount, visibleCount: visibleSessionIds.length, busy, t,
					onToggle: toggleVisibleSelection,
					onClear: () => setSelectedSessionIds([]),
					onArchive: isArchived ? undefined : () => requestArchive([...selectedSessionIds]),
					onRestore: onSelectedUnarchive,
					onDelete: () => requestDelete({ kind: "batch", target: { scope: "sessions", sessionIds: selectedSessionIds }, count: selectedSessionIds.length })
				}), groups.length === 0 ? (0, react_jsx_runtime.jsx)("div", { className: "dsham_settingsEmpty", children: t(isArchived ? "archives.empty" : "archives.emptyUnarchived") }) : filteredGroups.length === 0 ? (0, react_jsx_runtime.jsx)("div", { className: "dsham_settingsEmpty", children: contentSearch.status === "loading" || contentSearch.status === "error" || contentSearch.failures.length ? null : t("archives.emptyFiltered") }) : filteredGroups.map((group) => {
					const target = archivedBatchTargetForGroup(group.key);
					const groupSessionIds = groups.find((item) => item.key === group.key)?.sessions.map((session) => session.id) ?? [];
					const batchInfo = isArchived ? archivedGroupBatches?.get(group.key) : undefined;
					const visibleBatchIds = isArchived ? (batchInfo?.visibleIds ?? []) : groupSessionIds;
					const count = visibleBatchIds.length;
					const batchTarget: BatchTarget = isArchived && batchInfo !== undefined && visibleBatchIds.length < batchInfo.rawCount ? { scope: "sessions", sessionIds: visibleBatchIds } : target;
					return (0, react_jsx_runtime.jsxs)("section", {
						className: "dsham_settingsGroup",
						children: [(0, react_jsx_runtime.jsxs)("div", {
							className: "dsham_settingsGroupHeading",
							children: [(0, react_jsx_runtime.jsx)("h3", { className: "dsham_settingsGroupTitle", children: (0, react_jsx_runtime.jsxs)("button", { type: "button", className: "dsham_groupToggle", "aria-expanded": !collapsedGroups.has(group.key), "aria-controls": "dsham-group-" + encodeURIComponent(group.key), onClick: () => setCollapsedGroups((previous) => { const next = new Set(previous); if (next.has(group.key)) next.delete(group.key); else next.add(group.key); return next; }), children: [(0, react_jsx_runtime.jsx)(collapsedGroups.has(group.key) ? _deepseek_ai_dsh_client_ui_primitives.IconChevronRightOutlineMedium : _deepseek_ai_dsh_client_ui_primitives.IconChevronDownOutlineMedium, {}), (0, react_jsx_runtime.jsx)(collapsedGroups.has(group.key) ? _deepseek_ai_dsh_client_ui_primitives.IconFolderCloseMedium : _deepseek_ai_dsh_client_ui_primitives.IconFolderOpenOutlineMedium, {}), (0, react_jsx_runtime.jsx)("span", { children: group.title })] }) }), (0, react_jsx_runtime.jsxs)("div", { className: "dsham_settingsGroupMeta", children: [(0, react_jsx_runtime.jsx)("span", { className: "dsham_settingsCount", children: t("archives.sessionCount", { n: group.sessions.length }) }), (0, react_jsx_runtime.jsx)(ArchivedGroupActions, { group, busy, onArchive: isArchived ? undefined : () => requestArchive(groupSessionIds, group), onRestore: () => onBatchUnarchive(batchTarget), onDelete: () => requestDelete({ kind: "batch", target: batchTarget, displayScope: target.scope, title: group.title, count }), t })] })]
						}), (0, react_jsx_runtime.jsx)("div", {
							className: "dsham_settingsList", id: "dsham-group-" + encodeURIComponent(group.key),
							hidden: collapsedGroups.has(group.key) || undefined,
							children: !collapsedGroups.has(group.key) && group.sessions.map((session) => (0, react_jsx_runtime.jsxs)("div", {
                  className: "dsham_settingsRow",
                  "data-selected": selectedSessionIdSet.has(session.id),
                  children: [
                    (0, react_jsx_runtime.jsx)(ArchiveSelectionCheckbox, { checked: selectedSessionIdSet.has(session.id), disabled: busy, label: t("archives.selectSession", { name: displayTitle(session, t) }), onChange: (event) => toggleSessionSelection(session.id, event.target.checked) }),
                    (0, react_jsx_runtime.jsxs)("div", { className: "dsham_settingsContent", children: [
                      (0, react_jsx_runtime.jsx)("button", { type: "button", className: "dsham_settingsTitleLink", title: displayTitle(session, t), "aria-label": t("archives.openSession") + t("common.separator") + displayTitle(session, t), disabled: busy || unarchivingSessionIds.has(session.id), onClick: () => viewConversation(session), children: displayTitle(session, t) }),
                      (0, react_jsx_runtime.jsx)("div", { className: "dsham_settingsMeta", children: [archiveTimeLabel(session.updatedAt, t)] }), contentMatches.has(session.id) && react.createElement("button", { type: "button", className: "dsham_settingsSnippet", disabled: busy, title: t(isArchived ? "discovery.preview" : "archives.openSession"), onClick: () => isArchived ? preview.open(session, query) : viewConversation(session) }, react.createElement(HighlightedText, { text: contentMatches.get(session.id)?.snippet ?? "", query }))
                    ] }),
                    (0, react_jsx_runtime.jsxs)("div", { className: "dsham_settingsActions", children: [
                      typeof setSessionFavorite === "function" && settingsButton({ variant: "outline", className: "dsham_iconAction" + (favoriteSet.has(session.id) ? " dsham_favoriteOn" : ""), title: t(favoriteSet.has(session.id) ? "organizer.unfavorite" : "organizer.favorite"), "aria-pressed": favoriteSet.has(session.id), "aria-label": t(favoriteSet.has(session.id) ? "organizer.unfavorite" : "organizer.favorite") + t("common.separator") + displayTitle(session, t), disabled: busy || favoriteBusy || !favoritesReady, onClick: () => toggleFavorite(session.id), children: (0, react_jsx_runtime.jsx)("svg", { viewBox: "0 0 16 16", width: 16, height: 16, fill: favoriteSet.has(session.id) ? "currentColor" : "none", stroke: "currentColor", strokeWidth: 1.4, strokeLinejoin: "round", "aria-hidden": true, style: { display: "block" }, children: (0, react_jsx_runtime.jsx)("path", { d: STAR_PATH }) }) }),
                      settingsButton({ variant: "outline", className: "dsham_iconAction", title: t(isArchived ? "archives.restore" : "archives.archiveSelected"), "aria-label": t(isArchived ? "archives.restore" : "archives.archiveSelected"), disabled: busy || unarchivingSessionIds.has(session.id), onClick: () => isArchived ? onUnarchive(session.id) : performArchive([session.id]), icon: (0, react_jsx_runtime.jsx)(isArchived ? _deepseek_ai_dsh_client_ui_primitives.IconRefreshOutlineMedium : _deepseek_ai_dsh_client_ui_primitives.IconArchiveOutlineMedium, { size: 16 }) }),
                      isArchived && (0, react_jsx_runtime.jsx)(ArchivedSessionMenu, { busy: busy || unarchivingSessionIds.has(session.id), t, title: displayTitle(session, t), onCopyId: () => copyId(session), onPreview: typeof previewArchivedSession === "function" ? () => preview.open(session, query) : undefined, onRestoreOpen: () => viewConversation(session, true), onDelete: () => requestDelete({ kind: "session", session }) })
                    ] })
                  ]
                }, session.id))
						})]
					}, group.key);
				})] }), react.createElement(SettingsModal, {
                    width: 900,
                    className: "dsham_modalWide",
                    portalToBody: true,
                    t,
                    open: preview.target !== null,
                    onClose: preview.close,
                    title: preview.target ? displayTitle(preview.target.session, t) : t("discovery.preview"),
                    footer: modalFooterButton({ variant: "primary", disabled: busy, onClick: () => { if (preview.target) { const session = preview.target.session; preview.close(); return viewConversation(session); } }, children: t("discovery.openFull") }),
                    children: react.createElement(PreviewContent, { preview, t, MarkdownText: _deepseek_ai_dsh_client_ui_primitives.MarkdownText })
                }), archiveTarget === null && deletedWorkspaceTarget === null && error !== null && (0, react_jsx_runtime.jsx)("div", { className: "dsham_settingsError", role: "alert", children: error }), notice !== null && (0, react_jsx_runtime.jsx)("div", { className: "dsham_settingsStatus", role: "status", children: notice }), (0, react_jsx_runtime.jsx)(SettingsModal, {
					t,
					open: archiveTarget !== null,
					onClose: closeArchive,
					title: t("archives.archiveTitle", { n: archiveTarget?.length ?? 0 }), description: archiveGroup === null ? t("archives.archiveSelectedDesc") : t(archiveGroup.key === ARCHIVE_UNGROUPED_KEY ? "archives.archiveUngroupedDesc" : "archives.archiveProjectDesc", { name: archiveGroup.title, n: archiveTarget?.length ?? 0 }),
					footer: (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
						modalFooterButton({ disabled: busy, onClick: closeArchive, children: t("cancel") }),
						modalFooterButton({ variant: "primary", disabled: busy || !archiveTarget?.length, onClick: confirmArchive, children: t("archives.archiveSelected") })
					] }), children: (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
						organizeBatch && (0, react_jsx_runtime.jsx)("p", { children: t(idleRequest ? "organizer.idleConfirm" : "organizer.manualConfirm") }),
						organizeBatch && (0, react_jsx_runtime.jsx)("div", { className: "dsham_archivePreview", children: (archiveTarget ?? []).map((id) => (0, react_jsx_runtime.jsxs)("label", { children: [(0, react_jsx_runtime.jsx)(SelectionCheckbox, { checked: true, disabled: busy, label: displayTitle(sessions.byId[id] ?? { id }, t), onChange: () => setArchiveTarget((current) => (current ?? []).filter((value) => value !== id)) }), displayTitle(sessions.byId[id] ?? { id }, t)] }, id)) }),
						batchProgress && (0, react_jsx_runtime.jsxs)("div", { role: "status", children: [(0, react_jsx_runtime.jsx)("progress", { value: batchProgress.done, max: Math.max(1, batchProgress.total) }), t("organizer.progressCount", { done: batchProgress.done, total: batchProgress.total })] }),
						error !== null && (0, react_jsx_runtime.jsx)("div", { className: "dsham_settingsError", role: "alert", children: error })
					] })
					}), (0, react_jsx_runtime.jsx)(SettingsModal, {
					t,
					open: stopArchive !== null,
					onClose: () => { if (!busy) { setStopArchive(null); setError(null); } },
					title: t("archiveActive.title"),
					...stopArchive === null ? {} : { description: t("archiveActive.desc", { name: stopArchive.title, kinds: stopArchive.kinds }) },
					footer: (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
						modalFooterButton({ disabled: busy, onClick: () => { if (!busy) { setStopArchive(null); setError(null); } }, children: t("cancel") }),
						modalFooterButton({ danger: true, disabled: busy, onClick: async () => {
							if (archiveBusy.current || busy || stopArchive === null || typeof archiveSession !== "function") return;
							archiveBusy.current = true; setBusy(true); setError(null);
							try {
								await archiveSession(stopArchive.sessionId, { stopActivity: true });
								setSelectedSessionIds((previous) => previous.filter((id) => stopArchive === null || id !== stopArchive.sessionId));
								setArchiveTab("archived");
								setNotice(t("archives.archiveSuccess", { n: 1 }));
								setStopArchive(null);
							} catch (reason) {
								setError(reason instanceof Error ? reason.message : String(reason));
							} finally { archiveBusy.current = false; setBusy(false); }
						}, children: t("archiveActive.confirm") })
					] }),
					children: error !== null && (0, react_jsx_runtime.jsx)("div", { className: "dsham_settingsError", role: "alert", children: error })
                }), (0, react_jsx_runtime.jsx)(SettingsModal, {
					t,
					open: deleteTarget !== null,
					onClose: closeDelete,
					title: deleteDialogTitle,
					...deleteDialogDescription === void 0 ? {} : { description: deleteDialogDescription },
					footer: (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [modalFooterButton({ disabled: busy, onClick: closeDelete, children: t("cancel") }), modalFooterButton({ danger: true, disabled: busy, onClick: confirmDelete, children: deleteConfirmLabel })] }),
					children: (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
						busy && (0, react_jsx_runtime.jsxs)("div", { role: "status", children: [deleteTarget?.kind === "batch" ? t("archives.deleteBatchPending") : t("deleteSession.pending"), batchProgress ? (0, react_jsx_runtime.jsx)("progress", { value: batchProgress.done, max: Math.max(1, batchProgress.total), "aria-label": t("organizer.progress") }) : deleteTarget?.kind === "batch" && (0, react_jsx_runtime.jsx)("progress", { "aria-label": t("organizer.progress") }), batchProgress && t("organizer.progressCount", { done: batchProgress.done, total: batchProgress.total })] }),
						error !== null && (0, react_jsx_runtime.jsx)("div", { className: "dsham_settingsError", role: "alert", children: error })
					] })
				}), (0, react_jsx_runtime.jsx)(SettingsModal, {
					t,
					open: deletedWorkspaceTarget !== null,
					onClose: closeDeletedWorkspaceModal,
					title: deletedWorkspaceTarget === null ? "" : deletedWorkspaceTarget.kind === "single" ? t("organizer.deletedWorkspaceConfirmTitle", { name: deletedWorkspaceTarget.item.title }) : t("organizer.deletedWorkspaceConfirmMissingTitle"),
					...deletedWorkspaceTarget === null ? {} : {
						description: deletedWorkspaceTarget.kind === "single"
							? t("organizer.deletedWorkspaceConfirmDesc", {
								n: deletedWorkspaceTarget.item.totalCount,
								cwd: deletedWorkspaceTarget.item.cwd,
								unarchived: deletedWorkspaceTarget.item.unarchivedCount,
								archived: deletedWorkspaceTarget.item.archivedCount,
								hidden: deletedWorkspaceTarget.item.hiddenCount,
							})
							: t("organizer.deletedWorkspaceConfirmMissingDesc", {
								n: deletedWorkspaceTarget.items.length,
								sessions: deletedWorkspaceTarget.items.reduce((sum, item) => sum + item.totalCount, 0),
							}),
					},
					footer: (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
						modalFooterButton({ disabled: busy || deletedWorkspaceCleaning, onClick: closeDeletedWorkspaceModal, children: t("cancel") }),
						modalFooterButton({ danger: true, disabled: busy || deletedWorkspaceCleaning, onClick: confirmCleanDeletedWorkspace, children: t(deletedWorkspaceCleaning ? "organizer.cleaning" : "organizer.deletedWorkspaceConfirmAction") }),
					] }),
					children: (0, react_jsx_runtime.jsxs)(react_jsx_runtime.Fragment, { children: [
						deletedWorkspaceTarget?.kind === "missing" && (0, react_jsx_runtime.jsx)("div", {
							className: "dsham_archivePreview",
							"data-dsham-deleted-workspace-batch-paths": "true",
							children: deletedWorkspaceTarget.items.map((item) => (0, react_jsx_runtime.jsxs)("div", {
								className: "dsham_deletedWorkspaceRow",
								children: [
									(0, react_jsx_runtime.jsx)("div", { className: "dsham_deletedWorkspacePath", children: item.cwd }),
									(0, react_jsx_runtime.jsx)("span", { className: "dsham_settingsCount", children: t("archives.sessionCount", { n: item.totalCount }) }),
								],
							}, item.cwd)),
						}),
						deletedWorkspaceCleaning && (0, react_jsx_runtime.jsxs)("div", { role: "status", children: [t("organizer.cleaning"), (0, react_jsx_runtime.jsx)("progress", { "aria-label": t("organizer.progress") })] }),
						error !== null && (0, react_jsx_runtime.jsx)("div", { className: "dsham_settingsError", role: "alert", children: error }),
					] })
				})] })]
			});
		}
		//#endregion
		//#region ../../../node_modules/.pnpm/clsx@2.1.1/node_modules/clsx/dist/clsx.mjs
		function r(e: unknown): string {
			var t, f, n = "";
			if ("string" == typeof e || "number" == typeof e) n += e;
			else if ("object" == typeof e) if (Array.isArray(e)) {
				var o = e.length;
				for (t = 0; t < o; t++) e[t] && (f = r(e[t])) && (n && (n += " "), n += f);
			} else for (f in e) (e as Record<string, unknown>)[f] && (n && (n += " "), n += f);
			return n;
		}
		function clsx(..._values: unknown[]) {
			for (var e, t, f = 0, n = "", o = arguments.length; f < o; f++) (e = arguments[f]) && (t = r(e)) && (n && (n += " "), n += t);
			return n;
		}
		/** 识别删除路径上“会话已不存在”的稳定标记；保留旧文案作兜底。 */
		function isUnknownSessionError(reason: unknown) {
			const message = reason instanceof Error ? reason.message : String(reason);
			return message.includes("UNKNOWN_SESSION") || message.includes("no such session");
		}
		/** 把删除失败转成当前语言的用户文案。 */
		function formatDeleteError(reason: unknown, t: Translate) {
			if (isUnknownSessionError(reason)) return t("deleteSession.unknown");
			const detail = reason instanceof Error ? reason.message : String(reason);
			return t("deleteSession.failed", { detail });
		}
		function formatUnarchiveError(reason: unknown, t: Translate) {
			if (isUnknownSessionError(reason)) return t("archives.unarchiveUnknown");
			const detail = reason instanceof Error ? reason.message : String(reason);
			return t("archives.unarchiveFailed", { detail });
		}
		function formatBatchFailures(failures: { sessionId: string; message: string }[], t: Translate, format = formatArchiveError) {
			return failures.map((failure) => failure.sessionId + t("common.separator") + format(new Error(failure.message), t)).join("\n");
		}
		function formatArchiveError(reason: unknown, t: Translate) {
			if (isUnknownSessionError(reason)) return t("archives.archiveUnknown");
			const detail = reason instanceof Error ? reason.message : String(reason);
			return t("archives.archiveFailed", { detail });
		}
		/** 0.1.7 宿主拒绝运行中会话时，客户端错误不共享类身份，只认错误名和活动列表。 */
		function activeSessionActivity(reason: unknown) {
			if (reason === null || typeof reason !== "object") return;
			const error = record(reason);
			const rpc = error.rpcError !== null && typeof error.rpcError === "object" ? record(error.rpcError) : undefined;
			const direct = error.name === "WorkspaceActiveSessionError" ? error.activity : undefined;
			const details = rpc?.details;
			const wrapped = error.name === "WorkspaceArchiveError" && rpc?.code === "workspace/session-active" && details !== null && typeof details === "object"
				? record(details).activity
				: undefined;
			const activity = Array.isArray(direct) ? direct : Array.isArray(wrapped) ? wrapped : undefined;
			if (activity === undefined) return;
			const kinds = activity.flatMap((item) => {
				if (item === null || typeof item !== "object") return [];
				const kind = record(item).kind;
				return typeof kind === "string" && kind.length > 0 ? [kind] : [];
			});
			return kinds.length > 0 ? kinds : undefined;
		}
		function activeSessionRefusal(reason: unknown) {
			const kinds = activeSessionActivity(reason);
			if (kinds === undefined || reason === null || typeof reason !== "object") return;
			const error = record(reason);
			const details = error.rpcError !== null && typeof error.rpcError === "object" ? record(error.rpcError).details : undefined;
			const wrappedId = details !== null && typeof details === "object" ? record(details).sessionId : undefined;
			const sessionId = typeof error.sessionId === "string" ? error.sessionId : typeof wrappedId === "string" ? wrappedId : undefined;
			return sessionId === undefined ? undefined : { sessionId, kinds };
		}
		function activeArchiveFromMessage(sessionId: string, message: string) {
			const match = /^cannot archive session '(?:[^'\\]|\\')*': the session is active \((.*)\)$/.exec(message);
			if (match === null) return;
			const kinds = match[1].split(", ").filter((kind) => kind.length > 0);
			return kinds.length > 0 ? { sessionId, kinds } : undefined;
		}
		function formatForkError(reason: unknown, t: Translate) {
			const detail = reason instanceof Error ? reason.message : String(reason);
			return t("archives.forkFailed", { detail });
		}
		/** 判断会话来源是否属于侧栏与归档整理均应隐藏的附属会话（子代理或旁路会话）。 */
		function isHiddenSessionOrigin(origin: string | undefined): boolean {
			return origin === "subagent" || origin === "side";
		}
		/** 判断已知摘要的会话是否应在整理列表与归档分组/批次中隐藏（子代理、旁路或空白占位会话）。 */
		function isHiddenSessionSummary(session: Pick<ClientSession, "origin" | "blank"> | undefined): boolean {
			return session !== void 0 && (isHiddenSessionOrigin(session.origin) || Boolean(session.blank));
		}
		/**
		 * 判断会话是否属于当前工作区主任务侧栏的候选。
		 * 与官方 `sessionVisible` 对齐：排除已归档、子代理与旁路会话、未开始的空白占位和缺失摘要。
		 * IM 渠道与定时任务不再排除，这两类会话会随对应插件放开进入主侧栏。
		 */
		function isWorkspaceTaskCandidate(id: string, sessionMap: Record<string, { origin?: string; blank?: boolean }> | undefined, archived: Set<string>): boolean {
			if (!id || archived.has(id)) return false;
			// 侧栏只渲染有摘要的会话；缺失摘要的 ID 不属于“所见”，不能参与批量归档。
			const summary = sessionMap?.[id];
			if (summary === undefined) return false;
			// 子代理与旁路（side）会话不是主任务侧栏行，官方侧栏也不渲染。
			if (isHiddenSessionOrigin(summary.origin)) return false;
			// 排除未发生对话的空白占位会话（原生侧栏默认隐藏）。
			if (summary.blank) return false;
			return true;
		}
		/**
		 * 从点击目标定位侧栏工作区行，供工作区菜单注入使用。
		 * 只认最近的 `data-row-key` 行：会话行、溢出项或空白区域一律返回 null，
		 * 避免上一次点击工作区留下的上下文串到单条会话的 `...` 菜单。
		 */
		function workspaceMenuTriggerFrom(target: Element | null): { workspaceId: string; title: string } | null {
			const row = target?.closest<HTMLElement>("[data-row-key]") ?? null;
			if (row === null) return null;
			const key = row.getAttribute("data-row-key") ?? "";
			if (!key.startsWith("workspace:")) return null;
			const workspaceId = key.slice("workspace:".length);
			if (!workspaceId) return null;
			const titleEl = row.querySelector<HTMLElement>(".title") ?? row.querySelector<HTMLElement>("[class*='title']");
			return { workspaceId, title: titleEl?.textContent?.trim() || workspaceId };
		}
		/**
		 * 从侧栏工作区行或会话行中定位其操作菜单（"..."）触发按钮。
		 * 优先按 rowActions 下的 actions 语义匹配，避免误取新建会话、折叠或收藏等非菜单按钮。
		 */
		function findRowMenuButton(row: HTMLElement): HTMLButtonElement | null {
			const actionsContainer = row.querySelector<HTMLElement>('[class*="rowActions"]');
			if (!actionsContainer) return null;

			const buttons = Array.from(actionsContainer.querySelectorAll<HTMLButtonElement>("button"));
			if (buttons.length === 0) return null;

			const isStarButton = (btn: HTMLButtonElement): boolean => {
				const className = btn.getAttribute("class") ?? "";
				if (className.includes("dsham_rowStar")) return true;
				if (typeof btn.closest === "function" && Boolean(btn.closest(".dsham_starSlot"))) return true;
				return false;
			};

			const actionBtn = buttons.find((btn) => {
				if (isStarButton(btn)) return false;
				if (btn.getAttribute("aria-haspopup") === "menu") return true;
				const label = (btn.getAttribute("aria-label") ?? btn.getAttribute("title") ?? "").toLowerCase();
				if (/new|create|新建|add|\+|созда|crear|créer|erstellen|novo|新規/.test(label)) return false;
				return /action|操作|действи|more|更多|选项|options|menu|acción|acciones|más|mais|plus|weitere|ações|その他/.test(label);
			});
			return actionBtn ?? null;
		}
		/** 判断一个被点击的按钮是否为行操作菜单触发按钮。 */
		function isRowMenuButton(button: HTMLButtonElement, row: HTMLElement): boolean {
			const menuBtn = findRowMenuButton(row);
			if (menuBtn === button) return true;
			const label = (button.getAttribute("aria-label") ?? button.getAttribute("title") ?? "").toLowerCase();
			return /action|操作|действи|more|更多|选项|options|menu|acción|más|mais|plus|weitere|ações|その他/.test(label);
		}
		/**
		 * 监听侧栏工作区行与会话行的整行右键点击，阻止系统默认右键菜单并唤起对应的 "..." 操作菜单。
		 * 若右键在输入框（重命名中）或特定功能按钮（如新建、星标），则放行或避让。
		 */
		function setupSidebarRowContextMenu(): () => void {
			if (typeof document === "undefined" || typeof document.addEventListener !== "function") return () => {};

			const onContextMenu = (event: MouseEvent) => {
				const target = event.target as Element | null;
				if (!target) return;

				if (target.closest("input, textarea, [contenteditable='true']")) return;

				const row = target.closest<HTMLElement>('[data-row-key^="workspace:"], [data-row-key^="session:"]');
				if (!row) return;

				const clickedButton = target.closest<HTMLButtonElement>("button");
				if (clickedButton && !isRowMenuButton(clickedButton, row)) {
					return;
				}

				const menuBtn = findRowMenuButton(row);
				if (!menuBtn) return;

				event.preventDefault();
				event.stopPropagation();

				menuBtn.click();
			};

			document.addEventListener("contextmenu", onContextMenu, true);
			return () => {
				document.removeEventListener("contextmenu", onContextMenu, true);
			};
		}
		const WORKSPACE_DELETE_TEXTS = [
			"删除工作区",
			"delete workspace",
			"ワークスペースを削除",
			"eliminar espacio de trabajo",
			"supprimer l'espace de travail",
			"arbeitsbereich löschen",
			"удалить рабочую область",
			"удалить рабочее",
			"excluir espaço de trabalho"
		];
		/** 识别工作区操作菜单里的“删除工作区”项；文案缺失时用 danger 类名兜底。 */
		function isWorkspaceDeleteMenuItem(item: { textContent: string | null; className: string }, allowDangerFallback = true): boolean {
			const text = (item.textContent ?? "").toLowerCase();
			if (WORKSPACE_DELETE_TEXTS.some((kw) => text.includes(kw.toLowerCase()))) return true;
			return allowDangerFallback && /(?:^|[_\s-])danger(?:$|[_\s-])/i.test(item.className);
		}
		const EMPTY_PENDING_INTERACTIONS = new Map<string, { kind: string }>();
		const EMPTY_COMPLETED_SESSIONS = /* @__PURE__ */ new Set<string>();
		const EMPTY_SESSION_STATUS: StatusMap = new Map();
		function useEmptySessionPendingInteraction<T>(selector: (value: Map<string, { kind: string }>) => T) {
			return selector(EMPTY_PENDING_INTERACTIONS);
		}
		function useEmptySessionStatus<T>(selector: (value: StatusMap) => T) {
			return selector(EMPTY_SESSION_STATUS);
		}
		function factsFromSessionStatus(status: StatusMap) {
			const pending = new Map<string, { kind: string }>();
			const completed = new Set<string>();
			if (status instanceof Map) {
				for (const [id, entry] of status) {
					if (entry?.pendingInteraction !== undefined) pending.set(id, entry.pendingInteraction);
					if (entry?.completionUnread === true) completed.add(id);
				}
			}
			return { pending, completed };
		}
		function useSessionUiFacts(usePending: PendingHook, useStatus: StatusHook, preferStatus: boolean) {
			const pending = usePending((s) => s);
			const status = useStatus((s) => s);
			return preferStatus ? factsFromSessionStatus(status) : { pending, completed: EMPTY_COMPLETED_SESSIONS };
		}
		const sidebarReveal = {
			listeners: new Set<(sessionId: string) => void>(),
			request(sessionId: string) {
				for (const listener of this.listeners) listener(sessionId);
			},
			subscribe(listener: (sessionId: string) => void) {
				this.listeners.add(listener);
				return () => { this.listeners.delete(listener); };
			}
		};
		/** Row display title: blank rows show the localized New Session label. */
		function displayTitle(node: { blank?: boolean; title?: string; displayTitle?: string }, t: Translate) {
			return node.blank ? t("session.new") : node.title ?? node.displayTitle ?? "";
		}
		/** 归档页使用绝对时间，方便在历史记录中准确辨识会话。 */
		function archiveTimeLabel(updatedAt: number, t: Translate) {
			const date = new Date(updatedAt);
			const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
			return t("archives.timestamp", { date: t("date.ymd", { y: date.getFullYear(), m: date.getMonth() + 1, d: date.getDate() }), time });
		}
		//#region dsh-archive-manager: settings section
		const ARCHIVE_TABS_CSS = [
			".dsham_archiveTabsLocked{opacity:.5}",
			".dsham_archiveTabs{display:grid!important;box-sizing:border-box!important;height:32px!important;min-height:32px!important;max-height:32px!important;padding:2px!important;--segmented-tabs-inset:2px!important;border:0!important;border-radius:var(--dsw-radius-sm,8px)!important;box-shadow:inset 0 0 0 .5px var(--dsw-alias-border-l2)!important;background:var(--dsw-alias-bg-layer-1)!important}",
			".dsham_archiveTabs>span[aria-hidden=\"true\"],.dsham_archiveTabs>[class*=\"indicator\"]{inset:2px auto 2px 2px!important;border-radius:6px!important;border:0.5px solid var(--dsw-alias-border-l3,rgba(255,255,255,.12))!important;background:var(--dsw-alias-bg-layer-3,rgba(255,255,255,.08))!important;box-shadow:none!important}",
			".dsham_archiveTabs [role=tab]{display:inline-flex!important;align-items:center!important;justify-content:center!important;gap:6px!important;height:28px!important;padding:0 12px!important;border-radius:6px!important;font-size:13px!important;line-height:20px!important;color:var(--dsw-alias-label-secondary)!important;text-align:center!important;box-sizing:border-box!important;transition:color 150ms ease!important}",
			".dsham_archiveTabs [role=tab]:hover{color:var(--dsw-alias-label-primary)!important}",
			".dsham_archiveTabs [role=tab][aria-selected=\"true\"]{color:var(--dsw-alias-label-primary)!important;font-weight:600!important}",
			".dsham_tabLabel{display:inline-flex;align-items:center;justify-content:center;gap:6px}",
			".dsham_tabLabel svg{flex:none;display:block}"
		].join("");
		// 设置导航图标：100% 对齐 dshmarket 规范，采用纯属性标记 + CSS ::before 伪元素，禁止 DOM prepend 注入避免移动端文字重叠
		const SETTINGS_NAV_ICON_MARKER = "data-dsham-nav-icon";
		const SETTINGS_NAV_ROW_SELECTOR = '[role="dialog"] nav button';
		const ARCHIVE_NAV_ICON_CSS = [
			`[${SETTINGS_NAV_ICON_MARKER}] > svg { display: none !important; }`,
			`[${SETTINGS_NAV_ICON_MARKER}]::before {`,
			`  content: '';`,
			`  flex: none;`,
			`  width: 16px;`,
			`  height: 16px;`,
			`  background-color: currentColor;`,
			`  -webkit-mask: url("data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2016%2016%22%3E%3Cg%20fill%3D%22none%22%20stroke%3D%22black%22%20stroke-width%3D%221.3%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%3E%3Cpath%20d%3D%22M13.5%202.5H2.5C1.94772%202.5%201.5%202.94772%201.5%203.5V4.5C1.5%205.05228%201.94772%205.5%202.5%205.5H13.5C14.0523%205.5%2014.5%205.05228%2014.5%204.5V3.5C14.5%202.94772%2014.0523%202.5%2013.5%202.5Z%22%2F%3E%3Cpath%20d%3D%22M2.5%205.5V13.5C2.5%2013.7652%202.60536%2014.0196%202.79289%2014.2071C2.98043%2014.3946%203.23478%2014.5%203.5%2014.5H12.5C12.7652%2014.5%2013.0196%2014.3946%2013.2071%2014.2071C13.3946%2014.0196%2013.5%2013.7652%2013.5%2013.5V5.5%22%2F%3E%3Cpath%20d%3D%22M6.5%209.5H9.5%22%2F%3E%3C%2Fg%3E%3C%2Fsvg%3E") center / contain no-repeat;`,
			`  mask: url("data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2016%2016%22%3E%3Cg%20fill%3D%22none%22%20stroke%3D%22black%22%20stroke-width%3D%221.3%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%3E%3Cpath%20d%3D%22M13.5%202.5H2.5C1.94772%202.5%201.5%202.94772%201.5%203.5V4.5C1.5%205.05228%201.94772%205.5%202.5%205.5H13.5C14.0523%205.5%2014.5%205.05228%2014.5%204.5V3.5C14.5%202.94772%2014.0523%202.5%2013.5%202.5Z%22%2F%3E%3Cpath%20d%3D%22M2.5%205.5V13.5C2.5%2013.7652%202.60536%2014.0196%202.79289%2014.2071C2.98043%2014.3946%203.23478%2014.5%203.5%2014.5H12.5C12.7652%2014.5%2013.0196%2014.3946%2013.2071%2014.2071C13.3946%2014.0196%2013.5%2013.7652%2013.5%2013.5V5.5%22%2F%3E%3Cpath%20d%3D%22M6.5%209.5H9.5%22%2F%3E%3C%2Fg%3E%3C%2Fsvg%3E") center / contain no-repeat;`,
			`  -webkit-mask-repeat: no-repeat;`,
			`  mask-repeat: no-repeat;`,
			`  -webkit-mask-position: center;`,
			`  mask-position: center;`,
			`  -webkit-mask-size: 16px 16px;`,
			`  mask-size: 16px 16px;`,
			`}`
		].join("\n");
		/** 设置导航行是否就是本插件的“归档会话”入口。 */
		function isOwnSettingsNavRow(rowText: string | null | undefined, label: string): boolean {
			const wanted = String(label ?? "").trim();
			return wanted.length > 0 && String(rowText ?? "").trim() === wanted;
		}
		interface TouchCandidate {
			nodeType?: number;
			parentElement?: TouchCandidate | null;
			firstElementChild?: TouchCandidate | null;
			lastElementChild?: TouchCandidate | null;
			hasAttribute?(name: string): boolean;
			getAttribute?(name: string): string | null;
			matches?(selector: string): boolean;
			querySelector?(selector: string): unknown;
			closest?(selector: string): unknown;
		}
		/**
		 * 识别富文本输入框根节点（直接读属性，避免误触发测试桩的宽泛 matches 模拟）。
		 * 前提：宿主弹层与菜单通过 portal 挂载在 document.body 下，而非嵌套在 contenteditable="true" 内部。
		 */
		function isComposerRootCandidate(element: TouchCandidate): boolean {
			return typeof element.hasAttribute === "function" &&
				(element.hasAttribute("data-composer-input") || element.getAttribute?.("contenteditable") === "true");
		}
		/** 判断节点是否位于富文本输入框子树内部，并将沿途祖先写入批次缓存。 */
		function isInsideComposerSubtree(node: TouchCandidate | null | undefined, cache: Map<object, boolean>): boolean {
			if (!node || node.nodeType !== 1) return false;
			const cached = cache.get(node);
			if (cached !== undefined) return cached;
			const trail: TouchCandidate[] = [];
			let cursor: TouchCandidate | null | undefined = node;
			let inside = false;
			while (cursor && cursor.nodeType === 1) {
				const known = cache.get(cursor);
				if (known !== undefined) {
					inside = known;
					break;
				}
				trail.push(cursor);
				if (isComposerRootCandidate(cursor)) {
					inside = true;
					break;
				}
				cursor = cursor.parentElement;
			}
			for (const item of trail) cache.set(item, inside);
			return inside;
		}
		/**
		 * 单遍扫描变更批次触及的目标选择器列表；每个选择器保持原始字面量调用 DOM API，
		 * 避免拼接选择器破坏宿主或测试桩的精确匹配，并按选择器隔离祖先链缓存。
		 */
		function scanMutationSelectors(
			records: readonly MutationRecord[],
			selectors: readonly string[],
			composerCache?: Map<object, boolean>,
		): boolean[] {
			const hits = selectors.map(() => false);
			let pendingCount = selectors.length;
			if (pendingCount === 0 || records.length === 0) return hits;

			const sharedComposerCache = composerCache ?? new Map<object, boolean>();
			const states = selectors.map((selector) => ({
				selector,
				skipComposer: !selector.includes("composer") && !selector.includes("contenteditable"),
				ancestorCache: new Map<object, boolean>(),
				lastVerifiedFalseTarget: null as TouchCandidate | null,
			}));
			const allSkipComposer = states.every((state) => state.skipComposer);
			let lastSkippedTarget: TouchCandidate | null = null;

			const targetInSelector = (
				element: TouchCandidate,
				state: (typeof states)[number],
			): boolean => {
				const cached = state.ancestorCache.get(element);
				if (cached !== undefined) return cached;
				if (typeof element.matches === "function" && element.matches(state.selector)) {
					state.ancestorCache.set(element, true);
					return true;
				}
				const parent = element.parentElement;
				if (parent && state.ancestorCache.get(parent) === false) {
					state.ancestorCache.set(element, false);
					return false;
				}
				const hit = typeof element.closest === "function" && element.closest(state.selector) !== null;
				state.ancestorCache.set(element, hit);
				if (!hit && parent) {
					let cursor: TouchCandidate | null | undefined = parent;
					while (cursor && cursor.nodeType === 1 && !state.ancestorCache.has(cursor)) {
						state.ancestorCache.set(cursor, false);
						cursor = cursor.parentElement;
					}
				}
				return hit;
			};

			const nodeTouchesState = (
				element: TouchCandidate,
				target: TouchCandidate | null,
				targetVerifiedFalse: boolean,
				markAddedFalse: boolean,
				state: (typeof states)[number],
			): boolean => {
				if (state.skipComposer && isComposerRootCandidate(element)) return false;
				if (typeof element.matches === "function" && element.matches(state.selector)) return true;
				const hasFirstChildProp = "firstElementChild" in element;
				if (!hasFirstChildProp) {
					if (typeof element.querySelector === "function" && element.querySelector(state.selector) !== null) return true;
				} else {
					const firstChild = element.firstElementChild ?? null;
					if (firstChild !== null) {
						// 单个无子元素节点（如 <p><span>...</span></p>）直接匹配，跳过完整子树查询。
						if (
							firstChild === element.lastElementChild &&
							firstChild.firstElementChild === null &&
							typeof firstChild.matches === "function"
						) {
							if (firstChild.matches(state.selector)) return true;
							if (markAddedFalse && targetVerifiedFalse && element.parentElement === target) {
								state.ancestorCache.set(firstChild, false);
							}
						} else if (typeof element.querySelector === "function" && element.querySelector(state.selector) !== null) {
							return true;
						}
					}
				}
				if (targetVerifiedFalse && element.parentElement === target) {
					if (markAddedFalse) state.ancestorCache.set(element, false);
					return false;
				}
				if (element.parentElement === null && typeof element.matches === "function") return false;
				return typeof element.closest === "function" && element.closest(state.selector) !== null;
			};

			for (let recordIndex = 0; recordIndex < records.length && pendingCount > 0; recordIndex += 1) {
				const record = records[recordIndex];
				if (record.type === "characterData") {
					const parent = record.target?.parentElement as unknown as TouchCandidate | null | undefined;
					if (!parent) continue;
					const insideComposer = allSkipComposer &&
						(parent === lastSkippedTarget || isInsideComposerSubtree(parent, sharedComposerCache));
					if (insideComposer) {
						lastSkippedTarget = parent;
						continue;
					}
					for (let s = 0; s < states.length; s += 1) {
						if (hits[s]) continue;
						const state = states[s];
						if (state.skipComposer && isInsideComposerSubtree(parent, sharedComposerCache)) continue;
						if (targetInSelector(parent, state)) {
							hits[s] = true;
							pendingCount -= 1;
						}
					}
					continue;
				}

				const target = record.target as unknown as TouchCandidate | null;
				if (target && target.nodeType === 1 && allSkipComposer) {
					if (target === lastSkippedTarget) continue;
					if (isInsideComposerSubtree(target, sharedComposerCache)) {
						lastSkippedTarget = target;
						continue;
					}
				}

				for (let s = 0; s < states.length; s += 1) {
					if (hits[s]) continue;
					const state = states[s];
					let targetVerifiedFalse = false;
					if (target && target.nodeType === 1) {
						if (state.skipComposer && isInsideComposerSubtree(target, sharedComposerCache)) continue;
						if (target === state.lastVerifiedFalseTarget) {
							targetVerifiedFalse = true;
						} else if (targetInSelector(target, state)) {
							hits[s] = true;
							pendingCount -= 1;
							continue;
						} else {
							targetVerifiedFalse = true;
							state.lastVerifiedFalseTarget = target;
						}
					}

					const addedNodes = record.addedNodes;
					if (addedNodes) {
						let matched = false;
						for (let index = 0; index < addedNodes.length; index += 1) {
							const node = addedNodes[index];
							if (node.nodeType !== 1) continue;
							if (nodeTouchesState(node as unknown as TouchCandidate, target, targetVerifiedFalse, true, state)) {
								matched = true;
								break;
							}
						}
						if (matched) {
							hits[s] = true;
							pendingCount -= 1;
							continue;
						}
					}

					const removedNodes = record.removedNodes;
					if (removedNodes) {
						let matched = false;
						for (let index = 0; index < removedNodes.length; index += 1) {
							const node = removedNodes[index];
							if (node.nodeType !== 1) continue;
							if (nodeTouchesState(node as unknown as TouchCandidate, target, targetVerifiedFalse, false, state)) {
								matched = true;
								break;
							}
						}
						if (matched) {
							hits[s] = true;
							pendingCount -= 1;
						}
					}
				}
			}

			return hits;
		}
		/** 判断变更批次是否触及指定选择器（含其后代与祖先容器），避免巨型草稿挂载或流式输出时重复扫描无关子树。 */
		function mutationTouches(records: readonly MutationRecord[], selector: string, composerCache?: Map<object, boolean>): boolean {
			return scanMutationSelectors(records, [selector], composerCache)[0] === true;
		}
		interface BodyObserverEntry {
			selector: string;
			onTouch: () => void;
			hub: BodyObserverHub;
		}
		interface BodyObserverHub {
			doc: Document;
			body: HTMLElement;
			ObserverCtor: typeof MutationObserver;
			observer: MutationObserver;
			entries: Set<BodyObserverEntry>;
		}
		let bodyObserverHub: BodyObserverHub | null = null;
		/**
		 * 共享单一的 document.body MutationObserver：避免多路观察器对同批 DOM 变更重复建表并全量遍历；
		 * 绝不在 document.body 上开启 characterData，并单遍扫描去重后的订阅选择器再精确唤醒。
		 */
		function observeBodyMutations(selector: string, onTouch: () => void): { disconnect(): void } {
			if (typeof document === "undefined" || !document.body || typeof MutationObserver === "undefined") {
				return { disconnect() {} };
			}
			if (
				bodyObserverHub === null ||
				bodyObserverHub.doc !== document ||
				bodyObserverHub.body !== document.body ||
				bodyObserverHub.ObserverCtor !== MutationObserver
			) {
				const previousHub = bodyObserverHub;
				previousHub?.observer.disconnect();
				// 仅在同一 document 与 MutationObserver 环境下替换 document.body 时迁移订阅；切换了全局 document（如测试隔离）则开启新表。
				const canMigrate = previousHub !== null && previousHub.doc === document && previousHub.ObserverCtor === MutationObserver;
				const entries = canMigrate ? previousHub.entries : new Set<BodyObserverEntry>();
				const hub: BodyObserverHub = {
					doc: document,
					body: document.body,
					ObserverCtor: MutationObserver,
					entries,
					observer: null as unknown as MutationObserver,
				};
				for (const existing of entries) existing.hub = hub;
				hub.observer = new MutationObserver((records) => {
					if (hub.entries.size === 0 || records.length === 0) return;
					const composerCache = new Map<object, boolean>();
					const snapshot = Array.from(hub.entries);
					const uniqueSelectors: string[] = [];
					const selectorIndex = new Map<string, number>();
					for (const item of snapshot) {
						if (!selectorIndex.has(item.selector)) {
							selectorIndex.set(item.selector, uniqueSelectors.length);
							uniqueSelectors.push(item.selector);
						}
					}
					const hits = scanMutationSelectors(records, uniqueSelectors, composerCache);
					for (const item of snapshot) {
						if (!hub.entries.has(item)) continue;
						const idx = selectorIndex.get(item.selector);
						if (idx !== undefined && hits[idx]) {
							try {
								item.onTouch();
							} catch (err) {
								console.warn("archive-manager: DOM observer callback failed", err);
							}
						}
					}
				});
				hub.observer.observe(document.body, { childList: true, subtree: true });
				bodyObserverHub = hub;
			}
			const hub = bodyObserverHub;
			const entry: BodyObserverEntry = { selector, onTouch, hub };
			hub.entries.add(entry);
			let disconnected = false;
			return {
				disconnect() {
					if (disconnected) return;
					disconnected = true;
					const activeHub = entry.hub;
					activeHub.entries.delete(entry);
					if (activeHub.entries.size === 0) {
						activeHub.observer.disconnect();
						if (bodyObserverHub === activeHub) bodyObserverHub = null;
					}
				},
			};
		}
		/**
		* 100% 对齐 dshmarket：用纯属性标记控制 ::before 伪元素渲染图标。
		* 不修改任何 DOM 节点，避免移动端列表项排版下与文字重叠冲突。
		*/
		function applySettingsNavIcon(button: HTMLElement, label: string): boolean {
			const isOwn = isOwnSettingsNavRow(button.textContent, label);
			if (isOwn) {
				const hasSlotIcon = Array.from(button.children).some((child) =>
					child.tagName === "SPAN" &&
					(child.className.includes("navIcon") || child.getAttribute("aria-hidden") === "true")
				) || Boolean(button.querySelector?.('[class*="navIcon"]'));
				if (hasSlotIcon) {
					if (button.hasAttribute(SETTINGS_NAV_ICON_MARKER)) {
						button.removeAttribute(SETTINGS_NAV_ICON_MARKER);
						return true;
					}
					return false;
				}
				if (button.getAttribute(SETTINGS_NAV_ICON_MARKER) === "") return false;
				button.setAttribute(SETTINGS_NAV_ICON_MARKER, "");
				return true;
			}
			if (button.hasAttribute(SETTINGS_NAV_ICON_MARKER)) {
				button.removeAttribute(SETTINGS_NAV_ICON_MARKER);
				return true;
			}
			return false;
		}
		/** 卸载时移除标记属性，恢复宿主原始导航图标。 */
		function restoreSettingsNavIcon(button: HTMLElement): boolean {
			if (!button.hasAttribute(SETTINGS_NAV_ICON_MARKER)) return false;
			button.removeAttribute(SETTINGS_NAV_ICON_MARKER);
			return true;
		}
		/** 监听设置弹层导航，语言或 DOM 变化后重新匹配本插件入口。 */
		function installSettingsNavIcon(ctx: ClientContext) {
			if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
			ctx.effect(() => {
				// 导航图标在设置弹层打开时就要可见，不能依赖归档页自身是否已渲染。
				const styleId = "dsham-nav-icon-style";
				let style = document.getElementById(styleId) as HTMLStyleElement | null;
				if (style === null) {
					style = document.createElement("style");
					style.id = styleId;
					style.textContent = ARCHIVE_NAV_ICON_CSS;
					(document.head ?? document.documentElement).append(style);
				} else if (style.textContent !== ARCHIVE_NAV_ICON_CSS) {
					style.textContent = ARCHIVE_NAV_ICON_CSS;
				}
				let disposed = false;
				let scheduled = false;
				const navObservers = new Map<Element, { navObserver: MutationObserver; parentObserver: MutationObserver | null }>();
				const getActiveNavs = (): Element[] => {
					const all = typeof document.querySelectorAll === "function"
						? Array.from(document.querySelectorAll('[role="dialog"] nav'))
						: [];
					if (all.length > 0) return all;
					const first = typeof document.querySelector === "function"
						? document.querySelector('[role="dialog"] nav')
						: null;
					return first !== null ? [first] : [];
				};
				const syncNavCharacterObserver = () => {
					const activeNavs = getActiveNavs().filter((nav) => (nav as { isConnected?: boolean }).isConnected !== false);
					const activeSet = new Set(activeNavs);
					for (const [nav, handles] of navObservers) {
						if (!activeSet.has(nav) || (nav as { isConnected?: boolean }).isConnected === false) {
							handles.navObserver.disconnect();
							handles.parentObserver?.disconnect();
							navObservers.delete(nav);
						}
					}
					if (typeof MutationObserver !== "function") return;
					for (const nav of activeNavs) {
						if (navObservers.has(nav)) continue;
						// 仅在设置弹窗开启时局部监听导航文本变化，避免在 document.body 上全局开启 characterData。
						const navObserver = new MutationObserver(() => schedule());
						navObserver.observe(nav, { childList: true, subtree: true, characterData: true });
						const parent = (nav as { parentElement?: Element | null }).parentElement ?? null;
						let parentObserver: MutationObserver | null = null;
						if (parent !== null && parent !== document.body && parent !== document.documentElement) {
							parentObserver = new MutationObserver(() => schedule());
							parentObserver.observe(parent, { childList: true });
						}
						navObservers.set(nav, { navObserver, parentObserver });
					}
				};
				const sync = () => {
					scheduled = false;
					if (disposed) return;
					const label = ctx.locale.bind(NS)("archived.badge");
					for (const row of document.querySelectorAll<HTMLElement>(SETTINGS_NAV_ROW_SELECTOR)) applySettingsNavIcon(row, label);
					syncNavCharacterObserver();
				};
				const schedule = () => {
					if (scheduled || disposed) return;
					scheduled = true;
					if (typeof requestAnimationFrame === "function") requestAnimationFrame(sync);
					else setTimeout(sync, 16);
				};
				sync();
				const observer = observeBodyMutations('[role="dialog"] nav', schedule);
				return () => {
					disposed = true;
					observer.disconnect();
					for (const handles of navObservers.values()) {
						handles.navObserver.disconnect();
						handles.parentObserver?.disconnect();
					}
					navObservers.clear();
					for (const row of document.querySelectorAll<HTMLElement>(`[${SETTINGS_NAV_ICON_MARKER}]`)) restoreSettingsNavIcon(row);
					style?.remove?.();
				};
			}, "archive-manager: settings nav icon");
		}
		const ARCHIVE_SETTINGS_CSS = [
			".dsham_settings{container-type:inline-size;min-width:0;box-sizing:border-box;width:100%;padding:0 0 32px;color:var(--dsw-alias-label-primary)}",
			".dsham_settingsHeader{display:flex;flex-direction:column;align-items:stretch;gap:16px;margin-bottom:16px}",
			".dsham_settings h2{margin:0;font-size:24px;line-height:32px;font-weight:600;letter-spacing:-.4px;white-space:nowrap}",
			".dsham_settingsIntro{margin:12px 0 0;max-width:42em;color:var(--dsw-alias-label-tertiary);font-size:14px;line-height:22px}",
			".dsham_settingsToolbar{display:flex;align-items:center;gap:8px;margin-bottom:16px;width:100%;min-width:0}",
			".dsham_settingsSearch{display:flex;align-items:center;gap:8px;min-width:0;width:100%;flex-wrap:nowrap}",
			"@container(max-width:520px){.dsham_settingsSearch{flex-wrap:wrap}}",
			".dsham_settingsSearch .dsham_searchField{flex:1 1 0;min-width:120px;width:auto;box-sizing:border-box}",
			".dsham_viewSortContainer{flex:0 0 auto;position:relative;box-sizing:border-box}",
			".dsham_viewSortBtn{height:32px!important;padding:0 8px!important;font-size:13px!important;box-sizing:border-box}",
			".dsham_viewSortBtn.has-filter{border-color:var(--dsw-alias-state-business-primary)!important;color:var(--dsw-alias-state-business-primary)!important}",
			".dsham_settingsFilter{display:inline-flex;position:relative}",
			".dsham_settingsSearch .dsham_projectFilter{flex:0 0 auto;max-width:120px;min-width:0;box-sizing:border-box}",
			".dsham_settingsSearch .dsham_projectFilter > span{display:inline-block;max-width:100%;box-sizing:border-box}",
			".dsham_settingsSearch .dsham_projectFilter .dsham_menuSelectBtn{display:inline-flex!important;width:100%;max-width:120px;padding:0 8px;box-sizing:border-box;overflow:hidden}",
			".dsham_settingsSearch .dsham_projectFilter .dsham_selectLabel{flex:1 1 auto;min-width:0;max-width:80px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px}",
			".dsham_settingsSearch .dsham_dateFilter{flex:0 0 125px;width:125px;min-width:125px;position:relative;box-sizing:border-box}",
			".dsham_dateRange{width:100%;box-sizing:border-box}",
			".dsham_dateTrigger{height:32px!important;padding:0 8px!important;gap:5px!important;border:0.5px solid var(--dsw-alias-border-l2)!important;border-radius:var(--dsw-radius-sm,8px)!important;background:var(--dsw-alias-bg-layer-1)!important;box-sizing:border-box}",
			".dsham_dateTrigger .dsham_dateText{font-size:12px!important;line-height:20px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
			".dsham_srOnly{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0;opacity:0;pointer-events:none}",
			".dsham_menuSelectBtn{display:inline-flex!important;align-items:center;justify-content:space-between;gap:6px;width:auto!important;max-width:100%;min-width:0!important;height:32px!important;padding:0 10px;border:0.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);box-sizing:border-box;font:inherit;font-size:13px;cursor:pointer}",
			".dsham_selectLabel{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;font-weight:normal;text-align:left}",
			".dsham_settingsGroup{margin:0 0 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-button-elevated-fill));overflow:hidden;transition:border-color 150ms ease}",
			".dsham_settingsGroupHeading{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:38px;padding:0 10px;margin:0;user-select:none}",
			".dsham_settingsGroupTitle{display:flex;align-items:center;gap:8px;min-width:0;margin:0;color:var(--dsw-alias-label-primary);font-size:13px;font-weight:600}",
			".dsham_settingsGroupTitle svg{flex:none;color:var(--dsw-alias-label-secondary)}",
			".dsham_settingsCount{flex:none;color:var(--dsw-alias-label-tertiary);font-size:12px}",
			".dsham_settingsList{display:grid;overflow:hidden;border:0;border-top:1px solid var(--dsw-alias-border-l2);border-radius:0;background:transparent}",
			".dsham_settingsList[hidden]{display:none!important;border:0!important}",
			".dsham_settingsRow{display:grid;grid-template-columns:16px minmax(0,1fr) auto;align-items:center;gap:8px;min-height:40px;padding:4px 10px;border-bottom:1px solid var(--dsw-alias-border-l2)}",
			".dsham_settingsRow:last-child{border-bottom:0}",
			".dsham_settingsContent{min-width:0;flex:1}",
			".dsham_settingsMeta{margin-top:1px;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:13px}",
			".dsham_settingsActions{display:flex;align-items:center;gap:4px;flex:none}",
			".dsham_settingsEmpty{padding:28px 8px;color:var(--dsw-alias-label-secondary);text-align:center}",
			".dsham_settingsError{margin-top:10px;color:var(--dsw-alias-state-error-primary);font-size:12px;white-space:pre-line}",
			".dsham_wsSectionSub{margin:-4px 0 12px;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}",
			".dsham_wsPath{margin-top:2px;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:14px;overflow-wrap:anywhere}",
			".dsham_deletedWorkspaceActions{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;flex:none}",
			"@container(max-width:520px){.dsham_settingsHeader{margin-bottom:16px}.dsham_settingsGroup{margin-bottom:10px}.dsham_settingsRow{padding:4px 8px}.dsham_settingsActions{gap:2px}}"
		].join("");
		const ARCHIVE_SETTINGS_BATCH_CSS = ".dsham_settingsTitleLink{display:block;max-width:100%;padding:0;border:0;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;font-weight:600;line-height:16px;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:pointer}.dsham_settingsTitleLink:hover:not(:disabled){text-decoration:underline;text-underline-offset:3px}.dsham_settingsTitleLink:disabled{cursor:default;opacity:.6}.dsham_groupToggle{display:flex;align-items:center;gap:8px;min-width:0;max-width:100%;padding:4px 0;border:0;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}.dsham_groupToggle span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.dsham_settingsRow:hover{background:var(--dsw-alias-interactive-bg-hover)}.dsham_settingsRow[data-selected=true]{background:var(--dsw-alias-interactive-bg-hover)}.dsham_settingsTitleLink:focus-visible,.dsham_groupToggle:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#3b82f6);outline-offset:2px}@container(max-width:400px){.dsham_settingsRow{gap:6px;padding:4px 6px}.dsham_settingsActions{gap:0}.dsham_settingsMeta{font-size:10px}}.dsham_settingsGroupMeta{display:flex;align-items:center;gap:8px;flex:none;flex-wrap:wrap}.dsham_settingsStatus{margin-top:10px;color:var(--dsw-alias-label-secondary);font-size:12px}.dsham_checkbox{flex:none;box-sizing:border-box;width:16px;height:16px;margin:0;accent-color:var(--dsw-alias-brand-primary);cursor:pointer}.dsham_checkbox:focus-visible{outline:var(--dsw-focus-ring-width,1px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}.dsham_checkbox:disabled{opacity:.5;cursor:default}button.dsham_favoriteOn{color:#e8b931}button.dsham_favoriteOn:not(:disabled):hover{color:#e8b931!important;border-color:#e8b931!important}";
		const ARCHIVE_SETTINGS_EXTERNAL_LINK_CSS = ".dsham_settingsHeaderCard{box-sizing:border-box;display:flex;flex-direction:column;gap:12px;padding:18px 20px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg,16px);margin-bottom:16px}.dsham_settingsTitleRow{display:flex;align-items:center;gap:8px 12px;min-width:0;flex-wrap:wrap}.dsham_settingsLinks{display:flex;align-items:center;gap:8px;flex-wrap:wrap}@media(max-width:720px){.dsham_settingsTitleRow{flex-wrap:wrap}}";
		const ARCHIVE_SETTINGS_SELECTION_CSS = ".dsham_settingsSelection{margin:-8px 0 16px;padding:4px 0 12px;border-bottom:1px solid var(--dsw-alias-border-l2)}.dsham_settingsSelectionMain{display:flex;flex-wrap:wrap;align-items:center;gap:10px 16px;min-height:36px}.dsham_settingsSelectionSummary{display:flex;flex-wrap:wrap;align-items:center;gap:12px;min-width:0;max-width:100%}.dsham_settingsSelectionToggle{display:inline-flex;flex:none;white-space:nowrap;align-items:center;gap:12px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px;cursor:pointer}.dsham_settingsSelectionActions{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:10px;max-width:100%;margin-left:auto}.dsham_settingsSelectionScope{margin:8px 0 0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:20px;overflow-wrap:anywhere}";
		/** 设置页筛选使用宿主官方原语 Menu 规范封装，彻底摆脱 Ant Design 下拉的虚拟列表和样式限制。 */
		function ArchiveProjectSelect({ id, className, value, options, onChange, disabled = false, "aria-label": ariaLabel, title, tabIndex, "aria-hidden": ariaHidden }: { id?: string; className?: string; value: string; options: {value: string; label: string; title?: string}[]; onChange(value: string): void; disabled?: boolean; "aria-label": string; title?: string; tabIndex?: number; "aria-hidden"?: boolean }) {
			const [open, setOpen] = react.useState(false);

			const items = react.useMemo(() => {
				return options.map((opt) => ({
					id: opt.value,
					label: opt.label
				}));
			}, [options]);

			const current = options.find((opt) => opt.value === value);
			const currentText = current?.label ?? ariaLabel;

			return (0, react_jsx_runtime.jsx)("div", {
				id,
				tabIndex,
				"aria-hidden": ariaHidden,
				className: className === undefined ? "dsham_settingsFilter" : `dsham_settingsFilter ${className}`,
				children: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Menu, {
					open,
					onClose: () => setOpen(false),
					onSelect: (selectedId: string) => {
						if (!disabled) onChange(selectedId);
						setOpen(false);
					},
					selectedId: value,
					align: "start",
					portal: true,
					dense: true,
					listClassName: "dsham_selectDropdown",
					anchor: (0, react_jsx_runtime.jsxs)(_deepseek_ai_dsh_client_ui_primitives.Button, {
						variant: "outline",
						size: "sm",
						role: "combobox",
						"aria-label": ariaLabel,
						"aria-expanded": open,
						disabled,
						tabIndex,
						"aria-hidden": ariaHidden,
						title: title ?? current?.title ?? current?.label ?? ariaLabel,
						className: "dsham_menuSelectBtn" + (open ? " is-open" : ""),
						onClick: () => {
							if (!disabled) setOpen((prev) => !prev);
						},
						children: [
							(0, react_jsx_runtime.jsx)("span", { className: "dsham_selectLabel", children: currentText }),
							(0, react_jsx_runtime.jsx)("svg", {
								viewBox: "0 0 16 16",
								width: 12,
								height: 12,
								fill: "none",
								stroke: "currentColor",
								strokeWidth: 1.8,
								strokeLinecap: "round",
								strokeLinejoin: "round",
								style: { marginLeft: 4, transition: "transform 150ms ease", transform: open ? "rotate(180deg)" : "none", flex: "none" },
								children: (0, react_jsx_runtime.jsx)("path", { d: "m4 6 4 4 4-4" })
							})
						]
					}),
					items: items as unknown as { id: string; label: ReactNode }[]
				})
			});
		}
		/** Codex 风格的视图与排序复合菜单：两段式分组（筛选会话 + 排序方式），并在内部透传隐形代理节点保障单测兼容。 */
		function ArchiveViewSortMenu({
			id,
			t,
			disabled = false,
			favoritesOnly,
			setFavoritesOnly,
			favoriteBusy = false,
			sortBy,
			setSortBy,
			options
		}: {
			id?: string;
			t: Translate;
			disabled?: boolean;
			favoritesOnly: boolean;
			setFavoritesOnly?(val: boolean): void;
			favoriteBusy?: boolean;
			sortBy: string;
			setSortBy(val: string): void;
			options: { value: string; label: string }[];
		}) {
			const [open, setOpen] = react.useState(false);

			type ViewSortMenuEntry =
				| { id: string; label: ReactNode; disabled?: boolean; danger?: boolean }
				| { type: "separator"; id: string }
				| { type: "label"; id: string; text: string };

			const items = react.useMemo(() => {
				const result: ViewSortMenuEntry[] = [];
				if (typeof setFavoritesOnly === "function") {
					result.push({
						type: "label",
						id: "lbl_view_filter",
						text: t("organizer.favoriteFilter") || "筛选会话"
					});
					result.push({
						id: "filter:all",
						label: t("organizer.allSessions") || "全部会话"
					});
					result.push({
						id: "filter:favorites",
						label: t("organizer.favoritesOnly") || "只看收藏"
					});
					result.push({
						type: "separator",
						id: "sep_view_filter"
					});
				}
				result.push({
					type: "label",
					id: "lbl_view_sort",
					text: t("archives.sortLabel") || "排序方式"
				});
				for (const opt of options) {
					result.push({
						id: `sort:${opt.value}`,
						label: opt.label
					});
				}
				return result;
			}, [t, setFavoritesOnly, options]);

			const onSelect = (id: string) => {
				if (id.startsWith("filter:")) {
					if (typeof setFavoritesOnly === "function" && !favoriteBusy) {
						setFavoritesOnly(id === "filter:favorites");
					}
				} else if (id.startsWith("sort:")) {
					setSortBy(id.slice(5));
				}
				setOpen(false);
			};

			const currentSort = options.find((o: { value: string; label: string }) => o.value === sortBy);
			const buttonLabel = favoritesOnly
				? (t("organizer.favoritesOnly") || "只看收藏")
				: (t("organizer.allChats") || "全部聊天");
			const buttonTitle = `${buttonLabel} · ${currentSort?.label ?? sortBy}`;

			return (0, react_jsx_runtime.jsxs)("div", {
				id,
				className: "dsham_viewSortContainer",
				children: [
					(0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Menu, {
						open,
						onClose: () => setOpen(false),
						onSelect,
						selectedIds: [favoritesOnly ? "filter:favorites" : "filter:all", `sort:${sortBy}`],
						align: "end",
						portal: true,
						dense: true,
						listClassName: "dsham_viewSortDropdown",
						anchor: (0, react_jsx_runtime.jsxs)(_deepseek_ai_dsh_client_ui_primitives.Button, {
							variant: "outline",
							size: "sm",
							role: "combobox",
							"aria-label": t("archives.viewOptions") || "视图选项",
							"aria-expanded": open,
							disabled,
							title: buttonTitle,
							className: "dsham_menuSelectBtn dsham_viewSortBtn" + (open ? " is-open" : "") + (favoritesOnly ? " has-filter" : ""),
							onClick: () => { if (!disabled) setOpen(prev => !prev); },
							children: [
								(0, react_jsx_runtime.jsxs)("svg", {
									viewBox: "0 0 16 16",
									width: 13,
									height: 13,
									fill: "none",
									stroke: "currentColor",
									strokeWidth: 1.3,
									strokeLinecap: "round",
									strokeLinejoin: "round",
									style: { flex: "none", marginRight: 4 },
									children: [
										(0, react_jsx_runtime.jsx)("line", { x1: 2.5, y1: 4.5, x2: 13.5, y2: 4.5 }),
										(0, react_jsx_runtime.jsx)("circle", { cx: 5, cy: 4.5, r: 1.5, fill: "var(--dsw-alias-bg-layer-1)" }),
										(0, react_jsx_runtime.jsx)("line", { x1: 2.5, y1: 11.5, x2: 13.5, y2: 11.5 }),
										(0, react_jsx_runtime.jsx)("circle", { cx: 11, cy: 11.5, r: 1.5, fill: "var(--dsw-alias-bg-layer-1)" })
									]
								}),
								(0, react_jsx_runtime.jsx)("span", { className: "dsham_selectLabel", children: buttonLabel }),
								(0, react_jsx_runtime.jsx)("svg", {
									viewBox: "0 0 16 16",
									width: 11,
									height: 11,
									fill: "none",
									stroke: "currentColor",
									strokeWidth: 1.8,
									strokeLinecap: "round",
									strokeLinejoin: "round",
									style: { marginLeft: 3, transition: "transform 150ms ease", transform: open ? "rotate(180deg)" : "none", flex: "none" },
									children: (0, react_jsx_runtime.jsx)("path", { d: "m4 6 4 4 4-4" })
								})
							]
						}),
						items: items as unknown as { id: string; label: ReactNode }[]
					})
				]
			});
		}
		/** 选择摘要与动作分组显示；跨筛选范围单独提示，避免被紧凑布局隐藏。 */
		function ArchiveSelectionToolbar({ selectedCount, hiddenCount, allVisibleSelected, selectedVisibleCount, visibleCount, busy, t, onToggle, onClear, onRestore, onDelete, onArchive }: { selectedCount: number; hiddenCount: number; allVisibleSelected: boolean; selectedVisibleCount: number; visibleCount: number; busy: boolean; t: Translate; onToggle(value: boolean): void; onClear(): void; onRestore?: () => void; onDelete?: () => void; onArchive?: () => void }) {
			const hasSelection = selectedCount > 0;
			return (0, react_jsx_runtime.jsxs)("div", {
				className: "dsham_settingsSelection",
				children: [(0, react_jsx_runtime.jsxs)("div", {
					className: "dsham_settingsSelectionMain",
					children: [(0, react_jsx_runtime.jsxs)("div", {
						className: "dsham_settingsSelectionSummary",
						children: [(0, react_jsx_runtime.jsxs)("label", {
							className: "dsham_settingsSelectionToggle",
							title: t("archives.selectAllFiltered"),
							children: [(0, react_jsx_runtime.jsx)(ArchiveSelectionCheckbox, {
								checked: allVisibleSelected, indeterminate: selectedVisibleCount > 0 && !allVisibleSelected,
								disabled: busy || visibleCount === 0, label: t("archives.selectAllFiltered"),
								onChange: (event) => onToggle(event.target.checked)
							}), (0, react_jsx_runtime.jsx)("span", { "aria-live": "polite", children: hasSelection ? t("archives.selectedCount", { n: selectedCount }) : t("archives.selectAllFiltered") })]
						}), hasSelection && settingsButton({ disabled: busy, "aria-label": t("archives.clearSelection"), onClick: onClear, children: t("archives.clearSelectionShort") })]
					}), hasSelection && (0, react_jsx_runtime.jsxs)("div", {
						className: "dsham_settingsSelectionActions",
						children: onArchive ? [settingsButton({ disabled: busy, onClick: onArchive, children: t("archives.archiveSelected") })] : [settingsButton({ disabled: busy, "aria-label": t("archives.restoreSelected"), onClick: onRestore, children: t("archives.restore") }), settingsButton({ disabled: busy, className: "dsham_btnDanger", "aria-label": t("archives.deleteSelected"), onClick: onDelete, children: t("archives.deleteSelectionShort") })]
					})]
				}), hiddenCount > 0 && (0, react_jsx_runtime.jsx)("p", { className: "dsham_settingsSelectionScope", role: "status", children: t("archives.selectionHiddenHint", { hidden: hiddenCount }) })]
			});
		}
		function ArchiveSelectionCheckbox({ checked, indeterminate = false, disabled = false, label, onChange }: { checked: boolean; indeterminate?: boolean; disabled?: boolean; label: string; onChange: (event: { target: { checked: boolean } }) => void }) {
			return (0, react_jsx_runtime.jsx)(SelectionCheckbox, { checked, indeterminate, disabled, label, onChange });
		}
		function moreIcon() {
			return (0, react_jsx_runtime.jsx)("svg", {
				viewBox: "0 0 16 16",
				width: 16,
				height: 16,
				"aria-hidden": true,
				focusable: "false",
				children: [3.5, 8, 12.5].map((cx) => (0, react_jsx_runtime.jsx)("circle", { cx, cy: 8, r: 1.15, fill: "none", stroke: "currentColor", strokeWidth: 1.5 }, cx))
			});
		}
		/** 会话行上的更多操作，弹出层用宿主 Menu。 */
		function ArchivedSessionMenu({ busy, title, t, onPreview, onRestoreOpen, onDelete, onCopyId }: { busy: boolean; title: string; t: Translate; onPreview?: () => void; onRestoreOpen?: () => void; onDelete?: () => void; onCopyId?: () => void }) {
			const [open, setOpen] = (0, react.useState)(false);
			const choose = (id: string) => { if (busy) return; setOpen(false); if (id === "copyId") return onCopyId?.(); if (id === "preview") return onPreview?.(); if (id === "restoreOpen") return onRestoreOpen?.(); if (id === "delete") onDelete?.(); };
			const items = [
				...onPreview ? [{ id: "preview", label: t("discovery.preview"), icon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconBrowseOutlineMedium, { size: 16 }), danger: false }] : [],
				...onRestoreOpen ? [{ id: "restoreOpen", label: t("archives.restoreOpen"), icon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconUnarchiveOutlineMedium, { size: 16 }), danger: false }] : [],
				...onCopyId ? [{ id: "copyId", label: t("details.copyId"), icon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconCopyOutlineMedium, { size: 16 }), danger: false }] : [],
				...onDelete ? [{ id: "delete", label: t("menu.deleteSession"), icon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconTrashOutlineMedium, { size: 16 }), danger: true }] : []
			];
			return (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Menu, {
				open: !busy && open, align: "end", portal: true, dense: true, items, onSelect: choose, onClose: () => setOpen(false),
				anchor: settingsButton({ variant: "outline", className: "dsham_iconAction", disabled: busy, title: t("archives.moreActions"), "aria-label": t("archives.moreActions") + t("common.separator") + title, "aria-haspopup": "menu", "aria-expanded": open && !busy, icon: moreIcon(), onClick: () => { if (!busy) setOpen((value) => !value); } })
			});
		}
		/** 项目标题右侧的批量菜单，向左展开，归档项保持危险色。 */
		function ArchivedGroupActions({ group, busy, onArchive, onRestore, onDelete, t }: { group: ArchivedGroup; busy: boolean; onArchive?: () => void; onRestore?: () => void; onDelete?: () => void; t: Translate }) {
			const ungrouped = group.key === ARCHIVE_UNGROUPED_KEY;
			const items = onArchive ? [{
				id: "archive",
				label: t(ungrouped ? "archives.archiveUngrouped" : "archives.archiveProject"),
				icon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconArchiveOutlineMedium, { size: 16 }),
				danger: true
			}] : [{
				id: "restore",
				label: t(ungrouped ? "archives.restoreUngrouped" : "archives.restoreProject"),
				icon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconUnarchiveOutlineMedium, { size: 16 }),
				danger: false
			}, {
				id: "delete",
				label: t(ungrouped ? "archives.deleteUngrouped" : "archives.deleteProject"),
				icon: (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconTrashOutlineMedium, { size: 16 }),
				danger: true
			}];
			const [open, setOpen] = (0, react.useState)(false);
			const menuLabel = t(ungrouped ? "archives.ungroupedActions" : "archives.projectActions", { name: group.title });
			const choose = (id: string) => {
				if (busy) return;
				if (id === "archive") onArchive?.();
				else if (id === "restore") onRestore?.();
				else if (id === "delete") onDelete?.();
			};
			return (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.Menu, {
				open: !busy && open, align: "end", portal: true, dense: true, items, onSelect: (id: string) => { setOpen(false); choose(id); }, onClose: () => setOpen(false),
				anchor: settingsButton({
					variant: "outline", className: "dsham_iconAction", disabled: busy, "aria-label": menuLabel, "aria-haspopup": "menu", "aria-expanded": open && !busy,
					icon: moreIcon(), onClick: () => { if (!busy) setOpen((value) => !value); }
				})
			});
		}
		/** 设置页“未分组”桶的稳定 key（workspaceId 均为非空 uuid，不会冲突）。 */
		const ARCHIVE_UNGROUPED_KEY = "__ungrouped__";
		function archivedBatchTargetForGroup(groupKey: string): BatchTarget {
			return groupKey === ARCHIVE_UNGROUPED_KEY ? { scope: "ungrouped" } : { scope: "workspace", workspaceId: groupKey };
		}
		/** 按分组一次汇总归档批量目标与可见数量，避免渲染循环重复扫描全量归档集合。 */
		function deriveArchivedGroupBatches(archivedSessionIds: readonly string[], items: readonly ClientWorkspace[], byId: Record<string, ClientSession>) {
			const owner = new Map<string, string>();
			for (const workspace of items) {
				for (const sessionId of workspace.sessionIds) {
					if (!owner.has(sessionId)) owner.set(sessionId, workspace.workspaceId);
				}
			}
			const batches = new Map<string, { rawCount: number; visibleIds: string[] }>();
			for (const id of new Set(archivedSessionIds ?? [])) {
				const key = owner.get(id) ?? ARCHIVE_UNGROUPED_KEY;
				let entry = batches.get(key);
				if (entry === void 0) {
					entry = { rawCount: 0, visibleIds: [] };
					batches.set(key, entry);
				}
				entry.rawCount += 1;
				if (!isHiddenSessionSummary(byId[id])) entry.visibleIds.push(id);
			}
			return batches;
		}
		/** 客户端按当前快照派生批量目标；传入摘要表时排除已知空白/附属会话，仍保留缺失摘要的陈旧 ID。 */
		function deriveArchivedBatchIds(archivedSessionIds: readonly string[], items: readonly ClientWorkspace[], target: BatchTarget, byId?: Record<string, ClientSession>) {
			const ids = [...new Set(archivedSessionIds ?? [])].filter((id) => !isHiddenSessionSummary(byId?.[id]));
			if (target.scope === "all") return ids;
			if (target.scope === "sessions") {
				const selected = new Set(target.sessionIds ?? []);
				return ids.filter((id) => selected.has(id));
			}
			if (target.scope === "workspace") {
				const accounted = new Set(items.find((workspace) => workspace.workspaceId === target.workspaceId)?.sessionIds ?? []);
				return ids.filter((id) => accounted.has(id));
			}
			const accounted = new Set(items.flatMap((workspace) => workspace.sessionIds));
			return ids.filter((id) => !accounted.has(id));
		}
		/** 当前筛选结果中的可选会话；按列表显示顺序去重。 */
		function archivedSessionIdsInGroups(groups: readonly ArchivedGroup[]) {
			return [...new Set(groups.flatMap((group) => group.sessions.map((session) => session.id)))];
		}
		/** 只保留仍属于权威归档集合的选中项，避免对已变化的列表执行旧操作。 */
		function pruneArchivedSelection(selectedSessionIds: readonly string[], archivedSessionIds: readonly string[]) {
			const archived = new Set(archivedSessionIds);
			return [...new Set(selectedSessionIds)].filter((id) => archived.has(id));
		}
		/** 向当前选择中加入或移除一组可见会话，供“全选筛选结果”复用。 */
		function toggleArchivedSelection(selectedSessionIds: readonly string[], sessionIds: readonly string[], checked: boolean) {
			const selected = new Set(selectedSessionIds);
			for (const sessionId of sessionIds) {
				if (checked) selected.add(sessionId);
				else selected.delete(sessionId);
			}
			return [...selected];
		}
		/** 把批量删除结果转换为准确区分“已删除”与“陈旧标记已清理”的反馈。 */
		function archivedDeleteFeedback(result: DeletedBatch, t: Translate) {
			const deleted = result.deletedSessionIds.length;
			const skipped = result.skippedSessionIds.length;
			if (result.failures.length > 0) return {
				kind: "error",
				message: t("archives.deletePartial", { deleted, skipped, failed: result.failures.length, detail: result.failures[0].message })
			};
			if (skipped > 0 && deleted > 0) return {
				kind: "notice",
				message: t("archives.deleteSuccessWithSkipped", { deleted, skipped })
			};
			if (skipped > 0) return {
				kind: "notice",
				message: t("archives.deleteSkipped", { n: skipped })
			};
			return { kind: "notice", message: t("archives.deleteSuccess", { n: deleted }) };
		}
		/** 普通非空用户会话可归档；子代理、旁路与空占位会话不进入整理列表。 */
		function unarchivedSessionIds(byId: Record<string, ClientSession>, archivedSessionIds: readonly string[]) {
			const archived = new Set(archivedSessionIds);
			return Object.values(byId).filter((session) => !isHiddenSessionSummary(session) && !archived.has(session.id)).map((session) => session.id);
		}
		/**
		* 设置页归档分组派生：按工作区分组，组 key 用 workspaceId（上游允许
		* 不同路径的工作区同名，title 不能作 React key / 筛选 value），未归入
		* 任何工作区的归档会话进“未分组”桶；隐藏 subagent、side 与 blank 空白会话。
		* @param byId - 会话摘要表（缺失摘要的归档会话不进列表）。
		* @param items - 工作区列表（Host 顺序，含唯一 workspaceId）。
		* @param archivedSessionIds - 注册表全局归档集合。
		* @param ungroupedLabel - “未分组”显示文案。
		* @returns 分组数组（仅含有会话的组），每项含 key / title / sessions。
		*/
		function deriveArchivedGroups(byId: Record<string, ClientSession>, items: readonly ClientWorkspace[], archivedSessionIds: readonly string[], ungroupedLabel: string) {
			const byWorkspace: ArchivedGroup[] = items.map((workspace) => ({
				key: workspace.workspaceId,
				title: workspace.title,
				ids: new Set(workspace.sessionIds),
				sessions: []
			}));
			const ungrouped: ClientSession[] = [];
			for (const id of archivedSessionIds) {
				const session = byId[id];
				if (session === void 0 || isHiddenSessionSummary(session)) continue;
				const group = byWorkspace.find((workspace) => workspace.ids?.has(id));
				(group === void 0 ? ungrouped : group.sessions).push(session);
			}
			const result = byWorkspace.filter((group) => group.sessions.length > 0);
			if (ungrouped.length > 0) result.push({ key: ARCHIVE_UNGROUPED_KEY, title: ungroupedLabel, sessions: ungrouped });
			return result;
		}
		/**
		* 归档设置页排序：时间排序同时按每组首条会话排列项目，字母排序则
		* 同时排列项目名和组内标题；所有输入均复制后排序，不改写 store 快照。
		*/
		function sortArchivedGroups(groups: readonly ArchivedGroup[], sortBy: string, createdAtById: Record<string, number>, t: Translate, archivedSessionIds: readonly string[] = []) {
			const compareText = (left: unknown, right: unknown) => String(left).localeCompare(String(right), void 0, { numeric: true, sensitivity: "base" });
			const archiveIndexMap = new Map<string, number>();
			if (Array.isArray(archivedSessionIds)) {
				for (let i = 0; i < archivedSessionIds.length; i++) {
					archiveIndexMap.set(archivedSessionIds[i], i);
				}
			}
			const timestampOf = (session: ClientSession) => {
				const value = sortBy === "created" ? createdAtById[session.id] : session.updatedAt;
				return typeof value === "number" && Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY;
			};
			const compareSessions = (left: ClientSession, right: ClientSession) => {
				if (sortBy === "archived") {
					const leftOrder = archiveIndexMap.get(left.id) ?? -1;
					const rightOrder = archiveIndexMap.get(right.id) ?? -1;
					const difference = rightOrder - leftOrder;
					if (difference !== 0) return difference;
				}
				if (sortBy !== "alphabetical") {
					const byTime = timestampOf(right) - timestampOf(left);
					if (Number.isFinite(byTime) && byTime !== 0) return byTime;
				}
				return compareText(displayTitle(left, t), displayTitle(right, t)) || compareText(left.id, right.id);
			};
			const result = groups.map((group) => ({ ...group, sessions: [...group.sessions].sort(compareSessions) }));
			return result.sort((left, right) => {
				if (sortBy === "archived") {
					const leftTop = left.sessions[0]?.id;
					const rightTop = right.sessions[0]?.id;
					const leftOrder = leftTop !== undefined ? (archiveIndexMap.get(leftTop) ?? -1) : -1;
					const rightOrder = rightTop !== undefined ? (archiveIndexMap.get(rightTop) ?? -1) : -1;
					const difference = rightOrder - leftOrder;
					if (difference !== 0) return difference;
				}
				if (sortBy !== "alphabetical") {
					const byTime = timestampOf(right.sessions[0]) - timestampOf(left.sessions[0]);
					if (Number.isFinite(byTime) && byTime !== 0) return byTime;
				}
				return compareText(left.title, right.title) || compareText(left.key, right.key);
			});
		}

		const zh = {
			...organizerZh, ...discoveryZh,
            "locale.language": "zh", "service.unavailable": "服务尚未就绪，请重试",
            "common.close": "关闭",
            "entry.location.title": "入口展示位置",
            "entry.location.desc": "选择归档管理入口的展示位置（至少保留一处，防止无法打开面板）。",
            "entry.location.both": "两边显示",
            "entry.location.sidebar": "仅侧边栏",
            "entry.location.settings": "仅设置",
            "entry.location.saveFailed": "保存入口设置失败，请检查网络或重启宿主进程",
            "sidebar.favoriteStar.title": "侧栏收藏星标",
			"sidebar.favoriteStar.desc": "选择侧栏会话收藏星标的展示模式。隐藏后仍可通过右键菜单收藏和筛选。",
			"sidebar.favoriteStar.all": "全部显示",
			"sidebar.favoriteStar.favorites": "仅已收藏",
			"sidebar.favoriteStar.none": "完全隐藏",
			"sidebar.favoriteStar.saveFailed": "保存收藏星标设置失败，请检查网络或重启宿主进程",
			"archiveTools.enabled.title": "启用归档对话工具",
			"archiveTools.enabled.desc": "开启后向对话挂载 archive_list、archive_sessions、archive_history、archive_restore 四个内置工具；关闭后立即卸载以减少上下文占用，不影响面板中的手动操作。",
			"archiveTools.enabled.saveFailed": "保存归档工具开关失败，请检查网络或重启宿主进程",
			"archives.archiveProject": "归档该项目的全部聊天",
			"archives.archiveUngrouped": "归档全部未分组聊天",
			"archives.archiveProjectDesc": "将“{name}”中全部 {n} 条未归档会话归档，不受当前搜索筛选影响。之后可在“已归档”中恢复。",
			"archives.archiveUngroupedDesc": "将全部 {n} 条未分组的未归档会话归档，不受当前搜索筛选影响。之后可在“已归档”中恢复。",

			"archives.tab.archived": "已归档",
			"archives.tab.unarchived": "未归档",
			"archives.searchUnarchived": "搜索未归档聊天",
			"archives.emptyUnarchived": "暂无未归档会话。",
			"archives.archiveSelected": "归档",
			"archives.openSession": "打开",
			"archives.moreActions": "更多操作",
			"archives.archiveSelectedDesc": "将选中的会话归档，包含当前筛选隐藏的已选项。之后可在“已归档”中查看和恢复。",
			"archives.archiveSuccess": "已归档 {n} 条会话。",
			"archives.archiveBatchFailed": "批量归档失败：{detail}",

			"archives.navigationUnavailable": "当前宿主无法保持归档对话，请使用“恢复并打开”。",
			"archives.sessionNotRetained": "宿主未保留目标会话，请重新打开或恢复后再试。",
			"archives.restoreOpen": "恢复打开",
			"archives.selectedCount": "已选 {n} 条",
			"archives.selectionHiddenHint": "含当前未显示的 {hidden} 条，也将参与操作",
			"archives.clearSelectionShort": "清空",
			"archives.restore": "恢复",
			"archives.archiveTitle": "归档 {n} 个聊天？",
			"archives.deleteSelectionShort": "删除",
			"archives.clearSelection": "清空选择",

			"group.ungrouped": "未分组",
			"session.new": "新会话",
			"menu.deleteSession": "删除会话",
			"archived.badge": "归档会话",
			"archives.title": "归档会话",
			"archives.description": "管理已归档会话，或选择未归档会话进行批量归档。",
			"archives.viewProject": "GitHub",
			"archives.feedback": "问题反馈",
			"archives.empty": "暂无已归档会话",
			"archives.emptyFiltered": "没有符合筛选条件的聊天",
			"archives.searchPlaceholder": "搜索已归档聊天",
			"archives.sortLabel": "排序方式",
			"archives.viewOptions": "视图选项",
			"archives.sortArchived": "最近归档",
			"archives.sortUpdated": "更新时间",
			"archives.sortCreated": "创建时间",
			"archives.sortAlphabetical": "按字母顺序",
			"archives.projectFilter": "按项目筛选",
			"archives.allProjects": "所有项目",
			"discovery.timeRange": "时间范围",
			"organizer.allChats": "全部聊天",
			"archives.sessionCount": "{n} 个聊天",
			"archives.selectAllFiltered": "全选当前筛选结果",
			"archives.selectSession": "选择会话“{name}”",
			"archives.restoreSelected": "恢复所选",
			"archives.deleteSelected": "删除所选",
			"archives.timestamp": "{date}，{time}",
			"archives.restoreProject": "恢复项目全部聊天",
			"archives.restoreUngrouped": "全部恢复",
			"archives.deleteProject": "删除项目全部聊天",
			"archives.deleteUngrouped": "全部删除",
			"archives.projectActions": "项目“{name}”的归档操作",
			"archives.ungroupedActions": "未分组聊天的归档操作",
			"archives.restoreSuccess": "已恢复 {n} 个已归档聊天。",
			"archives.restoreBatchFailed": "批量恢复失败：{detail}",
			"archives.deleteSelectedTitle": "删除所选已归档聊天",
			"archives.deleteSelectedDesc": "将永久删除所选的 {n} 个已归档聊天及其子代理（含正在运行的）和记录。其他聊天不会受影响，此操作不可恢复。",
			"archives.deleteSelectedConfirm": "删除所选聊天",
			"archives.deleteProjectTitle": "删除“{name}”中的已归档聊天",
			"archives.deleteProjectDesc": "将永久删除“{name}”中的 {n} 个已归档聊天及其子代理和记录。项目目录和未归档聊天不会受影响，此操作不可恢复。",
			"archives.deleteProjectConfirm": "删除项目全部聊天",
			"archives.deleteUngroupedTitle": "删除未分组的已归档聊天",
			"archives.deleteUngroupedDesc": "将永久删除未分组中的 {n} 个已归档聊天及其子代理和记录。其他项目和未归档聊天不会受影响，此操作不可恢复。",
			"archives.deleteUngroupedConfirm": "删除未分组的全部聊天",
			"archives.deleteBatchPending": "正在删除已归档聊天…",
			"archives.deleteSuccess": "已删除 {n} 个已归档聊天。",
			"archives.deleteSuccessWithSkipped": "已删除 {deleted} 个已归档聊天；另清理 {skipped} 个已不存在会话的归档记录。",
			"archives.deleteSkipped": "已清理 {n} 个已不存在会话的归档记录。",
			"archives.deletePartial": "已删除 {deleted} 个聊天，清理 {skipped} 个已不存在会话的归档记录；{failed} 个删除失败：{detail}",
			"archives.unarchiveUnknown": "会话已不存在，无法取消归档。",
			"archives.unarchiveFailed": "取消归档失败：{detail}",
			"archives.archiveUnknown": "会话已不存在，无法归档。",
			"archives.archiveFailed": "归档失败：{detail}",
			"archives.archiveActive": "会话仍在运行（{kinds}）。",
			"archiveActive.title": "停止并归档",
			"archiveActive.desc": "“{name}”仍有正在进行的工作：{kinds}。归档前会停止这些工作。",
			"archiveActive.confirm": "停止并归档",
			"archives.forkFailed": "分叉会话失败：{detail}",
			"deleteSession.title": "删除会话",
			"deleteSession.confirmTitle": "删除会话？",
			"deleteSession.desc": "将永久删除会话“{name}”及其子代理（含正在运行的）和全部记录（对话内容、统计、缓存），此操作不可恢复。",
			"deleteSession.pending": "正在删除会话…",
			"deleteSession.unknown": "会话已不存在或已被删除。",
			"deleteSession.failed": "删除会话失败：{detail}",
			"menu.archiveWorkspace": "归档工作区",
			"menu.copyWorkspacePath": "复制目录",
			"menu.openInExplorer": "打开目录",
			"menu.moveSession": "移动到工作区",
			"moveSession.noOtherWorkspaces": "暂无可移动的其他工作区",
			"moveSession.success": "会话已成功移动到“{name}”",
			"archiveWorkspace.title": "归档 {n} 个会话？",
			"archiveWorkspace.desc": "这会将“{name}”中的会话归档。之后可以在“设置 → 归档会话”中找到它们。",
			"archiveWorkspace.confirm": "全部归档",
			"archiveWorkspace.pending": "正在归档会话…",
			"menu.archiveWorkspaceSessions": "归档所有会话",
			"hideWorkspace.title": "归档工作区？",
			"hideWorkspace.desc": "“{name}”中仍有 {n} 个正在运行的任务。归档后任务将继续在后台执行，你可以在“设置 → 归档会话 → 工作区”中查看和恢复该工作区。",
			"hideWorkspace.confirm": "继续归档",
			"hideWorkspace.pending": "正在归档工作区…",
			"hideWorkspace.success": "已归档工作区“{name}”",
			"archives.tab.workspaces": "工作区",
			"archives.searchWorkspaces": "搜索工作区名称或路径…",
			"archives.workspacesArchivedTitle": "已归档工作区（{n}）",
			"archives.workspacesArchivedEmpty": "暂无已归档的工作区。",
			"archives.workspacesArchivedTime": "归档于 {time}",
			"archives.workspacesSessionsMeta": "{n} 个会话",
			"archives.workspacesRestore": "恢复工作区",
			"archives.workspacesRestoring": "恢复中…",
			"archives.workspacesRestoreSuccess": "已恢复工作区“{name}”",
			"archives.workspacesHistoryTitle": "未关联工作区的历史记录（{n}）",
			"archives.workspacesHistoryDesc": "这些会话当前未归属到侧栏中的工作区，但日志仍完整保留；可重新关联到对应工作区或重新创建工作区并恢复历史。",
			"archives.workspacesHistoryEmpty": "暂无未关联工作区的历史记录。",
			"archives.workspacesReattach": "重新关联会话",
			"archives.workspacesReattachBadge": "已有工作区（{n} 条未关联）",
			"archives.workspacesReattachSuccess": "已为“{name}”重新关联 {n} 条历史会话。",
			"archives.workspacesReattachPartial": "已为“{name}”重新关联 {restored} 条历史会话，另有 {failed} 条关联失败。",
			"archives.workspacesReattachFailed": "无法为“{name}”重新关联历史会话（{n} 条失败）。",
			"archives.workspacesRestoreHistorySuccess": "已恢复工作区“{name}”并找回 {n} 条历史会话。",
			"archives.workspacesRestoreHistoryPartial": "已恢复工作区“{name}”并找回 {restored} 条历史会话，另有 {failed} 条关联失败。",
			"archives.workspacesRestoreHistoryFailed": "已恢复工作区“{name}”，但 {n} 条历史会话关联失败。",
			"date.ymd": "{y}年{m}月{d}日",
		};
		/** English dictionary, checked complete against the zh key set. */
		const en = {
			...organizerEn, ...discoveryEn,
            "locale.language": "en", "service.unavailable": "The service is not ready. Please retry.",
            "common.close": "Close",
            "entry.location.title": "Entry placement",
            "entry.location.desc": "Choose where to show the entry (at least one is retained to avoid losing access).",
            "entry.location.both": "Both",
            "entry.location.sidebar": "Sidebar only",
            "entry.location.settings": "Settings only",
            "entry.location.saveFailed": "Failed to save entry location. Please check your network or restart the host.",
            "sidebar.favoriteStar.title": "Sidebar favorite star",
			"sidebar.favoriteStar.desc": "Choose how favorite stars are displayed on sidebar session rows. When hidden, stars can still be toggled via context menu.",
			"sidebar.favoriteStar.all": "Show all",
			"sidebar.favoriteStar.favorites": "Favorites only",
			"sidebar.favoriteStar.none": "Hide all",
			"sidebar.favoriteStar.saveFailed": "Failed to save favorite star setting. Please check your network or restart the host.",
			"archiveTools.enabled.title": "Enable archive chat tools",
			"archiveTools.enabled.desc": "Mounts archive_list, archive_sessions, archive_history, and archive_restore in chats. Turn off to unload them immediately and save context without affecting manual panel actions.",
			"archiveTools.enabled.saveFailed": "Failed to save archive tools setting. Please check your network or restart the host.",
			"archives.moreActions": "More actions",
			"archives.archiveProject": "Archive all chats in this project",
			"archives.archiveUngrouped": "Archive all ungrouped chats",
			"archives.archiveProjectDesc": "Archive all {n} unarchived sessions in “{name}”, regardless of the current search filter. You can restore them in Archived.",
			"archives.archiveUngroupedDesc": "Archive all {n} ungrouped, unarchived sessions, regardless of the current search filter. You can restore them in Archived.",

			"archives.tab.archived": "Archived",
			"archives.tab.unarchived": "Unarchived",
			"archives.searchUnarchived": "Search unarchived chats",
			"archives.emptyUnarchived": "No unarchived sessions.",
			"archives.archiveSelected": "Archive",
			"archives.openSession": "Open session",
			"archives.archiveSelectedDesc": "Archive the selected sessions, including selections hidden by the current filter. You can view and restore them in Archived.",
			"archives.archiveSuccess": "Archived {n} sessions.",
			"archives.archiveBatchFailed": "Batch archive failed: {detail}",

			"archives.navigationUnavailable": "This host cannot keep the conversation archived while opening it. Use “Restore and open” instead.",
			"archives.sessionNotRetained": "The host did not keep the requested conversation open. Try again, or restore it before opening.",
			"archives.restoreOpen": "Restore and open",
			"archives.selectedCount": "{n} selected",
			"archives.selectionHiddenHint": "Includes {hidden} hidden by the current filter; actions apply to them too.",
			"archives.clearSelectionShort": "Clear",
			"archives.restore": "Restore",
			"archives.archiveTitle": "Archive {n} chats?",
			"archives.deleteSelectionShort": "Delete",
			"archives.clearSelection": "Clear selection",

			"group.ungrouped": "Ungrouped",
			"session.new": "New Session",
			"menu.deleteSession": "Delete session",
			"archived.badge": "Archived sessions",
			"archives.title": "Archived sessions",
			"archives.description": "Manage archived sessions or select unarchived sessions to archive in bulk.",
			"archives.viewProject": "GitHub",
			"archives.feedback": "Issues",
			"archives.empty": "No archived sessions.",
			"archives.emptyFiltered": "No chats match your filters.",
			"archives.searchPlaceholder": "Search archived chats",
			"archives.sortLabel": "Sort order",
			"archives.viewOptions": "View options",
			"archives.sortArchived": "Recently archived",
			"archives.sortUpdated": "Last updated",
			"archives.sortCreated": "Created",
			"archives.sortAlphabetical": "Alphabetical",
			"archives.projectFilter": "Filter by project",
			"archives.allProjects": "All projects",
			"discovery.timeRange": "Date range",
			"organizer.allChats": "All chats",
			"archives.sessionCount": "{n} chats",
			"archives.selectAllFiltered": "Select all results",
			"archives.selectSession": "Select chat {name}",
			"archives.restoreSelected": "Restore selected",
			"archives.deleteSelected": "Delete selected",
			"archives.timestamp": "{date}, {time}",
			"archives.restoreProject": "Restore all chats in this project",
			"archives.restoreUngrouped": "Restore all",
			"archives.deleteProject": "Delete all chats in this project",
			"archives.deleteUngrouped": "Delete all",
			"archives.projectActions": "Archive actions for project {name}",
			"archives.ungroupedActions": "Archive actions for ungrouped chats",
			"archives.restoreSuccess": "Restored {n} archived chats.",
			"archives.restoreBatchFailed": "Could not restore the archived chats: {detail}",
			"archives.deleteSelectedTitle": "Delete selected archived chats",
			"archives.deleteSelectedDesc": "This permanently deletes the selected {n} archived chats, their child agents (including any that are still running), and their records. Other chats are not affected. This cannot be undone.",
			"archives.deleteSelectedConfirm": "Delete selected chats",
			"archives.deleteProjectTitle": "Delete archived chats in {name}",
			"archives.deleteProjectDesc": "This permanently deletes the {n} archived chats in {name}, their child agents, and their records. The project directory and unarchived chats are not affected. This cannot be undone.",
			"archives.deleteProjectConfirm": "Delete all project chats",
			"archives.deleteUngroupedTitle": "Delete ungrouped archived chats",
			"archives.deleteUngroupedDesc": "This permanently deletes the {n} ungrouped archived chats, their child agents, and their records. Other projects and unarchived chats are not affected. This cannot be undone.",
			"archives.deleteUngroupedConfirm": "Delete all ungrouped chats",
			"archives.deleteBatchPending": "Deleting archived chats…",
			"archives.deleteSuccess": "Deleted {n} archived chats.",
			"archives.deleteSuccessWithSkipped": "Deleted {deleted} archived chats and cleared {skipped} stale archive entries for sessions that no longer exist.",
			"archives.deleteSkipped": "Cleared {n} stale archive entries for sessions that no longer exist.",
			"archives.deletePartial": "Deleted {deleted} chats and cleared {skipped} stale archive entries; {failed} could not be deleted: {detail}",
			"archives.unarchiveUnknown": "This session no longer exists, so it cannot be unarchived.",
			"archives.unarchiveFailed": "Could not unarchive the session: {detail}",
			"archives.archiveUnknown": "This session no longer exists, so it cannot be archived.",
			"archives.archiveFailed": "Could not archive the session: {detail}",
			"archives.archiveActive": "This conversation is still running ({kinds}).",
			"archiveActive.title": "Stop and archive",
			"archiveActive.desc": "“{name}” still has work in progress: {kinds}. Archiving stops that work first.",
			"archiveActive.confirm": "Stop and archive",
			"archives.forkFailed": "Could not fork the session: {detail}",
			"deleteSession.title": "Delete session",
			"deleteSession.confirmTitle": "Delete session?",
			"deleteSession.desc": "This permanently deletes session “{name}”, its child agents (including any that are still running), and all of its records (conversation, stats, cache). This cannot be undone.",
			"deleteSession.pending": "Deleting session…",
			"deleteSession.unknown": "This session no longer exists or was already deleted.",
			"deleteSession.failed": "Could not delete the session: {detail}",
			"menu.archiveWorkspace": "Archive workspace",
			"menu.copyWorkspacePath": "Copy folder path",
			"menu.openInExplorer": "Open folder",
			"menu.moveSession": "Move to workspace",
			"moveSession.noOtherWorkspaces": "No other workspaces available",
			"moveSession.success": "Session successfully moved to “{name}”",
			"archiveWorkspace.title": "Archive {n} conversations?",
			"archiveWorkspace.desc": "This archives all conversations in “{name}”. You can find them later in Archived sessions.",
			"archiveWorkspace.confirm": "Archive all",
			"archiveWorkspace.pending": "Archiving conversations…",
			"menu.archiveWorkspaceSessions": "Archive all conversations",
			"hideWorkspace.title": "Archive workspace?",
			"hideWorkspace.desc": "“{name}” still has {n} running task(s). Tasks will keep running in the background, and you can view and restore this workspace in Settings → Archived sessions → Workspaces.",
			"hideWorkspace.confirm": "Archive anyway",
			"hideWorkspace.pending": "Archiving workspace…",
			"hideWorkspace.success": "Archived workspace “{name}”",
			"archives.tab.workspaces": "Workspaces",
			"archives.searchWorkspaces": "Search workspace name or path…",
			"archives.workspacesArchivedTitle": "Archived workspaces ({n})",
			"archives.workspacesArchivedEmpty": "No archived workspaces yet.",
			"archives.workspacesArchivedTime": "Archived {time}",
			"archives.workspacesSessionsMeta": "{n} session(s)",
			"archives.workspacesRestore": "Restore workspace",
			"archives.workspacesRestoring": "Restoring…",
			"archives.workspacesRestoreSuccess": "Restored workspace “{name}”",
			"archives.workspacesHistoryTitle": "Unlinked workspace history ({n})",
			"archives.workspacesHistoryDesc": "These session logs are still on disk but currently unlinked from any sidebar workspace. You can reattach them or recreate the workspace to restore history.",
			"archives.workspacesHistoryEmpty": "No unlinked workspace history found.",
			"archives.workspacesReattach": "Reattach sessions",
			"archives.workspacesReattachBadge": "Workspace present ({n} unlinked)",
			"archives.workspacesReattachSuccess": "Reattached {n} historical session(s) to “{name}”.",
			"archives.workspacesReattachPartial": "Reattached {restored} historical session(s) to “{name}”, but {failed} failed.",
			"archives.workspacesReattachFailed": "Failed to reattach {n} historical session(s) to “{name}”.",
			"archives.workspacesRestoreHistorySuccess": "Restored workspace “{name}” with {n} historical session(s).",
			"archives.workspacesRestoreHistoryPartial": "Restored workspace “{name}” with {restored} historical session(s), but {failed} failed.",
			"archives.workspacesRestoreHistoryFailed": "Restored workspace “{name}”, but {n} historical session(s) failed to attach.",
			"date.ymd": "{y}-{m}-{d}",
		};
		const ru = {
			...organizerRu, ...discoveryRu,
            "locale.language": "ru", "service.unavailable": "Сервис ещё не готов. Повторите.",
            "common.close": "Закрыть",
            "entry.location.title": "Расположение пункта",
            "entry.location.desc": "Выберите, где отображать пункт входа (хотя бы один остается активным).",
            "entry.location.both": "Оба места",
            "entry.location.sidebar": "Только боковая панель",
            "entry.location.settings": "Только настройки",
            "entry.location.saveFailed": "Не удалось сохранить расположение пункта. Проверьте сеть или перезапустите хост.",
            "sidebar.favoriteStar.title": "Звезда избранного в боковой панели",
			"sidebar.favoriteStar.desc": "Выберите режим отображения звезд избранного в боковой панели. При скрытии действия в меню остаются доступными.",
			"sidebar.favoriteStar.all": "Показывать все",
			"sidebar.favoriteStar.favorites": "Только избранные",
			"sidebar.favoriteStar.none": "Скрыть все",
			"sidebar.favoriteStar.saveFailed": "Не удалось сохранить настройку звезды избранного. Проверьте сеть или перезапустите хост.",
			"archiveTools.enabled.title": "Включить инструменты архивации в чате",
			"archiveTools.enabled.desc": "Подключает в чатах archive_list, archive_sessions, archive_history и archive_restore. Выключите, чтобы сразу выгрузить их и сэкономить контекст без влияния на ручные действия в панели.",
			"archiveTools.enabled.saveFailed": "Не удалось сохранить настройку инструментов архивации. Проверьте сеть или перезапустите хост.",
			"archives.moreActions": "Дополнительно",
			"archives.archiveProject": "Заархивировать все чаты этого проекта",
			"archives.archiveUngrouped": "Заархивировать все несгруппированные чаты",
			"archives.archiveProjectDesc": "Заархивировать все {n} незаархивированных сессий в «{name}», независимо от текущего фильтра поиска. Их можно восстановить в разделе «Архив».",
			"archives.archiveUngroupedDesc": "Заархивировать все {n} несгруппированных незаархивированных сессий, независимо от текущего фильтра поиска. Их можно восстановить в разделе «Архив».",

			"archives.tab.archived": "Архив",
			"archives.tab.unarchived": "Незаархивированные",
			"archives.searchUnarchived": "Поиск по незаархивированным чатам",
			"archives.emptyUnarchived": "Нет незаархивированных сессий.",
			"archives.archiveSelected": "Архивировать",
			"archives.openSession": "Открыть сессию",
			"archives.archiveSelectedDesc": "Архивировать выбранные сессии, включая скрытые текущим фильтром. Их можно просмотреть и восстановить в разделе «Архив».",
			"archives.archiveSuccess": "Заархивировано сессий: {n}.",
			"archives.archiveBatchFailed": "Пакетная архивация не удалась: {detail}",

			"archives.navigationUnavailable": "Этот хост не может держать разговор в архиве при открытии. Вместо этого используйте «Восстановить и открыть».",
			"archives.sessionNotRetained": "Хост не сохранил запрошенный разговор открытым. Повторите или восстановите его перед открытием.",
			"archives.restoreOpen": "Восстановить и открыть",
			"archives.selectedCount": "Выбрано: {n}",
			"archives.selectionHiddenHint": "Включает {hidden}, скрытых текущим фильтром; действия применяются и к ним.",
			"archives.clearSelectionShort": "Сбросить",
			"archives.restore": "Восстановить",
			"archives.archiveTitle": "Архивировать {n} чатов?",
			"archives.deleteSelectionShort": "Удалить",
			"archives.clearSelection": "Сбросить выбор",

			"group.ungrouped": "Без группы",
			"session.new": "Новая сессия",
			"menu.deleteSession": "Удалить сессию",
			"archived.badge": "Архив сессий",
			"archives.title": "Архив сессий",
			"archives.description": "Управление заархивированными сессиями или выбор незаархивированных для пакетной архивации.",
			"archives.viewProject": "GitHub",
			"archives.feedback": "Проблемы",
			"archives.empty": "Нет заархивированных сессий.",
			"archives.emptyFiltered": "Ни один чат не соответствует вашим фильтрам.",
			"archives.searchPlaceholder": "Поиск по заархивированным чатам",
			"archives.sortLabel": "Сортировка",
			"archives.viewOptions": "Параметры вида",
			"archives.sortArchived": "Недавно архивированные",
			"archives.sortUpdated": "Последнее обновление",
			"archives.sortCreated": "Дата создания",
			"archives.sortAlphabetical": "По алфавиту",
			"archives.projectFilter": "Фильтр по проекту",
			"archives.allProjects": "Все проекты",
			"discovery.timeRange": "Период",
			"organizer.allChats": "Все чаты",
			"archives.sessionCount": "{n} чатов",
			"archives.selectAllFiltered": "Выбрать все результаты",
			"archives.selectSession": "Выбрать чат {name}",
			"archives.restoreSelected": "Восстановить выбранные",
			"archives.deleteSelected": "Удалить выбранные",
			"archives.timestamp": "{date}, {time}",
			"archives.restoreProject": "Восстановить все чаты этого проекта",
			"archives.restoreUngrouped": "Восстановить все",
			"archives.deleteProject": "Удалить все чаты этого проекта",
			"archives.deleteUngrouped": "Удалить все",
			"archives.projectActions": "Действия архивации для проекта {name}",
			"archives.ungroupedActions": "Действия архивации для несгруппированных чатов",
			"archives.restoreSuccess": "Восстановлено заархивированных чатов: {n}.",
			"archives.restoreBatchFailed": "Не удалось восстановить заархивированные чаты: {detail}",
			"archives.deleteSelectedTitle": "Удалить выбранные заархивированные чаты",
			"archives.deleteSelectedDesc": "Это окончательно удалит выбранные {n} заархивированных чатов, их дочерние агенты (включая ещё работающие) и их записи. Другие чаты не затрагиваются. Это действие необратимо.",
			"archives.deleteSelectedConfirm": "Удалить выбранные чаты",
			"archives.deleteProjectTitle": "Удалить заархивированные чаты в {name}",
			"archives.deleteProjectDesc": "Это окончательно удалит {n} заархивированных чатов в {name}, их дочерние агенты и записи. Каталог проекта и незаархивированные чаты не затрагиваются. Это действие необратимо.",
			"archives.deleteProjectConfirm": "Удалить все чаты проекта",
			"archives.deleteUngroupedTitle": "Удалить несгруппированные заархивированные чаты",
			"archives.deleteUngroupedDesc": "Это окончательно удалит {n} несгруппированных заархивированных чатов, их дочерние агенты и записи. Другие проекты и незаархивированные чаты не затрагиваются. Это действие необратимо.",
			"archives.deleteUngroupedConfirm": "Удалить все несгруппированные чаты",
			"archives.deleteBatchPending": "Удаление заархивированных чатов…",
			"archives.deleteSuccess": "Удалено заархивированных чатов: {n}.",
			"archives.deleteSuccessWithSkipped": "Удалено {deleted} заархивированных чатов и очищено {skipped} устаревших записей архива для несуществующих сессий.",
			"archives.deleteSkipped": "Очищено {n} устаревших записей архива для несуществующих сессий.",
			"archives.deletePartial": "Удалено {deleted} чатов и очищено {skipped} устаревших записей архива; {failed} не удалось удалить: {detail}",
			"archives.unarchiveUnknown": "Эта сессия больше не существует, поэтому её нельзя вернуть из архива.",
			"archives.unarchiveFailed": "Не удалось вернуть сессию из архива: {detail}",
			"archives.archiveUnknown": "Эта сессия больше не существует, поэтому её нельзя заархивировать.",
			"archives.archiveFailed": "Не удалось заархивировать сессию: {detail}",
			"archives.archiveActive": "Этот разговор всё ещё выполняется ({kinds}).",
			"archiveActive.title": "Остановить и заархивировать",
			"archiveActive.desc": "В «{name}» ещё идёт работа: {kinds}. Архивация сначала остановит её.",
			"archiveActive.confirm": "Остановить и заархивировать",
			"archives.forkFailed": "Не удалось создать ветку сессии: {detail}",
			"deleteSession.title": "Удалить сессию",
			"deleteSession.confirmTitle": "Удалить сессию?",
			"deleteSession.desc": "Это окончательно удалит сессию «{name}», её дочерние агенты (включая ещё работающие) и все её записи (разговор, статистику, кэш). Это действие необратимо.",
			"deleteSession.pending": "Удаление сессии…",
			"deleteSession.unknown": "Эта сессия больше не существует или уже удалена.",
			"deleteSession.failed": "Не удалось удалить сессию: {detail}",
			"menu.archiveWorkspace": "Архивировать рабочую область",
			"menu.copyWorkspacePath": "Копировать путь к папке",
			"menu.openInExplorer": "Открыть папку",
			"menu.moveSession": "Переместить в проект",
			"moveSession.noOtherWorkspaces": "Нет других доступных проектов",
			"moveSession.success": "Сессия успешно перемещена в «{name}»",
			"archiveWorkspace.title": "Архивировать {n} сессий?",
			"archiveWorkspace.desc": "Это заархивирует сессии в «{name}». Их можно найти позже в разделе «Архив».",
			"archiveWorkspace.confirm": "Архивировать все",
			"archiveWorkspace.pending": "Архивация сессий…",
			"menu.archiveWorkspaceSessions": "Архивировать все сессии",
			"hideWorkspace.title": "Архивировать рабочую область?",
			"hideWorkspace.desc": "В «{name}» ещё выполняется задач: {n}. Они продолжат работу в фоне, а восстановить рабочую область можно в разделе «Настройки → Архив → Рабочие области».",
			"hideWorkspace.confirm": "Продолжить архивацию",
			"hideWorkspace.pending": "Архивация рабочей области…",
			"hideWorkspace.success": "Рабочая область «{name}» архивирована",
			"archives.tab.workspaces": "Рабочие области",
			"archives.searchWorkspaces": "Поиск по названию или пути…",
			"archives.workspacesArchivedTitle": "Архивированные рабочие области ({n})",
			"archives.workspacesArchivedEmpty": "Нет архивированных рабочих областей.",
			"archives.workspacesArchivedTime": "Архивировано: {time}",
			"archives.workspacesSessionsMeta": "Сессий: {n}",
			"archives.workspacesRestore": "Восстановить область",
			"archives.workspacesRestoring": "Восстановление…",
			"archives.workspacesRestoreSuccess": "Рабочая область «{name}» восстановлена",
			"archives.workspacesHistoryTitle": "Несвязанная история рабочих областей ({n})",
			"archives.workspacesHistoryDesc": "Эти журналы сохранены на диске, но не привязаны к рабочей области в боковой панели. Вы можете привязать их снова или восстановить рабочую область.",
			"archives.workspacesHistoryEmpty": "Нет несвязанной истории рабочих областей.",
			"archives.workspacesReattach": "Привязать сессии",
			"archives.workspacesReattachBadge": "Область есть (несвязанных: {n})",
			"archives.workspacesReattachSuccess": "К «{name}» привязано исторических сессий: {n}.",
			"archives.workspacesReattachPartial": "К «{name}» привязано исторических сессий: {restored}, не удалось привязать: {failed}.",
			"archives.workspacesReattachFailed": "Не удалось привязать исторические сессии к «{name}» (ошибок: {n}).",
			"archives.workspacesRestoreHistorySuccess": "Рабочая область «{name}» восстановлена ({n} сессий).",
			"archives.workspacesRestoreHistoryPartial": "Рабочая область «{name}» восстановлена (сессий: {restored}), но не удалось привязать: {failed}.",
			"archives.workspacesRestoreHistoryFailed": "Рабочая область «{name}» восстановлена, но не удалось привязать исторических сессий: {n}.",
			"date.ymd": "{y}-{m}-{d}",
		};
		const ja = {
			...organizerJa, ...discoveryJa,
			"locale.language": "ja",
			"service.unavailable": "サービスはまだ準備ができていません。再試行してください。",
			"common.close": "閉じる",
			"entry.location.title": "入口の表示位置",
			"entry.location.desc": "アーカイブ管理への入り口の表示位置を選択します（パネルを開けなくなるのを防ぐため、最低1つは保持されます）。",
			"entry.location.both": "両方表示",
			"entry.location.sidebar": "サイドバーのみ",
			"entry.location.settings": "設定のみ",
			"entry.location.saveFailed": "入口設定の保存に失敗しました。ネットワークを確認するか、ホストプロセスを再起動してください",
			"sidebar.favoriteStar.title": "サイドバーのお気に入り星標",
			"sidebar.favoriteStar.desc": "サイドバーセッション行でのお気に入り星標の表示モードを選択します。非表示時もコンテキストメニューから操作できます。",
			"sidebar.favoriteStar.all": "すべて表示",
			"sidebar.favoriteStar.favorites": "お気に入りのみ",
			"sidebar.favoriteStar.none": "完全に非表示",
			"sidebar.favoriteStar.saveFailed": "お気に入り星標設定の保存に失敗しました。ネットワークを確認するか、ホストプロセスを再起動してください",
			"archiveTools.enabled.title": "アーカイブ対話ツールを有効化",
			"archiveTools.enabled.desc": "チャットに archive_list・archive_sessions・archive_history・archive_restore をマウントします。オフにすると即座にアンロードしてコンテキストを節約でき、パネルの手動操作には影響しません。",
			"archiveTools.enabled.saveFailed": "アーカイブツール設定の保存に失敗しました。ネットワークを確認するか、ホストプロセスを再起動してください",
			"archives.archiveProject": "このプロジェクトの全チャットをアーカイブ",
			"archives.archiveUngrouped": "未分類チャットをすべてアーカイブ",
			"archives.archiveProjectDesc": "現在の検索フィルターに関係なく、「{name}」内の未アーカイブセッション全 {n} 件をアーカイブします。後から「アーカイブ済み」で復元できます。",
			"archives.archiveUngroupedDesc": "現在の検索フィルターに関係なく、未分類の未アーカイブセッション全 {n} 件をアーカイブします。後から「アーカイブ済み」で復元できます。",
			"archives.tab.archived": "アーカイブ済み",
			"archives.tab.unarchived": "未アーカイブ",
			"archives.searchUnarchived": "未アーカイブチャットを検索",
			"archives.emptyUnarchived": "未アーカイブのセッションはありません。",
			"archives.archiveSelected": "アーカイブ",
			"archives.openSession": "開く",
			"archives.moreActions": "その他の操作",
			"archives.archiveSelectedDesc": "選択したセッションをアーカイブします（現在のフィルターで非表示の選択項目を含みます）。後から「アーカイブ済み」で確認および復元できます。",
			"archives.archiveSuccess": "{n} 件のセッションをアーカイブしました。",
			"archives.archiveBatchFailed": "一括アーカイブに失敗しました：{detail}",
			"archives.navigationUnavailable": "現在のホストは会話をアーカイブしたまま保持できません。「復元して開く」を使用してください。",
			"archives.sessionNotRetained": "ホストに対象の会話が保持されていませんでした。もう一度開くか、復元してからお試しください。",
			"archives.restoreOpen": "復元して開く",
			"archives.selectedCount": "{n} 件選択中",
			"archives.selectionHiddenHint": "現在のフィルターで非表示の {hidden} 件を含み、操作の対象になります",
			"archives.clearSelectionShort": "クリア",
			"archives.restore": "復元",
			"archives.archiveTitle": "{n} 件のチャットをアーカイブしますか？",
			"archives.deleteSelectionShort": "削除",
			"archives.clearSelection": "選択を解除",
			"group.ungrouped": "未分類",
			"session.new": "新しいセッション",
			"menu.deleteSession": "セッションを削除",
			"archived.badge": "アーカイブセッション",
			"archives.title": "アーカイブセッション",
			"archives.description": "アーカイブ済みセッションの管理、または未アーカイブセッションを選択して一括アーカイブします。",
			"archives.viewProject": "GitHub",
			"archives.feedback": "フィードバック",
			"archives.empty": "アーカイブ済みセッションはありません",
			"archives.emptyFiltered": "フィルター条件に一致するチャットはありません",
			"archives.searchPlaceholder": "アーカイブ済みチャットを検索",
			"archives.sortLabel": "並び替え",
			"archives.viewOptions": "表示オプション",
			"archives.sortArchived": "最近のアーカイブ順",
			"archives.sortUpdated": "更新日時",
			"archives.sortCreated": "作成日時",
			"archives.sortAlphabetical": "アルファベット順",
			"archives.projectFilter": "プロジェクトで絞り込み",
			"archives.allProjects": "すべてのプロジェクト",
			"discovery.timeRange": "期間",
			"organizer.allChats": "すべてのチャット",
			"archives.sessionCount": "{n} 件のチャット",
			"archives.selectAllFiltered": "現在の絞り込み結果をすべて選択",
			"archives.selectSession": "セッション「{name}」を選択",
			"archives.restoreSelected": "選択項目を復元",
			"archives.deleteSelected": "選択項目を削除",
			"archives.timestamp": "{date} {time}",
			"archives.restoreProject": "プロジェクトの全チャットを復元",
			"archives.restoreUngrouped": "すべて復元",
			"archives.deleteProject": "プロジェクトの全チャットを削除",
			"archives.deleteUngrouped": "すべて削除",
			"archives.projectActions": "プロジェクト「{name}」のアーカイブ操作",
			"archives.ungroupedActions": "未分類チャットのアーカイブ操作",
			"archives.restoreSuccess": "{n} 件のアーカイブ済みチャットを復元しました。",
			"archives.restoreBatchFailed": "一括復元に失敗しました：{detail}",
			"archives.deleteSelectedTitle": "選択したアーカイブ済みチャットを削除",
			"archives.deleteSelectedDesc": "選択した {n} 件のアーカイブ済みチャット、そのサブエージェント（実行中を含む）およびログを完全に削除します。他のチャットには影響しません。この操作は元に戻せません。",
			"archives.deleteSelectedConfirm": "選択したチャットを削除",
			"archives.deleteProjectTitle": "「{name}」内のアーカイブ済みチャットを削除",
			"archives.deleteProjectDesc": "「{name}」内の {n} 件のアーカイブ済みチャット、そのサブエージェントおよびログを完全に削除します。プロジェクトフォルダーや未アーカイブのチャットには影響しません。この操作は元に戻せません。",
			"archives.deleteProjectConfirm": "プロジェクトの全チャットを削除",
			"archives.deleteUngroupedTitle": "未分類のアーカイブ済みチャットを削除",
			"archives.deleteUngroupedDesc": "未分類の {n} 件のアーカイブ済みチャット、そのサブエージェントおよびログを完全に削除します。他のプロジェクトや未アーカイブのチャットには影響しません。この操作は元に戻せません。",
			"archives.deleteUngroupedConfirm": "未分類の全チャットを削除",
			"archives.deleteBatchPending": "アーカイブ済みチャットを削除中…",
			"archives.deleteSuccess": "{n} 件のアーカイブ済みチャットを削除しました。",
			"archives.deleteSuccessWithSkipped": "{deleted} 件のアーカイブ済みチャットを削除し、存在しないセッションの古いアーカイブ記録 {skipped} 件を整理しました。",
			"archives.deleteSkipped": "存在しないセッションの古いアーカイブ記録 {n} 件を整理しました。",
			"archives.deletePartial": "{deleted} 件のチャットを削除し、古い記録 {skipped} 件を整理しました。{failed} 件の削除に失敗しました：{detail}",
			"archives.unarchiveUnknown": "セッションが存在しないため、アーカイブを解除できません。",
			"archives.unarchiveFailed": "アーカイブ解除に失敗しました：{detail}",
			"archives.archiveUnknown": "セッションが存在しないため、アーカイブできません。",
			"archives.archiveFailed": "アーカイブに失敗しました：{detail}",
			"archives.archiveActive": "セッションはまだ実行中です（{kinds}）。",
			"archiveActive.title": "停止してアーカイブ",
			"archiveActive.desc": "「{name}」には進行中の処理があります：{kinds}。アーカイブする前にこれらを停止します。",
			"archiveActive.confirm": "停止してアーカイブ",
			"archives.forkFailed": "セッションの分岐に失敗しました：{detail}",
			"deleteSession.title": "セッションを削除",
			"deleteSession.confirmTitle": "セッションを削除しますか？",
			"deleteSession.desc": "セッション「{name}」、そのサブエージェント（実行中を含む）およびすべてのログ（対話内容、統計、キャッシュ）を完全に削除します。この操作は元に戻せません。",
			"deleteSession.pending": "セッションを削除中…",
			"deleteSession.unknown": "セッションが存在しないか、既に削除されています。",
			"deleteSession.failed": "セッションの削除に失敗しました：{detail}",
			"menu.archiveWorkspace": "ワークスペースをアーカイブ",
			"menu.copyWorkspacePath": "フォルダーパスをコピー",
			"menu.openInExplorer": "フォルダーを開く",
			"menu.moveSession": "ワークスペースに移動",
			"moveSession.noOtherWorkspaces": "移動可能な他のワークスペースがありません",
			"moveSession.success": "セッションを「{name}」に正常に移動しました",
			"archiveWorkspace.title": "{n} 件のセッションをアーカイブしますか？",
			"archiveWorkspace.desc": "「{name}」内のすべてのセッションをアーカイブします。後から「アーカイブセッション」で確認できます。",
			"archiveWorkspace.confirm": "すべてアーカイブ",
			"archiveWorkspace.pending": "セッションをアーカイブ中…",
			"menu.archiveWorkspaceSessions": "すべてのセッションをアーカイブ",
			"hideWorkspace.title": "ワークスペースをアーカイブしますか？",
			"hideWorkspace.desc": "「{name}」ではまだ {n} 件のタスクが実行中です。アーカイブ後もタスクはバックグラウンドで継続され、「設定 → アーカイブ済み → ワークスペース」からいつでも確認・復元できます。",
			"hideWorkspace.confirm": "アーカイブを続行",
			"hideWorkspace.pending": "ワークスペースをアーカイブ中…",
			"hideWorkspace.success": "ワークスペース「{name}」をアーカイブしました",
			"archives.tab.workspaces": "ワークスペース",
			"archives.searchWorkspaces": "ワークスペース名またはパスを検索…",
			"archives.workspacesArchivedTitle": "アーカイブ済みワークスペース（{n}）",
			"archives.workspacesArchivedEmpty": "アーカイブ済みのワークスペースはありません。",
			"archives.workspacesArchivedTime": "アーカイブ日時: {time}",
			"archives.workspacesSessionsMeta": "{n} 件のセッション",
			"archives.workspacesRestore": "ワークスペースを復元",
			"archives.workspacesRestoring": "復元中…",
			"archives.workspacesRestoreSuccess": "ワークスペース「{name}」を復元しました",
			"archives.workspacesHistoryTitle": "未関連付けのワークスペース履歴（{n}）",
			"archives.workspacesHistoryDesc": "サイドバーのワークスペースに紐付いていない履歴ログです。元のワークスペースへ再関連付けするか、ワークスペースを再作成して履歴を復元できます。",
			"archives.workspacesHistoryEmpty": "未関連付けのワークスペース履歴はありません。",
			"archives.workspacesReattach": "セッションを再関連付け",
			"archives.workspacesReattachBadge": "既存ワークスペース（未関連付け {n} 件）",
			"archives.workspacesReattachSuccess": "「{name}」に {n} 件の履歴セッションを再関連付けしました。",
			"archives.workspacesReattachPartial": "「{name}」に {restored} 件の履歴セッションを再関連付けしましたが、{failed} 件に失敗しました。",
			"archives.workspacesReattachFailed": "「{name}」への履歴セッションの再関連付けに失敗しました（{n} 件失敗）。",
			"archives.workspacesRestoreHistorySuccess": "ワークスペース「{name}」と {n} 件の履歴セッションを復元しました。",
			"archives.workspacesRestoreHistoryPartial": "ワークスペース「{name}」と {restored} 件の履歴セッションを復元しましたが、{failed} 件の関連付けに失敗しました。",
			"archives.workspacesRestoreHistoryFailed": "ワークスペース「{name}」は復元されましたが、{n} 件の履歴セッションの関連付けに失敗しました。",
			"date.ymd": "{y}年{m}月{d}日",
		};

		const es = {
			...organizerEs, ...discoveryEs,
			"locale.language": "es",
			"service.unavailable": "El servicio aún no está listo. Por favor, reintente.",
			"common.close": "Cerrar",
			"entry.location.title": "Ubicación del acceso",
			"entry.location.desc": "Elija dónde mostrar el acceso (se conserva al menos uno para evitar perder el acceso al panel).",
			"entry.location.both": "Ambos",
			"entry.location.sidebar": "Solo barra lateral",
			"entry.location.settings": "Solo ajustes",
			"entry.location.saveFailed": "Error al guardar la ubicación del acceso. Compruebe su red o reinicie el host.",
			"sidebar.favoriteStar.title": "Estrella de favoritos en barra lateral",
			"sidebar.favoriteStar.desc": "Elija el modo de visualización de las estrellas de favoritos en la barra lateral. Si se ocultan, siguen disponibles en el menú contextual.",
			"sidebar.favoriteStar.all": "Mostrar todo",
			"sidebar.favoriteStar.favorites": "Solo favoritos",
			"sidebar.favoriteStar.none": "Ocultar todo",
			"sidebar.favoriteStar.saveFailed": "Error al guardar la configuración de la estrella de favoritos. Compruebe su red o reinicie el host.",
			"archiveTools.enabled.title": "Activar herramientas de archivo en el chat",
			"archiveTools.enabled.desc": "Monta archive_list, archive_sessions, archive_history y archive_restore en los chats. Desactívelo para descargarlas al instante y ahorrar contexto sin afectar las acciones manuales del panel.",
			"archiveTools.enabled.saveFailed": "Error al guardar la configuración de herramientas de archivo. Compruebe su red o reinicie el host.",
			"archives.archiveProject": "Archivar todos los chats de este proyecto",
			"archives.archiveUngrouped": "Archivar todos los chats no agrupados",
			"archives.archiveProjectDesc": "Archiva todas las {n} sesiones no archivadas en “{name}”, independientemente del filtro actual. Puede restaurarlas en Archivados.",
			"archives.archiveUngroupedDesc": "Archiva todas las {n} sesiones no agrupadas y no archivadas, independientemente del filtro actual. Puede restaurarlas en Archivados.",
			"archives.tab.archived": "Archivados",
			"archives.tab.unarchived": "No archivados",
			"archives.searchUnarchived": "Buscar chats no archivados",
			"archives.emptyUnarchived": "No hay sesiones no archivadas.",
			"archives.archiveSelected": "Archivar",
			"archives.openSession": "Abrir sesión",
			"archives.moreActions": "Más acciones",
			"archives.archiveSelectedDesc": "Archiva las sesiones seleccionadas, incluidas las ocultas por el filtro actual. Puede verlas y restaurarlas en Archivados.",
			"archives.archiveSuccess": "Se archivaron {n} sesiones.",
			"archives.archiveBatchFailed": "Error en el archivo por lotes: {detail}",
			"archives.navigationUnavailable": "Este host no puede mantener la conversación archivada al abrirla. Utilice “Restaurar y abrir” en su lugar.",
			"archives.sessionNotRetained": "El host no mantuvo abierta la conversación solicitada. Inténtelo de nuevo o restáurela antes de abrirla.",
			"archives.restoreOpen": "Restaurar y abrir",
			"archives.selectedCount": "{n} seleccionados",
			"archives.selectionHiddenHint": "Incluye {hidden} ocultos por el filtro actual; las acciones también se aplicarán a ellos.",
			"archives.clearSelectionShort": "Limpiar",
			"archives.restore": "Restaurar",
			"archives.archiveTitle": "¿Archivar {n} chats?",
			"archives.deleteSelectionShort": "Eliminar",
			"archives.clearSelection": "Limpiar selección",
			"group.ungrouped": "Sin grupo",
			"session.new": "Nueva sesión",
			"menu.deleteSession": "Eliminar sesión",
			"archived.badge": "Sesiones archivadas",
			"archives.title": "Sesiones archivadas",
			"archives.description": "Administre sesiones archivadas o seleccione sesiones no archivadas para archivarlas en lote.",
			"archives.viewProject": "GitHub",
			"archives.feedback": "Problemas",
			"archives.empty": "No hay sesiones archivadas.",
			"archives.emptyFiltered": "Ningún chat coincide con sus filtros.",
			"archives.searchPlaceholder": "Buscar chats archivados",
			"archives.sortLabel": "Criterio de ordenación",
			"archives.viewOptions": "Opciones de vista",
			"archives.sortArchived": "Archivado recientemente",
			"archives.sortUpdated": "Última actualización",
			"archives.sortCreated": "Fecha de creación",
			"archives.sortAlphabetical": "Alfabético",
			"archives.projectFilter": "Filtrar por proyecto",
			"archives.allProjects": "Todos los proyectos",
			"discovery.timeRange": "Rango de fechas",
			"organizer.allChats": "Todos los chats",
			"archives.sessionCount": "{n} chats",
			"archives.selectAllFiltered": "Seleccionar todos los resultados",
			"archives.selectSession": "Seleccionar chat {name}",
			"archives.restoreSelected": "Restaurar seleccionados",
			"archives.deleteSelected": "Eliminar seleccionados",
			"archives.timestamp": "{date}, {time}",
			"archives.restoreProject": "Restaurar todos los chats de este proyecto",
			"archives.restoreUngrouped": "Restaurar todo",
			"archives.deleteProject": "Eliminar todos los chats de este proyecto",
			"archives.deleteUngrouped": "Eliminar todo",
			"archives.projectActions": "Acciones de archivo para el proyecto {name}",
			"archives.ungroupedActions": "Acciones de archivo para chats no agrupados",
			"archives.restoreSuccess": "Se restauraron {n} chats archivados.",
			"archives.restoreBatchFailed": "No se pudieron restaurar los chats archivados: {detail}",
			"archives.deleteSelectedTitle": "Eliminar chats archivados seleccionados",
			"archives.deleteSelectedDesc": "Esto eliminará permanentemente los {n} chats archivados seleccionados, sus subagentes (incluidos los que aún se estén ejecutando) y sus registros. Otros chats no se verán afectados. Esto no se puede deshacer.",
			"archives.deleteSelectedConfirm": "Eliminar chats seleccionados",
			"archives.deleteProjectTitle": "Eliminar chats archivados en {name}",
			"archives.deleteProjectDesc": "Esto eliminará permanentemente los {n} chats archivados en {name}, sus subagentes y sus registros. El directorio del proyecto y los chats no archivados no se verán afectados. Esto no se puede deshacer.",
			"archives.deleteProjectConfirm": "Eliminar todos los chats del proyecto",
			"archives.deleteUngroupedTitle": "Eliminar chats archivados no agrupados",
			"archives.deleteUngroupedDesc": "Esto eliminará permanentemente los {n} chats archivados no agrupados, sus subagentes y sus registros. Otros proyectos y chats no archivados no se verán afectados. Esto no se puede deshacer.",
			"archives.deleteUngroupedConfirm": "Eliminar todos los chats no agrupados",
			"archives.deleteBatchPending": "Eliminando chats archivados…",
			"archives.deleteSuccess": "Se eliminaron {n} chats archivados.",
			"archives.deleteSuccessWithSkipped": "Se eliminaron {deleted} chats archivados y se limpiaron {skipped} registros de archivo obsoletos de sesiones que ya no existen.",
			"archives.deleteSkipped": "Se limpiaron {n} registros de archivo obsoletos de sesiones que ya no existen.",
			"archives.deletePartial": "Se eliminaron {deleted} chats y se limpiaron {skipped} registros obsoletos; {failed} no se pudieron eliminar: {detail}",
			"archives.unarchiveUnknown": "Esta sesión ya no existe, por lo que no se puede desarchivar.",
			"archives.unarchiveFailed": "No se pudo desarchivar la sesión: {detail}",
			"archives.archiveUnknown": "Esta sesión ya no existe, por lo que no se puede archivar.",
			"archives.archiveFailed": "No se pudo archivar la sesión: {detail}",
			"archives.archiveActive": "Esta conversación aún se está ejecutando ({kinds}).",
			"archiveActive.title": "Detener y archivar",
			"archiveActive.desc": "“{name}” todavía tiene trabajo en curso: {kinds}. Al archivar se detendrá primero.",
			"archiveActive.confirm": "Detener y archivar",
			"archives.forkFailed": "No se pudo bifurcar la sesión: {detail}",
			"deleteSession.title": "Eliminar sesión",
			"deleteSession.confirmTitle": "¿Eliminar sesión?",
			"deleteSession.desc": "Esto eliminará permanentemente la sesión “{name}”, sus subagentes (incluidos los que aún se estén ejecutando) y todos sus registros (conversación, estadísticas, caché). Esto no se puede deshacer.",
			"deleteSession.pending": "Eliminando sesión…",
			"deleteSession.unknown": "Esta sesión ya no existe o ya fue eliminada.",
			"deleteSession.failed": "No se pudo eliminar la sesión: {detail}",
			"menu.archiveWorkspace": "Archivar espacio de trabajo",
			"menu.copyWorkspacePath": "Copiar ruta de carpeta",
			"menu.openInExplorer": "Abrir carpeta",
			"menu.moveSession": "Mover a espacio de trabajo",
			"moveSession.noOtherWorkspaces": "No hay otros espacios de trabajo disponibles",
			"moveSession.success": "Sesión movida correctamente a “{name}”",
			"archiveWorkspace.title": "¿Archivar {n} conversaciones?",
			"archiveWorkspace.desc": "Esto archivará todas las conversaciones en “{name}”. Puede encontrarlas más tarde en Sesiones archivadas.",
			"archiveWorkspace.confirm": "Archivar todo",
			"archiveWorkspace.pending": "Archivando conversaciones…",
			"menu.archiveWorkspaceSessions": "Archivar todas las conversaciones",
			"hideWorkspace.title": "¿Archivar espacio de trabajo?",
			"hideWorkspace.desc": "“{name}” aún tiene {n} tarea(s) en ejecución. Las tareas seguirán ejecutándose en segundo plano y podrá ver y restaurar este espacio de trabajo en Configuración → Sesiones archivadas → Espacios de trabajo.",
			"hideWorkspace.confirm": "Archivar de todos modos",
			"hideWorkspace.pending": "Archivando espacio de trabajo…",
			"hideWorkspace.success": "Espacio de trabajo “{name}” archivado",
			"archives.tab.workspaces": "Espacios de trabajo",
			"archives.searchWorkspaces": "Buscar nombre o ruta del espacio de trabajo…",
			"archives.workspacesArchivedTitle": "Espacios de trabajo archivados ({n})",
			"archives.workspacesArchivedEmpty": "No hay espacios de trabajo archivados.",
			"archives.workspacesArchivedTime": "Archivado {time}",
			"archives.workspacesSessionsMeta": "{n} sesión(es)",
			"archives.workspacesRestore": "Restaurar espacio de trabajo",
			"archives.workspacesRestoring": "Restaurando…",
			"archives.workspacesRestoreSuccess": "Espacio de trabajo “{name}” restaurado",
			"archives.workspacesHistoryTitle": "Historial sin vincular ({n})",
			"archives.workspacesHistoryDesc": "Estos registros siguen en disco pero no están vinculados a ningún espacio de trabajo de la barra lateral. Puede volver a vincularlos o recrear el espacio de trabajo para restaurar el historial.",
			"archives.workspacesHistoryEmpty": "No se encontró historial sin vincular.",
			"archives.workspacesReattach": "Volver a vincular sesiones",
			"archives.workspacesReattachBadge": "Espacio existente ({n} sin vincular)",
			"archives.workspacesReattachSuccess": "Se volvieron a vincular {n} sesión(es) histórica(s) a “{name}”.",
			"archives.workspacesReattachPartial": "Se volvieron a vincular {restored} sesión(es) histórica(s) a “{name}”, pero fallaron {failed}.",
			"archives.workspacesReattachFailed": "No se pudieron volver a vincular {n} sesión(es) histórica(s) a “{name}”.",
			"archives.workspacesRestoreHistorySuccess": "Se restauró el espacio de trabajo “{name}” con {n} sesión(es) histórica(s).",
			"archives.workspacesRestoreHistoryPartial": "Se restauró el espacio de trabajo “{name}” con {restored} sesión(es) histórica(s), pero fallaron {failed}.",
			"archives.workspacesRestoreHistoryFailed": "Se restauró el espacio de trabajo “{name}”, pero no se pudieron vincular {n} sesión(es) histórica(s).",
			"date.ymd": "{d}/{m}/{y}",
		};

		const fr = {
			...organizerFr, ...discoveryFr,
			"locale.language": "fr",
			"service.unavailable": "Le service n'est pas encore prêt. Veuillez réessayer.",
			"common.close": "Fermer",
			"entry.location.title": "Emplacement de l'accès",
			"entry.location.desc": "Choisissez l'emplacement de l'accès (au moins un est conservé pour éviter de perdre l'accès au panneau).",
			"entry.location.both": "Les deux",
			"entry.location.sidebar": "Barre latérale uniquement",
			"entry.location.settings": "Paramètres uniquement",
			"entry.location.saveFailed": "Échec de l'enregistrement de l'emplacement de l'accès. Vérifiez votre réseau ou redémarrez l'hôte.",
			"sidebar.favoriteStar.title": "Étoile de favori dans la barre latérale",
			"sidebar.favoriteStar.desc": "Choisissez le mode d'affichage des étoiles de favori dans la barre latérale. Une fois masquées, les actions restent accessibles via le menu contextuel.",
			"sidebar.favoriteStar.all": "Tout afficher",
			"sidebar.favoriteStar.favorites": "Favoris uniquement",
			"sidebar.favoriteStar.none": "Tout masquer",
			"sidebar.favoriteStar.saveFailed": "Échec de l'enregistrement du paramètre d'étoile de favori. Vérifiez votre réseau ou redémarrez l'hôte.",
			"archiveTools.enabled.title": "Activer les outils d'archivage dans le chat",
			"archiveTools.enabled.desc": "Monte archive_list, archive_sessions, archive_history et archive_restore dans les chats. Désactivez pour les décharger immédiatement et économiser le contexte sans affecter les actions manuelles du panneau.",
			"archiveTools.enabled.saveFailed": "Échec de l'enregistrement du paramètre des outils d'archivage. Vérifiez votre réseau ou redémarrez l'hôte.",
			"archives.archiveProject": "Archiver toutes les discussions de ce projet",
			"archives.archiveUngrouped": "Archiver toutes les discussions non groupées",
			"archives.archiveProjectDesc": "Archive les {n} sessions non archivées de « {name} », quel que soit le filtre actuel. Vous pourrez les restaurer dans Archivées.",
			"archives.archiveUngroupedDesc": "Archive toutes les {n} sessions non groupées et non archivées, quel que soit le filtre actuel. Vous pourrez les restaurer dans Archivées.",
			"archives.tab.archived": "Archivées",
			"archives.tab.unarchived": "Non archivées",
			"archives.searchUnarchived": "Rechercher des discussions non archivées",
			"archives.emptyUnarchived": "Aucune session non archivée.",
			"archives.archiveSelected": "Archiver",
			"archives.openSession": "Ouvrir la session",
			"archives.moreActions": "Plus d'actions",
			"archives.archiveSelectedDesc": "Archive les sessions sélectionnées, y compris celles masquées par le filtre actuel. Vous pourrez les consulter et les restaurer dans Archivées.",
			"archives.archiveSuccess": "{n} sessions archivées.",
			"archives.archiveBatchFailed": "Échec de l'archivage par lot : {detail}",
			"archives.navigationUnavailable": "Cet hôte ne peut pas maintenir la discussion archivée lors de son ouverture. Utilisez « Restaurer et ouvrir » à la place.",
			"archives.sessionNotRetained": "L'hôte n'a pas conservé la discussion ouverte. Réessayez ou restaurez-la avant de l'ouvrir.",
			"archives.restoreOpen": "Restaurer et ouvrir",
			"archives.selectedCount": "{n} sélectionné(s)",
			"archives.selectionHiddenHint": "Comprend {hidden} masqué(s) par le filtre actuel ; les actions s'appliquent également à eux.",
			"archives.clearSelectionShort": "Effacer",
			"archives.restore": "Restaurer",
			"archives.archiveTitle": "Archiver {n} discussions ?",
			"archives.deleteSelectionShort": "Supprimer",
			"archives.clearSelection": "Désélectionner",
			"group.ungrouped": "Non groupées",
			"session.new": "Nouvelle session",
			"menu.deleteSession": "Supprimer la session",
			"archived.badge": "Sessions archivées",
			"archives.title": "Sessions archivées",
			"archives.description": "Gérez les sessions archivées ou sélectionnez des sessions non archivées pour les archiver en lot.",
			"archives.viewProject": "GitHub",
			"archives.feedback": "Problèmes",
			"archives.empty": "Aucune session archivée.",
			"archives.emptyFiltered": "Aucune discussion ne correspond à vos filtres.",
			"archives.searchPlaceholder": "Rechercher dans les discussions archivées",
			"archives.sortLabel": "Trier par",
			"archives.viewOptions": "Options d'affichage",
			"archives.sortArchived": "Récemment archivées",
			"archives.sortUpdated": "Dernière mise à jour",
			"archives.sortCreated": "Date de création",
			"archives.sortAlphabetical": "Alphabétique",
			"archives.projectFilter": "Filtrer par projet",
			"archives.allProjects": "Tous les projets",
			"discovery.timeRange": "Plage de dates",
			"organizer.allChats": "Toutes les discussions",
			"archives.sessionCount": "{n} discussions",
			"archives.selectAllFiltered": "Sélectionner tous les résultats",
			"archives.selectSession": "Sélectionner la discussion {name}",
			"archives.restoreSelected": "Restaurer la sélection",
			"archives.deleteSelected": "Supprimer la sélection",
			"archives.timestamp": "{date}, {time}",
			"archives.restoreProject": "Restaurer toutes les discussions de ce projet",
			"archives.restoreUngrouped": "Tout restaurer",
			"archives.deleteProject": "Supprimer toutes les discussions de ce projet",
			"archives.deleteUngrouped": "Tout supprimer",
			"archives.projectActions": "Actions d'archivage pour le projet {name}",
			"archives.ungroupedActions": "Actions d'archivage pour les discussions non groupées",
			"archives.restoreSuccess": "{n} discussions archivées restaurées.",
			"archives.restoreBatchFailed": "Impossible de restaurer les discussions archivées : {detail}",
			"archives.deleteSelectedTitle": "Supprimer les discussions archivées sélectionnées",
			"archives.deleteSelectedDesc": "Cette action supprime définitivement les {n} discussions archivées sélectionnées, leurs sous-agents (y compris ceux en cours d'exécution) et leurs enregistrements. Les autres discussions ne sont pas affectées. Cette action est irréversible.",
			"archives.deleteSelectedConfirm": "Supprimer les discussions sélectionnées",
			"archives.deleteProjectTitle": "Supprimer les discussions archivées dans {name}",
			"archives.deleteProjectDesc": "Cette action supprime définitivement les {n} discussions archivées dans {name}, leurs sous-agents et leurs enregistrements. Le dossier du projet et les discussions non archivées ne sont pas affectés. Cette action est irréversible.",
			"archives.deleteProjectConfirm": "Supprimer toutes les discussions du projet",
			"archives.deleteUngroupedTitle": "Supprimer les discussions archivées non groupées",
			"archives.deleteUngroupedDesc": "Cette action supprime définitivement les {n} discussions archivées non groupées, leurs sous-agents et leurs enregistrements. Les autres projets et discussions non archivées ne sont pas affectés. Cette action est irréversible.",
			"archives.deleteUngroupedConfirm": "Supprimer toutes les discussions non groupées",
			"archives.deleteBatchPending": "Suppression des discussions archivées…",
			"archives.deleteSuccess": "{n} discussions archivées supprimées.",
			"archives.deleteSuccessWithSkipped": "{deleted} discussions archivées supprimées et {skipped} entrées d'archive obsolètes nettoyées pour des sessions inexistantes.",
			"archives.deleteSkipped": "{n} entrées d'archive obsolètes nettoyées pour des sessions inexistantes.",
			"archives.deletePartial": "{deleted} discussions supprimées et {skipped} entrées obsolètes nettoyées ; {failed} n'ont pas pu être supprimées : {detail}",
			"archives.unarchiveUnknown": "Cette session n'existe plus, elle ne peut donc pas être désarchivée.",
			"archives.unarchiveFailed": "Impossible de désarchiver la session : {detail}",
			"archives.archiveUnknown": "Cette session n'existe plus, elle ne peut donc pas être archivée.",
			"archives.archiveFailed": "Impossible d'archiver la session : {detail}",
			"archives.archiveActive": "Cette discussion est toujours en cours d'exécution ({kinds}).",
			"archiveActive.title": "Arrêter et archiver",
			"archiveActive.desc": "« {name} » a encore des travaux en cours : {kinds}. L'archivage arrêtera ces travaux en premier.",
			"archiveActive.confirm": "Arrêter et archiver",
			"archives.forkFailed": "Impossible de dupliquer la session : {detail}",
			"deleteSession.title": "Supprimer la session",
			"deleteSession.confirmTitle": "Supprimer la session ?",
			"deleteSession.desc": "Cette action supprime définitivement la session « {name} », ses sous-agents (y compris ceux en cours d'exécution) et tous ses enregistrements (conversation, statistiques, cache). Cette action est irréversible.",
			"deleteSession.pending": "Suppression de la session…",
			"deleteSession.unknown": "Cette session n'existe plus ou a déjà été supprimée.",
			"deleteSession.failed": "Impossible de supprimer la session : {detail}",
			"menu.archiveWorkspace": "Archiver l'espace de travail",
			"menu.copyWorkspacePath": "Copier le chemin du dossier",
			"menu.openInExplorer": "Ouvrir le dossier",
			"menu.moveSession": "Déplacer vers l'espace de travail",
			"moveSession.noOtherWorkspaces": "Aucun autre espace de travail disponible",
			"moveSession.success": "Session déplacée avec succès vers « {name} »",
			"archiveWorkspace.title": "Archiver {n} conversations ?",
			"archiveWorkspace.desc": "Cette action archivera toutes les conversations dans « {name} ». Vous pourrez les retrouver plus tard dans Sessions archivées.",
			"archiveWorkspace.confirm": "Tout archiver",
			"archiveWorkspace.pending": "Archivage des conversations…",
			"menu.archiveWorkspaceSessions": "Archiver toutes les discussions",
			"hideWorkspace.title": "Archiver l'espace de travail ?",
			"hideWorkspace.desc": "« {name} » contient encore {n} tâche(s) en cours. Elles continueront en arrière-plan et vous pourrez restaurer cet espace depuis Paramètres → Sessions archivées → Espaces de travail.",
			"hideWorkspace.confirm": "Archiver quand même",
			"hideWorkspace.pending": "Archivage de l'espace de travail…",
			"hideWorkspace.success": "Espace de travail « {name} » archivé",
			"archives.tab.workspaces": "Espaces de travail",
			"archives.searchWorkspaces": "Rechercher un nom ou un chemin d'espace de travail…",
			"archives.workspacesArchivedTitle": "Espaces de travail archivés ({n})",
			"archives.workspacesArchivedEmpty": "Aucun espace de travail archivé pour le moment.",
			"archives.workspacesArchivedTime": "Archivé {time}",
			"archives.workspacesSessionsMeta": "{n} session(s)",
			"archives.workspacesRestore": "Restaurer l'espace de travail",
			"archives.workspacesRestoring": "Restauration…",
			"archives.workspacesRestoreSuccess": "Espace de travail « {name} » restauré",
			"archives.workspacesHistoryTitle": "Historique non associé ({n})",
			"archives.workspacesHistoryDesc": "Ces journaux sont toujours sur le disque mais ne sont associés à aucun espace de travail de la barre latérale. Vous pouvez les réassocier ou recréer l'espace pour restaurer l'historique.",
			"archives.workspacesHistoryEmpty": "Aucun historique non associé trouvé.",
			"archives.workspacesReattach": "Réassocier les sessions",
			"archives.workspacesReattachBadge": "Espace présent ({n} non associées)",
			"archives.workspacesReattachSuccess": "{n} session(s) historique(s) réassociée(s) à « {name} ».",
			"archives.workspacesReattachPartial": "{restored} session(s) historique(s) réassociée(s) à « {name} », mais {failed} ont échoué.",
			"archives.workspacesReattachFailed": "Échec de la réassociation de {n} session(s) historique(s) à « {name} ».",
			"archives.workspacesRestoreHistorySuccess": "Espace de travail « {name} » restauré avec {n} session(s) historique(s).",
			"archives.workspacesRestoreHistoryPartial": "Espace de travail « {name} » restauré avec {restored} session(s) historique(s), mais {failed} ont échoué.",
			"archives.workspacesRestoreHistoryFailed": "Espace de travail « {name} » restauré, mais l'association de {n} session(s) historique(s) a échoué.",
			"date.ymd": "{d}/{m}/{y}",
		};

		const de = {
			...organizerDe, ...discoveryDe,
			"locale.language": "de",
			"service.unavailable": "Der Dienst ist noch nicht bereit. Bitte versuchen Sie es erneut.",
			"common.close": "Schließen",
			"entry.location.title": "Einstiegsplatzierung",
			"entry.location.desc": "Wählen Sie, wo der Eintrag angezeigt werden soll (mindestens einer bleibt erhalten, um den Zugriff auf das Panel nicht zu verlieren).",
			"entry.location.both": "Beide",
			"entry.location.sidebar": "Nur Seitenleiste",
			"entry.location.settings": "Nur Einstellungen",
			"entry.location.saveFailed": "Speichern der Einstiegsplatzierung fehlgeschlagen. Bitte Netzwerk prüfen oder Host-Prozess neu starten.",
			"sidebar.favoriteStar.title": "Favoritenstern in der Seitenleiste",
			"sidebar.favoriteStar.desc": "Wählen Sie den Anzeigemodus für Favoritensterne in der Seitenleiste. Wenn ausgeblendet, bleiben Aktionen im Kontextmenü verfügbar.",
			"sidebar.favoriteStar.all": "Alle anzeigen",
			"sidebar.favoriteStar.favorites": "Nur Favoriten",
			"sidebar.favoriteStar.none": "Vollständig ausblenden",
			"sidebar.favoriteStar.saveFailed": "Speichern der Favoritenstern-Einstellung fehlgeschlagen. Bitte Netzwerk prüfen oder Host-Prozess neu starten.",
			"archiveTools.enabled.title": "Archiv-Chat-Tools aktivieren",
			"archiveTools.enabled.desc": "Bindet archive_list, archive_sessions, archive_history und archive_restore in Chats ein. Ausschalten entlädt sie sofort und spart Kontext, ohne manuelle Aktionen im Panel zu beeinträchtigen.",
			"archiveTools.enabled.saveFailed": "Speichern der Archiv-Tools-Einstellung fehlgeschlagen. Bitte Netzwerk prüfen oder Host-Prozess neu starten.",
			"archives.archiveProject": "Alle Chats in diesem Projekt archivieren",
			"archives.archiveUngrouped": "Alle ungruppierten Chats archivieren",
			"archives.archiveProjectDesc": "Archiviert alle {n} nicht archivierten Sitzungen in „{name}“ unabhängig vom aktuellen Filter. Sie können sie unter Archiviert wiederherstellen.",
			"archives.archiveUngroupedDesc": "Archiviert alle {n} ungruppierten, nicht archivierten Sitzungen unabhängig vom aktuellen Filter. Sie können sie unter Archiviert wiederherstellen.",
			"archives.tab.archived": "Archiviert",
			"archives.tab.unarchived": "Nicht archiviert",
			"archives.searchUnarchived": "Nicht archivierte Chats durchsuchen",
			"archives.emptyUnarchived": "Keine nicht archivierten Sitzungen vorhanden.",
			"archives.archiveSelected": "Archivieren",
			"archives.openSession": "Sitzung öffnen",
			"archives.moreActions": "Weitere Aktionen",
			"archives.archiveSelectedDesc": "Archiviert die ausgewählten Sitzungen, einschließlich durch den aktuellen Filter ausgeblendeter Auswahlen. Sie können sie unter Archiviert einsehen und wiederherstellen.",
			"archives.archiveSuccess": "{n} Sitzungen archiviert.",
			"archives.archiveBatchFailed": "Stapelarchivierung fehlgeschlagen: {detail}",
			"archives.navigationUnavailable": "Dieser Host kann die Unterhaltung beim Öffnen nicht archiviert halten. Verwenden Sie stattdessen „Wiederherstellen und öffnen“.",
			"archives.sessionNotRetained": "Der Host hat die angeforderte Unterhaltung nicht offen gehalten. Versuchen Sie es erneut oder stellen Sie sie vor dem Öffnen wieder her.",
			"archives.restoreOpen": "Wiederherstellen und öffnen",
			"archives.selectedCount": "{n} ausgewählt",
			"archives.selectionHiddenHint": "Enthält {hidden} durch den aktuellen Filter ausgeblendete Elemente; Aktionen gelten auch für diese.",
			"archives.clearSelectionShort": "Löschen",
			"archives.restore": "Wiederherstellen",
			"archives.archiveTitle": "{n} Chats archivieren?",
			"archives.deleteSelectionShort": "Löschen",
			"archives.clearSelection": "Auswahl aufheben",
			"group.ungrouped": "Ungruppiert",
			"session.new": "Neue Sitzung",
			"menu.deleteSession": "Sitzung löschen",
			"archived.badge": "Archivierte Sitzungen",
			"archives.title": "Archivierte Sitzungen",
			"archives.description": "Verwalten Sie archivierte Sitzungen oder wählen Sie nicht archivierte Sitzungen für eine Stapelarchivierung aus.",
			"archives.viewProject": "GitHub",
			"archives.feedback": "Feedback",
			"archives.empty": "Keine archivierten Sitzungen.",
			"archives.emptyFiltered": "Keine Chats entsprechen Ihren Filtern.",
			"archives.searchPlaceholder": "Archivierte Chats durchsuchen",
			"archives.sortLabel": "Sortierung",
			"archives.viewOptions": "Ansichtsoptionen",
			"archives.sortArchived": "Kürzlich archiviert",
			"archives.sortUpdated": "Zuletzt aktualisiert",
			"archives.sortCreated": "Erstellt am",
			"archives.sortAlphabetical": "Alphabetisch",
			"archives.projectFilter": "Nach Projekt filtern",
			"archives.allProjects": "Alle Projekte",
			"discovery.timeRange": "Zeitbereich",
			"organizer.allChats": "Alle Chats",
			"archives.sessionCount": "{n} Chats",
			"archives.selectAllFiltered": "Alle Ergebnisse auswählen",
			"archives.selectSession": "Chat {name} auswählen",
			"archives.restoreSelected": "Ausgewählte wiederherstellen",
			"archives.deleteSelected": "Ausgewählte löschen",
			"archives.timestamp": "{date}, {time}",
			"archives.restoreProject": "Alle Chats dieses Projekts wiederherstellen",
			"archives.restoreUngrouped": "Alle wiederherstellen",
			"archives.deleteProject": "Alle Chats dieses Projekts löschen",
			"archives.deleteUngrouped": "Alle löschen",
			"archives.projectActions": "Archivierungsaktionen für Projekt {name}",
			"archives.ungroupedActions": "Archivierungsaktionen für ungruppierte Chats",
			"archives.restoreSuccess": "{n} archivierte Chats wiederhergestellt.",
			"archives.restoreBatchFailed": "Archivierte Chats konnten nicht wiederhergestellt werden: {detail}",
			"archives.deleteSelectedTitle": "Ausgewählte archivierte Chats löschen",
			"archives.deleteSelectedDesc": "Dadurch werden die ausgewählten {n} archivierten Chats, ihre Subagenten (einschließlich noch laufender) und ihre Aufzeichnungen dauerhaft gelöscht. Andere Chats sind nicht betroffen. Dies kann nicht rückgängig gemacht werden.",
			"archives.deleteSelectedConfirm": "Ausgewählte Chats löschen",
			"archives.deleteProjectTitle": "Archivierte Chats in {name} löschen",
			"archives.deleteProjectDesc": "Dadurch werden die {n} archivierten Chats in {name}, ihre Subagenten und ihre Aufzeichnungen dauerhaft gelöscht. Das Projektverzeichnis und nicht archivierte Chats sind nicht betroffen. Dies kann nicht rückgängig gemacht werden.",
			"archives.deleteProjectConfirm": "Alle Projekt-Chats löschen",
			"archives.deleteUngroupedTitle": "Ungruppierte archivierte Chats löschen",
			"archives.deleteUngroupedDesc": "Dadurch werden die {n} ungruppierten archivierten Chats, ihre Subagenten und ihre Aufzeichnungen dauerhaft gelöscht. Andere Projekte und nicht archivierte Chats sind nicht betroffen. Dies kann nicht rückgängig gemacht werden.",
			"archives.deleteUngroupedConfirm": "Alle ungruppierten Chats löschen",
			"archives.deleteBatchPending": "Archivierte Chats werden gelöscht…",
			"archives.deleteSuccess": "{n} archivierte Chats gelöscht.",
			"archives.deleteSuccessWithSkipped": "{deleted} archivierte Chats gelöscht und {skipped} veraltete Archiveinträge nicht mehr existierender Sitzungen bereinigt.",
			"archives.deleteSkipped": "{n} veraltete Archiveinträge nicht mehr existierender Sitzungen bereinigt.",
			"archives.deletePartial": "{deleted} Chats gelöscht und {skipped} veraltete Einträge bereinigt; {failed} konnten nicht gelöscht werden: {detail}",
			"archives.unarchiveUnknown": "Diese Sitzung existiert nicht mehr und kann nicht dearchiviert werden.",
			"archives.unarchiveFailed": "Sitzung konnte nicht dearchiviert werden: {detail}",
			"archives.archiveUnknown": "Diese Sitzung existiert nicht mehr und kann nicht archiviert werden.",
			"archives.archiveFailed": "Sitzung konnte nicht archiviert werden: {detail}",
			"archives.archiveActive": "Diese Unterhaltung wird noch ausgeführt ({kinds}).",
			"archiveActive.title": "Stoppen und archivieren",
			"archiveActive.desc": "„{name}“ hat noch laufende Arbeiten: {kinds}. Beim Archivieren werden diese zuerst gestoppt.",
			"archiveActive.confirm": "Stoppen und archivieren",
			"archives.forkFailed": "Sitzung konnte nicht verzweigt werden: {detail}",
			"deleteSession.title": "Sitzung löschen",
			"deleteSession.confirmTitle": "Sitzung löschen?",
			"deleteSession.desc": "Dadurch wird die Sitzung „{name}“, ihre Subagenten (einschließlich noch laufender) und alle ihre Aufzeichnungen (Unterhaltung, Statistiken, Cache) dauerhaft gelöscht. Dies kann nicht rückgängig gemacht werden.",
			"deleteSession.pending": "Sitzung wird gelöscht…",
			"deleteSession.unknown": "Diese Sitzung existiert nicht mehr oder wurde bereits gelöscht.",
			"deleteSession.failed": "Sitzung konnte nicht gelöscht werden: {detail}",
			"menu.archiveWorkspace": "Arbeitsbereich archivieren",
			"menu.copyWorkspacePath": "Ordnerpfad kopieren",
			"menu.openInExplorer": "Ordner öffnen",
			"menu.moveSession": "In Arbeitsbereich verschieben",
			"moveSession.noOtherWorkspaces": "Keine anderen Arbeitsbereiche verfügbar",
			"moveSession.success": "Sitzung erfolgreich nach „{name}“ verschoben",
			"archiveWorkspace.title": "{n} Unterhaltungen archivieren?",
			"archiveWorkspace.desc": "Dadurch werden alle Unterhaltungen in „{name}“ archiviert. Sie finden sie später unter Archivierte Sitzungen wieder.",
			"archiveWorkspace.confirm": "Alle archivieren",
			"archiveWorkspace.pending": "Unterhaltungen werden archiviert…",
			"menu.archiveWorkspaceSessions": "Alle Konversationen archivieren",
			"hideWorkspace.title": "Arbeitsbereich archivieren?",
			"hideWorkspace.desc": "„{name}“ hat noch {n} laufende Aufgabe(n). Diese laufen im Hintergrund weiter; Sie können den Arbeitsbereich jederzeit unter Einstellungen → Archivierte Sitzungen → Arbeitsbereiche wiederherstellen.",
			"hideWorkspace.confirm": "Trotzdem archivieren",
			"hideWorkspace.pending": "Arbeitsbereich wird archiviert…",
			"hideWorkspace.success": "Arbeitsbereich „{name}“ archiviert",
			"archives.tab.workspaces": "Arbeitsbereiche",
			"archives.searchWorkspaces": "Arbeitsbereichsname oder Pfad suchen…",
			"archives.workspacesArchivedTitle": "Archivierte Arbeitsbereiche ({n})",
			"archives.workspacesArchivedEmpty": "Noch keine archivierten Arbeitsbereiche.",
			"archives.workspacesArchivedTime": "Archiviert {time}",
			"archives.workspacesSessionsMeta": "{n} Sitzung(en)",
			"archives.workspacesRestore": "Arbeitsbereich wiederherstellen",
			"archives.workspacesRestoring": "Wird wiederhergestellt…",
			"archives.workspacesRestoreSuccess": "Arbeitsbereich „{name}“ wiederhergestellt",
			"archives.workspacesHistoryTitle": "Nicht verknüpfter Verlauf ({n})",
			"archives.workspacesHistoryDesc": "Diese Protokolle sind noch auf dem Datenträger vorhanden, aber keinem Arbeitsbereich in der Seitenleiste zugeordnet. Sie können sie erneut verknüpfen oder den Arbeitsbereich wiederherstellen.",
			"archives.workspacesHistoryEmpty": "Kein nicht verknüpfter Arbeitsbereichsverlauf gefunden.",
			"archives.workspacesReattach": "Sitzungen verknüpfen",
			"archives.workspacesReattachBadge": "Arbeitsbereich vorhanden ({n} unverknüpft)",
			"archives.workspacesReattachSuccess": "{n} historische Sitzung(en) wieder mit „{name}“ verknüpft.",
			"archives.workspacesReattachPartial": "{restored} historische Sitzung(en) wieder mit „{name}“ verknüpft, {failed} fehlgeschlagen.",
			"archives.workspacesReattachFailed": "Verknüpfen von {n} historischen Sitzung(en) mit „{name}“ fehlgeschlagen.",
			"archives.workspacesRestoreHistorySuccess": "Arbeitsbereich „{name}“ mit {n} historischen Sitzung(en) wiederhergestellt.",
			"archives.workspacesRestoreHistoryPartial": "Arbeitsbereich „{name}“ mit {restored} historischen Sitzung(en) wiederhergestellt, {failed} fehlgeschlagen.",
			"archives.workspacesRestoreHistoryFailed": "Arbeitsbereich „{name}“ wiederhergestellt, aber Verknüpfen von {n} historischen Sitzung(en) fehlgeschlagen.",
			"date.ymd": "{d}.{m}.{y}",
		};

		const pt = {
			...organizerPt, ...discoveryPt,
			"locale.language": "pt",
			"service.unavailable": "O serviço ainda não está pronto. Por favor, tente novamente.",
			"common.close": "Fechar",
			"entry.location.title": "Localização do acesso",
			"entry.location.desc": "Escolha onde exibir o acesso (pelo menos um é mantido para não perder o acesso ao painel).",
			"entry.location.both": "Ambos",
			"entry.location.sidebar": "Apenas barra lateral",
			"entry.location.settings": "Apenas configurações",
			"entry.location.saveFailed": "Falha ao salvar a localização do acesso. Verifique sua rede ou reinicie o processo do host.",
			"sidebar.favoriteStar.title": "Estrela de favoritos na barra lateral",
			"sidebar.favoriteStar.desc": "Escolha o modo de exibição das estrelas de favoritos na barra lateral. Quando ocultadas, as ações continuam disponíveis no menu de contexto.",
			"sidebar.favoriteStar.all": "Mostrar tudo",
			"sidebar.favoriteStar.favorites": "Apenas favoritos",
			"sidebar.favoriteStar.none": "Ocultar tudo",
			"sidebar.favoriteStar.saveFailed": "Falha ao salvar a configuração da estrela de favoritos. Verifique sua rede ou reinicie o processo do host.",
			"archiveTools.enabled.title": "Ativar ferramentas de arquivamento no chat",
			"archiveTools.enabled.desc": "Monta archive_list, archive_sessions, archive_history e archive_restore nos chats. Desative para descarregá-las imediatamente e economizar contexto sem afetar as ações manuais do painel.",
			"archiveTools.enabled.saveFailed": "Falha ao salvar a configuração das ferramentas de arquivamento. Verifique sua rede ou reinicie o processo do host.",
			"archives.archiveProject": "Arquivar todas as conversas deste projeto",
			"archives.archiveUngrouped": "Arquivar todas as conversas não agrupadas",
			"archives.archiveProjectDesc": "Arquiva todas as {n} sessões não arquivadas em “{name}”, independentemente do filtro atual. Você pode restaurá-las em Arquivadas.",
			"archives.archiveUngroupedDesc": "Arquiva todas as {n} sessões não agrupadas e não arquivadas, independentemente do filtro atual. Você pode restaurá-las em Arquivadas.",
			"archives.tab.archived": "Arquivadas",
			"archives.tab.unarchived": "Não arquivadas",
			"archives.searchUnarchived": "Pesquisar conversas não arquivadas",
			"archives.emptyUnarchived": "Nenhuma sessão não arquivada.",
			"archives.archiveSelected": "Arquivar",
			"archives.openSession": "Abrir sessão",
			"archives.moreActions": "Mais ações",
			"archives.archiveSelectedDesc": "Arquiva as sessões selecionadas, incluindo seleções ocultas pelo filtro atual. Você pode visualizá-las e restaurá-las em Arquivadas.",
			"archives.archiveSuccess": "{n} sessões arquivadas.",
			"archives.archiveBatchFailed": "Falha no arquivamento em lote: {detail}",
			"archives.navigationUnavailable": "Este host não pode manter a conversa arquivada ao abri-la. Use “Restaurar e abrir”.",
			"archives.sessionNotRetained": "O host não manteve a conversa solicitada aberta. Tente novamente ou restaure-a antes de abrir.",
			"archives.restoreOpen": "Restaurar e abrir",
			"archives.selectedCount": "{n} selecionados",
			"archives.selectionHiddenHint": "Inclui {hidden} ocultos pelo filtro atual; as ações também se aplicam a eles.",
			"archives.clearSelectionShort": "Limpar",
			"archives.restore": "Restaurar",
			"archives.archiveTitle": "Arquivar {n} conversas?",
			"archives.deleteSelectionShort": "Excluir",
			"archives.clearSelection": "Limpar seleção",
			"group.ungrouped": "Sem grupo",
			"session.new": "Nova sessão",
			"menu.deleteSession": "Excluir sessão",
			"archived.badge": "Sessões arquivadas",
			"archives.title": "Sessões arquivadas",
			"archives.description": "Gerencie sessões arquivadas ou selecione sessões não arquivadas para arquivamento em lote.",
			"archives.viewProject": "GitHub",
			"archives.feedback": "Problemas",
			"archives.empty": "Nenhuma sessão arquivada.",
			"archives.emptyFiltered": "Nenhuma conversa corresponde aos seus filtros.",
			"archives.searchPlaceholder": "Pesquisar conversas arquivadas",
			"archives.sortLabel": "Ordenar por",
			"archives.viewOptions": "Opções de exibição",
			"archives.sortArchived": "Arquivado recentemente",
			"archives.sortUpdated": "Última atualização",
			"archives.sortCreated": "Data de criação",
			"archives.sortAlphabetical": "Alfabético",
			"archives.projectFilter": "Filtrar por projeto",
			"archives.allProjects": "Todos os projetos",
			"discovery.timeRange": "Intervalo de datas",
			"organizer.allChats": "Todas as conversas",
			"archives.sessionCount": "{n} conversas",
			"archives.selectAllFiltered": "Selecionar todos os resultados",
			"archives.selectSession": "Selecionar conversa {name}",
			"archives.restoreSelected": "Restaurar selecionados",
			"archives.deleteSelected": "Excluir selecionados",
			"archives.timestamp": "{date}, {time}",
			"archives.restoreProject": "Restaurar todas as conversas deste projeto",
			"archives.restoreUngrouped": "Restaurar tudo",
			"archives.deleteProject": "Excluir todas as conversas deste projeto",
			"archives.deleteUngrouped": "Excluir tudo",
			"archives.projectActions": "Ações de arquivamento para o projeto {name}",
			"archives.ungroupedActions": "Ações de arquivamento para conversas não agrupadas",
			"archives.restoreSuccess": "{n} conversas arquivadas restauradas.",
			"archives.restoreBatchFailed": "Não foi possível restaurar as conversas arquivadas: {detail}",
			"archives.deleteSelectedTitle": "Excluir conversas arquivadas selecionadas",
			"archives.deleteSelectedDesc": "Isso excluirá permanentemente as {n} conversas arquivadas selecionadas, seus subagentes (incluindo os ainda em execução) e seus registros. Outras conversas não são afetadas. Esta ação não pode ser desfeita.",
			"archives.deleteSelectedConfirm": "Excluir conversas selecionadas",
			"archives.deleteProjectTitle": "Excluir conversas arquivadas em {name}",
			"archives.deleteProjectDesc": "Isso excluirá permanentemente as {n} conversas arquivadas em {name}, seus subagentes e seus registros. O diretório do projeto e as conversas não arquivadas não são afetados. Esta ação não pode ser desfeita.",
			"archives.deleteProjectConfirm": "Excluir todas as conversas do projeto",
			"archives.deleteUngroupedTitle": "Excluir conversas arquivadas não agrupadas",
			"archives.deleteUngroupedDesc": "Isso excluirá permanentemente as {n} conversas arquivadas não agrupadas, seus subagentes e seus registros. Outros projetos e conversas não arquivadas não são afetados. Esta ação não pode ser desfeita.",
			"archives.deleteUngroupedConfirm": "Excluir todas as conversas não agrupadas",
			"archives.deleteBatchPending": "Excluindo conversas arquivadas…",
			"archives.deleteSuccess": "{n} conversas arquivadas excluídas.",
			"archives.deleteSuccessWithSkipped": "{deleted} conversas arquivadas excluídas e {skipped} registros de arquivo obsoletos limpos para sessões que não existem mais.",
			"archives.deleteSkipped": "{n} registros de arquivo obsoletos limpos para sessões que não existem mais.",
			"archives.deletePartial": "{deleted} conversas excluídas e {skipped} registros obsoletos limpos; {failed} não puderam ser excluídas: {detail}",
			"archives.unarchiveUnknown": "Esta sessão não existe mais, portanto não pode ser desarquivada.",
			"archives.unarchiveFailed": "Não foi possível desarquivar a sessão: {detail}",
			"archives.archiveUnknown": "Esta sessão não existe mais, portanto não pode ser arquivada.",
			"archives.archiveFailed": "Não foi possível arquivar a sessão: {detail}",
			"archives.archiveActive": "Esta conversa ainda está em execução ({kinds}).",
			"archiveActive.title": "Parar e arquivar",
			"archiveActive.desc": "“{name}” ainda tem trabalho em andamento: {kinds}. O arquivamento interromperá esse trabalho primeiro.",
			"archiveActive.confirm": "Parar e arquivar",
			"archives.forkFailed": "Não foi possível bifurcar a sessão: {detail}",
			"deleteSession.title": "Excluir sessão",
			"deleteSession.confirmTitle": "Excluir sessão?",
			"deleteSession.desc": "Isso excluirá permanentemente a sessão “{name}”, seus subagentes (incluindo os ainda em execução) e todos os seus registros (conversa, estatísticas, cache). Esta ação não pode ser desfeita.",
			"deleteSession.pending": "Excluindo sessão…",
			"deleteSession.unknown": "Esta sessão não existe mais ou já foi excluída.",
			"deleteSession.failed": "Não foi possível excluir a sessão: {detail}",
			"menu.archiveWorkspace": "Arquivar espaço de trabalho",
			"menu.copyWorkspacePath": "Copiar caminho da pasta",
			"menu.openInExplorer": "Abrir pasta",
			"menu.moveSession": "Mover para espaço de trabalho",
			"moveSession.noOtherWorkspaces": "Nenhum outro espaço de trabalho disponível",
			"moveSession.success": "Sessão movida com sucesso para “{name}”",
			"archiveWorkspace.title": "Arquivar {n} conversas?",
			"archiveWorkspace.desc": "Isso arquivará todas as conversas em “{name}”. Você poderá encontrá-las mais tarde em Sessões arquivadas.",
			"archiveWorkspace.confirm": "Arquivar tudo",
			"archiveWorkspace.pending": "Arquivando conversas…",
			"menu.archiveWorkspaceSessions": "Arquivar todas as conversas",
			"hideWorkspace.title": "Arquivar espaço de trabalho?",
			"hideWorkspace.desc": "“{name}” ainda tem {n} tarefa(s) em execução. Elas continuarão em segundo plano e você poderá restaurar este espaço em Configurações → Sessões arquivadas → Espaços de trabalho.",
			"hideWorkspace.confirm": "Arquivar mesmo assim",
			"hideWorkspace.pending": "Arquivando espaço de trabalho…",
			"hideWorkspace.success": "Espaço de trabalho “{name}” arquivado",
			"archives.tab.workspaces": "Espaços de trabalho",
			"archives.searchWorkspaces": "Pesquisar nome ou caminho do espaço…",
			"archives.workspacesArchivedTitle": "Espaços de trabalho arquivados ({n})",
			"archives.workspacesArchivedEmpty": "Nenhum espaço de trabalho arquivado.",
			"archives.workspacesArchivedTime": "Arquivado {time}",
			"archives.workspacesSessionsMeta": "{n} sessão(ões)",
			"archives.workspacesRestore": "Restaurar espaço de trabalho",
			"archives.workspacesRestoring": "Restaurando…",
			"archives.workspacesRestoreSuccess": "Espaço de trabalho “{name}” restaurado",
			"archives.workspacesHistoryTitle": "Histórico não vinculado ({n})",
			"archives.workspacesHistoryDesc": "Estes registros continuam no disco, mas não estão vinculados a nenhum espaço de trabalho da barra lateral. Você pode revinculá-los ou recriar o espaço para restaurar o histórico.",
			"archives.workspacesHistoryEmpty": "Nenhum histórico não vinculado encontrado.",
			"archives.workspacesReattach": "Revincular sessões",
			"archives.workspacesReattachBadge": "Espaço presente ({n} não vinculadas)",
			"archives.workspacesReattachSuccess": "{n} sessão(ões) histórica(s) revinculada(s) a “{name}”.",
			"archives.workspacesReattachPartial": "{restored} sessão(ões) histórica(s) revinculada(s) a “{name}”, mas {failed} falharam.",
			"archives.workspacesReattachFailed": "Falha ao revincular {n} sessão(ões) histórica(s) a “{name}”.",
			"archives.workspacesRestoreHistorySuccess": "Espaço de trabalho “{name}” restaurado com {n} sessão(ões) histórica(s).",
			"archives.workspacesRestoreHistoryPartial": "Espaço de trabalho “{name}” restaurado com {restored} sessão(ões) histórica(s), mas {failed} falharam.",
			"archives.workspacesRestoreHistoryFailed": "Espaço de trabalho “{name}” restaurado, mas {n} sessão(ões) histórica(s) falharam ao vincular.",
			"date.ymd": "{d}/{m}/{y}",
		};
		//#endregion
		//#region lib/types/client/index.js
		/** Dictionary namespace owned by this plugin. */
		const NS = "archive-manager-workspace";
		/**
		* 不 wait uiWorkspace：等它会让官方先占侧栏，删除菜单出不来。
		* 导航仍在运行时 get("uiWorkspace")。插槽生命周期用 slots.inject。
		*/
		const inject = [
			"slots",
			"sessions",
			"workspaces",
			"locale",
			"remote",
			"typert"
		];
		/** Preserve the receiver required by alpha-era observable stores. */
		function bindObservable<T>(source: Observable<T>) {
			return {
				getSnapshot: source.getSnapshot.bind(source),
				subscribe: source.subscribe.bind(source)
			};
		}
		/**
		* Plugin body: mount the archive-manager Remote contribution, then
		* register the workspace browser. `$mount` must complete before the
		* injected actions can reach `ctx.remote.workspaceRegistry`, so the
		* plugin applies asynchronously and returns a disposer that unmounts the
		* contribution (the slot registrations and dictionaries are
		* effect-scoped inside `applyWorkspaceBrowser`).
		* @param ctx - client root context.
		*/
		/** 单条恢复走官方 `workspaces.unarchiveSession`，由宿主回写客户端归档快照。 */
		function createUnarchiveSession(workspaces: Workspaces) {
			return async (sessionId: string) => {
				if (typeof workspaces?.unarchiveSession !== "function") throw new Error("archive-manager: host unarchiveSession is unavailable");
				await workspaces.unarchiveSession(sessionId);
			};
		}
		/** 设置页/侧栏批量归档：走统一串行循环，单条官方错误留下并继续。 */
		async function archiveSessionsViaOfficial(workspaces: Workspaces, sessionIds: readonly string[], refresh?: () => Promise<unknown>) {
			const before = new Set(workspaces.list?.getSnapshot?.()?.archivedSessionIds ?? []);
			const batch = await runSessionBatch(sessionIds, async (sessionId) => {
				try {
					await workspaces.archiveSession(sessionId);
				} catch (reason) {
					if (reason !== null && typeof reason === "object" && activeSessionActivity(reason) !== undefined && typeof record(reason).sessionId !== "string") Object.assign(reason, { sessionId });
					throw reason;
				}
				return true;
			}, { refresh });
			const archivedSessionIds = [...(workspaces.list?.getSnapshot?.()?.archivedSessionIds ?? [])];
			return {
				archivedSessionIds,
				archivedSessionIdsAdded: archivedSessionIds.filter((id) => !before.has(id)),
				failures: batch.failures,
			};
		}
		/** 设置页批量恢复：走同一串行循环，单条失败留下并继续。 */
		async function unarchiveSessionsViaOfficial(workspaces: Workspaces, sessionIds: readonly string[], refresh?: () => Promise<unknown>, unarchive?: (id: string) => Promise<unknown>) {
			const before = new Set(workspaces.list?.getSnapshot?.()?.archivedSessionIds ?? []);
			const run = typeof unarchive === "function" ? unarchive : (id: string) => workspaces.unarchiveSession?.(id);
			const batch = await runSessionBatch(sessionIds, async (sessionId) => {
				await run(sessionId);
				return true;
			}, { refresh });
			const archivedSessionIds = [...(workspaces.list?.getSnapshot?.()?.archivedSessionIds ?? [])];
			return {
				archivedSessionIds,
				unarchivedSessionIds: [...before].filter((id) => !archivedSessionIds.includes(id)),
				failures: batch.failures,
			};
		}
		/**
		 * 移动会话二级子菜单几何定位与视口防溢出算法（Issue #102）。
		 *
		 * 核心原则：
		 * 1. 废除使用静态上限常量（如 360px）直接参与越界检测与向上平移，必须基于 DOM 测量或项数预估的实际高度；
		 * 2. 默认向下展开：与触发菜单项顶部平齐（top = triggerRect.top - 4）；
		 * 3. 当向下空间不足时，优先向上翻转并让子菜单底边与触发项底边对齐（top = triggerRect.bottom + 4 - actualHeight），
		 *    确保鼠标从触发项水平划入时永不发生垂直脱离或出现空白断层；
		 * 4. 仅当视口极端扁平时，才贴合视口边界，并通过 maxHeight 与 overflow-y 保证内容可滚动访问。
		 */
		interface SubmenuPositionOptions {
			triggerRect: { top: number; bottom: number; left: number; right: number };
			viewport: { width: number; height: number };
			itemCount: number;
			measuredHeight?: number;
			/** DOM 实测宽度：二级菜单宽度随内容变化（CSS 160~280px），水平翻转必须用实测值 */
			measuredWidth?: number;
		}

		/** 二级菜单未测量前的宽度兜底值，与 CSS min/max 区间中位对齐 */
		const DEFAULT_SUBMENU_WIDTH = 220;

		function computeSubmenuPosition({ triggerRect, viewport, itemCount, measuredHeight, measuredWidth }: SubmenuPositionOptions): { top: number; left: number; maxHeight: number; side: "right" | "left" } {
			const winWidth = viewport.width;
			const winHeight = viewport.height;
			const menuWidth = typeof measuredWidth === "number" && measuredWidth > 0
				? Math.min(280, Math.max(160, measuredWidth))
				: DEFAULT_SUBMENU_WIDTH;

			const maxAvailableHeight = Math.max(200, winHeight - 24);
			const targetMaxHeight = Math.min(520, maxAvailableHeight);

			// 预估高度：无项时空提示约 44px；有项时宿主原生行高 34px（menu .item min-height:34px、gap:0、上下内边距各 4px）
			const estimatedHeight = itemCount === 0 ? 44 : 34 * itemCount + 8;
			const actualHeight = Math.min(targetMaxHeight, Math.max(20, typeof measuredHeight === "number" && measuredHeight > 0 ? measuredHeight : estimatedHeight));

			// 水平位置：优先右侧，右侧空间不足时翻转到左侧（side 供悬停桥接条镜像定位）
			let left = triggerRect.right + 2;
			let side: "right" | "left" = "right";
			if (left + menuWidth > winWidth - 10) {
				left = Math.max(10, triggerRect.left - menuWidth - 4);
				side = "left";
			}

			// 垂直位置：
			// 1. 优先向下展开（与触发项顶部对齐）
			let top = triggerRect.top - 4;
			if (top + actualHeight > winHeight - 10) {
				// 2. 向下空间不足时，向上翻转：底边对齐触发按钮底边
				const flippedTop = triggerRect.bottom + 4 - actualHeight;
				if (flippedTop >= 10) {
					top = flippedTop;
				} else {
					// 3. 上下双向均不足（极矮窗口）：贴近屏幕底部兜底
					top = Math.max(10, winHeight - actualHeight - 10);
				}
			}
			if (top < 10) top = 10;

			// maxHeight 必须服从 top 之后真正剩下的空间，否则极矮窗口里元素底部会越界
			const maxHeight = Math.min(targetMaxHeight, Math.max(60, winHeight - 10 - top));

			return { top, left, maxHeight, side };
		}
		/**
		 * 记住二级菜单的实测尺寸：悬停、滚动、窗口变化后的重算必须沿用真实值，
		 * 一旦退回估算宽度，靠右边缘的菜单会从「翻到左侧」跳回「右侧溢出」。
		 */
		function mergeSubmenuMeasurement(
			previous: { height?: number; width?: number },
			height?: number,
			width?: number
		): { height?: number; width?: number } {
			return {
				height: typeof height === "number" && height > 0 ? height : previous.height,
				width: typeof width === "number" && width > 0 ? width : previous.width
			};
		}
		/**
		 * 移动会话二级子菜单：容器直接使用宿主 MenuSurface 原语，行优先使用宿主 MenuItemButton。
		 * 材质、毛玻璃、锚点与 macOS 底衬全部交给宿主维护，插件只负责定位、滚动与交互回调，
		 * 这样宿主或主题（如 Codex UI）升级时二级菜单会自动跟随一级菜单，不需要克隆父级 DOM。
		 */
		function MoveSubmenu({ surfaceRef, submenuId, pos, workspaces, moving, t, onSelect, onEnter, onLeave }: {
			surfaceRef: { current: HTMLDivElement | null };
			submenuId: string;
			pos: { top: number; left: number; maxHeight: number; side: "right" | "left" };
			workspaces: readonly { workspaceId: string; title?: string | null; path?: string | null }[];
			moving: boolean;
			t: Translate;
			onSelect(workspaceId: string, title: string): void;
			onEnter(): void;
			onLeave(): void;
		}) {
			const Surface = _deepseek_ai_dsh_client_ui_primitives.MenuSurface;
			const Item = _deepseek_ai_dsh_client_ui_primitives.MenuItemButton;
			// 宿主原语缺失时整条菜单不显示，不做自绘降级
			if (!hasMoveMenuPrimitives()) return null;
			const rows = workspaces.length === 0
				? (0, react_jsx_runtime.jsx)("div", { className: "dsham_moveSubmenuEmpty", children: t("moveSession.noOtherWorkspaces") })
				: workspaces.map((ws) => {
					const wsTitle = ws.title || ws.path || ws.workspaceId;
					const wsIcon = (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconFolderCloseMedium, { size: 14, "aria-hidden": true });
					const wsLabel = (0, react_jsx_runtime.jsx)("span", {
						style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1, minWidth: 0 },
						children: wsTitle
					});

					return (0, react_jsx_runtime.jsx)(Item, {
						icon: wsIcon,
						disabled: moving,
						onSelect: () => onSelect(ws.workspaceId, wsTitle),
						children: wsLabel
					}, ws.workspaceId);
				});

			return (0, react_jsx_runtime.jsx)(Surface, {
				ref: surfaceRef,
				id: submenuId,
				className: "dsham_moveSubmenu",
				role: "menu",
				"aria-label": t("menu.moveSession"),
				"data-dsham-move-submenu": "true",
				"data-dsham-side": pos.side,
				onPointerDown: (e: { stopPropagation(): void }) => {
					e.stopPropagation();
				},
				onMouseDown: (e: { stopPropagation(): void }) => {
					e.stopPropagation();
				},
				onMouseEnter: onEnter,
				onMouseLeave: onLeave,
				style: { top: pos.top, left: pos.left, maxHeight: pos.maxHeight },
				children: rows
			});
		}

		async function apply(ctx: ClientContext) {
			// 先挂侧栏和设置页，再等 Remote；否则官方侧栏会一直占着，菜单里没有删除。
			const browser = applyWorkspaceBrowser(ctx);
			const remote = ctx.get("remote");
			let disposeRemote: () => void | Promise<void> = () => {};
			if (remote !== void 0) {
				disposeRemote = await remote.$mount(ARCHIVE_MANAGER_REMOTE);
				void browser?.favoriteRowStore?.ensure(true);
			}
			ctx.effect(() => extendSidebarContentSearch(ctx), "archive-manager: sidebar content search");
			return async () => {
				await disposeRemote();
			};
		}
		/** 每次补充检索携带的会话上限，与 workspaceRegistry.searchSessionContent 的 1~20 约束对齐。 */
		const CONTENT_SEARCH_BATCH = 20;
		/** 单次侧栏搜索用于补充检索的总时长上限，避免拖慢搜索框。 */
		const CONTENT_SEARCH_BUDGET_MS = 1500;
		/** 与 searchInputSchema 对齐的正文检索关键词上限，超长直接跳过避免服务端无意义校验抛错。 */
		const CONTENT_SEARCH_MAX_QUERY_CHARS = 200;
		/** 单次侧栏搜索最多补充扫描的最近活跃会话数，保持大历史下扫描范围可预期且避免过度读取磁盘。 */
		const CONTENT_SEARCH_MAX_CANDIDATES = 200;
		type SidebarById = NonNullable<ReturnType<ClientContext["sessions"]["list"]["getSnapshot"]>>["byId"];
		type SidebarCandidateRow = SidebarById[string];
		type SidebarSearchRegistry = {
			searchSessionContent(input: { sessionIds: string[]; query: string }): Promise<RemoteResult<unknown>>;
		};
		/** 归零非法时间戳，避免 NaN/Infinity 破坏最近活跃排序的传递性。 */
		function finiteActivityTime(updatedAt: unknown): number {
			return typeof updatedAt === "number" && Number.isFinite(updatedAt) ? updatedAt : 0;
		}
		/** 与侧栏主路径保持一致：只接收未命中过、未归档且非空白的普通或 rewind 会话。 */
		function isEligibleSidebarCandidate(
			row: SidebarCandidateRow,
			id: string,
			seen: ReadonlySet<string>,
			archived: ReadonlySet<string>
		): boolean {
			return !seen.has(id) && !archived.has(id) && row !== void 0 && !row.blank && (!row.origin || row.origin === "rewind");
		}
		/** 为单批次请求叠加剩余预算超时与 AbortSignal 竞态，防止慢批次或已取消请求拖慢搜索框。 */
		function awaitSearchBatchWithBudget<T>(
			promise: Promise<T>,
			remainingMs: number,
			signal?: AbortSignal
		): Promise<{ kind: "ok"; value: T } | { kind: "timeout" } | { kind: "aborted" }> {
			if (signal?.aborted === true) return Promise.resolve({ kind: "aborted" });
			if (remainingMs <= 0) return Promise.resolve({ kind: "timeout" });
			return new Promise((resolve, reject) => {
				let settled = false;
				const cleanup = () => {
					clearTimeout(timer);
					signal?.removeEventListener("abort", onAbort);
				};
				const onAbort = () => {
					if (settled) return;
					settled = true;
					cleanup();
					resolve({ kind: "aborted" });
				};
				const timer = setTimeout(() => {
					if (settled) return;
					settled = true;
					cleanup();
					resolve({ kind: "timeout" });
				}, remainingMs);
				if (signal) signal.addEventListener("abort", onAbort, { once: true });
				promise.then(
					(value) => {
						if (settled) return;
						settled = true;
						cleanup();
						resolve({ kind: "ok", value });
					},
					(error) => {
						if (settled) return;
						settled = true;
						cleanup();
						reject(error);
					}
				);
			});
		}
		/** 按时间预算分批检索候选正文，达到目标数量、超时或取消即停止。 */
		async function scanSidebarContentBatches(options: {
			registry: SidebarSearchRegistry;
			candidates: readonly string[];
			byId: SidebarById;
			seen: Set<string>;
			archived: ReadonlySet<string>;
			needle: string;
			targetTotal: number;
			existingCount: number;
			budgetMs: number;
			signal?: AbortSignal;
		}): Promise<{ sessionId: string; snippet: string }[]> {
			const { registry, candidates, byId, seen, archived, needle, targetTotal, existingCount, budgetMs, signal } = options;
			const added: { sessionId: string; snippet: string }[] = [];
			const deadline = Date.now() + budgetMs;
			for (let offset = 0; offset < candidates.length; offset += CONTENT_SEARCH_BATCH) {
				if (signal?.aborted === true || existingCount + added.length >= targetTotal) break;
				const remaining = deadline - Date.now();
				if (remaining <= 0) break;
				let outcome: Awaited<ReturnType<typeof awaitSearchBatchWithBudget<Awaited<ReturnType<typeof registry.searchSessionContent>>>>>;
				try {
					outcome = await awaitSearchBatchWithBudget(
						registry.searchSessionContent({ sessionIds: candidates.slice(offset, offset + CONTENT_SEARCH_BATCH), query: needle }),
						remaining,
						signal
					);
				} catch {
					// 补充检索失败绝不能影响官方结果：直接停手。
					break;
				}
				if (outcome.kind !== "ok" || !outcome.value.ok) break;
				const value = outcome.value.value as { items?: { sessionId?: string; snippet?: string }[] } | undefined;
				for (const hit of value?.items ?? []) {
					const id = hit?.sessionId;
					if (typeof id !== "string" || !isEligibleSidebarCandidate(byId[id], id, seen, archived)) continue;
					seen.add(id);
					added.push({ sessionId: id, snippet: typeof hit.snippet === "string" ? hit.snippet : "" });
				}
			}
			return added;
		}
		/**
		* 用正文检索补足官方侧栏搜索。
		*
		* 官方侧栏搜索走 sessions.search，底层是 FTS5 + unicode61 分词：查询被当作
		* 一个短语去匹配 token，中文不分词，因此「侧边栏」命中不了 token
		* 「自带的侧边栏」。本插件的 searchSessionContent 是逐会话字面匹配，正好互补。
		* 只在官方结果不足时补，按近期活跃优先扫描未归档普通会话（白名单：无来源或 `origin === "rewind"`）。
		* @param ctx - 客户端根上下文。
		* @param options - 可选预算与候选上限覆盖，供测试控制边界。
		* @returns 还原原始 search 的清理函数。
		*/
		function extendSidebarContentSearch(ctx: ClientContext, options?: { budgetMs?: number; maxCandidates?: number }): () => void {
			const sessions = ctx.sessions;
			const original = sessions.search;
			if (typeof original !== "function") return () => {};
			const hadOwnSearch = Object.prototype.hasOwnProperty.call(sessions, "search");
			const budgetMs = typeof options?.budgetMs === "number" && Number.isFinite(options.budgetMs) && options.budgetMs >= 0
				? options.budgetMs
				: CONTENT_SEARCH_BUDGET_MS;
			const maxCandidates = typeof options?.maxCandidates === "number" && Number.isFinite(options.maxCandidates) && options.maxCandidates >= 0
				? Math.floor(options.maxCandidates)
				: CONTENT_SEARCH_MAX_CANDIDATES;
			const wrapped: typeof original = async (query: string, signal?: AbortSignal) => {
				const isAborted = () => signal?.aborted === true;
				const result = await original.call(sessions, query, signal);
				if (isAborted()) return result;
				if (!result.ok && result.error?.code === "gateway/cancelled") return result;
				const rawLimit = sessions.searchResultLimit;
				const limit = typeof rawLimit === "number" && Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 0;
				// 宿主未开启官方全文索引（openAt: "never"）时 session/search 会返回 ok: false；
				// 此时仍以空基准页进入正文补充检索，仅在无任何补充命中时保留原失败响应。
				const page = result.ok ? result.value : { items: [], hasMore: false };
				const needle = typeof query === "string" ? query.trim() : "";
				if (limit <= 0 || maxCandidates === 0 || needle === "" || needle.length > CONTENT_SEARCH_MAX_QUERY_CHARS || page.items.length >= limit) return result;
				const registry = ctx.get("remote.workspaceRegistry");
				if (registry === void 0) return result;
				try {
					const snapshot = sessions.list?.getSnapshot?.();
					const ids = snapshot?.ids ?? [];
					const byId = snapshot?.byId ?? {};
					const archived = new Set(ctx.workspaces?.list?.getSnapshot?.()?.archivedSessionIds ?? []);
					const seen = new Set(page.items.map(item => item.sessionId));
					const candidates = ids.filter(id => isEligibleSidebarCandidate(byId[id], id, seen, archived));
					if (candidates.length === 0) return result;
					candidates.sort((a, b) => finiteActivityTime(byId[b]?.updatedAt) - finiteActivityTime(byId[a]?.updatedAt));
					const windowCandidates = candidates.length > maxCandidates ? candidates.slice(0, maxCandidates) : candidates;
					// 官方页已标记 hasMore 时只需补齐到 limit，无需再发额外探测批。
					const targetTotal = page.hasMore ? limit : limit + 1;
					const added = await scanSidebarContentBatches({
						registry,
						candidates: windowCandidates,
						byId,
						seen,
						archived,
						needle,
						targetTotal,
						existingCount: page.items.length,
						budgetMs,
						signal
					});
					if (isAborted() || added.length === 0) return result;
					const capacity = Math.max(0, limit - page.items.length);
					return {
						ok: true,
						value: {
							items: [...page.items, ...added.slice(0, capacity)],
							hasMore: page.hasMore || page.items.length + added.length > limit
						}
					};
				} catch {
					return result;
				}
			};
			sessions.search = wrapped;
			return () => {
				if (sessions.search !== wrapped) return;
				if (hadOwnSearch) sessions.search = original;
				else delete (sessions as { search?: unknown }).search;
			};
		}
		/**
		* 等待声明后覆盖侧栏，并注册归档设置页；首页选择器保持官方注册。
		* @param ctx - 客户端根上下文。
		*/
		function applyWorkspaceBrowser(ctx: ClientContext) {
			ctx.effect(() => ctx.locale.register(NS, {
				zh,
				en,
				ja,
				es,
				fr,
				de,
				ru,
				pt
			}), "dsh-archive-manager: dictionaries");
			// 侧栏先注册；导航适配在客户端 effect 中绑定。客户端门面没有 inject。
			const uiWorkspaceAt = () => ctx.get("uiWorkspace");
			const archiveViewState = {};
			let archiveNavigation: ReturnType<typeof allowArchivedNavigation> | undefined;
			const attachArchiveNavigation = (navigation: NavigationSource | undefined) => {
				archiveNavigation = allowArchivedNavigation(navigation, ctx.sessions, ctx.workspaces, {
					onOpened: () => ctx.get("layout")?.selectPanel(null),
					beginNavigation: () => ctx.get("layout")?.beginNavigation?.()
				});
				return () => archiveNavigation?.dispose();
			};
			ctx.effect(() => attachArchiveNavigation(uiWorkspaceAt()), "archive-manager: explicit archived navigation");
			const openConversation = (sessionId: string) => {
				if (archiveNavigation === undefined) throw new ArchiveNavigationError("navigationUnavailable");
				sidebarReveal.request(sessionId);
				return archiveNavigation.open(sessionId);
			};
			const focusSessionWorkspace = async (sessionId: string) => {
				ctx.get("layout")?.beginNavigation?.();
				sidebarReveal.request(sessionId);
			};
			const refreshSessionList = async () => {
				if (typeof ctx.sessions.refresh !== "function") return null;
				try {
					await refreshCacheLists();
					return null;
				} catch (error) {
					console.warn("archive-manager: restored archived sessions but session list refresh failed:", error);
					return error instanceof Error ? error.message : String(error);
				}
			};
			const unarchiveOne = createUnarchiveSession(ctx.workspaces);
			const registryCall = async <K extends keyof RegistryCalls>(method: K, ...args: Parameters<RegistryCalls[K]>): Promise<Awaited<ReturnType<RegistryCalls[K]>>> => {
                const registry = ctx.get("remote.workspaceRegistry");
                if (!registry || typeof registry[method] !== "function") {
                    const unavailableError = new Error(ctx.locale.bind(NS)("service.unavailable"));
                    (unavailableError as unknown as { code?: string }).code = "SERVICE_UNAVAILABLE";
                    throw unavailableError;
                }
                // 映射类型索引后的联合无法保留参数与返回值关联；断言只放在这一个分发边界。
                const call = registry[method] as (...input: Parameters<RegistryCalls[K]>) => Promise<RemoteResult<Awaited<ReturnType<RegistryCalls[K]>>>>;
                const result = await call.apply(registry, args);
                if (!result.ok) throw new Error(result.error.message);
                return result.value;
            };
            const diagnoseOrphanSubagents: RegistryCalls["diagnoseOrphanSubagents"] = () => registryCall("diagnoseOrphanSubagents");
            const diagnoseSessionCaches: RegistryCalls["diagnoseSessionCaches"] = () => registryCall("diagnoseSessionCaches");
            const rebuildSessionCaches: RegistryCalls["rebuildSessionCaches"] = input => registryCall("rebuildSessionCaches", input);
            const refreshCacheLists = async () => {
                if (typeof ctx.sessions.refresh !== "function") throw new Error("Official session list refresh is unavailable");
                const outcome = await ctx.sessions.refresh();
                const sessions = ctx.sessions as unknown as {
                    manager?: { listState?: string; listError?: unknown };
                    listState?: string;
                    listError?: unknown;
                    list?: { getSnapshot?: () => { state?: string; error?: unknown; phase?: string } };
                };
                const manager = sessions.manager;
                if (manager?.listState === "error" && manager.listError) {
                    throw new Error(errorMessage(manager.listError));
                }
                if (sessions.listState === "error" && sessions.listError) {
                    throw new Error(errorMessage(sessions.listError));
                }
                const snapshot = sessions.list?.getSnapshot?.();
                if (snapshot?.state === "error" && snapshot.error) {
                    throw new Error(errorMessage(snapshot.error));
                }
                if (outcome && typeof outcome === "object" && "ok" in outcome && (outcome as { ok: boolean }).ok === false) {
                    throw new Error(errorMessage((outcome as { error?: unknown }).error ?? "Session list refresh failed"));
                }
            };
            const cleanOrphanSubagents: RegistryCalls["cleanOrphanSubagents"] = async (input = {}) => {
                const candidateIds = Array.isArray(input?.sessionIds) ? input.sessionIds : archivedSessionIdsAt();
                const beforeView = captureDeleteViewState(ctx.sessions, candidateIds);
                const result = await registryCall("cleanOrphanSubagents", input ?? {});
                // 仅传入实际被物理删除的 cleanedSessionIds，绝不把未满足孤儿条件的 skippedSessionIds 当作已删除。
                clearDeletedSessionView(uiWorkspaceAt(), ctx.sessions, beforeView, result?.cleanedSessionIds ?? [], {
                    archivedSessionIds: archivedSessionIdsAt(),
                });
                return result;
            };
            const diagnoseDeletedWorkspaces: RegistryCalls["diagnoseDeletedWorkspaces"] = () => registryCall("diagnoseDeletedWorkspaces");
            const cleanDeletedWorkspaces: RegistryCalls["cleanDeletedWorkspaces"] = async (input = {}) => {
                const beforeView = captureDeleteViewState(ctx.sessions, archivedSessionIdsAt());
                const res = await registryCall("cleanDeletedWorkspaces", input ?? {});
                // 仅传入实际被物理删除的 cleanedSessionIds，绝不把被跳过工作区中的会话误判为已删除。
                clearDeletedSessionView(uiWorkspaceAt(), ctx.sessions, beforeView, res?.cleanedSessionIds ?? [], {
                    archivedSessionIds: archivedSessionIdsAt(),
                });
                if (res.cleanedSessionIds.length > 0) void refreshSessionList();
                return res;
            };
            const diagnoseReattachableWorkspaces: RegistryCalls["diagnoseReattachableWorkspaces"] = () => registryCall("diagnoseReattachableWorkspaces");
            const archivedWorkspaceStore: ArchivedWorkspaceStore = createArchivedWorkspaceStore({
                archivedWorkspaces: () => registryCall("archivedWorkspaces"),
                archiveWorkspace: (input) => registryCall("archiveWorkspace", input),
                unarchiveWorkspace: (input) => registryCall("unarchiveWorkspace", input),
            });
            const restoreWorkspaceHistory: RegistryCalls["restoreWorkspaceHistory"] = async (input) => {
                const res = await registryCall("restoreWorkspaceHistory", input);
                if (res.unarchivedWorkspace || archivedWorkspaceStore.isArchived(res.workspaceId)) {
                    const remaining = archivedWorkspaceStore.getSnapshot().list.filter((entry) => entry.workspaceId !== res.workspaceId);
                    archivedWorkspaceStore.adopt(remaining);
                }
                if (res.restoredSessionIds.length > 0) void refreshSessionList();
                return res;
            };
            const searchArchivedContent: RegistryCalls["searchArchivedContent"] = input => registryCall("searchArchivedContent", input);
            const searchSessionContent: RegistryCalls["searchSessionContent"] = input => registryCall("searchSessionContent", input);
            const previewArchivedSession: RegistryCalls["previewArchivedSession"] = input => registryCall("previewArchivedSession", input);
            const favoriteSessions = () => registryCall("favoriteSessions");
            const setSessionFavorite: RegistryCalls["setSessionFavorite"] = input => registryCall("setSessionFavorite", input);
            /** 主界面星标与归档面板共用的收藏存储；读写仍然回到上面两个注册表方法。 */
            const favoriteRowStore = createFavoriteRowStore();
            favoriteRowStore.bind({ favoriteSessions, setSessionFavorite });
            let sidebarController: ReturnType<typeof setupSidebarEntry> | undefined;
            /** 视图选项里的「只看收藏」开关：状态存本地，可见性每次重算。 */
            const favoritesOnly = setupWorkspaceFavoritesOnly(ctx, favoriteRowStore, () => ctx.locale.bind(NS), () => sidebarController?.getSidebarFavoriteStarMode?.() ?? (sidebarController?.isSidebarFavoriteStarEnabled() ?? true), (workspaceId) => archivedWorkspaceStore.isArchived(workspaceId));
            ctx.effect(() => () => favoritesOnly.dispose(), "archive-manager: favorites only filter");
            ctx.effect(() => {
                let disposed = false;
                const refreshArchivedWorkspaces = () => {
                    const reg = ctx.get("remote.workspaceRegistry");
                    if (!reg || typeof reg.archivedWorkspaces !== "function") return;
                    void archivedWorkspaceStore.refresh().catch(() => {});
                };
                refreshArchivedWorkspaces();

                // 跟踪当前活动会话切换与工作区重新添加：仅在用户显式打开“未归档”会话或重新添加目录时自动解除归档，后台定时任务不会触发。
                let lastCurrentSession = currentSessionId(ctx.sessions.list?.getSnapshot?.());
                const unsubSessions = typeof ctx.sessions.list?.subscribe === "function" ? ctx.sessions.list.subscribe(() => {
                    if (disposed) return;
                    if (!archivedWorkspaceStore.getSnapshot().ready) refreshArchivedWorkspaces();
                    const sessSnap = ctx.sessions.list?.getSnapshot?.();
                    const wsSnap = ctx.workspaces.list?.getSnapshot?.();
                    const nextCurrent = currentSessionId(sessSnap);
                    if (nextCurrent !== lastCurrentSession) {
                        lastCurrentSession = nextCurrent;
                        if (nextCurrent !== undefined) {
                            const archivedSet = new Set(wsSnap?.archivedSessionIds ?? []);
                            if (!archivedSet.has(nextCurrent)) {
                                const owner = (wsSnap?.items ?? []).find((item) => item.sessionIds.includes(nextCurrent));
                                if (owner && archivedWorkspaceStore.isArchived(owner.workspaceId)) {
                                    void archivedWorkspaceStore.unarchive(owner.workspaceId).catch(() => {});
                                }
                            }
                        }
                    }
                }) : undefined;

                let prevWsIds = new Set((ctx.workspaces.list?.getSnapshot?.()?.items ?? []).map((item) => item.workspaceId));
                const unsubWorkspaces = typeof ctx.workspaces.list?.subscribe === "function" ? ctx.workspaces.list.subscribe(() => {
                    if (disposed) return;
                    if (!archivedWorkspaceStore.getSnapshot().ready) refreshArchivedWorkspaces();
                    const nextItems = ctx.workspaces.list?.getSnapshot?.()?.items ?? [];
                    const hasAddedArchived = nextItems.some((item) => !prevWsIds.has(item.workspaceId) && archivedWorkspaceStore.isArchived(item.workspaceId));
                    prevWsIds = new Set(nextItems.map((item) => item.workspaceId));
                    if (hasAddedArchived) refreshArchivedWorkspaces();
                }) : undefined;

                // 包装客户端 workspaces.create（若存在）以便用户重新添加同目录时立即刷新归档工作区状态
                const workspacesAny = ctx.workspaces as unknown as { create?: (...args: unknown[]) => unknown };
                const originalWsCreate = workspacesAny?.create;
                const hadOwnWsCreate = workspacesAny ? Object.prototype.hasOwnProperty.call(workspacesAny, "create") : false;
                if (typeof originalWsCreate === "function") {
                    workspacesAny.create = async (...args: unknown[]) => {
                        const created = await (originalWsCreate as (...a: unknown[]) => Promise<unknown>).apply(workspacesAny, args);
                        if (!disposed && archivedWorkspaceStore.getSnapshot().ids.size > 0) {
                            const createdObj = created && typeof created === "object" ? created as Record<string, unknown> : undefined;
                            const nestedWs = createdObj?.value && typeof createdObj.value === "object" && "workspace" in createdObj.value
                                ? (createdObj.value as { workspace?: { workspaceId?: unknown } }).workspace
                                : undefined;
                            const createdId = typeof createdObj?.workspaceId === "string"
                                ? createdObj.workspaceId
                                : typeof nestedWs?.workspaceId === "string"
                                    ? nestedWs.workspaceId
                                    : "";
                            if (createdId && archivedWorkspaceStore.isArchived(createdId)) {
                                void archivedWorkspaceStore.unarchive(createdId).catch(() => {});
                            } else {
                                refreshArchivedWorkspaces();
                            }
                        }
                        return created;
                    };
                }

                // 侧栏纯属性隐藏控制器（不插拔 React 节点，防止 removeChild 冲突；保留 workspace-tree 未归档子节点可见性）
                let domObserver: { disconnect(): void } | null = null;
                let unsubArchiveStore: (() => void) | undefined;
                let unsubDomSessions: (() => void) | undefined;
                let unsubDomWorkspaces: (() => void) | undefined;
                let hideQueued = false;
                let hideRaf: number | null = null;
                let hideTimer: ReturnType<typeof setTimeout> | null = null;
                if (typeof document !== "undefined" && typeof document.querySelectorAll === "function") {
                    ensurePluginStyle("dsh-archive-manager/WorkspaceHidden.css", "[data-dsham-workspace-hidden='true']{display:none!important}");
                    const applyWorkspaceHiding = () => {
                        hideQueued = false;
                        hideRaf = null;
                        hideTimer = null;
                        if (disposed || typeof document === "undefined") return;
                        const wsItems = ctx.workspaces.list?.getSnapshot?.()?.items ?? [];
                        const archivedIds = archivedWorkspaceStore.getSnapshot().ids;
                        const { hiddenWorkspaceIds, hiddenSessionIds } = partitionWorkspaceRowVisibility(wsItems, archivedIds);
                        for (const row of Array.from(document.querySelectorAll<HTMLElement>("[data-row-key]"))) {
                            const key = row.getAttribute("data-row-key") ?? "";
                            let hidden = false;
                            if (key.startsWith("workspace:")) hidden = hiddenWorkspaceIds.has(key.slice("workspace:".length));
                            else if (key.startsWith("overflow:")) hidden = hiddenWorkspaceIds.has(key.slice("overflow:".length));
                            else if (key.startsWith("session:")) hidden = hiddenSessionIds.has(key.slice("session:".length));
                            if (hidden) row.setAttribute("data-dsham-workspace-hidden", "true");
                            else if (row.hasAttribute("data-dsham-workspace-hidden")) row.removeAttribute("data-dsham-workspace-hidden");
                        }
                        const visitedSections = new Set<HTMLElement>();
                        for (const wsRow of Array.from(document.querySelectorAll<HTMLElement>('[data-row-key^="workspace:"]'))) {
                            const section = wsRow.closest<HTMLElement>('[class*="groupSection"]');
                            if (!section || visitedSections.has(section)) continue;
                            visitedSections.add(section);
                            const childWsRows = Array.from(section.querySelectorAll<HTMLElement>('[data-row-key^="workspace:"]'));
                            const ownId = (childWsRows[0]?.getAttribute("data-row-key") ?? "").slice("workspace:".length);
                            const subtreeIds = childWsRows.map((el) => (el.getAttribute("data-row-key") ?? "").slice("workspace:".length));
                            const hideSection = ownId.length > 0 && shouldHideGroupSection(ownId, subtreeIds, hiddenWorkspaceIds);
                            if (hideSection) section.setAttribute("data-dsham-workspace-hidden", "true");
                            else if (section.hasAttribute("data-dsham-workspace-hidden")) section.removeAttribute("data-dsham-workspace-hidden");
                        }
                    };
                    const scheduleHidePass = () => {
                        if (hideQueued || disposed) return;
                        hideQueued = true;
                        if (typeof requestAnimationFrame === "function") hideRaf = requestAnimationFrame(applyWorkspaceHiding);
                        else hideTimer = setTimeout(applyWorkspaceHiding, 16);
                    };
                    unsubArchiveStore = archivedWorkspaceStore.subscribe(scheduleHidePass);
                    unsubDomSessions = typeof ctx.sessions.list?.subscribe === "function" ? ctx.sessions.list.subscribe(scheduleHidePass) : undefined;
                    unsubDomWorkspaces = typeof ctx.workspaces.list?.subscribe === "function" ? ctx.workspaces.list.subscribe(scheduleHidePass) : undefined;
                    if (typeof MutationObserver !== "undefined" && document.body) {
                        domObserver = observeBodyMutations("[data-row-key]", scheduleHidePass);
                    }
                    scheduleHidePass();
                }

                return () => {
                    disposed = true;
                    if (hideRaf !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(hideRaf);
                    if (hideTimer !== null) clearTimeout(hideTimer);
                    unsubSessions?.();
                    unsubWorkspaces?.();
                    unsubArchiveStore?.();
                    unsubDomSessions?.();
                    unsubDomWorkspaces?.();
                    domObserver?.disconnect();
                    if (typeof originalWsCreate === "function") {
                        if (hadOwnWsCreate) workspacesAny.create = originalWsCreate;
                        else delete workspacesAny.create;
                    }
                    if (typeof document !== "undefined" && typeof document.querySelectorAll === "function") {
                        for (const el of Array.from(document.querySelectorAll<HTMLElement>("[data-dsham-workspace-hidden]"))) {
                            el.removeAttribute("data-dsham-workspace-hidden");
                        }
                        document.querySelector('style[data-plugin-css="dsh-archive-manager/WorkspaceHidden.css"]')?.remove();
                    }
                };
            }, "archive-manager: archived workspaces controller");
            const archivedSessionIdsAt = () => ctx.workspaces?.list?.getSnapshot?.()?.archivedSessionIds ?? [];
            const organizeBatch = createSessionOrganizer({
				workspaces: ctx.workspaces.list, sessions: ctx.sessions.list,
				archive: (id) => ctx.workspaces.archiveSession(id), restore: async (id) => { await unarchiveOne(id); return undefined; },
				deleteOne: async (id) => {
					const registry = ctx.get("remote.workspaceRegistry");
					if (!registry) throw new Error(ctx.locale.bind(NS)("service.unavailable"));
					const beforeView = captureDeleteViewState(ctx.sessions, [id]);
					const result = await registry.deleteManagedSession(id);
					if (!result.ok) throw new Error(result.error.message);
					clearDeletedSessionView(uiWorkspaceAt(), ctx.sessions, beforeView, [id], {
						archivedSessionIds: archivedSessionIdsAt(),
					});
				},
				getFavorites: favoriteSessions, refresh: () => ctx.sessions.refresh?.(), currentSessionId
			});
			const unarchiveSession = async (sessionId: string) => {
				await unarchiveOne(sessionId);
				await refreshSessionList();
			};
			const deleteSession = async (sessionId: string) => {
				const registry = ctx.get("remote.workspaceRegistry");
				if (registry === void 0) throw new Error("archive-manager remote service is unavailable");
				const beforeView = captureDeleteViewState(ctx.sessions, [sessionId]);
				const result = await registry.deleteManagedSession(sessionId);
				if (!result.ok) throw new Error(result.error.message);
				clearDeletedSessionView(uiWorkspaceAt(), ctx.sessions, beforeView, [sessionId], {
					archivedSessionIds: archivedSessionIdsAt(),
				});
				// 删除已在宿主侧落盘并推送移除事件，全量列表刷新放到后台执行，不阻断确认弹窗关闭。
				void refreshSessionList();
			};
			const moveSession = async (sessionId: string, targetWorkspaceId: string) => {
				const registry = ctx.get("remote.workspaceRegistry");
				if (registry === void 0) throw new Error("archive-manager remote service is unavailable");
				const result = await registry.moveSessionToWorkspace({ sessionId, targetWorkspaceId });
				if (!result.ok) throw new Error(result.error?.message || "move failed");
				await refreshSessionList();
				return result.value;
			};
			const archiveSessions = async (sessionIds: string[]) => archiveSessionsViaOfficial(ctx.workspaces, sessionIds, refreshSessionList);
			const unarchiveSessions = async (target: BatchTarget) => {
				const snapshot = ctx.workspaces.list?.getSnapshot?.() ?? { archivedSessionIds: [], items: [] };
				const byId = ctx.sessions.list?.getSnapshot?.()?.byId;
				const sessionIds = deriveArchivedBatchIds(snapshot.archivedSessionIds, snapshot.items, target, byId);
				return unarchiveSessionsViaOfficial(ctx.workspaces, sessionIds, refreshSessionList, unarchiveOne);
			};
			const deleteArchivedSessions = async (target: BatchTarget, options?: { onRefreshError?: (refreshError: string | null) => void }) => {
				const registry = ctx.get("remote.workspaceRegistry");
				if (registry === void 0) throw new Error("archive-manager remote service is unavailable");
				const candidateIds = target.scope === "sessions"
					? target.sessionIds
					: archivedSessionIdsAt();
				const beforeView = captureDeleteViewState(ctx.sessions, candidateIds);
				const result = await registry.deleteArchivedSessions(target);
				if (!result.ok) throw new Error(result.error.message);
				clearDeletedSessionView(uiWorkspaceAt(), ctx.sessions, beforeView, [
					...result.value.deletedSessionIds,
					...result.value.skippedSessionIds,
				], {
					archivedSessionIds: archivedSessionIdsAt(),
				});
				// 宿主批量删除返回后立即交付结果让弹窗关闭复位，整库刷新后置到后台并通过回调补报刷新错误。
				void refreshSessionList().then((refreshError) => {
					options?.onRefreshError?.(refreshError);
				});
				return result.value;
			};
			const archivedSessionMetadata = async () => {
				const registry = ctx.get("remote.workspaceRegistry");
				if (registry === void 0) throw new Error("archive-manager remote service is unavailable");
				const result = await registry.archivedSessionMetadata();
				if (!result.ok) throw new Error(result.error.message);
				return result.value;
			};
			const sessionMenuSlot = "sidebar.workspaces.session.menu.item";
			let deleteTarget: { sessionId: string; title: string } | null = null;
			const deleteListeners = new Set<() => void>();
			const publishDeleteTarget = (next: { sessionId: string; title: string } | null) => {
				deleteTarget = next;
				for (const listener of deleteListeners) listener();
			};
			function useDeleteRequest() {
				return react.useSyncExternalStore(
					(listener: () => void) => {
						deleteListeners.add(listener);
						return () => { deleteListeners.delete(listener); };
					},
					() => deleteTarget,
					() => deleteTarget
				);
			}
			/**
			 * 两个会话菜单项共用同一份判定：只有当原生上下文菜单真正成功挂载就绪时，
			 * slot 版条目才让位给原生注册，彻底避免「原生因时序未挂载、slot 盲目 return null」导致操作蒸发。
			 */
			let isNativeSessionMenuMounted = false;
			const hasNativeContextMenus = () => hasNativeContextMenuService((name) => {
				try {
					return (ctx.get?.(name) as unknown) ?? (ctx as unknown as Record<string, unknown>)[name];
				} catch {
					return undefined;
				}
			});
			const readWorkspaces = () => {
				try {
					return ctx.workspaces;
				} catch {
					return undefined;
				}
			};
			const readWorkspacesList = () => {
				try {
					return ctx.workspaces?.list;
				} catch {
					return undefined;
				}
			};
			const isNativeSessionDeleteManaged = () => hasNativeSessionDelete(readWorkspaces());
			const shouldSlotYieldToNative = () => isNativeSessionMenuMounted && hasNativeContextMenus();
			function DeleteSessionMenuItem({ sessionId, displayTitle: title, useMenuOpenState, t }: { sessionId: string; displayTitle: string; useMenuOpenState: () => readonly [boolean, (open: boolean) => void]; t: Translate }) {
				if (shouldSlotYieldToNative() || isNativeSessionDeleteManaged()) return null;
				const [, setMenuOpen] = useMenuOpenState();
				const Item = _deepseek_ai_dsh_client_ui_primitives.MenuItemButton;
				const icon = (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconTrashOutlineRegular, { size: 14 });
				const onSelect = () => {
					setMenuOpen(false);
					publishDeleteTarget({ sessionId, title });
				};
				if (typeof Item === "function") return (0, react_jsx_runtime.jsx)(Item, { danger: true, icon, onSelect, children: t("menu.deleteSession") });
				return (0, react_jsx_runtime.jsx)("button", { type: "button", role: "menuitem", onClick: onSelect, children: t("menu.deleteSession") });
			}
			/**
			 * 会话「…」菜单里的收藏行：星标本身只在悬停时出现，键盘用户靠这一行收藏。
			 * 读写走同一份 favoriteRow 存储，和标题左侧的星完全同步。
			 */
			function FavoriteMenuItem({ sessionId, favoriteRow, useMenuOpenState, t }: { sessionId: string; favoriteRow: FavoriteRowStore; useMenuOpenState: () => readonly [boolean, (open: boolean) => void]; t: Translate }) {
				if (shouldSlotYieldToNative()) return null;
				const [, setMenuOpen] = useMenuOpenState();
				const state = (0, react.useSyncExternalStore)(favoriteRow.subscribe, favoriteRow.getSnapshot);
				const favorited = state.ready && state.ids.has(sessionId);
				const onSelect = () => {
					setMenuOpen(false);
					void favoriteRow.toggle(sessionId);
				};
				const Item = _deepseek_ai_dsh_client_ui_primitives.MenuItemButton;
				const icon = (0, react_jsx_runtime.jsx)("svg", { viewBox: "0 0 16 16", width: 16, height: 16, fill: favorited ? "currentColor" : "none", stroke: "currentColor", strokeWidth: 1.4, strokeLinejoin: "round", "aria-hidden": true, children: (0, react_jsx_runtime.jsx)("path", { d: STAR_PATH }) });
				const label = t(favorited ? "organizer.unfavorite" : "organizer.favorite");
				if (typeof Item === "function") return (0, react_jsx_runtime.jsx)(Item, { icon, onSelect, children: label });
				return (0, react_jsx_runtime.jsx)("button", { type: "button", role: "menuitem", onClick: onSelect, children: label });
			}
			let globalToast: { text: string; tone?: "success" | "danger"; seq: number } | null = null;
			const toastListeners = new Set<() => void>();
			function showToast(text: string, tone: "success" | "danger" = "success") {
				globalToast = { text, tone, seq: Date.now() };
				for (const listener of toastListeners) listener();
			}
			function safeGetOptionalService<T>(name: string): T | undefined {
				try {
					return (ctx as unknown as { get?: (serviceName: string) => unknown }).get?.(name) as T | undefined;
				} catch {
					return undefined;
				}
			}
			function safeReadOptionalProp<T>(reader: () => T): T | undefined {
				try {
					return reader();
				} catch {
					return undefined;
				}
			}
			function collectWorkspaceActiveIds(workspace: { sessionIds: readonly string[] } | undefined): string[] {
				const sessSnap = ctx.sessions.list?.getSnapshot?.() as {
					byId?: Record<string, SessionActivityCandidate | undefined>;
					projectionsBySession?: Record<string, { values?: { subagentCatalog?: readonly { id?: string; mode?: string }[] } } | undefined>;
				} | undefined;
				// 可选读取 uiSession 的待交互与统一状态表；绝不写入 inject，以免破坏 0.2.2-rc.1 等未含 ui-session-status 的早期宿主。
				// Cordis 4.2+ 对 traceable 服务上的 dotted 子服务属性会触发 inject 校验，必须通过 ctx.get("uiSession.sessionStatus") 读取。
				const uiSession = safeGetOptionalService<{
					pendingInteractions?: { getSnapshot?: () => ReadonlyMap<string, unknown> };
					sessionStatus?: { getSnapshot?: () => ReadonlyMap<string, SessionStatusActivityCandidate> };
				}>("uiSession");
				const directSessionStatus = safeGetOptionalService<{
					getSnapshot?: () => ReadonlyMap<string, SessionStatusActivityCandidate>;
				}>("uiSession.sessionStatus");
				const directPendingInteractions = safeGetOptionalService<{
					getSnapshot?: () => ReadonlyMap<string, unknown>;
				}>("uiSession.pendingInteractions");
				return collectWorkspaceActiveSessionIds(workspace, sessSnap?.byId ?? {}, {
					pendingMap: safeReadOptionalProp(() => (directPendingInteractions ?? uiSession?.pendingInteractions)?.getSnapshot?.()),
					statusMap: safeReadOptionalProp(() => (directSessionStatus ?? uiSession?.sessionStatus)?.getSnapshot?.()),
					projectionsBySession: sessSnap?.projectionsBySession,
				});
			}
			async function archiveWorkspaceAndClearView(workspaceId: string, title?: string) {
				await archivedWorkspaceStore.archive(workspaceId);
				const items = ctx.workspaces.list?.getSnapshot?.()?.items ?? [];
				const workspace = items.find((item) => item.workspaceId === workspaceId);
				const sessSnap = ctx.sessions.list?.getSnapshot?.();
				const currentId = currentSessionId(sessSnap);
				if (currentId !== undefined && workspace?.sessionIds.includes(currentId)) {
					try { uiWorkspaceAt()?.clearMain?.(); } catch {}
				}
				const t = getTranslator();
				showToast(t("hideWorkspace.success", { name: title || workspace?.title || workspaceId }), "success");
			}
			function GlobalToastOverlay() {
				const toast = react.useSyncExternalStore(
					(listener: () => void) => {
						toastListeners.add(listener);
						return () => { toastListeners.delete(listener); };
					},
					() => globalToast,
					() => globalToast
				);
				if (!toast) return null;
				const ToastComp = (_deepseek_ai_dsh_client_ui_primitives as Record<string, unknown>).Toast as React.ComponentType<{
					text: React.ReactNode;
					tone?: "success" | "danger";
					holdMs?: number;
					onDone?: () => void;
				}> | undefined;
				if (typeof ToastComp === "function") {
					return (0, react_jsx_runtime.jsx)(ToastComp, {
						key: toast.seq,
						text: toast.text,
						tone: toast.tone,
						holdMs: 3000,
						onDone: () => {
							if (globalToast?.seq === toast.seq) {
								globalToast = null;
								for (const listener of toastListeners) listener();
							}
						}
					});
				}
				return (0, react_jsx_runtime.jsx)("div", {
					key: toast.seq,
					style: {
						position: "fixed",
						top: 16,
						left: "50%",
						transform: "translateX(-50%)",
						zIndex: 99999,
						padding: "8px 16px",
						borderRadius: 8,
						background: toast.tone === "danger" ? "#7f1d1d" : "#14532d",
						color: "#fff",
						fontSize: 13,
						boxShadow: "0 4px 16px rgba(0,0,0,0.4)"
					},
					children: toast.text
				});
			}

			function MoveSessionMenuItem({ sessionId, useMenuOpenState, t }: { sessionId: string; useMenuOpenState: () => readonly [boolean, (open: boolean) => void]; t: Translate }) {
				const [, setMenuOpen] = useMenuOpenState();
				const submenuId = react.useId();
				const [subOpen, setSubOpen] = react.useState(false);
				const [subPos, setSubPos] = react.useState<{ top: number; left: number; maxHeight: number; side: "right" | "left" } | null>(null);
				const [moving, setMoving] = react.useState(false);
				const rowRef = react.useRef<HTMLDivElement>(null);
				const subMenuRef = react.useRef<HTMLDivElement>(null);
				const leaveTimerRef = react.useRef<ReturnType<typeof setTimeout> | null>(null);
				// 实测尺寸跨重算保留：悬停/滚动触发的位置重算不能退回估算值
				const measuredSizeRef = react.useRef<{ height?: number; width?: number }>({});

				// 会话当前所在的工作区不算可移动目标，选中它只会是空操作
				const workspaces = movableWorkspaces(ctx.workspaces.list?.getSnapshot?.()?.items ?? [], sessionId);
				const Item = _deepseek_ai_dsh_client_ui_primitives.MenuItemButton;

				// 宿主 MenuItemButton 不透传 aria-haspopup/aria-expanded/aria-controls；这里按宿主数据行的等价行为补齐
				react.useEffect(() => {
					const trigger = rowRef.current?.querySelector<HTMLButtonElement>(':scope > div > button[role="menuitem"], :scope > button[role="menuitem"]');
					if (!trigger) return;
					trigger.setAttribute("aria-haspopup", "menu");
					trigger.setAttribute("aria-expanded", subOpen ? "true" : "false");
					if (subOpen) trigger.setAttribute("aria-controls", submenuId);
					else trigger.removeAttribute("aria-controls");
				}, [subOpen, submenuId]);

				const updatePosition = (measuredHeight?: number, measuredWidth?: number) => {
					if (!rowRef.current) return;
					measuredSizeRef.current = mergeSubmenuMeasurement(measuredSizeRef.current, measuredHeight, measuredWidth);
					const rect = rowRef.current.getBoundingClientRect();
					const winWidth = typeof window !== "undefined" ? window.innerWidth : 1024;
					const winHeight = typeof window !== "undefined" ? window.innerHeight : 768;
					const nextPos = computeSubmenuPosition({
						triggerRect: rect,
						viewport: { width: winWidth, height: winHeight },
						itemCount: workspaces.length,
						measuredHeight: measuredSizeRef.current.height,
						measuredWidth: measuredSizeRef.current.width
					});
					setSubPos((prev) => {
						if (prev && prev.top === nextPos.top && prev.left === nextPos.left && prev.maxHeight === nextPos.maxHeight && prev.side === nextPos.side) {
							return prev;
						}
						return nextPos;
					});
				};

				const handleMouseEnter = () => {
					if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current);
					updatePosition();
					setSubOpen(true);
				};

				react.useLayoutEffect(() => {
					if (!subOpen || !subMenuRef.current) return;
					const surface = subMenuRef.current;
					if (surface.offsetHeight > 0) {
						// 高度与宽度都按 DOM 实测回填：宽度由内容决定，固定常量会导致水平翻转判断失准
						updatePosition(surface.offsetHeight, surface.offsetWidth);
					}
				}, [subOpen, workspaces.length]);

				// 二级菜单是 fixed 定位，父菜单内部滚动或窗口缩放时不会自动跟随触发项，需要主动重算
				react.useEffect(() => {
					if (!subOpen || typeof window === "undefined") return;
					const reposition = () => updatePosition();
					window.addEventListener("resize", reposition);
					window.addEventListener("scroll", reposition, true);
					return () => {
						window.removeEventListener("resize", reposition);
						window.removeEventListener("scroll", reposition, true);
					};
				}, [subOpen, workspaces.length]);

				// 菜单被宿主关闭时组件会卸载：清掉待触发的关闭定时器，避免已经销毁还在 setState
				react.useEffect(() => () => {
					if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current);
				}, []);

				const handleMouseLeave = () => {
					leaveTimerRef.current = setTimeout(() => {
						setSubOpen(false);
					}, 180);
				};

				const handleSelectWorkspace = async (targetWsId: string, targetTitle: string) => {
					if (moving) return;
					setMoving(true);
					setSubOpen(false);
					setMenuOpen(false);
					try {
						await moveSession(sessionId, targetWsId);
						showToast(t("moveSession.success", { name: targetTitle }) || `会话已成功移动到“${targetTitle}”`, "success");
					} catch (error: unknown) {
						const msg = error instanceof Error ? error.message : String(error);
						console.warn("archive-manager: move session failed", error);
						showToast(msg, "danger");
					} finally {
						setMoving(false);
					}
				};

				const icon = (0, react_jsx_runtime.jsx)("svg", { viewBox: "0 0 16 16", width: 14, height: 14, fill: "none", stroke: "currentColor", strokeWidth: 1.3, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true, children: [(0, react_jsx_runtime.jsx)("path", { d: "M2 3.5C2 2.67157 2.67157 2 3.5 2H6.5L8 4H12.5C13.3284 4 14 4.67157 14 5.5V12.5C14 13.3284 13.3284 14 12.5 14H3.5C2.67157 14 2 13.3284 2 12.5V3.5Z" }), (0, react_jsx_runtime.jsx)("path", { d: "M8 7.5L10.5 10L8 12.5" }), (0, react_jsx_runtime.jsx)("path", { d: "M5.5 10H10.5" })] });

				const chevron = (0, react_jsx_runtime.jsx)("svg", {
					viewBox: "0 0 16 16",
					width: 12,
					height: 12,
					fill: "none",
					stroke: "currentColor",
					strokeWidth: 1.5,
					strokeLinecap: "round",
					strokeLinejoin: "round",
					"aria-hidden": true,
					style: { marginLeft: "auto", opacity: 0.65 },
					children: (0, react_jsx_runtime.jsx)("path", { d: "M6 3.5L10.5 8L6 12.5" })
				});

				const rowContent = (0, react_jsx_runtime.jsxs)("div", {
					style: { display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%", gap: 8 },
					children: [
						(0, react_jsx_runtime.jsx)("span", { children: t("menu.moveSession") }),
						chevron
					]
				});

				// 宿主原语缺失时连入口行都不渲染，避免降级出与宿主不一致的菜单项
				if (!hasMoveMenuPrimitives()) return null;

				const itemButton = (0, react_jsx_runtime.jsx)(Item, {
					icon,
					onSelect: () => handleMouseEnter(),
					children: rowContent
				});

				return (0, react_jsx_runtime.jsxs)("div", {
					ref: rowRef,
					className: "dsham_moveSessionWrap",
					onMouseEnter: handleMouseEnter,
					onMouseLeave: handleMouseLeave,
					children: [
						itemButton,
						subOpen && subPos && (0, react_jsx_runtime.jsx)(MoveSubmenu, {
							surfaceRef: subMenuRef,
							submenuId,
							pos: subPos,
							workspaces,
							moving,
							t,
							onSelect: (targetWsId: string, targetTitle: string) => {
								void handleSelectWorkspace(targetWsId, targetTitle);
							},
							onEnter: handleMouseEnter,
							onLeave: handleMouseLeave
						})
					]
				});
			}
			function focusSessionRow(sessionId: string) {
				try {
					const row = document.querySelector<HTMLElement>(`[data-row-key="session:${CSS.escape(sessionId)}"]`);
					if (!row) return false;
					const hadTabIndex = row.hasAttribute("tabindex");
					if (!hadTabIndex) {
						row.setAttribute("tabindex", "-1");
						row.addEventListener("blur", () => row.removeAttribute("tabindex"), { once: true });
					}
					if (typeof _deepseek_ai_dsh_client_ui_primitives.focusWithoutRing === "function") {
						_deepseek_ai_dsh_client_ui_primitives.focusWithoutRing(row);
					} else {
						row.focus();
					}
					return true;
				} catch {
					return false;
				}
			}
			function DeleteSessionOverlay({ t }: { t: Translate }) {
				const request = useDeleteRequest();
				const [deleting, setDeleting] = (0, react.useState)(false);
				const [error, setError] = (0, react.useState)<string | null>(null);
				const [cardPos, setCardPos] = (0, react.useState)<{ top: number; left: number } | null>(null);
				const cardRef = (0, react.useRef)<HTMLDivElement>(null);
				const cancelBtnRef = (0, react.useRef)<HTMLButtonElement>(null);
				const confirmBtnRef = (0, react.useRef)<HTMLButtonElement>(null);

				(0, react.useLayoutEffect)(() => {
					if (request === null || typeof document === "undefined") {
						setCardPos(null);
						return;
					}

					let cachedRow: HTMLElement | null = null;
					const getTargetRow = () => {
						if (cachedRow && cachedRow.isConnected) return cachedRow;
						try {
							cachedRow = document.querySelector<HTMLElement>(`[data-row-key="session:${CSS.escape(request.sessionId)}"]`);
						} catch {
							cachedRow = null;
						}
						return cachedRow;
					};

					const updatePosition = () => {
						const card = cardRef.current;
						const cardWidth = card?.offsetWidth || 290;
						const cardHeight = card?.offsetHeight || 160;
						const margin = 8;

						const targetRow = getTargetRow();

						if (!targetRow) {
							const w = window.innerWidth;
							const h = window.innerHeight;
							const fallbackTop = Math.max(16, (h - cardHeight) / 2);
							const fallbackLeft = Math.max(16, (w - cardWidth) / 2);
							setCardPos((prev) => prev !== null && prev.top === fallbackTop && prev.left === fallbackLeft ? prev : { top: fallbackTop, left: fallbackLeft });
							return;
						}

						const rect = targetRow.getBoundingClientRect();
						let top = rect.top - 4;
						if (top + cardHeight > window.innerHeight - 16) {
							top = window.innerHeight - 16 - cardHeight;
						}
						if (top < 16) top = 16;

						let left = rect.right + margin;
						if (left + cardWidth > window.innerWidth - 16) {
							left = rect.left - cardWidth - margin;
						}
						if (left < 16) left = 16;

						// 函数式浅对比更新，避免 scroll 事件触发多余重渲染
						setCardPos((prev) => prev !== null && prev.top === top && prev.left === left ? prev : { top, left });
					};

					updatePosition();
					window.addEventListener("scroll", updatePosition, true);
					window.addEventListener("resize", updatePosition);

					let resizeObserver: ResizeObserver | null = null;
					if (typeof ResizeObserver !== "undefined" && cardRef.current) {
						resizeObserver = new ResizeObserver(updatePosition);
						resizeObserver.observe(cardRef.current);
					}

					return () => {
						resizeObserver?.disconnect();
						window.removeEventListener("scroll", updatePosition, true);
						window.removeEventListener("resize", updatePosition);
					};
				}, [request]);

				// 1. 焦点生命周期：仅在弹窗打开/真正关闭时生效，不受 deleting 变化干扰
				(0, react.useEffect)(() => {
					if (request === null) return;
					// 打开时优先聚焦取消按钮，如果聚焦失败则聚焦卡片容器
					if (cancelBtnRef.current && !cancelBtnRef.current.disabled) {
						cancelBtnRef.current.focus();
					} else {
						cardRef.current?.focus();
					}

					const sessionId = request.sessionId;
					return () => {
						// 真正关闭时恢复焦点到会话行本身（临时借用 tabindex="-1"并在失焦后清理），避免掉入 body
						const restored = focusSessionRow(sessionId);
						if (!restored) {
							// 若该行已销毁（如被删除成功），仅在有明确选中的当前会话时安全归位，避免把滚动区强行滚回第一行
							const activeRow = document.querySelector<HTMLElement>("[role=\"treeitem\"][aria-selected=\"true\"]");
							if (activeRow) {
								const hadTabIndex = activeRow.hasAttribute("tabindex");
								if (!hadTabIndex) {
									activeRow.setAttribute("tabindex", "-1");
									activeRow.addEventListener("blur", () => activeRow.removeAttribute("tabindex"), { once: true });
								}
								if (typeof _deepseek_ai_dsh_client_ui_primitives.focusWithoutRing === "function") {
									_deepseek_ai_dsh_client_ui_primitives.focusWithoutRing(activeRow);
								} else {
									activeRow.focus();
								}
							}
						}
					};
				}, [request]);

				// 2. 状态变化时焦点守护：deleting 变 true 时将焦点收拢至卡片容器，防止泄漏到卡片外部
				(0, react.useEffect)(() => {
					if (request === null) return;
					if (deleting) {
						cardRef.current?.focus();
					}
				}, [request, deleting]);

				// 3. 键盘事件监听与完整 Tab 焦点陷阱
				(0, react.useEffect)(() => {
					if (request === null) return;

					const onKey = (event: KeyboardEvent) => {
						if (event.key === "Escape") {
							event.preventDefault();
							event.stopPropagation();
							if ("stopImmediatePropagation" in event && typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation();
							if (!deleting) {
								setError(null);
								publishDeleteTarget(null);
							}
							return;
						}
						// 完整 Tab 焦点陷阱：删除中拦截所有 Tab；非删除中在两个按钮与卡片间循环
						if (event.key === "Tab") {
							event.preventDefault();
							if (deleting) {
								cardRef.current?.focus();
								return;
							}
							const cancelBtn = cancelBtnRef.current;
							const confirmBtn = confirmBtnRef.current;
							if (!cancelBtn || !confirmBtn) return;

							if (event.shiftKey) {
								if (document.activeElement === cancelBtn) {
									confirmBtn.focus();
								} else {
									cancelBtn.focus();
								}
							} else {
								if (document.activeElement === confirmBtn) {
									cancelBtn.focus();
								} else {
									confirmBtn.focus();
								}
							}
						}
					};
					window.addEventListener("keydown", onKey, true);
					return () => window.removeEventListener("keydown", onKey, true);
				}, [request, deleting]);

				if (request === null) return null;
				const close = () => {
					if (deleting) return;
					setError(null);
					publishDeleteTarget(null);
				};
				const confirm = () => {
					setDeleting(true);
					setError(null);
					deleteSession(request.sessionId).then(() => {
						setDeleting(false);
						publishDeleteTarget(null);
					}).catch((reason) => {
						setDeleting(false);
						setError(formatDeleteError(reason, t));
					});
				};

				return (0, react_jsx_runtime.jsxs)("div", {
					className: "dsham_sidebarCardRoot",
					children: [
						(0, react_jsx_runtime.jsx)("div", {
							className: "dsham_sidebarCardBackdrop",
							onClick: close
						}),
						(0, react_jsx_runtime.jsxs)("div", {
							ref: cardRef,
							role: "dialog",
							"aria-modal": true,
							"aria-label": t("deleteSession.title"),
							tabIndex: -1,
							className: "dsham_sidebarCard",
							style: cardPos ? { top: cardPos.top, left: cardPos.left, visibility: "visible" } : { visibility: "hidden", top: 0, left: 0 },
							children: [
								(0, react_jsx_runtime.jsx)("h3", {
									className: "dsham_sidebarCardTitle",
									children: t("deleteSession.confirmTitle")
								}),
								(0, react_jsx_runtime.jsx)("p", {
									className: "dsham_sidebarCardDesc",
									children: t("deleteSession.desc", { name: request.title })
								}),
								deleting && (0, react_jsx_runtime.jsx)("div", {
									className: "dsham_sidebarCardDesc",
									role: "status",
									children: t("deleteSession.pending")
								}),
								error !== null && (0, react_jsx_runtime.jsx)("div", {
									className: "dsham_sidebarCardError",
									role: "alert",
									children: error
								}),
								(0, react_jsx_runtime.jsxs)("div", {
									className: "dsham_sidebarCardFooter",
									children: [
										(0, react_jsx_runtime.jsx)("button", {
											ref: cancelBtnRef,
											type: "button",
											className: "dsham_sidebarCardBtn dsham_sidebarCardBtnCancel",
											disabled: deleting,
											onClick: close,
											children: t("cancel")
										}),
										(0, react_jsx_runtime.jsx)("button", {
											ref: confirmBtnRef,
											type: "button",
											className: "dsham_sidebarCardBtn dsham_sidebarCardBtnDanger",
											disabled: deleting,
											onClick: confirm,
											children: t("deleteSession.title")
										})
									]
								})
							]
						})
					]
				});
			}
			type ArchiveWorkspaceOverlayRequest =
				| { mode?: "sessions"; workspaceId: string; title: string; count: number }
				| { mode: "hide"; workspaceId: string; title: string; activeCount: number };
			let archiveWsTarget: ArchiveWorkspaceOverlayRequest | null = null;
			const archiveWsListeners = new Set<() => void>();
			const publishArchiveWsTarget = (next: ArchiveWorkspaceOverlayRequest | null) => {
				archiveWsTarget = next;
				for (const listener of archiveWsListeners) listener();
			};
			function useArchiveWsRequest() {
				return react.useSyncExternalStore(
					(listener: () => void) => {
						archiveWsListeners.add(listener);
						return () => { archiveWsListeners.delete(listener); };
					},
					() => archiveWsTarget,
					() => archiveWsTarget
				);
			}
			function focusWorkspaceRow(workspaceId: string) {
				try {
					const row = document.querySelector<HTMLElement>(`[data-row-key="workspace:${CSS.escape(workspaceId)}"]`);
					if (!row) return false;
					const hadTabIndex = row.hasAttribute("tabindex");
					if (!hadTabIndex) {
						row.setAttribute("tabindex", "-1");
						row.addEventListener("blur", () => row.removeAttribute("tabindex"), { once: true });
					}
					if (typeof _deepseek_ai_dsh_client_ui_primitives.focusWithoutRing === "function") {
						_deepseek_ai_dsh_client_ui_primitives.focusWithoutRing(row);
					} else {
						row.focus();
					}
					return true;
				} catch {
					return false;
				}
			}
			function ArchiveWorkspaceOverlay({ t }: { t: Translate }) {
				const request = useArchiveWsRequest();
				const [archiving, setArchiving] = (0, react.useState)(false);
				const [error, setError] = (0, react.useState)<string | null>(null);
				const [cardPos, setCardPos] = (0, react.useState)<{ top: number; left: number } | null>(null);
				const cardRef = (0, react.useRef)<HTMLDivElement>(null);
				const cancelBtnRef = (0, react.useRef)<HTMLButtonElement>(null);
				const confirmBtnRef = (0, react.useRef)<HTMLButtonElement>(null);

				(0, react.useLayoutEffect)(() => {
					if (request === null || typeof document === "undefined") {
						setCardPos(null);
						return;
					}

					let cachedRow: HTMLElement | null = null;
					const getTargetRow = () => {
						if (cachedRow && cachedRow.isConnected) return cachedRow;
						try {
							cachedRow = document.querySelector<HTMLElement>(`[data-row-key="workspace:${CSS.escape(request.workspaceId)}"]`);
						} catch {
							cachedRow = null;
						}
						return cachedRow;
					};

					const updatePosition = () => {
						const card = cardRef.current;
						const cardWidth = card?.offsetWidth || 290;
						const cardHeight = card?.offsetHeight || 160;
						const margin = 8;

						const targetRow = getTargetRow();
						if (!targetRow) {
							const w = window.innerWidth;
							const h = window.innerHeight;
							const fallbackTop = Math.max(16, (h - cardHeight) / 2);
							const fallbackLeft = Math.max(16, (w - cardWidth) / 2);
							setCardPos((prev) => prev !== null && prev.top === fallbackTop && prev.left === fallbackLeft ? prev : { top: fallbackTop, left: fallbackLeft });
							return;
						}

						const rect = targetRow.getBoundingClientRect();
						let top = rect.top - 4;
						if (top + cardHeight > window.innerHeight - 16) {
							top = window.innerHeight - 16 - cardHeight;
						}
						if (top < 16) top = 16;

						let left = rect.right + margin;
						if (left + cardWidth > window.innerWidth - 16) {
							left = rect.left - cardWidth - margin;
						}
						if (left < 16) left = 16;

						setCardPos((prev) => prev !== null && prev.top === top && prev.left === left ? prev : { top, left });
					};

					updatePosition();
					window.addEventListener("scroll", updatePosition, true);
					window.addEventListener("resize", updatePosition);

					let resizeObserver: ResizeObserver | null = null;
					if (typeof ResizeObserver !== "undefined" && cardRef.current) {
						resizeObserver = new ResizeObserver(updatePosition);
						resizeObserver.observe(cardRef.current);
					}

					return () => {
						resizeObserver?.disconnect();
						window.removeEventListener("scroll", updatePosition, true);
						window.removeEventListener("resize", updatePosition);
					};
				}, [request]);

				(0, react.useEffect)(() => {
					if (request === null) return;
					if (cancelBtnRef.current && !cancelBtnRef.current.disabled) {
						cancelBtnRef.current.focus();
					} else {
						cardRef.current?.focus();
					}
					const wsId = request.workspaceId;
					return () => {
						focusWorkspaceRow(wsId);
					};
				}, [request]);

				(0, react.useEffect)(() => {
					if (request === null) return;
					if (archiving) {
						cardRef.current?.focus();
					}
				}, [request, archiving]);

				(0, react.useEffect)(() => {
					if (request === null) return;
					const onKey = (event: KeyboardEvent) => {
						if (event.key === "Escape") {
							event.preventDefault();
							event.stopPropagation();
							if ("stopImmediatePropagation" in event && typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation();
							if (!archiving) {
								setError(null);
								publishArchiveWsTarget(null);
							}
							return;
						}
						if (event.key === "Tab") {
							event.preventDefault();
							if (archiving) {
								cardRef.current?.focus();
								return;
							}
							const cancelBtn = cancelBtnRef.current;
							const confirmBtn = confirmBtnRef.current;
							if (!cancelBtn || !confirmBtn) return;
							if (event.shiftKey) {
								document.activeElement === cancelBtn ? confirmBtn.focus() : cancelBtn.focus();
							} else {
								document.activeElement === confirmBtn ? cancelBtn.focus() : confirmBtn.focus();
							}
						}
					};
					window.addEventListener("keydown", onKey, true);
					return () => window.removeEventListener("keydown", onKey, true);
				}, [request, archiving]);

				if (request === null) return null;

				const close = () => {
					if (!archiving) {
						setError(null);
						publishArchiveWsTarget(null);
					}
				};

				const confirm = () => {
					setArchiving(true);
					setError(null);
					if (request.mode === "hide") {
						archiveWorkspaceAndClearView(request.workspaceId, request.title).then(() => {
							setArchiving(false);
							publishArchiveWsTarget(null);
						}).catch((err) => {
							setArchiving(false);
							setError(formatArchiveError(err, t));
						});
						return;
					}
					const items = ctx.workspaces.list?.getSnapshot?.()?.items ?? [];
					const workspace = items.find((item) => item.workspaceId === request.workspaceId);
					const sessionMap = ctx.sessions.list?.getSnapshot?.()?.byId ?? {};
					const archived = new Set(ctx.workspaces.list?.getSnapshot?.()?.archivedSessionIds ?? []);
					const candidateIds = (workspace?.sessionIds ?? []).filter((id) => isWorkspaceTaskCandidate(id, sessionMap, archived));

					archiveSessionsViaOfficial(ctx.workspaces, candidateIds, refreshSessionList).then((result) => {
						setArchiving(false);
						if (result.failures.length > 0) {
							setError(formatBatchFailures(result.failures, t));
							return;
						}
						publishArchiveWsTarget(null);
					}).catch((err) => {
						setArchiving(false);
						setError(formatArchiveError(err, t));
					});
				};

				const isHideMode = request.mode === "hide";
				return (0, react_jsx_runtime.jsxs)("div", {
					className: "dsham_sidebarCardRoot",
					children: [
						(0, react_jsx_runtime.jsx)("div", {
							className: "dsham_sidebarCardBackdrop",
							onClick: close
						}),
						(0, react_jsx_runtime.jsxs)("div", {
							ref: cardRef,
							role: "dialog",
							"aria-modal": true,
							"aria-label": t(isHideMode ? "hideWorkspace.title" : "menu.archiveWorkspaceSessions"),
							tabIndex: -1,
							className: "dsham_sidebarCard",
							style: cardPos ? { top: cardPos.top, left: cardPos.left, visibility: "visible" } : { visibility: "hidden", top: 0, left: 0 },
							children: [
								(0, react_jsx_runtime.jsx)("h3", {
									className: "dsham_sidebarCardTitle",
									children: isHideMode ? t("hideWorkspace.title") : t("archiveWorkspace.title", { n: request.count })
								}),
								(0, react_jsx_runtime.jsx)("p", {
									className: "dsham_sidebarCardDesc",
									children: isHideMode ? t("hideWorkspace.desc", { name: request.title, n: request.activeCount }) : t("archiveWorkspace.desc", { name: request.title })
								}),
								archiving && (0, react_jsx_runtime.jsx)("div", {
									className: "dsham_sidebarCardDesc",
									role: "status",
									children: t(isHideMode ? "hideWorkspace.pending" : "archiveWorkspace.pending")
								}),
								error !== null && (0, react_jsx_runtime.jsx)("div", {
									className: "dsham_sidebarCardError",
									role: "alert",
									children: error
								}),
								(0, react_jsx_runtime.jsxs)("div", {
									className: "dsham_sidebarCardFooter",
									children: [
										(0, react_jsx_runtime.jsx)("button", {
											ref: cancelBtnRef,
											type: "button",
											className: "dsham_sidebarCardBtn dsham_sidebarCardBtnCancel",
											disabled: archiving,
											onClick: close,
											children: t("cancel")
										}),
										(0, react_jsx_runtime.jsx)("button", {
											ref: confirmBtnRef,
											type: "button",
											className: isHideMode ? "dsham_sidebarCardBtn dsham_sidebarCardBtnCancel" : "dsham_sidebarCardBtn dsham_sidebarCardBtnDanger",
											disabled: archiving,
											onClick: confirm,
											children: t(isHideMode ? "hideWorkspace.confirm" : "archiveWorkspace.confirm")
										})
									]
								})
							]
						})
					]
				});
			}
			function setupWorkspaceMenuInjector(t: Translate) {
				if (typeof document === "undefined" || typeof document.addEventListener !== "function" || typeof MutationObserver === "undefined") return () => {};

				let lastClickedWorkspace: { workspaceId: string; title: string } | null = null;
				let injectDisposed = false;
				const injectedItems = new Map<HTMLButtonElement, { workspaceId: string }>();
				let revalidateQueued = false;

				/** 工作区当前可批量归档的会话 ID；菜单注入、点击与后续刷新共用同一判定。 */
				const workspaceCandidateIds = (workspaceId: string): string[] => {
					const items = ctx.workspaces.list?.getSnapshot?.()?.items ?? [];
					const workspace = items.find((item) => item.workspaceId === workspaceId);
					if (workspace === undefined) return [];
					const sessionMap = ctx.sessions.list?.getSnapshot?.()?.byId ?? {};
					const archived = new Set(ctx.workspaces.list?.getSnapshot?.()?.archivedSessionIds ?? []);
					return workspace.sessionIds.filter((id) => isWorkspaceTaskCandidate(id, sessionMap, archived));
				};
				/** 会话或归档状态变化时，刷新已注入菜单项的可用状态，避免菜单打开期间计数过期。 */
				const revalidateItems = () => {
					revalidateQueued = false;
					if (injectDisposed) return;
					for (const [button, entry] of injectedItems) {
						if (!button.isConnected) {
							injectedItems.delete(button);
							continue;
						}
						const disabled = workspaceCandidateIds(entry.workspaceId).length === 0;
						button.disabled = disabled;
						button.style.opacity = disabled ? "0.5" : "";
						button.style.cursor = disabled ? "not-allowed" : "";
					}
				};
				const scheduleRevalidate = () => {
					if (injectedItems.size === 0 || revalidateQueued || injectDisposed) return;
					revalidateQueued = true;
					const run = () => revalidateItems();
					if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
					else setTimeout(run, 16);
				};

				/**
				 * 记录触发菜单的工作区；指针与键盘激活共用（Enter/Space 只发 click，不发 pointerdown）。
				 * 点击任何非工作区行（尤其是会话行）或空白区域时立即清空，防止旧上下文把
				 * 「归档全部会话」注入到单条会话的操作菜单。
				 */
				const rememberWorkspace = (event: Event) => {
					lastClickedWorkspace = workspaceMenuTriggerFrom(event.target as Element | null);
				};

				document.addEventListener("pointerdown", rememberWorkspace, true);
				document.addEventListener("click", rememberWorkspace, true);

				const checkAndInject = () => {
					if (injectDisposed) return;
					for (const [button] of injectedItems) {
						if (!button.isConnected) injectedItems.delete(button);
					}
					const menus = document.querySelectorAll<HTMLElement>('[role="menu"]');
					for (const menu of menus) {
						if (menu.querySelector('[data-dsham-archive-workspace="true"], [data-dsham-hide-workspace="true"], [data-dsham-copy-workspace-path="true"], [data-dsham-open-explorer="true"]')) continue;

						const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'));
						if (items.length === 0) continue;

						// 文案匹配优先；宿主改文案或新增语言时，用最后一级的 danger 项兜底。
						const deleteItem = items.find((btn) => isWorkspaceDeleteMenuItem(btn, false)) ?? items.find((btn) => isWorkspaceDeleteMenuItem(btn, true));

						if (!deleteItem) continue;

						const normalItem = items.find((btn) => btn !== deleteItem) ?? deleteItem;
						const deleteWrap = deleteItem.parentElement;
						if (!deleteWrap) continue;

						const currentWs = lastClickedWorkspace;
						if (!currentWs) continue;

						const wsItems = ctx.workspaces.list?.getSnapshot?.()?.items ?? [];
						const wsItem = wsItems.find((w) => w.workspaceId === currentWs.workspaceId);
						const wsPath = wsItem?.path ?? wsItem?.cwd;
						const cleanItemClassName = normalItem.className.split(/\s+/).filter((name) => !/(?:^|[_-])danger(?:$|[_-])/i.test(name)).join(" ");
						const iconRef = normalItem.querySelector("span");
						const labelRef = normalItem.querySelectorAll("span")[1];

						if (!hasNativeWorkspaceArchive(ctx.workspaces)) {
							const candidateIds = workspaceCandidateIds(currentWs.workspaceId);
							const count = candidateIds.length;

							const archiveWrap = document.createElement("div");
							archiveWrap.className = deleteWrap.className;

							const archiveBtn = document.createElement("button");
							archiveBtn.type = "button";
							archiveBtn.setAttribute("role", "menuitem");
							archiveBtn.dataset.dshamArchiveWorkspace = "true";
							// 复用普通项的类名；即使兜底项是 danger，也剔除 danger 类，避免归档项显示为危险红。
							archiveBtn.className = cleanItemClassName;

							const iconSpan = document.createElement("span");
							iconSpan.setAttribute("aria-hidden", "true");
							if (iconRef?.className) iconSpan.className = iconRef.className;
							iconSpan.innerHTML = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 2.5H2.5C1.94772 2.5 1.5 2.94772 1.5 3.5V4.5C1.5 5.05228 1.94772 5.5 2.5 5.5H13.5C14.0523 5.5 14.5 5.05228 14.5 4.5V3.5C14.5 2.94772 14.0523 2.5 13.5 2.5Z"/><path d="M2.5 5.5V13.5C2.5 13.7652 2.60536 14.0196 2.79289 14.2071C2.98043 14.3946 3.23478 14.5 3.5 14.5H12.5C12.7652 14.5 13.0196 14.3946 13.2071 14.2071C13.3946 14.0196 13.5 13.7652 13.5 13.5V5.5"/><path d="M6.5 9.5H9.5"/></svg>`;

							const textSpan = document.createElement("span");
							if (labelRef?.className) textSpan.className = labelRef.className;
							textSpan.textContent = t("menu.archiveWorkspaceSessions");

							archiveBtn.append(iconSpan, textSpan);
							archiveWrap.append(archiveBtn);

							if (count === 0) {
								archiveBtn.disabled = true;
								archiveBtn.style.opacity = "0.5";
								archiveBtn.style.cursor = "not-allowed";
							}

							archiveBtn.addEventListener("click", (e) => {
								e.preventDefault();
								e.stopPropagation();
								// 菜单打开期间会话/归档状态可能变化，点击时重新计算，避免确认框计数过期。
								const freshCount = workspaceCandidateIds(currentWs.workspaceId).length;
								if (freshCount === 0) return;
								document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
								publishArchiveWsTarget({
									workspaceId: currentWs.workspaceId,
									title: currentWs.title,
									count: freshCount
								});
							});

							deleteWrap.parentNode?.insertBefore(archiveWrap, deleteWrap);
							injectedItems.set(archiveBtn, { workspaceId: currentWs.workspaceId });
						}

						if (wsPath) {
							const copyWrap = document.createElement("div");
							copyWrap.className = deleteWrap.className;
							const copyBtn = document.createElement("button");
							copyBtn.type = "button";
							copyBtn.setAttribute("role", "menuitem");
							copyBtn.dataset.dshamCopyWorkspacePath = "true";
							copyBtn.className = cleanItemClassName;
							copyBtn.disabled = false;
							copyBtn.style.opacity = "";
							copyBtn.style.cursor = "";
							const copyIcon = document.createElement("span");
							copyIcon.setAttribute("aria-hidden", "true");
							if (iconRef?.className) copyIcon.className = iconRef.className;
							copyIcon.innerHTML = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 3.5V2.5C10.5 1.94772 10.0523 1.5 9.5 1.5H3.5C2.94772 1.5 2.5 1.94772 2.5 2.5V8.5C2.5 9.05228 2.94772 9.5 3.5 9.5H4.5"/></svg>`;
							const copyText = document.createElement("span");
							if (labelRef?.className) copyText.className = labelRef.className;
							copyText.textContent = t("menu.copyWorkspacePath");
							copyBtn.append(copyIcon, copyText);
							copyWrap.append(copyBtn);
							copyBtn.addEventListener("click", (e) => {
								e.preventDefault();
								e.stopPropagation();
								document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
								void copySessionText(wsPath).catch(() => {});
							});

							const explorerWrap = document.createElement("div");
							explorerWrap.className = deleteWrap.className;
							const explorerBtn = document.createElement("button");
							explorerBtn.type = "button";
							explorerBtn.setAttribute("role", "menuitem");
							explorerBtn.dataset.dshamOpenExplorer = "true";
							explorerBtn.className = cleanItemClassName;
							explorerBtn.disabled = false;
							explorerBtn.style.opacity = "";
							explorerBtn.style.cursor = "";
							const expIcon = document.createElement("span");
							expIcon.setAttribute("aria-hidden", "true");
							if (iconRef?.className) expIcon.className = iconRef.className;
							expIcon.innerHTML = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M1.5 3.5C1.5 2.94772 1.94772 2.5 2.5 2.5H6.5L8 4.5H13.5C14.0523 4.5 14.5 4.94772 14.5 5.5V12.5C14.5 13.0523 14.0523 13.5 13.5 13.5H2.5C1.94772 13.5 1.5 13.0523 1.5 12.5V3.5Z"/><path d="M10 8.5L12 10.5L10 12.5"/><path d="M6.5 10.5H12"/></svg>`;
							const expText = document.createElement("span");
							if (labelRef?.className) expText.className = labelRef.className;
							expText.textContent = t("menu.openInExplorer");
							explorerBtn.append(expIcon, expText);
							explorerWrap.append(explorerBtn);
							explorerBtn.addEventListener("click", (e) => {
								e.preventDefault();
								e.stopPropagation();
								document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
								void (async () => {
									try {
										const res = await fetch(resolveApiUrl("/open-in-app/open"), {
											method: "POST",
											headers: { "content-type": "application/json" },
											body: JSON.stringify({ app: "explorer", path: wsPath })
										}).catch(() => null);
										if (res && res.ok) return;
									} catch {}
									try {
										await callSettingsApi("/open-in-explorer", {
											method: "POST",
											body: JSON.stringify({ path: wsPath, workspaceId: currentWs.workspaceId })
										});
									} catch (err) {
										console.warn("archive-manager: open in explorer failed", err);
									}
								})();
							});

							const anchorNode = menu.querySelector('[data-dsham-archive-workspace="true"]')?.parentElement ?? menu.querySelector('[data-dsham-hide-workspace="true"]')?.parentElement ?? deleteWrap;
							anchorNode.parentNode?.insertBefore(copyWrap, anchorNode);
							anchorNode.parentNode?.insertBefore(explorerWrap, anchorNode);
						}

						const hideWrap = document.createElement("div");
						hideWrap.className = deleteWrap.className;
						const hideBtn = document.createElement("button");
						hideBtn.type = "button";
						hideBtn.setAttribute("role", "menuitem");
						hideBtn.dataset.dshamHideWorkspace = "true";
						hideBtn.className = cleanItemClassName;
						hideBtn.disabled = false;
						hideBtn.style.opacity = "";
						hideBtn.style.cursor = "";
						const hideIcon = document.createElement("span");
						hideIcon.setAttribute("aria-hidden", "true");
						if (iconRef?.className) hideIcon.className = iconRef.className;
						hideIcon.innerHTML = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 2.5H2.5C1.94772 2.5 1.5 2.94772 1.5 3.5V4.5C1.5 5.05228 1.94772 5.5 2.5 5.5H13.5C14.0523 5.5 14.5 5.05228 14.5 4.5V3.5C14.5 2.94772 14.0523 2.5 13.5 2.5Z"/><path d="M2.5 5.5V13.5C2.5 13.7652 2.60536 14.0196 2.79289 14.2071C2.98043 14.3946 3.23478 14.5 3.5 14.5H12.5C12.7652 14.5 13.0196 14.3946 13.2071 14.2071C13.3946 14.0196 13.5 13.7652 13.5 13.5V5.5"/><path d="M6.5 9.5H9.5"/></svg>`;
						const hideText = document.createElement("span");
						if (labelRef?.className) hideText.className = labelRef.className;
						hideText.textContent = t("menu.archiveWorkspace");
						hideBtn.append(hideIcon, hideText);
						hideWrap.append(hideBtn);
						hideBtn.addEventListener("click", (e) => {
							e.preventDefault();
							e.stopPropagation();
							document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
							const activeIds = collectWorkspaceActiveIds(wsItem);
							if (activeIds.length > 0) {
								publishArchiveWsTarget({
									mode: "hide",
									workspaceId: currentWs.workspaceId,
									title: currentWs.title,
									activeCount: activeIds.length,
								});
							} else {
								void archiveWorkspaceAndClearView(currentWs.workspaceId, currentWs.title).catch((err) => {
									console.warn("archive-manager: archive workspace failed", err);
									showToast(formatArchiveError(err, t), "danger");
								});
							}
						});
						deleteWrap.parentNode?.insertBefore(hideWrap, deleteWrap);
					}
				};

				let injectQueued = false;
				const scheduleInject = () => {
					if (injectQueued || injectDisposed) return;
					injectQueued = true;
					const run = () => {
						injectQueued = false;
						if (injectDisposed) return;
						checkAndInject();
					};
					// 流式输出会持续触发 DOM 变更，按帧合并，避免每个变更批次全量扫描菜单。
					if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
					else setTimeout(run, 16);
				};
				const observer = observeBodyMutations('[role="menu"]', scheduleInject);
				const unsubscribeSessions = ctx.sessions.list?.subscribe?.(scheduleRevalidate);
				const unsubscribeWorkspaces = ctx.workspaces.list?.subscribe?.(scheduleRevalidate);

				return () => {
					injectDisposed = true;
					document.removeEventListener("pointerdown", rememberWorkspace, true);
					document.removeEventListener("click", rememberWorkspace, true);
					observer.disconnect();
					unsubscribeSessions?.();
					unsubscribeWorkspaces?.();
					injectedItems.clear();
					for (const item of document.querySelectorAll<HTMLElement>('[data-dsham-archive-workspace="true"], [data-dsham-hide-workspace="true"], [data-dsham-copy-workspace-path="true"], [data-dsham-open-explorer="true"]')) item.parentElement?.remove();
				};
			}
			function hostSidebarDeclaresSessionMenu() {
				if (typeof ctx.slots.entries !== "function") return false;
				const declaredInWorkspaces = ctx.slots.entries("sidebar.workspaces").some((entry) => entry.children?.[sessionMenuSlot] !== undefined);
				if (declaredInWorkspaces) return true;
				const declaredInContextMenu = ctx.slots.entries("contextMenu.content").some((entry) => entry.children?.[sessionMenuSlot] !== undefined);
				if (declaredInContextMenu) return true;
				// 仅在 contextMenus 服务存在且 contextMenu.content 插槽已由宿主挂载时才兜底放行，避免无界面宿主误判
				try {
					if (ctx.get("contextMenus") !== undefined && ctx.slots.entries("contextMenu.content").length > 0) return true;
				} catch {}
				return false;
			}
			let sidebarMode: "menu" | "waiting" | undefined;
			let disposeMenu: (() => void) | undefined;
			let disposeFavoriteMenu: (() => void) | undefined;
			let disposeMoveMenu: (() => void) | undefined;
			let disposeDialog: (() => void) | undefined;
			let disposeArchiveDialog: (() => void) | undefined;
			let disposeToast: (() => void) | undefined;
			/** 支持的宿主都声明了会话菜单插槽。插槽还没出现时只等待，不再盖掉官方侧栏。 */
			const reconcileSidebar = () => {
				const next = hostSidebarDeclaresSessionMenu() ? "menu" : "waiting";
				if (next === sidebarMode) return;
				sidebarMode = next;
				if (next !== "menu") return;
				disposeMenu ??= ctx.slots.inject(sessionMenuSlot, () => ctx.slots.register({
						name: sessionMenuSlot,
						id: "archive-manager.delete-session",
						order: 9999,
						locale: NS,
						inject: () => ({})
					}, DeleteSessionMenuItem));
				disposeFavoriteMenu ??= ctx.slots.inject(sessionMenuSlot, () => ctx.slots.register({
						name: sessionMenuSlot,
						id: "archive-manager.favorite",
						order: 1,
						locale: NS,
						inject: () => ({ favoriteRow: favoriteRowStore })
					}, FavoriteMenuItem));
				// 移动会话菜单完全依赖宿主原语；拿不到就不注册，避免出现自绘样式的菜单项
				if (hasMoveMenuPrimitives()) {
					disposeMoveMenu ??= ctx.slots.inject(sessionMenuSlot, () => ctx.slots.register({
						name: sessionMenuSlot,
						id: "archive-manager.move-session",
						order: 480,
						locale: NS,
						inject: () => ({})
					}, MoveSessionMenuItem));
				}
				disposeDialog ??= ctx.slots.inject("shell.overlay", () => ctx.slots.register({
						name: "shell.overlay",
						id: "archive-manager.delete-session",
						locale: NS,
						inject: () => ({ t: ctx.locale.bind(NS) })
					}, DeleteSessionOverlay));
				disposeArchiveDialog ??= ctx.slots.inject("shell.overlay", () => ctx.slots.register({
						name: "shell.overlay",
						id: "archive-manager.archive-workspace",
						locale: NS,
						inject: () => ({ t: ctx.locale.bind(NS) })
					}, ArchiveWorkspaceOverlay));
				disposeToast ??= ctx.slots.inject("shell.overlay", () => ctx.slots.register({
						name: "shell.overlay",
						id: "archive-manager.toast",
						locale: NS,
						inject: () => ({})
					}, GlobalToastOverlay));
			};
			reconcileSidebar();
			let disposeNativeContextMenus: (() => void) | undefined;
			let mountedContextMenuService: unknown = undefined;
			let disposeWorkspaceMenuInjector: (() => void) | undefined;

			const getTranslator = () => {
				try {
					return typeof ctx.locale?.bind === "function" ? ctx.locale.bind(NS) : ((k: string) => k);
				} catch {
					return (k: string) => k;
				}
			};

			function mountNativeContextMenus(service: { register: (definition: unknown) => () => void }): (() => void) | undefined {
				let unregIcon: (() => void) | undefined;
				let unregStarFill: (() => void) | undefined;
				let unregStarOutline: (() => void) | undefined;
				let unregArchiveIcon: (() => void) | undefined;
				let unregSessionFav: (() => void) | undefined;
				let unregSessionDel: (() => void) | undefined;
				let unregMenu: (() => void) | undefined;
				let unregWorkspaceHide: (() => void) | undefined;

				const cleanup = () => {
					isNativeSessionMenuMounted = false;
					try { unregSessionFav?.(); } catch {}
					try { unregSessionDel?.(); } catch {}
					try { unregMenu?.(); } catch {}
					try { unregWorkspaceHide?.(); } catch {}
					try { unregIcon?.(); } catch {}
					try { unregStarFill?.(); } catch {}
					try { unregStarOutline?.(); } catch {}
					try { unregArchiveIcon?.(); } catch {}
				};

				try {
					try {
						unregIcon = (ctx.slots.register as unknown as (spec: object, comp: unknown) => () => void)({
							name: "contextMenu.icon",
							key: "archive-manager.explorer",
						}, () => (0, react_jsx_runtime.jsx)("svg", {
							width: 14,
							height: 14,
							viewBox: "0 0 16 16",
							fill: "none",
							stroke: "currentColor",
							strokeWidth: 1.3,
							strokeLinecap: "round",
							strokeLinejoin: "round",
							children: [
								(0, react_jsx_runtime.jsx)("path", { d: "M1.5 3.5C1.5 2.94772 1.94772 2.5 2.5 2.5H6.5L8 4.5H13.5C14.0523 4.5 14.5 4.94772 14.5 5.5V12.5C14.5 13.0523 14.0523 13.5 13.5 13.5H2.5C1.94772 13.5 1.5 13.0523 1.5 12.5V3.5Z" }),
								(0, react_jsx_runtime.jsx)("path", { d: "M10 8.5L12 10.5L10 12.5" }),
								(0, react_jsx_runtime.jsx)("path", { d: "M6.5 10.5H12" }),
							],
						}));
						unregStarFill = (ctx.slots.register as unknown as (spec: object, comp: unknown) => () => void)({
							name: "contextMenu.icon",
							key: "archive-manager.star-fill",
						}, () => (0, react_jsx_runtime.jsx)("svg", {
							width: 14,
							height: 14,
							viewBox: "0 0 16 16",
							fill: "#e8b931",
							stroke: "#e8b931",
							strokeWidth: 1.2,
							strokeLinejoin: "round",
							children: (0, react_jsx_runtime.jsx)("path", { d: STAR_PATH }),
						}));
						unregStarOutline = (ctx.slots.register as unknown as (spec: object, comp: unknown) => () => void)({
							name: "contextMenu.icon",
							key: "archive-manager.star-outline",
						}, () => (0, react_jsx_runtime.jsx)("svg", {
							width: 14,
							height: 14,
							viewBox: "0 0 16 16",
							fill: "none",
							stroke: "currentColor",
							strokeWidth: 1.3,
							strokeLinejoin: "round",
							children: (0, react_jsx_runtime.jsx)("path", { d: STAR_PATH }),
						}));
						unregArchiveIcon = (ctx.slots.register as unknown as (spec: object, comp: unknown) => () => void)({
							name: "contextMenu.icon",
							key: "archive-manager.workspace-archive",
						}, () => (0, react_jsx_runtime.jsx)("svg", {
							"data-dsham-archive-icon": "true",
							width: 14,
							height: 14,
							viewBox: "0 0 16 16",
							fill: "none",
							stroke: "currentColor",
							strokeWidth: 1.3,
							strokeLinecap: "round",
							strokeLinejoin: "round",
							children: [
								(0, react_jsx_runtime.jsx)("path", { d: "M13.5 2.5H2.5C1.94772 2.5 1.5 2.94772 1.5 3.5V4.5C1.5 5.05228 1.94772 5.5 2.5 5.5H13.5C14.0523 5.5 14.5 5.05228 14.5 4.5V3.5C14.5 2.94772 14.0523 2.5 13.5 2.5Z" }),
								(0, react_jsx_runtime.jsx)("path", { d: "M2.5 5.5V13.5C2.5 13.7652 2.60536 14.0196 2.79289 14.2071C2.98043 14.3946 3.23478 14.5 3.5 14.5H12.5C12.7652 14.5 13.0196 14.3946 13.2071 14.2071C13.3946 14.0196 13.5 13.7652 13.5 13.5V5.5" }),
								(0, react_jsx_runtime.jsx)("path", { d: "M6.5 9.5H9.5" }),
							],
						}));
					} catch {
						// contextMenu.icon 插槽在部分宿主或隔离测试夹具中未声明时安全降级
					}
					unregSessionFav = service.register({
						id: "archive-manager.session-favorite",
						target: "session",
						order: 1,
						observe: () => [favoriteRowStore, ctx.locale],
						resolve: ({ sessionId }: { sessionId: string }) => {
							const state = favoriteRowStore.getSnapshot();
							const favorited = state.ready && state.ids.has(sessionId);
							const t = getTranslator();
							return [{
								id: "favorite",
								label: t(favorited ? "organizer.unfavorite" : "organizer.favorite"),
								icon: { key: favorited ? "archive-manager.star-fill" : "archive-manager.star-outline" },
								run: () => {
									void favoriteRowStore.toggle(sessionId);
								},
							}];
						},
					});
					unregSessionDel = service.register({
						id: "archive-manager.session-delete",
						target: "session",
						order: 9999,
						observe: () => {
							const list = readWorkspacesList();
							return list ? [list, ctx.locale] : [ctx.locale];
						},
						resolve: ({ sessionId, displayTitle }: { sessionId: string; displayTitle?: string }) => {
							if (isNativeSessionDeleteManaged()) return [];
							const t = getTranslator();
							return [{
								id: "delete-session",
								label: t("menu.deleteSession"),
								icon: { key: "workspace.delete" },
								danger: true,
								afterContent: true,
								run: () => {
									publishDeleteTarget({ sessionId, title: displayTitle || sessionId });
								},
							}];
						},
					});
					unregMenu = service.register({
						id: "archive-manager.workspace-actions",
						target: "workspace",
						order: 250,
						observe: () => [ctx.workspaces.list, ctx.sessions.list, ctx.locale],
						resolve: ({ workspaceId, path, displayTitle }: { workspaceId: string; path?: string; displayTitle?: string }) => {
							const items = ctx.workspaces.list?.getSnapshot?.()?.items ?? [];
							const workspace = items.find((item) => item.workspaceId === workspaceId);
							const sessionMap = ctx.sessions.list?.getSnapshot?.()?.byId ?? {};
							const archived = new Set(ctx.workspaces.list?.getSnapshot?.()?.archivedSessionIds ?? []);
							const candidateIds = workspace ? workspace.sessionIds.filter((id) => isWorkspaceTaskCandidate(id, sessionMap, archived)) : [];
							const count = candidateIds.length;
							const t = getTranslator();
							const wsPath = path ?? workspace?.path ?? workspace?.cwd;

							const result = [];
							if (wsPath) {
								result.push({
									id: "copy-workspace-path",
									label: t("menu.copyWorkspacePath"),
									icon: { key: "workspace.copy" },
									run: () => {
										void copySessionText(wsPath).catch(() => {});
									},
								});
								result.push({
									id: "open-in-explorer",
									label: t("menu.openInExplorer"),
									icon: { key: "archive-manager.explorer" },
									run: () => {
										void (async () => {
											try {
												const res = await fetch(resolveApiUrl("/open-in-app/open"), {
													method: "POST",
													headers: { "content-type": "application/json" },
													body: JSON.stringify({ app: "explorer", path: wsPath }),
												}).catch(() => null);
												if (res && res.ok) return;
											} catch {}
											try {
												await callSettingsApi("/open-in-explorer", {
													method: "POST",
													body: JSON.stringify({ path: wsPath, workspaceId }),
												});
											} catch (err) {
												console.warn("archive-manager: open in explorer failed", err);
											}
										})();
									},
								});
							}
							if (!hasNativeWorkspaceArchive(ctx.workspaces)) {
								result.push({
									id: "archive-workspace",
									label: t("menu.archiveWorkspaceSessions"),
									icon: { key: "archive-manager.workspace-archive" },
									disabled: count === 0,
									separatorBefore: true,
									run: () => {
										if (count === 0) return;
										publishArchiveWsTarget({
											workspaceId,
											title: displayTitle || workspaceId,
											count,
										});
									},
								});
							}
							return result;
						},
					});
					unregWorkspaceHide = service.register({
						id: "archive-manager.workspace-archive",
						target: "workspace",
						order: 260,
						observe: () => [ctx.workspaces.list, ctx.sessions.list, ctx.locale],
						resolve: ({ workspaceId, displayTitle }: { workspaceId: string; path?: string; displayTitle?: string }) => {
							const items = ctx.workspaces.list?.getSnapshot?.()?.items ?? [];
							const workspace = items.find((item) => item.workspaceId === workspaceId);
							const t = getTranslator();
							return [{
								id: "archive-workspace-hide",
								label: t("menu.archiveWorkspace"),
								icon: { key: "archive-manager.workspace-archive" },
								disabled: workspace === undefined,
								separatorBefore: true,
								run: () => {
									const latestItems = ctx.workspaces.list?.getSnapshot?.()?.items ?? [];
									const latestWs = latestItems.find((item) => item.workspaceId === workspaceId) ?? workspace;
									const activeIds = collectWorkspaceActiveIds(latestWs);
									const resolvedTitle = displayTitle || latestWs?.title || workspaceId;
									if (activeIds.length > 0) {
										publishArchiveWsTarget({
											mode: "hide",
											workspaceId,
											title: resolvedTitle,
											activeCount: activeIds.length,
										});
										return;
									}
									return archiveWorkspaceAndClearView(workspaceId, resolvedTitle).catch((err) => {
										console.warn("archive-manager: archive workspace failed", err);
										showToast(formatArchiveError(err, t), "danger");
									});
								},
							}];
						},
					});
					isNativeSessionMenuMounted = true;
					return cleanup;
				} catch (err) {
					console.warn("archive-manager: mount native context menus failed, falling back", err);
					cleanup();
					return undefined;
				}
			}

			const reconcileNativeContextMenu = () => {
				try {
					const nativeContextMenus = (() => {
						try {
							return (ctx.get?.("contextMenus") as { register?: (definition: unknown) => () => void } | undefined) ??
								(ctx as unknown as { contextMenus?: { register?: (definition: unknown) => () => void } }).contextMenus;
						} catch {
							return undefined;
						}
					})();
					if (nativeContextMenus && typeof nativeContextMenus.register === "function") {
						// P2: 服务实例若被替换（如 HMR 或 provider 重建），先释放旧注册
						if (mountedContextMenuService !== undefined && mountedContextMenuService !== nativeContextMenus) {
							if (disposeNativeContextMenus) {
								try { disposeNativeContextMenus(); } catch {}
								disposeNativeContextMenus = undefined;
							}
							mountedContextMenuService = undefined;
						}
						if (!disposeNativeContextMenus) {
							const disposer = mountNativeContextMenus(nativeContextMenus as { register: (definition: unknown) => () => void });
							if (disposer) {
								disposeNativeContextMenus = disposer;
								mountedContextMenuService = nativeContextMenus;
								// P3: 原生菜单挂载成功后，才摘除 DOM 注入器，防止异常导致两头落空
								if (disposeWorkspaceMenuInjector) {
									try { disposeWorkspaceMenuInjector(); } catch {}
									disposeWorkspaceMenuInjector = undefined;
								}
							} else if (!disposeWorkspaceMenuInjector) {
								disposeWorkspaceMenuInjector = setupWorkspaceMenuInjector(getTranslator());
							}
						}
					} else {
						if (disposeNativeContextMenus) {
							try { disposeNativeContextMenus(); } catch {}
							disposeNativeContextMenus = undefined;
						}
						mountedContextMenuService = undefined;
						if (!disposeWorkspaceMenuInjector) {
							disposeWorkspaceMenuInjector = setupWorkspaceMenuInjector(getTranslator());
						}
					}
				} catch (err) {
					console.warn("archive-manager: reconcile native context menu failed", err);
				}
			};

			reconcileNativeContextMenu();
			void Promise.resolve().then(() => {
				try { reconcileNativeContextMenu(); } catch {}
			});
			ctx.effect(() => setupSidebarRowContextMenu(), "archive-manager: sidebar row contextmenu trigger");
			installSettingsNavIcon(ctx);
			const unsubscribeSidebar = typeof ctx.on === "function" ? ctx.on("slots/changed", (key: string) => {
				if (key !== "sidebar.workspaces" && key !== "contextMenu.content" && key !== "contextMenu") return;
				try {
					reconcileSidebar();
					reconcileNativeContextMenu();
				}
				catch (error) { console.warn("archive-manager: sidebar mode switch failed", error); }
			}) : undefined;
			ctx.effect(() => () => {
				unsubscribeSidebar?.();
				try { disposeNativeContextMenus?.(); } catch {}
				disposeNativeContextMenus = undefined;
				mountedContextMenuService = undefined;
				try { disposeWorkspaceMenuInjector?.(); } catch {}
				disposeWorkspaceMenuInjector = undefined;
				disposeMenu?.();
				disposeFavoriteMenu?.();
				disposeMoveMenu?.();
				disposeDialog?.();
				disposeArchiveDialog?.();
				disposeToast?.();
			}, "archive-manager: sidebar mode");

			const buildArchivedSectionProps = () => ({
				archiveSessions,
				archiveSession: (id: string, options?: { stopActivity?: boolean }) => ctx.workspaces.archiveSession(id, options),
				sessionStore: bindObservable(ctx.sessions.list),
				workspaceStore: bindObservable(ctx.workspaces.list),
				unarchiveSession,
				deleteSession,
				unarchiveSessions,
				deleteArchivedSessions,
				archivedSessionMetadata, openConversation, focusSessionWorkspace, viewState: archiveViewState,
				favoriteSessions, setSessionFavorite, favoriteSync: favoriteRowStore, archivedWorkspaceSync: archivedWorkspaceStore, diagnoseReattachableWorkspaces, restoreWorkspaceHistory, organizeBatch, diagnoseOrphanSubagents, cleanOrphanSubagents, diagnoseDeletedWorkspaces, cleanDeletedWorkspaces, diagnoseSessionCaches, rebuildSessionCaches, refreshCacheLists, searchSessionContent, searchArchivedContent, previewArchivedSession,
				t: ctx.locale.bind(NS)
			});

			const callSettingsApi = async (path: "/open-in-explorer", options?: RequestInit) => {
				const targetUrl = resolveApiUrl(`/api/michengai/dsh-archive-manager${path}`);
				const reqHeaders = Object.assign({
					"content-type": "application/json",
					"x-michengai-archive-settings": "1",
				}, options?.headers);
				const response = await fetch(targetUrl, Object.assign({}, options, { headers: reqHeaders }));
				const data = await response.json();
				if (!response.ok || !data || data.ok === false) {
					throw new Error((data && typeof data === "object" && typeof data.error === "string" ? data.error : undefined) || `HTTP ${response.status}`);
				}
				return data;
			};

			let offSettingsSection: (() => void) | null = null;
			let offSettingsSectionIcon: (() => void) | null = null;
			let settingsSectionSupported = false;
			let settingsSectionIconSupported = false;

			const ArchiveNavIcon = ({ size = 16 }: { size?: number }) => (0, react_jsx_runtime.jsx)("svg", {
				xmlns: "http://www.w3.org/2000/svg",
				viewBox: "0 0 16 16",
				width: size,
				height: size,
				fill: "none",
				stroke: "currentColor",
				strokeWidth: 1.3,
				strokeLinecap: "round",
				strokeLinejoin: "round",
				children: [
					(0, react_jsx_runtime.jsx)("path", { d: "M13.5 2.5H2.5C1.94772 2.5 1.5 2.94772 1.5 3.5V4.5C1.5 5.05228 1.94772 5.5 2.5 5.5H13.5C14.0523 5.5 14.5 5.05228 14.5 4.5V3.5C14.5 2.94772 14.0523 2.5 13.5 2.5Z" }),
					(0, react_jsx_runtime.jsx)("path", { d: "M2.5 5.5V13.5C2.5 13.7652 2.60536 14.0196 2.79289 14.2071C2.98043 14.3946 3.23478 14.5 3.5 14.5H12.5C12.7652 14.5 13.0196 14.3946 13.2071 14.2071C13.3946 14.0196 13.5 13.7652 13.5 13.5V5.5" }),
					(0, react_jsx_runtime.jsx)("path", { d: "M6.5 9.5H9.5" })
				]
			});

			const mountSettingsSectionIcon = () => {
				if (!settingsSectionIconSupported || offSettingsSectionIcon) return;
				if (sidebarController && !sidebarController.isSettingsSectionEnabled()) return;
				try {
					const iconRes = (ctx.slots.register as unknown as (spec: object, comp: unknown) => () => void)({
						name: "settings.section.icon",
						id: "archive-manager",
						locale: NS,
					}, ArchiveNavIcon);
					offSettingsSectionIcon = typeof iconRes === "function" ? iconRes : null;
				} catch {
					offSettingsSectionIcon = null;
				}
			};

			const mountSettingsSection = () => {
				if (!settingsSectionSupported || offSettingsSection) return;
				if (sidebarController && !sidebarController.isSettingsSectionEnabled()) return;
				try {
					const unreg = ctx.slots.register({
						name: "settings.section",
						id: "archive-manager",
						order: 45,
						label: () => ctx.locale.bind(NS)("archived.badge"),
						icon: "archive",
						locale: NS,
						inject: buildArchivedSectionProps
					}, ArchivedSessionsSection);
					offSettingsSection = typeof unreg === "function" ? (unreg as () => void) : () => {};
				} catch (reason) {
					console.warn("archive-manager: register settings.section failed:", reason);
					offSettingsSection = null;
				}
			};

			const unmountSettingsSectionIcon = () => {
				if (offSettingsSectionIcon) {
					try { offSettingsSectionIcon(); } catch {}
					offSettingsSectionIcon = null;
				}
			};

			const unmountSettingsSection = () => {
				unmountSettingsSectionIcon();
				if (offSettingsSection) {
					try { offSettingsSection(); } catch {}
					offSettingsSection = null;
				}
			};

			const syncSettingsSection = () => {
				if (sidebarController?.isSettingsSectionEnabled?.() ?? true) {
					mountSettingsSectionIcon();
					mountSettingsSection();
				} else {
					unmountSettingsSection();
				}
			};

			sidebarController = setupSidebarEntry(ctx, {
				renderPanel: (ownerProps) => (0, react_jsx_runtime.jsx)(ArchivedSessionsSection, Object.assign({}, buildArchivedSectionProps(), ownerProps)),
				injectProps: buildArchivedSectionProps,
				ns: NS,
				onSidebarFavoriteStarModeChange: (mode: FavoriteStarMode) => {
					if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("dsham-favorite-star-toggle", { detail: { mode, enabled: mode !== "none" } }));
				},
				onSidebarFavoriteStarChange: (enabled: boolean) => {
					if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("dsham-favorite-star-toggle", { detail: { enabled } }));
				},
				onLocationChange: () => {
					syncSettingsSection();
				},
			});
			ctx.effect(() => () => {
				sidebarController?.destroy();
				unmountSettingsSection();
			}, "archive-manager: sidebar entry");

			ctx.slots.inject("settings.section.icon", () => {
				settingsSectionIconSupported = true;
				mountSettingsSectionIcon();
				return () => {
					settingsSectionIconSupported = false;
					unmountSettingsSectionIcon();
				};
			});

			ctx.slots.inject("settings.section", () => {
				settingsSectionSupported = true;
				mountSettingsSection();
				return () => {
					settingsSectionSupported = false;
					if (offSettingsSection) {
						try { offSettingsSection(); } catch {}
						offSettingsSection = null;
					}
				};
			});
			return {
				favoriteRowStore
			};
		}
		//#endregion
		/** Pure derivation surface for dsh-archive-manager self-tests (no-op for the runtime). */
		/** 分叉失败由父组件提示，避免列表引用父组件内部作用域。 */
        async function forkWithFeedback(sessionId: string, fork: (sessionId: string) => Promise<unknown>, notify: (message: string) => void, t: Translate) {
            try { await fork(sessionId); }
            catch (reason) { notify(formatForkError(reason, t)); }
        }
        exports.__test = {
            computeSubmenuPosition,
            mergeSubmenuMeasurement,
            movableWorkspaces,
            MoveSubmenu,
            forkWithFeedback,
            hasNativeContextMenuService,
            hasNativeWorkspaceArchive,
            hasNativeSessionDelete,
			favoritesOnlyVisibility,
			favoriteGroupPredicate,
			createFavoriteRowStore,
			ONLY_ARCHIVED_TEXTS,
			FOLLOW_GLOBAL_TEXTS,
			unarchivedSessionIds,
			ArchiveSelectionToolbar,
			ArchivedSessionsSection,
			zh, en, ja, es, fr, de, ru, pt,
			displayTitle,
			isUnknownSessionError,
			deriveArchivedGroups,
			sortArchivedGroups,
			deriveArchivedBatchIds,
			archivedSessionIdsInGroups,
			pruneArchivedSelection,
			toggleArchivedSelection,
			archivedDeleteFeedback,
			isWorkspaceTaskCandidate,
			isWorkspaceDeleteMenuItem,
			workspaceMenuTriggerFrom,
			findRowMenuButton,
			isRowMenuButton,
			setupSidebarRowContextMenu,
			applySettingsNavIcon,
			restoreSettingsNavIcon,
			installSettingsNavIcon,
			mutationTouches,
			observeBodyMutations,
			resolveRowHasStatus,
			activeSessionActivity,
			activeSessionRefusal,
			activeArchiveFromMessage,
			archiveSessionsViaOfficial,
			unarchiveSessionsViaOfficial,
			createUnarchiveSession,
			bindObservable,
			ARCHIVE_MANAGER_REMOTE,
			currentSessionId,
			setupSidebarEntry,
			ArchiveBundleConfigCard,
			ArchiveBundleConfigCardWrapper,
			setupWorkspaceFavoritesOnly,
			createArchivedWorkspaceStore,
			partitionWorkspaceRowVisibility,
			shouldHideGroupSection,
			collectWorkspaceActiveSessionIds,
			visibleWorkspaceSessionCount,
			extendSidebarContentSearch,
		};
		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
}
