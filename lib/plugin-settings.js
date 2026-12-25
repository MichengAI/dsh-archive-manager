const ARCHIVE_MANAGER_SETTINGS_NAMESPACE = "ui-workspace-archive-manager";
const ENTRY_LOCATION_FIELD = "entryLocation";
const SIDEBAR_FAVORITE_STAR_FIELD = "sidebarFavoriteStar";
const ARCHIVE_TOOLS_ENABLED_FIELD = "archiveToolsEnabled";
const ENTRY_LOCATIONS = ["both", "sidebar", "settings"];
const DEFAULT_ENTRY_LOCATION = "settings";
const FAVORITE_STAR_MODES = ["all", "favorites", "none"];
const DEFAULT_FAVORITE_STAR_MODE = "all";
const DEFAULT_ARCHIVE_TOOLS_ENABLED = true;
function normalizeEntryLocation(value) {
  if (value === "both" || value === "sidebar" || value === "settings") return value;
  return DEFAULT_ENTRY_LOCATION;
}
function normalizeFavoriteStarMode(value) {
  if (value === "all" || value === "favorites" || value === "none") return value;
  if (value === false) return "none";
  return DEFAULT_FAVORITE_STAR_MODE;
}
function normalizeArchiveToolsEnabled(value) {
  return value !== false;
}
function normalizeArchiveManagerSettings(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return {
      entryLocation: DEFAULT_ENTRY_LOCATION,
      sidebarFavoriteStar: DEFAULT_FAVORITE_STAR_MODE,
      archiveToolsEnabled: DEFAULT_ARCHIVE_TOOLS_ENABLED
    };
  }
  const item = value;
  const entryLocation = item.entryLocation === "both" || item.entryLocation === "sidebar" || item.entryLocation === "settings" ? item.entryLocation : item.sidebarEntry === true ? "both" : DEFAULT_ENTRY_LOCATION;
  return {
    entryLocation,
    sidebarFavoriteStar: normalizeFavoriteStarMode(item.sidebarFavoriteStar),
    archiveToolsEnabled: normalizeArchiveToolsEnabled(item.archiveToolsEnabled)
  };
}
export {
  ARCHIVE_MANAGER_SETTINGS_NAMESPACE,
  ARCHIVE_TOOLS_ENABLED_FIELD,
  DEFAULT_ARCHIVE_TOOLS_ENABLED,
  DEFAULT_ENTRY_LOCATION,
  DEFAULT_FAVORITE_STAR_MODE,
  ENTRY_LOCATIONS,
  ENTRY_LOCATION_FIELD,
  FAVORITE_STAR_MODES,
  SIDEBAR_FAVORITE_STAR_FIELD,
  normalizeArchiveManagerSettings,
  normalizeArchiveToolsEnabled,
  normalizeEntryLocation,
  normalizeFavoriteStarMode
};
