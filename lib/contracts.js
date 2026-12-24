function record(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError("\u53C2\u6570\u5FC5\u987B\u4E3A\u5BF9\u8C61");
  return value;
}
function errorMessage(error) {
  return String(error && typeof error === "object" && "message" in error ? error.message ?? error : error);
}
function errorCode(error) {
  return error && typeof error === "object" && "code" in error ? error.code : void 0;
}
function resolveWorkspaceMainDirectory(registry, workspace, onError) {
  if (!workspace || typeof workspace !== "object") return void 0;
  const rawEnvId = typeof workspace.defaultEnvironmentId === "string" ? workspace.defaultEnvironmentId : typeof workspace.record?.defaultEnvironmentId === "string" ? workspace.record.defaultEnvironmentId : void 0;
  const envId = rawEnvId !== void 0 ? rawEnvId.trim() : "";
  if (envId.length > 0 && typeof registry?.environments?.mainDirectory === "function") {
    try {
      const resolved = registry.environments.mainDirectory(envId);
      if (typeof resolved === "string") {
        const trimmed = resolved.trim();
        if (trimmed.length > 0) return trimmed;
      }
    } catch (error) {
      onError?.(error, envId);
    }
  }
  const legacyPath = typeof workspace.path === "string" ? workspace.path : typeof workspace.record?.path === "string" ? workspace.record.path : void 0;
  if (legacyPath !== void 0) {
    const trimmed = legacyPath.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return void 0;
}
export {
  errorCode,
  errorMessage,
  record,
  resolveWorkspaceMainDirectory
};
