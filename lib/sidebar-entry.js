import * as React from "react";
import { IconArchiveOutlineMedium, SegmentedControl, Switch } from "@deepseek-ai/dsh-client-ui-primitives";
import {
  ARCHIVE_MANAGER_SETTINGS_NAMESPACE,
  ARCHIVE_TOOLS_ENABLED_FIELD,
  DEFAULT_ARCHIVE_TOOLS_ENABLED,
  DEFAULT_ENTRY_LOCATION,
  DEFAULT_FAVORITE_STAR_MODE,
  ENTRY_LOCATION_FIELD,
  SIDEBAR_FAVORITE_STAR_FIELD,
  normalizeArchiveToolsEnabled,
  normalizeEntryLocation,
  normalizeFavoriteStarMode
} from "./plugin-settings.js";
const h = React.createElement;
const BUNDLE_KEY = "@michengai/dsh-archive-manager";
const SIDEBAR_PANEL_ID = "archived-sessions";
const SIDEBAR_PANEL_ORDER = 4;
const SIDEBAR_ENTRY_STYLE_ID = "dsham-sidebar-entry-style";
const sidebarEntryCss = `
.dsham_mainPanel{box-sizing:border-box;height:100%;min-height:0;overflow-y:auto;display:flex;flex-direction:column;align-items:center;padding:28px clamp(24px,4vw,48px) 48px}
.dsham_mainPanel>*{width:100%;max-width:960px}
.dsham_bundle_row{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:12px 0;border-bottom:0.5px solid var(--dsw-alias-border-l2)}
.dsham_bundle_label_box{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1;text-align:left}
.dsham_bundle_title{font-size:13px;font-weight:500;line-height:20px;color:var(--dsw-alias-label-primary)}
.dsham_bundle_desc{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.dsham_bundle_error{font-size:12px;line-height:16px;color:var(--dsw-alias-state-error-primary,#ef4444);margin-top:2px}
`;
function ensureSidebarEntryStyle() {
  if (typeof document === "undefined" || typeof document.getElementById !== "function") return;
  if (document.getElementById(SIDEBAR_ENTRY_STYLE_ID) !== null) return;
  if (typeof document.createElement !== "function") return;
  const style = document.createElement("style");
  style.id = SIDEBAR_ENTRY_STYLE_ID;
  style.textContent = sidebarEntryCss;
  (document.head ?? document.documentElement)?.appendChild?.(style);
}
function ArchiveSidebarIcon(props) {
  const size = props && typeof props.size === "number" ? props.size : 16;
  return h(IconArchiveOutlineMedium, { size });
}
function ArchiveBundleConfigCard(props) {
  ensureSidebarEntryStyle();
  const {
    t,
    location: propLocation,
    onLocationChange,
    errorMessage,
    favoriteStarErrorMessage,
    enabled = false,
    onToggle,
    disabled,
    sidebarFavoriteStarEnabled = true,
    onToggleSidebarFavoriteStar,
    sidebarFavoriteStarDisabled,
    sidebarFavoriteStarMode: propStarMode,
    onSidebarFavoriteStarModeChange,
    archiveToolsEnabled = DEFAULT_ARCHIVE_TOOLS_ENABLED,
    onToggleArchiveTools,
    archiveToolsDisabled,
    archiveToolsErrorMessage
  } = props;
  const effectiveLocation = propLocation ?? (enabled ? "both" : "settings");
  const effectiveStarMode = propStarMode ?? (sidebarFavoriteStarEnabled === false ? "none" : "all");
  const handleLocationChange = (next) => {
    if (next === "both" || next === "sidebar" || next === "settings") {
      if (typeof onLocationChange === "function") {
        onLocationChange(next);
      } else if (typeof onToggle === "function") {
        onToggle(next !== "settings");
      }
    }
  };
  const handleStarModeChange = (next) => {
    if (next === "all" || next === "favorites" || next === "none") {
      if (typeof onSidebarFavoriteStarModeChange === "function") {
        onSidebarFavoriteStarModeChange(next);
      } else if (typeof onToggleSidebarFavoriteStar === "function") {
        onToggleSidebarFavoriteStar(next !== "none");
      }
    }
  };
  const rows = [
    h(
      "div",
      { key: "entry-location", className: "dsham_bundle_row" },
      h(
        "div",
        { className: "dsham_bundle_label_box" },
        h("span", { className: "dsham_bundle_title" }, t("entry.location.title")),
        h("span", { className: "dsham_bundle_desc" }, t("entry.location.desc")),
        errorMessage ? h("span", { className: "dsham_bundle_error", role: "alert" }, errorMessage) : null
      ),
      h(SegmentedControl, {
        id: "dsham-bundle-entry-location",
        value: effectiveLocation,
        onChange: handleLocationChange,
        label: t("entry.location.title"),
        disabled,
        options: [
          { value: "both", label: t("entry.location.both") },
          { value: "sidebar", label: t("entry.location.sidebar") },
          { value: "settings", label: t("entry.location.settings") }
        ]
      })
    )
  ];
  if (typeof onSidebarFavoriteStarModeChange === "function" || typeof onToggleSidebarFavoriteStar === "function") {
    rows.push(
      h(
        "div",
        { key: "sidebar-favorite-star", className: "dsham_bundle_row" },
        h(
          "div",
          { className: "dsham_bundle_label_box" },
          h("span", { className: "dsham_bundle_title" }, t("sidebar.favoriteStar.title")),
          h("span", { className: "dsham_bundle_desc" }, t("sidebar.favoriteStar.desc")),
          favoriteStarErrorMessage ? h("span", { className: "dsham_bundle_error", role: "alert" }, favoriteStarErrorMessage) : null
        ),
        h(SegmentedControl, {
          id: "dsham-bundle-favorite-star-mode",
          value: effectiveStarMode,
          onChange: handleStarModeChange,
          label: t("sidebar.favoriteStar.title"),
          disabled: sidebarFavoriteStarDisabled ?? disabled,
          options: [
            { value: "all", label: t("sidebar.favoriteStar.all") },
            { value: "favorites", label: t("sidebar.favoriteStar.favorites") },
            { value: "none", label: t("sidebar.favoriteStar.none") }
          ]
        })
      )
    );
  }
  if (typeof onToggleArchiveTools === "function") {
    rows.push(
      h(
        "div",
        { key: "archive-tools-enabled", className: "dsham_bundle_row" },
        h(
          "div",
          { className: "dsham_bundle_label_box" },
          h("span", { className: "dsham_bundle_title" }, t("archiveTools.enabled.title")),
          h("span", { className: "dsham_bundle_desc" }, t("archiveTools.enabled.desc")),
          archiveToolsErrorMessage ? h("span", { className: "dsham_bundle_error", role: "alert" }, archiveToolsErrorMessage) : null
        ),
        h(Switch, {
          checked: archiveToolsEnabled ?? DEFAULT_ARCHIVE_TOOLS_ENABLED,
          onChange: onToggleArchiveTools,
          label: t("archiveTools.enabled.title"),
          disabled: archiveToolsDisabled ?? disabled
        })
      )
    );
  }
  return h(React.Fragment, null, rows);
}
function ArchiveBundleConfigCardWrapper(props) {
  const [location, setLocation] = React.useState(props.getLocation);
  const resolveInitialStarMode = () => {
    if (props.getSidebarFavoriteStarMode) return props.getSidebarFavoriteStarMode();
    if (props.getSidebarFavoriteStarEnabled) return props.getSidebarFavoriteStarEnabled() ? "all" : "none";
    return "all";
  };
  const resolveInitialArchiveToolsEnabled = () => typeof props.getArchiveToolsEnabled === "function" ? props.getArchiveToolsEnabled() : DEFAULT_ARCHIVE_TOOLS_ENABLED;
  const resolveWritable = () => typeof props.isWritable === "function" ? props.isWritable() : true;
  const [sidebarFavoriteStarMode, setSidebarFavoriteStarMode] = React.useState(resolveInitialStarMode);
  const [archiveToolsEnabled, setArchiveToolsEnabled] = React.useState(resolveInitialArchiveToolsEnabled);
  const [writable, setWritable] = React.useState(resolveWritable);
  const [saveError, setSaveError] = React.useState(null);
  const [favoriteStarError, setFavoriteStarError] = React.useState(null);
  const [archiveToolsError, setArchiveToolsError] = React.useState(null);
  const [savingLocation, setSavingLocation] = React.useState(false);
  const [savingFavoriteStar, setSavingFavoriteStar] = React.useState(false);
  const [savingArchiveTools, setSavingArchiveTools] = React.useState(false);
  React.useEffect(() => {
    const syncState = () => {
      setLocation(props.getLocation());
      setWritable(typeof props.isWritable === "function" ? props.isWritable() : true);
      if (props.getSidebarFavoriteStarMode) {
        setSidebarFavoriteStarMode(props.getSidebarFavoriteStarMode());
      } else if (props.getSidebarFavoriteStarEnabled) {
        setSidebarFavoriteStarMode(props.getSidebarFavoriteStarEnabled() ? "all" : "none");
      }
      if (props.getArchiveToolsEnabled) {
        setArchiveToolsEnabled(props.getArchiveToolsEnabled());
      }
    };
    syncState();
    return props.subscribe(syncState);
  }, [props]);
  const onLocationChange = (next) => {
    setSavingLocation(true);
    setSaveError(null);
    setLocation(next);
    props.setLocation(next).catch((err) => {
      console.error("archive-manager: setLocation failed:", err);
      setLocation(props.getLocation());
      setSaveError(props.t("entry.location.saveFailed") || "\u4FDD\u5B58\u5165\u53E3\u8BBE\u7F6E\u5931\u8D25\uFF0C\u8BF7\u68C0\u67E5\u7F51\u7EDC\u6216\u91CD\u542F\u5BBF\u4E3B\u8FDB\u7A0B");
    }).finally(() => {
      setSavingLocation(false);
    });
  };
  const onSidebarFavoriteStarModeChange = props.setSidebarFavoriteStarMode || props.setSidebarFavoriteStar ? (next) => {
    setSavingFavoriteStar(true);
    setFavoriteStarError(null);
    setSidebarFavoriteStarMode(next);
    const savePromise = props.setSidebarFavoriteStarMode ? props.setSidebarFavoriteStarMode(next) : props.setSidebarFavoriteStar(next !== "none");
    savePromise.catch((err) => {
      console.error("archive-manager: setSidebarFavoriteStarMode failed:", err);
      setSidebarFavoriteStarMode(resolveInitialStarMode());
      setFavoriteStarError(props.t("sidebar.favoriteStar.saveFailed") || "\u4FDD\u5B58\u6536\u85CF\u661F\u6807\u8BBE\u7F6E\u5931\u8D25\uFF0C\u8BF7\u68C0\u67E5\u7F51\u7EDC\u6216\u91CD\u542F\u5BBF\u4E3B\u8FDB\u7A0B");
    }).finally(() => {
      setSavingFavoriteStar(false);
    });
  } : void 0;
  const onToggleArchiveTools = props.setArchiveToolsEnabled ? (next) => {
    setSavingArchiveTools(true);
    setArchiveToolsError(null);
    setArchiveToolsEnabled(next);
    props.setArchiveToolsEnabled(next).catch((err) => {
      console.error("archive-manager: setArchiveToolsEnabled failed:", err);
      setArchiveToolsEnabled(resolveInitialArchiveToolsEnabled());
      setArchiveToolsError(props.t("archiveTools.enabled.saveFailed") || "\u4FDD\u5B58\u5F52\u6863\u5DE5\u5177\u5F00\u5173\u5931\u8D25\uFF0C\u8BF7\u68C0\u67E5\u7F51\u7EDC\u6216\u91CD\u542F\u5BBF\u4E3B\u8FDB\u7A0B");
    }).finally(() => {
      setSavingArchiveTools(false);
    });
  } : void 0;
  return h(ArchiveBundleConfigCard, {
    t: props.t,
    location,
    errorMessage: saveError,
    favoriteStarErrorMessage: favoriteStarError,
    disabled: savingLocation || !writable,
    onLocationChange,
    sidebarFavoriteStarMode,
    sidebarFavoriteStarEnabled: sidebarFavoriteStarMode !== "none",
    sidebarFavoriteStarDisabled: savingFavoriteStar || !writable,
    onSidebarFavoriteStarModeChange,
    onToggleSidebarFavoriteStar: onSidebarFavoriteStarModeChange ? (enabled) => onSidebarFavoriteStarModeChange(enabled ? "all" : "none") : void 0,
    archiveToolsEnabled,
    archiveToolsDisabled: savingArchiveTools || !writable,
    archiveToolsErrorMessage: archiveToolsError,
    onToggleArchiveTools
  });
}
function setupSidebarEntry(ctx, options) {
  ensureSidebarEntryStyle();
  if (!ctx.locale) {
    return {
      getLocation: () => DEFAULT_ENTRY_LOCATION,
      setLocation: async () => DEFAULT_ENTRY_LOCATION,
      isSettingsSectionEnabled: () => true,
      isEnabled: () => false,
      isSupported: () => false,
      setEnabled: async () => false,
      isSidebarFavoriteStarEnabled: () => true,
      setSidebarFavoriteStar: async () => false,
      getSidebarFavoriteStarMode: () => DEFAULT_FAVORITE_STAR_MODE,
      setSidebarFavoriteStarMode: async () => DEFAULT_FAVORITE_STAR_MODE,
      getArchiveToolsEnabled: () => DEFAULT_ARCHIVE_TOOLS_ENABLED,
      setArchiveToolsEnabled: async () => DEFAULT_ARCHIVE_TOOLS_ENABLED,
      destroy: () => {
      }
    };
  }
  const { renderPanel, ns } = options;
  const settingsNamespace = options.settingsNamespace ?? ARCHIVE_MANAGER_SETTINGS_NAMESPACE;
  let entryLocation = DEFAULT_ENTRY_LOCATION;
  let sidebarFavoriteStarMode = DEFAULT_FAVORITE_STAR_MODE;
  let archiveToolsEnabled = DEFAULT_ARCHIVE_TOOLS_ENABLED;
  let sidebarSupported = false;
  let mainSupported = false;
  let offPanel = null;
  let offRow = null;
  let epoch = 0;
  let favoriteStarEpoch = 0;
  let archiveToolsEpoch = 0;
  let destroyed = false;
  let layoutService;
  let attachedForms;
  let activeForm;
  let unsubscribeForm = null;
  let configFormsInjectDisposer = null;
  let configFormsServiceDisposer = null;
  let layoutInjectDisposer = null;
  let pendingLocationWrites = 0;
  let pendingStarWrites = 0;
  let pendingArchiveToolsWrites = 0;
  const listeners = /* @__PURE__ */ new Set();
  const isSidebarEnabled = () => entryLocation === "both" || entryLocation === "sidebar";
  const isSettingsSectionEnabled = () => entryLocation === "both" || entryLocation === "settings";
  const isFormWritable = () => {
    if (!activeForm) return false;
    const snap = activeForm.getSnapshot();
    return snap.status === "ready" && snap.writable;
  };
  const notify = () => {
    if (destroyed) return;
    for (const listener of listeners) {
      try {
        listener();
      } catch {
      }
    }
  };
  const mountMain = () => {
    if (destroyed || !mainSupported || !isSidebarEnabled() || offPanel) return;
    const res = ctx.slots.register({
      name: "main",
      key: SIDEBAR_PANEL_ID,
      locale: ns,
      inject: () => {
        const extra = typeof options.injectProps === "function" ? options.injectProps() : {};
        return Object.assign({ t: ctx.locale?.bind ? ctx.locale.bind(ns) : void 0 }, extra);
      }
    }, (ownerProps) => h("div", { className: "dsham_mainPanel" }, renderPanel(ownerProps)));
    offPanel = typeof res === "function" ? res : () => {
    };
  };
  const unmountMain = () => {
    if (offPanel) {
      try {
        offPanel();
      } catch {
      }
      offPanel = null;
    }
  };
  const mountRow = () => {
    if (destroyed || !sidebarSupported || !isSidebarEnabled() || offRow) return;
    const res = ctx.slots.register({
      name: "sidebar.panellist",
      id: SIDEBAR_PANEL_ID,
      order: SIDEBAR_PANEL_ORDER,
      label: () => ctx.locale.bind(ns)("archives.title"),
      locale: ns
    }, (ownerProps) => ArchiveSidebarIcon(ownerProps && typeof ownerProps === "object" && "size" in ownerProps ? ownerProps : void 0));
    offRow = typeof res === "function" ? res : () => {
    };
  };
  const unmountRow = () => {
    if (offRow) {
      try {
        offRow();
      } catch {
      }
      offRow = null;
    }
  };
  const sync = () => {
    if (destroyed) return;
    if (isSidebarEnabled()) {
      mountMain();
      mountRow();
    } else {
      if (layoutService?.panelInfo && typeof layoutService.selectPanel === "function") {
        try {
          if (layoutService.panelInfo.getSnapshot().activePanelId === SIDEBAR_PANEL_ID) {
            layoutService.selectPanel(null);
          }
        } catch {
        }
      }
      unmountRow();
      unmountMain();
    }
  };
  const emitLocationChange = (next) => {
    if (typeof options.onLocationChange === "function") {
      try {
        options.onLocationChange(next);
      } catch {
      }
    }
  };
  const emitStarModeChange = (next) => {
    if (typeof options.onSidebarFavoriteStarModeChange === "function") {
      try {
        options.onSidebarFavoriteStarModeChange(next);
      } catch {
      }
    } else if (typeof options.onSidebarFavoriteStarChange === "function") {
      try {
        options.onSidebarFavoriteStarChange(next !== "none");
      } catch {
      }
    }
  };
  const adoptSnapshot = (snap) => {
    if (destroyed) return;
    if (snap.status === "ready" && snap.value) {
      if (pendingLocationWrites === 0) {
        const nextLocation = normalizeEntryLocation(snap.value.entryLocation);
        if (nextLocation !== entryLocation) {
          entryLocation = nextLocation;
          sync();
          emitLocationChange(entryLocation);
        }
      }
      if (pendingStarWrites === 0) {
        const nextStarMode = normalizeFavoriteStarMode(snap.value.sidebarFavoriteStar);
        if (nextStarMode !== sidebarFavoriteStarMode) {
          sidebarFavoriteStarMode = nextStarMode;
          emitStarModeChange(sidebarFavoriteStarMode);
        }
      }
      if (pendingArchiveToolsWrites === 0) {
        const nextArchiveToolsEnabled = normalizeArchiveToolsEnabled(snap.value.archiveToolsEnabled);
        if (nextArchiveToolsEnabled !== archiveToolsEnabled) {
          archiveToolsEnabled = nextArchiveToolsEnabled;
        }
      }
    }
    notify();
  };
  const releaseCurrentForm = () => {
    if (unsubscribeForm) {
      try {
        unsubscribeForm();
      } catch {
      }
      unsubscribeForm = null;
    }
    attachedForms = void 0;
    activeForm = void 0;
    notify();
  };
  const attachConfigForms = (forms) => {
    if (destroyed || !forms || typeof forms.get !== "function") return () => {
    };
    let form;
    try {
      form = forms.get(settingsNamespace);
    } catch {
      releaseCurrentForm();
      return () => {
      };
    }
    if (!form || typeof form.getSnapshot !== "function" || typeof form.subscribe !== "function") {
      releaseCurrentForm();
      return () => {
      };
    }
    const release = () => {
      if (activeForm !== form) return;
      releaseCurrentForm();
    };
    if (attachedForms === forms && activeForm === form) return release;
    if (unsubscribeForm) {
      try {
        unsubscribeForm();
      } catch {
      }
      unsubscribeForm = null;
    }
    attachedForms = forms;
    activeForm = form;
    try {
      unsubscribeForm = form.subscribe(() => {
        adoptSnapshot(form.getSnapshot());
      });
      adoptSnapshot(form.getSnapshot());
    } catch {
      releaseCurrentForm();
      return () => {
      };
    }
    return release;
  };
  const requireWritableForm = () => {
    if (!activeForm) throw new Error("archive-manager: settings form is unavailable");
    const snap = activeForm.getSnapshot();
    if (snap.status !== "ready" || !snap.writable) {
      throw new Error("archive-manager: settings form is read-only or not ready");
    }
    return activeForm;
  };
  const setLocation = async (next) => {
    if (destroyed) return entryLocation;
    const form = requireWritableForm();
    const currentEpoch = ++epoch;
    const previous = entryLocation;
    pendingLocationWrites++;
    entryLocation = next;
    sync();
    notify();
    emitLocationChange(next);
    try {
      const accepted = await form.set(ENTRY_LOCATION_FIELD, next);
      if (!accepted) {
        throw new Error("archive-manager: host rejected entryLocation update");
      }
      return entryLocation;
    } catch (err) {
      if (!destroyed && currentEpoch === epoch) {
        const latest = activeForm?.getSnapshot();
        entryLocation = latest?.status === "ready" && latest.value ? normalizeEntryLocation(latest.value.entryLocation) : previous;
        sync();
        notify();
        emitLocationChange(entryLocation);
      }
      throw err;
    } finally {
      pendingLocationWrites = Math.max(0, pendingLocationWrites - 1);
      if (!destroyed && pendingLocationWrites === 0 && activeForm) {
        adoptSnapshot(activeForm.getSnapshot());
      }
    }
  };
  const setEnabled = async (next) => {
    await setLocation(next ? "both" : "settings");
    return isSidebarEnabled();
  };
  const setSidebarFavoriteStarMode = async (next) => {
    if (destroyed) return sidebarFavoriteStarMode;
    const form = requireWritableForm();
    const currentEpoch = ++favoriteStarEpoch;
    const previous = sidebarFavoriteStarMode;
    pendingStarWrites++;
    sidebarFavoriteStarMode = next;
    notify();
    emitStarModeChange(next);
    try {
      const accepted = await form.set(SIDEBAR_FAVORITE_STAR_FIELD, next);
      if (!accepted) {
        throw new Error("archive-manager: host rejected sidebarFavoriteStar update");
      }
      return sidebarFavoriteStarMode;
    } catch (err) {
      if (!destroyed && currentEpoch === favoriteStarEpoch) {
        const latest = activeForm?.getSnapshot();
        sidebarFavoriteStarMode = latest?.status === "ready" && latest.value ? normalizeFavoriteStarMode(latest.value.sidebarFavoriteStar) : previous;
        notify();
        emitStarModeChange(sidebarFavoriteStarMode);
      }
      throw err;
    } finally {
      pendingStarWrites = Math.max(0, pendingStarWrites - 1);
      if (!destroyed && pendingStarWrites === 0 && activeForm) {
        adoptSnapshot(activeForm.getSnapshot());
      }
    }
  };
  const setSidebarFavoriteStar = async (next) => {
    const res = await setSidebarFavoriteStarMode(next ? "all" : "none");
    return res !== "none";
  };
  const setArchiveToolsEnabled = async (next) => {
    if (destroyed) return archiveToolsEnabled;
    const form = requireWritableForm();
    const currentEpoch = ++archiveToolsEpoch;
    const previous = archiveToolsEnabled;
    pendingArchiveToolsWrites++;
    archiveToolsEnabled = next;
    notify();
    try {
      const accepted = await form.set(ARCHIVE_TOOLS_ENABLED_FIELD, next);
      if (!accepted) {
        throw new Error("archive-manager: host rejected archiveToolsEnabled update");
      }
      return archiveToolsEnabled;
    } catch (err) {
      if (!destroyed && currentEpoch === archiveToolsEpoch) {
        const latest = activeForm?.getSnapshot();
        archiveToolsEnabled = latest?.status === "ready" && latest.value ? normalizeArchiveToolsEnabled(latest.value.archiveToolsEnabled) : previous;
        notify();
      }
      throw err;
    } finally {
      pendingArchiveToolsWrites = Math.max(0, pendingArchiveToolsWrites - 1);
      if (!destroyed && pendingArchiveToolsWrites === 0 && activeForm) {
        adoptSnapshot(activeForm.getSnapshot());
      }
    }
  };
  const safeGetConfigForms = () => {
    if (options.configForms) return options.configForms;
    if (typeof ctx.get !== "function") return void 0;
    try {
      return ctx.get("configForms");
    } catch {
      return void 0;
    }
  };
  const initialForms = safeGetConfigForms();
  if (initialForms) {
    attachConfigForms(initialForms);
  }
  const hostCtx = ctx;
  if (typeof hostCtx.inject === "function") {
    const layoutHandle = hostCtx.inject(["layout"], (scoped) => {
      if (!destroyed && scoped.layout) layoutService = scoped.layout;
    });
    if (layoutHandle && typeof layoutHandle.dispose === "function") {
      layoutInjectDisposer = () => {
        try {
          layoutHandle.dispose();
        } catch {
        }
      };
    }
    const formsHandle = hostCtx.inject(["configForms"], (scoped) => {
      if (destroyed || !scoped.configForms) return;
      return attachConfigForms(scoped.configForms);
    });
    if (formsHandle && typeof formsHandle.dispose === "function") {
      configFormsInjectDisposer = () => {
        try {
          formsHandle.dispose();
        } catch {
        }
      };
    }
  } else if (typeof hostCtx.on === "function") {
    configFormsServiceDisposer = hostCtx.on("internal/service", (name) => {
      if (destroyed || name !== "configForms") return;
      const latestForms = safeGetConfigForms();
      if (latestForms) attachConfigForms(latestForms);
      else releaseCurrentForm();
    });
  }
  ctx.slots.inject("main", () => {
    if (destroyed) return;
    mainSupported = true;
    mountMain();
    return () => {
      mainSupported = false;
      unmountMain();
    };
  });
  ctx.slots.inject("sidebar.panellist", () => {
    if (destroyed) return;
    sidebarSupported = true;
    mountRow();
    return () => {
      sidebarSupported = false;
      unmountRow();
    };
  });
  ctx.slots.inject("plugins.bundle.config", () => {
    if (destroyed) return;
    return ctx.slots.register({
      name: "plugins.bundle.config",
      key: BUNDLE_KEY,
      locale: ns
    }, (ownerProps) => {
      if (ownerProps && ownerProps.view === "summary") return null;
      return h(ArchiveBundleConfigCardWrapper, {
        t: ctx.locale.bind(ns),
        getLocation: () => entryLocation,
        setLocation,
        getEnabled: () => isSidebarEnabled(),
        setSidebar: setEnabled,
        getSidebarFavoriteStarEnabled: () => sidebarFavoriteStarMode !== "none",
        setSidebarFavoriteStar,
        getSidebarFavoriteStarMode: () => sidebarFavoriteStarMode,
        setSidebarFavoriteStarMode,
        getArchiveToolsEnabled: () => archiveToolsEnabled,
        setArchiveToolsEnabled,
        isWritable: () => isFormWritable(),
        subscribe: (fn) => {
          listeners.add(fn);
          return () => {
            listeners.delete(fn);
          };
        }
      });
    });
  });
  return {
    getLocation: () => entryLocation,
    setLocation,
    isSettingsSectionEnabled,
    isEnabled: () => isSidebarEnabled(),
    isSupported: () => sidebarSupported,
    setEnabled,
    isSidebarFavoriteStarEnabled: () => sidebarFavoriteStarMode !== "none",
    setSidebarFavoriteStar,
    getSidebarFavoriteStarMode: () => sidebarFavoriteStarMode,
    setSidebarFavoriteStarMode,
    getArchiveToolsEnabled: () => archiveToolsEnabled,
    setArchiveToolsEnabled,
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      epoch++;
      favoriteStarEpoch++;
      archiveToolsEpoch++;
      if (unsubscribeForm) {
        try {
          unsubscribeForm();
        } catch {
        }
        unsubscribeForm = null;
      }
      if (configFormsInjectDisposer) {
        configFormsInjectDisposer();
        configFormsInjectDisposer = null;
      }
      if (configFormsServiceDisposer) {
        try {
          configFormsServiceDisposer();
        } catch {
        }
        configFormsServiceDisposer = null;
      }
      if (layoutInjectDisposer) {
        layoutInjectDisposer();
        layoutInjectDisposer = null;
      }
      attachedForms = void 0;
      activeForm = void 0;
      layoutService = void 0;
      listeners.clear();
      unmountRow();
      unmountMain();
    }
  };
}
export {
  ArchiveBundleConfigCard,
  ArchiveBundleConfigCardWrapper,
  ArchiveSidebarIcon,
  BUNDLE_KEY,
  SIDEBAR_ENTRY_STYLE_ID,
  SIDEBAR_PANEL_ID,
  SIDEBAR_PANEL_ORDER,
  ensureSidebarEntryStyle,
  setupSidebarEntry,
  sidebarEntryCss
};
