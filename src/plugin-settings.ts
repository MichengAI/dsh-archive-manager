/**
 * 插件设置契约与纯归一化工具。
 *
 * 自接入 DSH 原生设置体系（`Config` + `ctx.settings` / `configForms`）起，
 * 插件不再读写独立的 `$DSH_HOME/archive-manager/settings.json`，
 * 仅在此模块保留跨宿主与浏览器端共用的枚举常量、类型及默认值规则。
 */

export const ARCHIVE_MANAGER_SETTINGS_NAMESPACE = "ui-workspace-archive-manager";
export const ENTRY_LOCATION_FIELD = "entryLocation";
export const SIDEBAR_FAVORITE_STAR_FIELD = "sidebarFavoriteStar";
export const ARCHIVE_TOOLS_ENABLED_FIELD = "archiveToolsEnabled";

export const ENTRY_LOCATIONS = ["both", "sidebar", "settings"] as const;
export type EntryLocation = (typeof ENTRY_LOCATIONS)[number];
export const DEFAULT_ENTRY_LOCATION: EntryLocation = "settings";

export const FAVORITE_STAR_MODES = ["all", "favorites", "none"] as const;
export type FavoriteStarMode = (typeof FAVORITE_STAR_MODES)[number];
export const DEFAULT_FAVORITE_STAR_MODE: FavoriteStarMode = "all";

export const DEFAULT_ARCHIVE_TOOLS_ENABLED = true;

export interface ArchiveManagerSettings {
  entryLocation: EntryLocation;
  sidebarFavoriteStar: FavoriteStarMode;
  archiveToolsEnabled: boolean;
}

/** 归一化入口展示位置；无效值回退默认 `"settings"`。 */
export function normalizeEntryLocation(value: unknown): EntryLocation {
  if (value === "both" || value === "sidebar" || value === "settings") return value;
  return DEFAULT_ENTRY_LOCATION;
}

/** 归一化侧栏收藏星标模式，兼容历史布尔值。 */
export function normalizeFavoriteStarMode(value: unknown): FavoriteStarMode {
  if (value === "all" || value === "favorites" || value === "none") return value;
  if (value === false) return "none";
  return DEFAULT_FAVORITE_STAR_MODE;
}

/** 归一化归档对话工具总开关；仅显式 `false` 返回 `false`，其余回退默认 `true`。 */
export function normalizeArchiveToolsEnabled(value: unknown): boolean {
  return value !== false;
}

/** 将任意配置对象归一化为完整设置结构。 */
export function normalizeArchiveManagerSettings(value: unknown): ArchiveManagerSettings {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return {
      entryLocation: DEFAULT_ENTRY_LOCATION,
      sidebarFavoriteStar: DEFAULT_FAVORITE_STAR_MODE,
      archiveToolsEnabled: DEFAULT_ARCHIVE_TOOLS_ENABLED,
    };
  }
  const item = value as Record<string, unknown>;
  const entryLocation =
    item.entryLocation === "both" || item.entryLocation === "sidebar" || item.entryLocation === "settings"
      ? item.entryLocation
      : item.sidebarEntry === true
        ? "both"
        : DEFAULT_ENTRY_LOCATION;
  return {
    entryLocation,
    sidebarFavoriteStar: normalizeFavoriteStarMode(item.sidebarFavoriteStar),
    archiveToolsEnabled: normalizeArchiveToolsEnabled(item.archiveToolsEnabled),
  };
}
