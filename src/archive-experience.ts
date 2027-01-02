import { errorMessage } from "./contracts.js";
import type { ArchiveState, SessionList, SessionSummary, Snapshot, Translate } from "./contracts.js";

interface RetainInfo { retainedBy?: { mainView?: number } }
export interface SessionNavigationSource {
  list: Snapshot<SessionList>;
  retainInfo?(id: string): unknown;
  retain?: unknown;
}
export interface NavigationSource {
  clearArchivedCurrent?: (...args: unknown[]) => unknown;
  clearHiddenCurrent?: (...args: unknown[]) => unknown;
  openSession?(id: string): unknown;
  clearMain?(...args: unknown[]): unknown;
  startSession?(id?: string): unknown;
}
export interface DeleteViewSnapshot {
  viewedBeforeId: string | undefined;
  viewedInListBefore?: boolean;
  affectedTargets: ReadonlySet<string>;
}
export interface ClearDeletedViewOptions {
  warn?: (...args: unknown[]) => void;
  archivedSessionIds?: readonly string[];
}
const defaultWarn = (...args: unknown[]) => console.warn(...args);
const warnedClearMainFallback = new WeakSet<(...args: unknown[]) => void>();
interface NavigationOptions {
  onOpened?: () => void;
  beginNavigation?: () => void;
  warn?: (...args: unknown[]) => void;
}
/** 导航业务错误使用稳定标识，由界面按当前语言展示。 */
export class ArchiveNavigationError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = "ArchiveNavigationError";
    this.code = code;
  }
}

/** 仅翻译插件自身的导航错误，保留宿主异常的原始消息。 */
export function formatArchiveNavigationError(error: unknown, t: Translate) {
  return error instanceof ArchiveNavigationError
    ? t(`archives.${error.code}`)
    : errorMessage(error);
}

function retainInfoSnapshot(sessions: SessionNavigationSource | undefined, id: string): RetainInfo | undefined {
  if (typeof sessions?.retainInfo !== "function") return;
  const source = sessions.retainInfo(id);
  // 宿主边界不能只凭字段存在就调用；畸形保留信息应退化为非当前会话。
  const value: unknown = source && typeof source === "object" && "getSnapshot" in source && typeof source.getSnapshot === "function"
    ? source.getSnapshot() : source;
  if (!value || typeof value !== "object" || !("retainedBy" in value)) return;
  const retainedBy = value.retainedBy;
  if (!retainedBy || typeof retainedBy !== "object" || !("mainView" in retainedBy) || typeof retainedBy.mainView !== "number") return;
  return { retainedBy: { mainView: retainedBy.mainView } };
}

function mainViewSessionId(list: SessionList | undefined) {
  const byId = list?.byId;
  if (byId === undefined) return;
  for (const session of Object.values(byId)) {
    if (session && (session.retainedBy?.mainView ?? 0) > 0) return session.id;
  }
}

/**
 * 当前主视图会话。剩余宿主只认 `retainedBy.mainView`。
 * @param list - 会话列表快照。
 * @returns 当前会话 id；没有选中时为 undefined。
 */
export function currentSessionId(list: SessionList | undefined) {
  return mainViewSessionId(list);
}

/**
 * 指定会话是否就是当前主视图。只认 mainView / retainInfo。
 * @param list - 会话列表快照。
 * @param id - 要核对的会话。
 * @param sessions - 可选；用 retainInfo 补列表尚未投影的归档行。
 */
export function sessionIsCurrent(list: SessionList | undefined, id: string | undefined, sessions?: SessionNavigationSource) {
  if (id === undefined || id === "") return false;
  if ((list?.byId?.[id]?.retainedBy?.mainView ?? 0) > 0) return true;
  if ((retainInfoSnapshot(sessions, id)?.retainedBy?.mainView ?? 0) > 0) return true;
  return false;
}

/**
 * 在删除请求发出前记录当前正在查看的会话，以及会随母会话级联删除的衍生会话（子代理或侧边对话）祖先链。
 * 优先直接读取 list.byId 的当前会话，仅在未命中时按 candidateIds 结合 retainInfo 识别未投影归档会话。
 */
