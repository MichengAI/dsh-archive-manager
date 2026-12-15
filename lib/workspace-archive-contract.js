import { record } from "./contracts.js";
function checkedString(value, field, maxLength = 4096) {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return value;
}
function parseNonNegInt(value, field) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new TypeError(`${field} must be a non-negative integer`);
  }
  return value;
}
const workspaceArchiveInputSchema = {
  parse(input) {
    const val = record(input);
    return { workspaceId: checkedString(val.workspaceId, "workspaceId", 1024) };
  }
};
const archivedWorkspacesStateSchema = {
  parse(input) {
    const val = record(input);
    if (!Array.isArray(val.archivedWorkspaces) || val.archivedWorkspaces.length > 1e5) {
      throw new TypeError("archivedWorkspaces must be an array");
    }
    const seen = /* @__PURE__ */ new Set();
    const archivedWorkspaces = [];
    for (const entry of val.archivedWorkspaces) {
      const row = record(entry);
      const workspaceId = checkedString(row.workspaceId, "workspaceId", 1024);
      if (typeof row.archivedAt !== "number" || !Number.isFinite(row.archivedAt) || row.archivedAt < 0) {
        throw new TypeError("archivedAt must be a non-negative finite number");
      }
      if (seen.has(workspaceId)) continue;
      seen.add(workspaceId);
      archivedWorkspaces.push({ workspaceId, archivedAt: row.archivedAt });
    }
    return { archivedWorkspaces };
  },
  safeParse(input) {
    try {
      return { success: true, data: this.parse(input) };
    } catch (error) {
      return { success: false, error };
    }
  }
};
const reattachableWorkspaceGroupSchema = {
  parse(input) {
    const val = record(input);
    const workspaceId = checkedString(val.workspaceId, "workspaceId", 1024);
    const cwd = checkedString(val.cwd, "cwd");
    const title = checkedString(val.title, "title");
    if (typeof val.hasActive !== "boolean") {
      throw new TypeError("hasActive must be a boolean");
    }
    const unarchivedCount = parseNonNegInt(val.unarchivedCount, "unarchivedCount");
    const archivedCount = parseNonNegInt(val.archivedCount, "archivedCount");
    const hiddenCount = parseNonNegInt(val.hiddenCount, "hiddenCount");
    const totalCount = parseNonNegInt(val.totalCount, "totalCount");
    if (typeof val.totalSizeBytes !== "number" || !Number.isFinite(val.totalSizeBytes) || val.totalSizeBytes < 0) {
      throw new TypeError("totalSizeBytes must be a non-negative finite number");
    }
    return {
      workspaceId,
      cwd,
      title,
      unarchivedCount,
      archivedCount,
      hiddenCount,
      totalCount,
      hasActive: val.hasActive,
      totalSizeBytes: val.totalSizeBytes
    };
  }
};
const reattachableWorkspacesDiagnosisSchema = {
  parse(input) {
    const val = record(input);
    if (!Array.isArray(val.items)) {
      throw new TypeError("items must be an array");
    }
    const count = parseNonNegInt(val.count, "count");
    const totalSessions = parseNonNegInt(val.totalSessions, "totalSessions");
    if (count !== val.items.length) {
      throw new TypeError("reattachable workspace diagnosis count mismatch");
    }
    return {
      count,
      totalSessions,
      items: val.items.map((item) => reattachableWorkspaceGroupSchema.parse(item))
    };
  }
};
const restoreWorkspaceHistoryInputSchema = {
  parse(input) {
    const val = record(input);
    return { cwd: checkedString(val.cwd, "cwd") };
  }
};
const restoreWorkspaceHistoryResultSchema = {
  parse(input) {
    const val = record(input);
    const workspaceId = checkedString(val.workspaceId, "workspaceId", 1024);
    if (typeof val.created !== "boolean" || typeof val.unarchivedWorkspace !== "boolean") {
      throw new TypeError("created and unarchivedWorkspace must be booleans");
    }
    for (const key of ["restoredSessionIds", "skippedSessionIds"]) {
      if (!Array.isArray(val[key]) || val[key].some((id) => typeof id !== "string")) {
        throw new TypeError(`${key} must be a string array`);
      }
    }
    if (val.failedSessionIds !== void 0 && (!Array.isArray(val.failedSessionIds) || val.failedSessionIds.some((id) => typeof id !== "string"))) {
      throw new TypeError("failedSessionIds must be a string array");
    }
    return {
      workspaceId,
      created: val.created,
      unarchivedWorkspace: val.unarchivedWorkspace,
      restoredSessionIds: [...val.restoredSessionIds],
      skippedSessionIds: [...val.skippedSessionIds],
      failedSessionIds: Array.isArray(val.failedSessionIds) ? [...val.failedSessionIds] : []
    };
  }
};
function workspaceArchiveInvocations() {
  const codec = (name, schema) => ({
    mode: "strict",
    typeSymbol: `@michengai/dsh-archive-manager/types#${name}`,
    create: () => schema,
    schema
  });
  return [
    {
      method: "archivedWorkspaces",
      parameters: [],
      result: codec("ArchivedWorkspacesState", archivedWorkspacesStateSchema)
    },
    {
      method: "archiveWorkspace",
      parameters: [
        {
          name: "input",
          wire: "input",
          source: "json",
          codec: codec("WorkspaceArchiveInput", workspaceArchiveInputSchema)
        }
      ],
      result: codec("ArchivedWorkspacesState", archivedWorkspacesStateSchema)
    },
    {
      method: "unarchiveWorkspace",
      parameters: [
        {
          name: "input",
          wire: "input",
          source: "json",
          codec: codec("WorkspaceArchiveInput", workspaceArchiveInputSchema)
        }
      ],
      result: codec("ArchivedWorkspacesState", archivedWorkspacesStateSchema)
    },
    {
      method: "diagnoseReattachableWorkspaces",
      parameters: [],
      result: codec("ReattachableWorkspacesDiagnosis", reattachableWorkspacesDiagnosisSchema)
    },
    {
      method: "restoreWorkspaceHistory",
      parameters: [
        {
          name: "input",
          wire: "input",
          source: "json",
          codec: codec("RestoreWorkspaceHistoryInput", restoreWorkspaceHistoryInputSchema)
        }
      ],
      result: codec("RestoreWorkspaceHistoryResult", restoreWorkspaceHistoryResultSchema)
    }
  ].map(({ method, ...rest }) => ({
    id: `@michengai/dsh-archive-manager#workspaceRegistry/${method}`,
    service: "workspaceRegistry",
    namespace: "workspaceRegistry",
    method,
    invocation: { kind: "direct" },
    ...rest,
    sourceLocation: { file: "@michengai/dsh-archive-manager/lib/workspace.js", line: 1, column: 1 }
  }));
}
export {
  archivedWorkspacesStateSchema,
  reattachableWorkspacesDiagnosisSchema,
  restoreWorkspaceHistoryInputSchema,
  restoreWorkspaceHistoryResultSchema,
  workspaceArchiveInputSchema,
  workspaceArchiveInvocations
};
