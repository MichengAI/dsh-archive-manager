import type { IncomingMessage, ServerResponse } from "node:http";
import type { Context, Volatile } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-settings";
import z from "@deepseek-ai/schemastery";
//#region lib/types/index.js
/**
 * @michengai/dsh-archive-manager 根宿主入口。
 *
 * 发布包是单个 DSH 插件。诊断与物理删除都由这一条服务行安装，
 * 不再另插一条可以单独停用的 host 行。浏览器端由 package.json 的
 * `dsh.client` 声明发现，对应同一个插件入口。
 */
import {
	ARCHIVE_MANAGER_SETTINGS_NAMESPACE,
	DEFAULT_ARCHIVE_TOOLS_ENABLED,
	DEFAULT_ENTRY_LOCATION,
	DEFAULT_FAVORITE_STAR_MODE,
	ENTRY_LOCATIONS,
	FAVORITE_STAR_MODES,
	normalizeArchiveToolsEnabled,
	type EntryLocation,
	type FavoriteStarMode,
} from "./plugin-settings.js";
import { symbols } from "@deepseek-ai/cordis";
import { apply as installHost, inject as hostInject } from "./host-install.js";
import { authorizeExplorerPath } from "./explorer-path-policy.js";
import { revealPathInSystem } from "./native-explorer.js";
import { resolveWorkspaceMainDirectory } from "./contracts.js";

export interface PluginConfig {
	/** 归档管理入口展示位置 */
	entryLocation: Volatile<EntryLocation>;
	/** 侧栏收藏星标展示模式 */
	sidebarFavoriteStar: Volatile<FavoriteStarMode>;
	/** 是否向对话挂载 4 个内置归档工具 */
	archiveToolsEnabled: Volatile<boolean>;
}

const Config = z.object({
	entryLocation: z.union([...ENTRY_LOCATIONS]).default(DEFAULT_ENTRY_LOCATION).volatile(),
	sidebarFavoriteStar: z.union([...FAVORITE_STAR_MODES]).default(DEFAULT_FAVORITE_STAR_MODE).volatile(),
	archiveToolsEnabled: z.boolean().default(DEFAULT_ARCHIVE_TOOLS_ENABLED).volatile(),
});

const inject = ["webServer", ...hostInject];

const OPEN_IN_EXPLORER_ENDPOINT = "/api/michengai/dsh-archive-manager/open-in-explorer";

const TRUSTED_MUTATION_HEADER = "x-michengai-archive-settings";

function header(request: IncomingMessage, name: string): string | undefined {
	const value = request.headers?.[name];
	return Array.isArray(value) ? value[0] : value;
}

function isLoopbackAddress(value: string | undefined): boolean {
	const address = value?.toLowerCase().replace(/^\[|\]$/g, "");
	return address === "localhost" || address === "localhost." || address === "::1" || address?.startsWith("127.") === true || address?.startsWith("::ffff:127.") === true;
}

export function isTrustedLocalRequest(request: IncomingMessage): boolean {
	if (header(request, TRUSTED_MUTATION_HEADER) !== "1") return false;
	if (!isLoopbackAddress(request.socket?.remoteAddress)) return false;
	const site = header(request, "sec-fetch-site");
	if (site !== undefined && site !== "same-origin") return false;
	const host = header(request, "host");
	if (host === undefined || host === "") return false;
	const origin = header(request, "origin");
	if (origin === undefined || origin === "") {
		try {
			return isLoopbackAddress(new URL(`http://${host}`).hostname);
		} catch {
			return false;
		}
	}
	try {
		const url = new URL(origin);
		return (url.protocol === "http:" || url.protocol === "https:") && isLoopbackAddress(url.hostname) && url.host === host;
	} catch {
		return false;
	}
}

const managedRoutes = Symbol.for("dsh-archive-manager.managed-routes");
function managedRouteBag(server: object): Map<string, () => void> {
	const owner = server as Record<symbol, Map<string, () => void>>;
	return owner[managedRoutes] ?? (owner[managedRoutes] = new Map());
}

