import { bindArchiveManagerRemote, cleanSessionSpill, createWorkspaceDomainController, installArchiveWorkspace } from "./workspace.js";
import { installSessionLifecycle } from "./session-lifecycle.js";
import { ArchiveService } from "./archive-service.js";
import { installArchiveTools } from "./archive-tools.js";
const inject = ["workspaceRegistry", "sessionPersistence", "typert"];
async function apply(ctx, options) {
  const registry = ctx.workspaceRegistry;
  const domainController = createWorkspaceDomainController(registry, { ownerCtx: ctx });
  const uninstallWorkspace = installArchiveWorkspace(registry, { domainController });
  let alive = true;
  let unbindRemote = () => {
  };
  let stopDeletedSpillCleanup;
  let uninstallLifecycle = () => {
  };
  let stopAgentsFiber;
  let stopServiceFiber;
  let unsubscribeArchiveTools;
  let disposeArchiveService = async () => {
  };
  let storageCtxRef;
  let service;
  let agentCtxRef;
  let stopTools;
  let toolsMounted = false;
  const isToolsEnabled = () => {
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
    stopTools = void 0;
    toolsMounted = false;
    if (typeof disposer !== "function") return;
    try {
      disposer();
    } catch (error) {
      ctx.logger?.warn?.(`archive-manager: failed to dispose archive tools: ${String(error)}`);
    }
  };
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
      stopTools = void 0;
      toolsMounted = false;
      storageCtxRef.logger?.warn?.(`archive-manager: archive tools skipped: ${String(err)}`);
    }
  };
  const runUninstallLifecycle = () => {
    const fn = uninstallLifecycle;
    uninstallLifecycle = () => {
    };
    try {
      fn();
    } catch {
    }
  };
  if (typeof ctx.inject === "function") {
    const agentsFiber = ctx.inject(["agents"], (agentCtx) => {
      const scopedAgentCtx = agentCtx;
      agentCtxRef = scopedAgentCtx;
      uninstallLifecycle = installSessionLifecycle(agentCtx);
      syncArchiveTools();
      return () => {
        if (agentCtxRef === scopedAgentCtx) {
          agentCtxRef = void 0;
          unmountTools();
        }
        runUninstallLifecycle();
      };
    });
    stopAgentsFiber = () => {
      try {
        agentsFiber?.dispose?.();
      } catch {
      }
    };
  } else if (ctx.get?.("agents") || ctx.agents) {
    agentCtxRef = ctx;
    uninstallLifecycle = installSessionLifecycle(ctx);
    syncArchiveTools();
  }
  const mountArchiveService = (hostCtx) => {
    const detachStorage = domainController.attachStorageContext(hostCtx);
    const localService = ArchiveService.createLazy(
      hostCtx
    );
    storageCtxRef = hostCtx;
    service = localService;
    syncArchiveTools();
    let disposePromise;
    return () => {
      if (storageCtxRef === hostCtx) storageCtxRef = void 0;
      if (service === localService) {
        service = void 0;
        unmountTools();
      }
      if (!disposePromise) {
        disposePromise = Promise.all([
          localService.dispose(),
          detachStorage()
        ]).then(() => void 0);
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
      try {
        serviceFiber?.dispose?.();
      } catch {
      }
    };
  }
  if (typeof options?.subscribeArchiveToolsEnabled === "function") {
    const unsub = options.subscribeArchiveToolsEnabled(syncArchiveTools);
    if (typeof unsub === "function") {
      unsubscribeArchiveTools = () => {
        try {
          unsub();
        } catch {
        }
      };
    }
  }
  const dispose = async () => {
    alive = false;
    let workspaceClosing = Promise.resolve();
    try {
      stopDeletedSpillCleanup?.();
      stopDeletedSpillCleanup = void 0;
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
      const unsub = ctx.on(
        "workspace/session-deleted",
        (payload) => {
          const sessionIds = payload?.sessionIds;
          if (!Array.isArray(sessionIds)) return;
          return (async () => {
            for (const id of sessionIds) {
              if (typeof id !== "string" || id.length === 0) continue;
              await cleanSessionSpill(ctx, id);
            }
          })();
        }
      );
      if (typeof unsub === "function") {
        stopDeletedSpillCleanup = () => {
          try {
            unsub();
          } catch {
          }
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
export {
  apply,
  inject
};
