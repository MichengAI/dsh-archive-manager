import { errorMessage } from "./contracts.js";
const defaultWarn = (...args) => console.warn(...args);
const warnedClearMainFallback = /* @__PURE__ */ new WeakSet();
class ArchiveNavigationError extends Error {
  code;
  constructor(code) {
    super(code);
    this.name = "ArchiveNavigationError";
    this.code = code;
  }
}
function formatArchiveNavigationError(error, t) {
  return error instanceof ArchiveNavigationError ? t(`archives.${error.code}`) : errorMessage(error);
}
function retainInfoSnapshot(sessions, id) {
  if (typeof sessions?.retainInfo !== "function") return;
  const source = sessions.retainInfo(id);
  const value = source && typeof source === "object" && "getSnapshot" in source && typeof source.getSnapshot === "function" ? source.getSnapshot() : source;
  if (!value || typeof value !== "object" || !("retainedBy" in value)) return;
  const retainedBy = value.retainedBy;
  if (!retainedBy || typeof retainedBy !== "object" || !("mainView" in retainedBy) || typeof retainedBy.mainView !== "number") return;
  return { retainedBy: { mainView: retainedBy.mainView } };
}
function mainViewSessionId(list) {
  const byId = list?.byId;
  if (byId === void 0) return;
  for (const session of Object.values(byId)) {
    if (session && (session.retainedBy?.mainView ?? 0) > 0) return session.id;
  }
}
function currentSessionId(list) {
  return mainViewSessionId(list);
}
function sessionIsCurrent(list, id, sessions) {
  if (id === void 0 || id === "") return false;
  if ((list?.byId?.[id]?.retainedBy?.mainView ?? 0) > 0) return true;
  if ((retainInfoSnapshot(sessions, id)?.retainedBy?.mainView ?? 0) > 0) return true;
  return false;
}
function captureDeleteViewState(sessions, candidateIds = []) {
  const listBefore = sessions.list?.getSnapshot?.();
  const viewedBeforeId = currentSessionId(listBefore) ?? candidateIds.find((id) => sessionIsCurrent(listBefore, id, sessions));
  const affectedTargets = /* @__PURE__ */ new Set();
  if (viewedBeforeId !== void 0 && viewedBeforeId !== "") {
    let cursor = viewedBeforeId;
    while (cursor !== void 0 && cursor !== "" && !affectedTargets.has(cursor)) {
      affectedTargets.add(cursor);
      const summary = listBefore?.byId?.[cursor];
      if (summary?.origin !== "subagent" && summary?.origin !== "side" || typeof summary.parentId !== "string" || summary.parentId === "") break;
      cursor = summary.parentId;
    }
  }
  const viewedInListBefore = viewedBeforeId !== void 0 && listBefore?.byId?.[viewedBeforeId] !== void 0;
  return { viewedBeforeId, viewedInListBefore, affectedTargets };
}
function clearDeletedSessionView(navigation, sessions, snapshot, deletedIds, options = {}) {
  if (deletedIds.length === 0) return false;
  const listAfter = sessions.list?.getSnapshot?.();
  const hitAfter = deletedIds.some((id) => sessionIsCurrent(listAfter, id, sessions));
  const hitBefore = snapshot.viewedBeforeId !== void 0 && deletedIds.some((id) => snapshot.affectedTargets.has(id));
  if (!hitAfter && !hitBefore) return false;
  if (!hitAfter) {
    const deletedSet = new Set(deletedIds);
    const currentAfter = currentSessionId(listAfter);
    if (currentAfter !== void 0 && currentAfter !== snapshot.viewedBeforeId && !deletedSet.has(currentAfter)) {
      return false;
    }
    if (snapshot.viewedInListBefore === false && snapshot.viewedBeforeId !== void 0 && !sessionIsCurrent(listAfter, snapshot.viewedBeforeId, sessions)) {
      return false;
    }
    const switchedArchived = snapshot.viewedInListBefore !== false && (snapshot.viewedBeforeId === void 0 || !sessionIsCurrent(listAfter, snapshot.viewedBeforeId, sessions)) && options.archivedSessionIds?.some(
      (id) => id !== snapshot.viewedBeforeId && !deletedSet.has(id) && sessionIsCurrent(listAfter, id, sessions)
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
      warn("archive-manager: \u56DE\u9000\u65B0\u5EFA\u4F1A\u8BDD\u5931\u8D25\u3002", error);
      return false;
    }
  };
  if (typeof navigation?.clearMain === "function") {
    try {
      navigation.clearMain();
      return true;
    } catch (error) {
      warn("archive-manager: \u5BBF\u4E3B\u6E05\u7A7A\u4E3B\u89C6\u56FE\u5931\u8D25\u3002", error);
      return tryStartSession();
    }
  }
  if (typeof navigation?.startSession === "function") {
    if (!warnedClearMainFallback.has(warn)) {
      warnedClearMainFallback.add(warn);
      warn("archive-manager: \u5BBF\u4E3B\u672A\u63D0\u4F9B clearMain\uFF0C\u5DF2\u56DE\u9000\u65E0\u53C2 startSession()\u3002");
    }
    return tryStartSession();
  }
  return false;
}
async function openArchivedConversation(actions, sessionId, restore, isActive = () => true) {
  if (restore) {
    if (typeof actions.prepare === "function") await actions.prepare(sessionId);
    if (!isActive()) return;
    await actions.restore(sessionId);
  }
  if (isActive()) await actions.open(sessionId);
}
function allowArchivedNavigation(navigation, sessions, workspaces, { onOpened = () => {
}, beginNavigation, warn = (...args) => console.warn(...args) } = {}) {
  let allowed;
  const methodName = navigation && typeof navigation.clearHiddenCurrent === "function" ? "clearHiddenCurrent" : "clearArchivedCurrent";
  const original = navigation?.[methodName];
  const descriptor = navigation && Object.getOwnPropertyDescriptor(navigation, methodName);
  const viewing = (id) => sessionIsCurrent(sessions.list.getSnapshot(), id, sessions);
  const wrapped = function(...args) {
    if (allowed !== void 0 && viewing(allowed)) {
      const snapshot = workspaces.list.getSnapshot();
      const isDeleting = Array.isArray(snapshot.deletingSessionIds) && snapshot.deletingSessionIds.includes(allowed);
      if (snapshot.archivedSessionIds.includes(allowed) && !isDeleting) {
        return false;
      }
    }
    allowed = void 0;
    return original?.apply(this, args);
  };
  const ownsWrapper = () => navigation && Object.getOwnPropertyDescriptor(navigation, methodName)?.value === wrapped;
  if (navigation && typeof original === "function") {
    try {
      navigation[methodName] = wrapped;
      if (!ownsWrapper()) throw new Error("\u5BFC\u822A\u65B9\u6CD5\u672A\u63A5\u7EB3\u5F52\u6863\u9002\u914D");
    } catch (error) {
      warn("archive-manager: \u65E0\u6CD5\u9002\u914D\u5F52\u6863\u5BFC\u822A\uFF0C\u8BF7\u6062\u590D\u4F1A\u8BDD\u540E\u6253\u5F00\u3002", error);
    }
  }
  return {
    open(id) {
      allowed = id;
      try {
        if (typeof original === "function" && !ownsWrapper() && workspaces.list.getSnapshot().archivedSessionIds.includes(id)) {
          warn("archive-manager: \u5F52\u6863\u5BFC\u822A\u9002\u914D\u4E0D\u53EF\u7528\u6216\u5DF2\u88AB\u66FF\u6362\u3002");
          throw new ArchiveNavigationError("navigationUnavailable");
        }
        beginNavigation?.();
        if (typeof navigation?.openSession !== "function") {
          warn("archive-manager: \u5BBF\u4E3B\u672A\u63D0\u4F9B\u4F1A\u8BDD\u6253\u5F00\u63A5\u53E3\u3002");
          throw new ArchiveNavigationError("navigationUnavailable");
        }
        navigation.openSession(id);
        if (!viewing(id)) {
          warn("archive-manager: \u5BBF\u4E3B\u672A\u4FDD\u7559\u76EE\u6807\u4F1A\u8BDD\u3002", { cleanupAvailable: typeof original === "function" });
          throw new ArchiveNavigationError("sessionNotRetained");
        }
        onOpened();
      } catch (error) {
        allowed = void 0;
        throw error;
      }
    },
    dispose() {
      allowed = void 0;
      if (!navigation || Object.getOwnPropertyDescriptor(navigation, methodName)?.value !== wrapped) return;
      if (descriptor) Object.defineProperty(navigation, methodName, descriptor);
      else delete navigation[methodName];
      original?.call(navigation);
    }
  };
}
export {
  ArchiveNavigationError,
  allowArchivedNavigation,
  captureDeleteViewState,
  clearDeletedSessionView,
  currentSessionId,
  formatArchiveNavigationError,
  openArchivedConversation,
  sessionIsCurrent
};