function rawService(service: object): object {
	const original = Reflect.get(service, symbols.original);
	return original !== null && typeof original === "object" ? original : service;
}

function releaseManagedRoute(server: object, path: string) {
	const raw = rawService(server);
	const bag = managedRouteBag(raw);
	const owned = bag.get(path);
	if (owned !== undefined) {
		bag.delete(path);
		owned();
	}
	for (const key of ["exact", "prefixes"]) {
		const table = Reflect.get(raw, key);
		if (table instanceof Map && table.has(path)) table.delete(path);
	}
}

function sendJson(response: ServerResponse, statusCode: number, value: unknown) {
	response.writeHead(statusCode, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
	response.end(JSON.stringify(value));
}

function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown> | null> {
	return new Promise((resolve) => {
		const chunks: Buffer[] = [];
		let bytes = 0;
		request.on("data", (chunk: Buffer | string) => {
			const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			bytes += buffer.length;
			if (bytes > 64 * 1024) return;
			chunks.push(buffer);
		});
		request.on("end", () => {
			try {
				const raw = Buffer.concat(chunks).toString("utf8");
				const parsed = JSON.parse(raw);
				resolve(parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null);
			} catch {
				resolve(null);
			}
		});
		request.on("error", () => resolve(null));
	});
}

interface WebServerRoute {
	kind: "exact" | "prefix";
	path: string;
	handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> | void;
}
interface WebServer {
	register(route: WebServerRoute): () => void;
}
type HostContext = Context & {
	webServer: WebServer;
};

function registerSettingsRoutes(ctx: HostContext): () => void {
	const server = rawService(ctx.webServer as object);
	releaseManagedRoute(server, OPEN_IN_EXPLORER_ENDPOINT);

	const disposeOpenExplorer = ctx.webServer.register({
		kind: "exact",
		path: OPEN_IN_EXPLORER_ENDPOINT,
		handler: async (request: IncomingMessage, response: ServerResponse) => {
			if (request.method !== "POST") {
				response.writeHead(405, { allow: "POST" });
				response.end();
				return;
			}
			if (!isTrustedLocalRequest(request)) {
				sendJson(response, 403, { ok: false, error: "已拒绝非本机同源请求。" });
				return;
			}
			const body = await readJsonBody(request);
			const path = typeof body?.path === "string" ? body.path : "";
			const registry = ctx.get("workspaceRegistry") as {
				list?: () => { path?: string; defaultEnvironmentId?: string }[];
				environments?: { mainDirectory?(environmentId: string): string };
			} | undefined;
			const registeredPaths: string[] = typeof registry?.list === "function"
				? registry.list()
					.map((w) => resolveWorkspaceMainDirectory(registry, w, (error, envId) => {
						ctx.logger?.warn?.(`archive-manager: failed to resolve workspace environment "${envId}": ${String(error)}`);
					}))
					.filter((p): p is string => p !== undefined)
				: [];
			const authorizedPath = authorizeExplorerPath(path, registeredPaths);
			if (authorizedPath === undefined) {
				sendJson(response, 403, { ok: false, error: "仅允许打开已注册的工作区目录。" });
				return;
			}
			try {
				const result = await revealPathInSystem(authorizedPath);
				sendJson(response, 200, { ok: true, opened: true, via: result.via });
			} catch (error) {
				ctx.logger?.warn?.(`open in explorer failed: ${String(error)}`);
				sendJson(response, 500, { ok: false, error: "打开系统资源管理器失败。" });
			}
		},
	});

	return () => {
		try { disposeOpenExplorer(); } catch {}
	};
}

function readVolatileBoolean(candidate: unknown): boolean {
	if (typeof candidate === "boolean") return candidate;
	if (candidate !== null && typeof candidate === "object" && "get" in candidate) {
		const getter = (candidate as { get?: unknown }).get;
		if (typeof getter === "function") {
			try {
				return normalizeArchiveToolsEnabled(getter.call(candidate));
			} catch {
				return DEFAULT_ARCHIVE_TOOLS_ENABLED;
			}
		}
	}
	return normalizeArchiveToolsEnabled(candidate);
}

function readArchiveToolsEnabled(ctx: Context, config?: PluginConfig): boolean {
	const effective = ctx.fiber?.effectiveConfig;
	if (effective !== null && typeof effective === "object" && "archiveToolsEnabled" in effective) {
		return readVolatileBoolean((effective as Record<string, unknown>).archiveToolsEnabled);
	}
	return readVolatileBoolean(config?.archiveToolsEnabled);
}

async function apply(ctx: Context, config?: PluginConfig) {
	const archiveToolsListeners = new Set<() => void>();
	const notifyArchiveToolsChange = () => {
		for (const listener of [...archiveToolsListeners]) {
			try {
				listener();
			} catch (error) {
				ctx.logger?.warn?.(`archive-manager: archive tools sync failed: ${String(error)}`);
			}
		}
	};
	const subscribeArchiveToolsEnabled = (listener: () => void) => {
		archiveToolsListeners.add(listener);
		return () => {
			archiveToolsListeners.delete(listener);
		};
	};

	// 自有插件详情页设置卡负责编辑，通知宿主不额外自动生成配置页面；settings 缺失时静默跳过。
	let disposeSettingsPolicy: (() => void) | undefined;
	if (typeof ctx.inject === "function") {
		const policyFiber = ctx.inject(["settings"], (child) => {
			child.effect(() => ctx.fiber ? child.settings.configure({ auto: false }, ctx.fiber) : () => {});
			// 优先读取当前 fiber 条目 id 作为 settings namespace，以兼容非默认插件条目 id；缺省回退默认常量。
			const entryId = (ctx.fiber as { entry?: { options?: { id?: unknown } } } | undefined)?.entry?.options?.id;
			const targetNamespace = typeof entryId === "string" && entryId.length > 0
				? entryId
				: ARCHIVE_MANAGER_SETTINGS_NAMESPACE;
			if (typeof child.on === "function") {
				const stopDocUpdated = child.on("settings/document-updated", (ns: unknown) => {
					if (ns === targetNamespace) {
						notifyArchiveToolsChange();
					}
				});
				child.effect(() => () => {
					try { stopDocUpdated?.(); } catch {}
				});
			}
		});
		disposeSettingsPolicy = () => {
			try { (policyFiber as unknown as { dispose?: () => void })?.dispose?.(); } catch {}
		};
	}

	let disposeConfigReload: (() => void) | undefined;
	const eventHost = ctx as unknown as {
		on?(event: string, listener: (...args: never[]) => unknown): () => void;
	};
	if (typeof eventHost.on === "function") {
		const stopReload = eventHost.on("app-boot/config-reload", () => {
			notifyArchiveToolsChange();
		});
		disposeConfigReload = () => {
			try { stopReload?.(); } catch {}
		};
	}

	let disposeSettingsRoutes = () => {};

	try {
		disposeSettingsRoutes = registerSettingsRoutes(ctx as HostContext);
	} catch (error) {
		ctx.logger?.warn?.(`archive-manager: settings routes skipped: ${String(error)}`);
	}

	let disposeHost: () => void | Promise<void>;
	try {
		disposeHost = await installHost(ctx, {
			isArchiveToolsEnabled: () => readArchiveToolsEnabled(ctx, config),
			subscribeArchiveToolsEnabled,
		});
	} catch (error) {
		disposeSettingsRoutes();
		disposeConfigReload?.();
		disposeSettingsPolicy?.();
		archiveToolsListeners.clear();
		throw error;
	}
	return async () => {
		try {
			disposeSettingsRoutes();
		} finally {
			try {
				disposeConfigReload?.();
			} finally {
				try {
					disposeSettingsPolicy?.();
				} finally {
					archiveToolsListeners.clear();
					await disposeHost();
				}
			}
		}
	};
}
//#endregion
export { apply, Config, inject, registerSettingsRoutes, OPEN_IN_EXPLORER_ENDPOINT };