export function captureDeleteViewState(sessions: SessionNavigationSource, candidateIds: readonly string[] = []): DeleteViewSnapshot {
  const listBefore = sessions.list?.getSnapshot?.();
  const viewedBeforeId =
    currentSessionId(listBefore) ??
    candidateIds.find((id) => sessionIsCurrent(listBefore, id, sessions));
  const affectedTargets = new Set<string>();
  if (viewedBeforeId !== undefined && viewedBeforeId !== "") {
    let cursor: string | undefined = viewedBeforeId;
    while (cursor !== undefined && cursor !== "" && !affectedTargets.has(cursor)) {
      affectedTargets.add(cursor);
      const summary: SessionSummary | undefined = listBefore?.byId?.[cursor];
      if ((summary?.origin !== "subagent" && summary?.origin !== "side") || typeof summary.parentId !== "string" || summary.parentId === "") break;
      cursor = summary.parentId;
    }
  }
  const viewedInListBefore = viewedBeforeId !== undefined && listBefore?.byId?.[viewedBeforeId] !== undefined;
  return { viewedBeforeId, viewedInListBefore, affectedTargets };
}

/**
 * 若删除结果包含当前正在查看的会话（或级联覆盖的子代理/侧边对话祖先），在确认用户未中途切走后清空主视图。
 * 优先调用 clearMain 回到新会话首页；旧/未来宿主缺失该方法或抛错时回退公开的无参 startSession()。
 */
export function clearDeletedSessionView(
  navigation: NavigationSource | undefined,
  sessions: SessionNavigationSource,
  snapshot: DeleteViewSnapshot,
  deletedIds: readonly string[],
  options: ClearDeletedViewOptions = {},
) {
  if (deletedIds.length === 0) return false;
  const listAfter = sessions.list?.getSnapshot?.();
  const hitAfter = deletedIds.some((id) => sessionIsCurrent(listAfter, id, sessions));
  const hitBefore =
    snapshot.viewedBeforeId !== undefined &&
    deletedIds.some((id) => snapshot.affectedTargets.has(id));
  if (!hitAfter && !hitBefore) return false;
  if (!hitAfter) {
    const deletedSet = new Set(deletedIds);
    const currentAfter = currentSessionId(listAfter);
    if (
      currentAfter !== undefined &&
      currentAfter !== snapshot.viewedBeforeId &&
      !deletedSet.has(currentAfter)
    ) {
      return false;
    }
    // 兜底：若未来宿主在删除时主动释放 mainView 引用，则已不在主视图的未投影归档会话不应误清（当前支持版本不释放）。
    if (
      snapshot.viewedInListBefore === false &&
      snapshot.viewedBeforeId !== undefined &&
      !sessionIsCurrent(listAfter, snapshot.viewedBeforeId, sessions)
    ) {
      return false;
    }
    // 仅当快照未标明原会话不在列表且其已不再保留于主视图时，才扫描归档 ID 排查是否切到了未投影归档会话，避免无谓调用 retainInfo。
    const switchedArchived =
      snapshot.viewedInListBefore !== false &&
      (snapshot.viewedBeforeId === undefined || !sessionIsCurrent(listAfter, snapshot.viewedBeforeId, sessions)) &&
      options.archivedSessionIds?.some(
        (id) => id !== snapshot.viewedBeforeId && !deletedSet.has(id) && sessionIsCurrent(listAfter, id, sessions),
      );
    if (switchedArchived) return false;
  }
  const warn = options.warn ?? defaultWarn;
  const tryStartSession = () => {
    if (typeof navigation?.startSession !== "function") return false;
    try {
      navigation.startSession();
      return true;
    } catch (error) {
      warn("archive-manager: 回退新建会话失败。", error);
      return false;
    }
  };
  if (typeof navigation?.clearMain === "function") {
    try {
      navigation.clearMain();
      return true;
    } catch (error) {
      warn("archive-manager: 宿主清空主视图失败。", error);
      return tryStartSession();
    }
  }
  if (typeof navigation?.startSession === "function") {
    if (!warnedClearMainFallback.has(warn)) {
      warnedClearMainFallback.add(warn);
      warn("archive-manager: 宿主未提供 clearMain，已回退无参 startSession()。");
    }
    return tryStartSession();
  }
  return false;
}

