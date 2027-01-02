import type { Context } from "@deepseek-ai/cordis";
import { bindArchiveManagerRemote, cleanSessionSpill, createWorkspaceDomainController, installArchiveWorkspace } from "./workspace.js";
import { installSessionLifecycle } from "./session-lifecycle.js";
import { ArchiveService } from "./archive-service.js";
import { installArchiveTools } from "./archive-tools.js";

/**
 * 根宿主安装入口。官方 workspace 与 sessionProjectionCache 保持原样，
 * 归档能力装在官方 workspace 实例上；本服务停用时卸下，workspaceController 仍能创建工作区。
 * I029 新增的 4 个 Agent 工具按需延迟挂载（独立于定时任务插件，不提供跨插件私有服务）：
 * 启用阶段不打开存储域、不扫描日志；依赖缺失或初始化异常绝不影响原有归档面板。
 */
const inject = ["workspaceRegistry", "sessionPersistence", "typert"];

export interface HostInstallOptions {
	/** 动态读取 4 个归档对话工具总开关；缺省或异常时回退启用（兼容旧调用方）。 */
	isArchiveToolsEnabled?: () => boolean;
	/** 订阅归档工具开关变化事件，返回取消订阅函数。 */
	subscribeArchiveToolsEnabled?: (listener: () => void) => (() => void) | void;
}

type ToolsHostLike = {
	get?(name: string): unknown;
	on?(event: string, listener: (...args: never[]) => unknown): () => void;
	logger?: { warn?(message: string): void };
};

