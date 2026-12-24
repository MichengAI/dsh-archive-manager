import type { Context } from "@deepseek-ai/cordis";
import { bindArchiveManagerRemote, installArchiveWorkspace } from "./workspace.js";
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

async function apply(ctx: Context) {
	const registry = ctx.workspaceRegistry;
	const uninstallWorkspace = installArchiveWorkspace(registry);
	let unbindRemote = () => {};
	let uninstallLifecycle = () => {};
	let stopToolsFiber: (() => void) | undefined;
	let stopServiceFiber: (() => void) | undefined;
	let disposeArchiveService: () => Promise<void> = async () => {};

	if (typeof ctx.inject === "function") {
		ctx.inject(["agents"], (agentCtx) => {
			uninstallLifecycle = installSessionLifecycle(agentCtx as unknown as { agents?: unknown });
			return () => {
				uninstallLifecycle();
			};
		});
	} else if (ctx.get?.("agents") || (ctx as unknown as { agents?: unknown }).agents) {
		uninstallLifecycle = installSessionLifecycle(ctx as unknown as { agents?: unknown });
	}

	const mountArchiveService = (hostCtx: Context) => {
		const service = ArchiveService.createLazy(
			hostCtx as unknown as {
				get(name: string): unknown;
				on?(event: string, listener: (...args: never[]) => unknown): () => void;
				logger?: { warn?(message: string): void };
			},
		);
		let localTools = () => {};
		try {
			if (typeof hostCtx.inject === "function") {
				const toolsFiber = hostCtx.inject(["agents"], (agentCtx) => {
					const stop = installArchiveTools(
						agentCtx as unknown as {
							get?(name: string): unknown;
							on?(event: string, listener: (...args: never[]) => unknown): () => void;
						},
						service,
					);
					localTools = stop;
					return () => {
						stop();
					};
				});
				stopToolsFiber = () => {
					try { (toolsFiber as unknown as { dispose?: () => void })?.dispose?.(); } catch {}
				};
			} else {
				localTools = installArchiveTools(
					hostCtx as unknown as {
						get?(name: string): unknown;
						on?(event: string, listener: (...args: never[]) => unknown): () => void;
					},
					service,
				);
			}
		} catch (err) {
			hostCtx.logger?.warn?.(`archive-manager: archive tools skipped: ${String(err)}`);
		}

		return async () => {
			try { stopToolsFiber?.(); } catch {}
			try { localTools(); } catch {}
			await service.dispose();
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

	const dispose = async () => {
		try {
			unbindRemote();
		} finally {
			try {
				stopToolsFiber?.();
			} finally {
				try {
					stopServiceFiber?.();
					await disposeArchiveService();
				} finally {
					try {
						uninstallLifecycle();
					} finally {
						uninstallWorkspace();
					}
				}
			}
		}
	};
	try {
		unbindRemote = bindArchiveManagerRemote(ctx);
	} catch (error) {
		await dispose();
		throw error;
	}
	return dispose;
}

export { apply, inject };