/** 恢复失败不导航；页面卸载后不让迟到响应抢占当前会话。 */
export async function openArchivedConversation(actions: { prepare?(id: string): unknown; restore(id: string): unknown; open(id: string): unknown }, sessionId: string, restore: boolean, isActive = () => true) {
  if (restore) {
    // 先离开当前选中的其他工作区导航，再官方恢复，避免恢复后仍停在别人的文件夹里。
    if (typeof actions.prepare === "function") await actions.prepare(sessionId);
    if (!isActive()) return;
    await actions.restore(sessionId);
  }
  if (isActive()) await actions.open(sessionId);
}

/** 仅放行显式打开的归档；保留官方导航实例和其他归档清理行为。 */
export function allowArchivedNavigation(navigation: NavigationSource | undefined, sessions: SessionNavigationSource, workspaces: { list: Snapshot<ArchiveState & { deletingSessionIds?: readonly string[] }> }, { onOpened = () => {}, beginNavigation, warn = (...args) => console.warn(...args) }: NavigationOptions = {}) {
  let allowed: string | undefined;
  // 0.4.1-alpha.2 起宿主将 clearArchivedCurrent 重命名为 clearHiddenCurrent，并同时检查 deletingSessionIds。
  const methodName: "clearHiddenCurrent" | "clearArchivedCurrent" =
    navigation && typeof navigation.clearHiddenCurrent === "function"
      ? "clearHiddenCurrent"
      : "clearArchivedCurrent";
  const original = navigation?.[methodName];
  const descriptor = navigation && Object.getOwnPropertyDescriptor(navigation, methodName);
  const viewing = (id: string) => sessionIsCurrent(sessions.list.getSnapshot(), id, sessions);
  const wrapped = function (this: NavigationSource, ...args: unknown[]) {
    if (allowed !== undefined && viewing(allowed)) {
      const snapshot = workspaces.list.getSnapshot();
      const isDeleting = Array.isArray(snapshot.deletingSessionIds) && snapshot.deletingSessionIds.includes(allowed);
      if (snapshot.archivedSessionIds.includes(allowed) && !isDeleting) {
        return false;
      }
    }
    allowed = undefined;
    return original?.apply(this, args);
  };
  const ownsWrapper = () => navigation && Object.getOwnPropertyDescriptor(navigation, methodName)?.value === wrapped;
  if (navigation && typeof original === "function") {
    try {
      navigation[methodName] = wrapped;
      if (!ownsWrapper()) throw new Error("导航方法未接纳归档适配");
    } catch (error) {
      warn("archive-manager: 无法适配归档导航，请恢复会话后打开。", error);
    }
  }
  return {
    open(id: string) {
      allowed = id;
      try {
        if (typeof original === "function" && !ownsWrapper() && workspaces.list.getSnapshot().archivedSessionIds.includes(id)) {
          warn("archive-manager: 归档导航适配不可用或已被替换。");
          throw new ArchiveNavigationError("navigationUnavailable");
        }
        // 中止进行中的 openWorkspace，避免当前选中的其他工作区在创建空白会话后抢走目标。
        beginNavigation?.();
        if (typeof navigation?.openSession !== "function") {
          warn("archive-manager: 宿主未提供会话打开接口。");
          throw new ArchiveNavigationError("navigationUnavailable");
        }
        navigation.openSession(id);
        if (!viewing(id)) {
          warn("archive-manager: 宿主未保留目标会话。", { cleanupAvailable: typeof original === "function" });
          throw new ArchiveNavigationError("sessionNotRetained");
        }
        onOpened();
      } catch (error) { allowed = undefined; throw error; }
    },
    dispose() {
      allowed = undefined;
      // Cordis 读取方法时会绑定代理；用自有描述符核对，避免误判为其他插件覆盖。
      if (!navigation || Object.getOwnPropertyDescriptor(navigation, methodName)?.value !== wrapped) return;
      if (descriptor) Object.defineProperty(navigation, methodName, descriptor);
      else delete navigation[methodName];
      original?.call(navigation);
    }
  };
}
