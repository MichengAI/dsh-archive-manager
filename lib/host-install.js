import { bindArchiveManagerRemote, installArchiveWorkspace } from "./workspace.js";
import { installSessionLifecycle } from "./session-lifecycle.js";
import { ArchiveService } from "./archive-service.js";
import { installArchiveTools } from "./archive-tools.js";
const inject = ["workspaceRegistry", "sessionPersistence", "typert"];
async function apply(ctx) {
  const registry = ctx.workspaceRegistry;
  const uninstallWorkspace = installArchiveWorkspace(registry);
  let unbindRemote = () => {
  };
  let uninstallLifecycle = () => {
  };
  let stopToolsFiber;
  let stopServiceFiber;
  let disposeArchiveService = async () => {
  };
  if (typeof ctx.inject === "function") {
    ctx.inject(["agents"], (agentCtx) => {
      uninstallLifecycle = installSessionLifecycle(agentCtx);
      return () => {
        uninstallLifecycle();
      };
    });
  } else if (ctx.get?.("agents") || ctx.agents) {
    uninstallLifecycle = installSessionLifecycle(ctx);
  }
  const mountArchiveService = (hostCtx) => {
    const service = ArchiveService.createLazy(
      hostCtx
    );
    let localTools = () => {
    };
    try {
      if (typeof hostCtx.inject === "function") {
        const toolsFiber = hostCtx.inject(["agents"], (agentCtx) => {
          const stop = installArchiveTools(
            agentCtx,
            service
          );
          localTools = stop;
          return () => {
            stop();
          };
        });
        stopToolsFiber = () => {
          try {
            toolsFiber?.dispose?.();
          } catch {
          }
        };
      } else {
        localTools = installArchiveTools(
          hostCtx,
          service
        );
      }
    } catch (err) {
      hostCtx.logger?.warn?.(`archive-manager: archive tools skipped: ${String(err)}`);
    }
    return async () => {
      try {
        stopToolsFiber?.();
      } catch {
      }
      try {
        localTools();
      } catch {
      }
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
      try {
        serviceFiber?.dispose?.();
      } catch {
      }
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
export {
  apply,
  inject
};