async function apply(ctx: Context, options?: HostInstallOptions) {
	const registry = ctx.workspaceRegistry;
	const domainController = createWorkspaceDomainController(registry, { ownerCtx: ctx });
	const uninstallWorkspace = installArchiveWorkspace(registry, { domainController });
	let alive = true;
	let unbindRemote = () => {};
	let stopDeletedSpillCleanup: (() => void) | undefined;
	let uninstallLifecycle = () => {};
	let stopAgentsFiber: (() => void) | undefined;
	let stopServiceFiber: (() => void) | undefined;
	let unsubscribeArchiveTools: (() => void) | undefined;
	let disposeArchiveService: () => Promise<void> = async () => {};
	let storageCtxRef: Context | undefined;
	let service: ArchiveService | undefined;
	let agentCtxRef: ToolsHostLike | undefined;
	let stopTools: (() => void) | undefined;
	let toolsMounted = false;

	const isToolsEnabled = (): boolean => {
		if (typeof options?.isArchiveToolsEnabled !== "function") return true;
		try {
			return options.isArchiveToolsEnabled() !== false;
		} catch (error) {
			ctx.logger?.warn?.(`archive-manager: failed to read archiveToolsEnabled: ${String(error)}`);
			return true;
		}
	};

	const unmountTools = () => {
		const disposer = stopTools;
		stopTools = undefined;
		toolsMounted = false;
		if (typeof disposer !== "function") return;
		try {
			disposer();
		} catch (error) {
			ctx.logger?.warn?.(`archive-manager: failed to dispose archive tools: ${String(error)}`);
		}
	};

	// 状态机：仅当插件存活、存储域与 agents 均就绪且开关开启时才挂载工具，保证幂等与零重复注册。
	const syncArchiveTools = () => {
		if (!alive || !storageCtxRef || !service || !agentCtxRef || !isToolsEnabled()) {
			unmountTools();
			return;
		}
		if (toolsMounted) return;
		try {
			stopTools = installArchiveTools(agentCtxRef, service);
			toolsMounted = true;
		} catch (err) {
			stopTools = undefined;
			toolsMounted = false;
			storageCtxRef.logger?.warn?.(`archive-manager: archive tools skipped: ${String(err)}`);
		}
	};

	const runUninstallLifecycle = () => {
		const fn = uninstallLifecycle;
		uninstallLifecycle = () => {};
		try { fn(); } catch {}
	};

	if (typeof ctx.inject === "function") {
		const agentsFiber = ctx.inject(["agents"], (agentCtx) => {
			const scopedAgentCtx = agentCtx as unknown as ToolsHostLike;
			agentCtxRef = scopedAgentCtx;
			uninstallLifecycle = installSessionLifecycle(agentCtx as unknown as { agents?: unknown });
			syncArchiveTools();
			return () => {
				if (agentCtxRef === scopedAgentCtx) {
					agentCtxRef = undefined;
					unmountTools();
				}
				runUninstallLifecycle();
			};
		});
		stopAgentsFiber = () => {
			try { (agentsFiber as unknown as { dispose?: () => void })?.dispose?.(); } catch {}
		};
	} else if (ctx.get?.("agents") || (ctx as unknown as { agents?: unknown }).agents) {
		agentCtxRef = ctx as unknown as ToolsHostLike;
		uninstallLifecycle = installSessionLifecycle(ctx as unknown as { agents?: unknown });
		syncArchiveTools();
	}

	const mountArchiveService = (hostCtx: Context) => {
		const detachStorage = domainController.attachStorageContext(hostCtx);
		const localService = ArchiveService.createLazy(
			hostCtx as unknown as {
				get(name: string): unknown;
				on?(event: string, listener: (...args: never[]) => unknown): () => void;
				logger?: { warn?(message: string): void };
			},
		);
		storageCtxRef = hostCtx;
		service = localService;
		syncArchiveTools();

		let disposePromise: Promise<void> | undefined;
		return () => {
			if (storageCtxRef === hostCtx) storageCtxRef = undefined;
			if (service === localService) {
				service = undefined;
				unmountTools();
			}
			if (!disposePromise) {
				disposePromise = Promise.all([
					localService.dispose(),
					detachStorage(),
				]).then(() => undefined);
			}
			return disposePromise;
		};
	};

	if (typeof ctx.inject === "function") {
		const serviceFiber = ctx.inject(["storageDomain"], (storageCtx) => {
			const stop = mountArchiveService(storageCtx);
			disposeArchiveService = stop;
			return stop;
		});
		stopServiceFiber = () => {
			try { (serviceFiber as unknown as { dispose?: () => void })?.dispose?.(); } catch {}
		};
	}

	if (typeof options?.subscribeArchiveToolsEnabled === "function") {
		const unsub = options.subscribeArchiveToolsEnabled(syncArchiveTools);
		if (typeof unsub === "function") {
			unsubscribeArchiveTools = () => {
				try { unsub(); } catch {}
			};
		}
	}

	const dispose = async () => {
		alive = false;
		let workspaceClosing: Promise<void> = Promise.resolve();
		try {
			stopDeletedSpillCleanup?.();
			stopDeletedSpillCleanup = undefined;
		} finally {
			try {
				unbindRemote();
			} finally {
				try {
					unsubscribeArchiveTools?.();
				} finally {
					try {
						unmountTools();
					} finally {
						try {
							stopAgentsFiber?.();
						} finally {
							try {
								stopServiceFiber?.();
							} finally {
								try {
									runUninstallLifecycle();
								} finally {
									// 先同步卸下 overlay、恢复宿主方法并把关闭排空挂入屏障，
									// 避免异步排空期间立即重挂时被旧 overlay 挡住或反被旧卸载摘掉。
									workspaceClosing = uninstallWorkspace();
								}
							}
							try {
								await disposeArchiveService();
							} finally {
								await workspaceClosing;
							}
						}
					}
				}
			}
		}
	};
	try {
		if (typeof ctx.on === "function") {
			const unsub = (ctx.on as (event: string, listener: (payload: unknown) => unknown) => unknown)(
				"workspace/session-deleted",
				(payload: unknown) => {
					const sessionIds = (payload as { sessionIds?: unknown } | null | undefined)?.sessionIds;
					if (!Array.isArray(sessionIds)) return;
					// dsh-spill-local@0.4.1-alpha.2 未监听 workspace/session-deleted；
					// 在此统一清理原生删除、插件 RPC 与部分失败已消失成员的 spill 目录。
					return (async () => {
						for (const id of sessionIds) {
							if (typeof id !== "string" || id.length === 0) continue;
							await cleanSessionSpill(ctx, id);
						}
					})();
				},
			);
			if (typeof unsub === "function") {
				stopDeletedSpillCleanup = () => {
					try { unsub(); } catch {}
				};
			}
		}
		unbindRemote = bindArchiveManagerRemote(ctx);
	} catch (error) {
		await dispose();
		throw error;
	}
	return dispose;
}

export { apply, inject };
