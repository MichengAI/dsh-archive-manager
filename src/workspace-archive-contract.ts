import { record } from "./contracts.js";

export interface ArchivedWorkspaceEntry {
  workspaceId: string;
  archivedAt: number;
}

export interface ArchivedWorkspacesState {
  archivedWorkspaces: ArchivedWorkspaceEntry[];
}

export interface WorkspaceArchiveInput {
  workspaceId: string;
}

export interface ReattachableWorkspaceGroup {
  workspaceId: string;
  cwd: string;
  title: string;
  unarchivedCount: number;
  archivedCount: number;
  hiddenCount: number;
  totalCount: number;
  hasActive: boolean;
  totalSizeBytes: number;
}

export interface ReattachableWorkspacesDiagnosis {
  count: number;
  totalSessions: number;
  items: ReattachableWorkspaceGroup[];
}

export interface RestoreWorkspaceHistoryInput {
  cwd: string;
}

export interface RestoreWorkspaceHistoryResult {
  workspaceId: string;
  created: boolean;
  unarchivedWorkspace: boolean;
  restoredSessionIds: string[];
  skippedSessionIds: string[];
  failedSessionIds: string[];
}

function checkedString(value: unknown, field: string, maxLength = 4096): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return value;
}

function parseNonNegInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new TypeError(`${field} must be a non-negative integer`);
  }
  return value;
}

export const workspaceArchiveInputSchema = {
  parse(input: unknown): WorkspaceArchiveInput {
    const val = record(input);
    return { workspaceId: checkedString(val.workspaceId, "workspaceId", 1024) };
  },
};

export const archivedWorkspacesStateSchema = {
  parse(input: unknown): ArchivedWorkspacesState {
    const val = record(input);
    if (!Array.isArray(val.archivedWorkspaces) || val.archivedWorkspaces.length > 100000) {
      throw new TypeError("archivedWorkspaces must be an array");
    }
    const seen = new Set<string>();
    const archivedWorkspaces: ArchivedWorkspaceEntry[] = [];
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
  safeParse(input: unknown) {
    try {
      return { success: true as const, data: this.parse(input) };
    } catch (error) {
      return { success: false as const, error };
    }
  },
};

const reattachableWorkspaceGroupSchema = {
  parse(input: unknown): ReattachableWorkspaceGroup {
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
      totalSizeBytes: val.totalSizeBytes,
    };
  },
};

export const reattachableWorkspacesDiagnosisSchema = {
  parse(input: unknown): ReattachableWorkspacesDiagnosis {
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
      items: val.items.map((item) => reattachableWorkspaceGroupSchema.parse(item)),
    };
  },
};

export const restoreWorkspaceHistoryInputSchema = {
  parse(input: unknown): RestoreWorkspaceHistoryInput {
    const val = record(input);
    return { cwd: checkedString(val.cwd, "cwd") };
  },
};

export const restoreWorkspaceHistoryResultSchema = {
  parse(input: unknown): RestoreWorkspaceHistoryResult {
    const val = record(input);
    const workspaceId = checkedString(val.workspaceId, "workspaceId", 1024);
    if (typeof val.created !== "boolean" || typeof val.unarchivedWorkspace !== "boolean") {
      throw new TypeError("created and unarchivedWorkspace must be booleans");
    }
    for (const key of ["restoredSessionIds", "skippedSessionIds"] as const) {
      if (!Array.isArray(val[key]) || (val[key] as unknown[]).some((id) => typeof id !== "string")) {
        throw new TypeError(`${key} must be a string array`);
      }
    }
    if (val.failedSessionIds !== undefined && (!Array.isArray(val.failedSessionIds) || (val.failedSessionIds as unknown[]).some((id) => typeof id !== "string"))) {
      throw new TypeError("failedSessionIds must be a string array");
    }
    return {
      workspaceId,
      created: val.created,
      unarchivedWorkspace: val.unarchivedWorkspace,
      restoredSessionIds: [...(val.restoredSessionIds as string[])],
      skippedSessionIds: [...(val.skippedSessionIds as string[])],
      failedSessionIds: Array.isArray(val.failedSessionIds) ? [...(val.failedSessionIds as string[])] : [],
    };
  },
};

export function workspaceArchiveInvocations() {
  const codec = (name: string, schema: object) => ({
    mode: "strict" as const,
    typeSymbol: `@michengai/dsh-archive-manager/types#${name}`,
    create: () => schema,
    schema,
  });
  return [
    {
      method: "archivedWorkspaces",
      parameters: [],
      result: codec("ArchivedWorkspacesState", archivedWorkspacesStateSchema),
    },
    {
      method: "archiveWorkspace",
      parameters: [
        {
          name: "input",
          wire: "input",
          source: "json" as const,
          codec: codec("WorkspaceArchiveInput", workspaceArchiveInputSchema),
        },
      ],
      result: codec("ArchivedWorkspacesState", archivedWorkspacesStateSchema),
    },
    {
      method: "unarchiveWorkspace",
      parameters: [
        {
          name: "input",
          wire: "input",
          source: "json" as const,
          codec: codec("WorkspaceArchiveInput", workspaceArchiveInputSchema),
        },
      ],
      result: codec("ArchivedWorkspacesState", archivedWorkspacesStateSchema),
    },
    {
      method: "diagnoseReattachableWorkspaces",
      parameters: [],
      result: codec("ReattachableWorkspacesDiagnosis", reattachableWorkspacesDiagnosisSchema),
    },
    {
      method: "restoreWorkspaceHistory",
      parameters: [
        {
          name: "input",
          wire: "input",
          source: "json" as const,
          codec: codec("RestoreWorkspaceHistoryInput", restoreWorkspaceHistoryInputSchema),
        },
      ],
      result: codec("RestoreWorkspaceHistoryResult", restoreWorkspaceHistoryResultSchema),
    },
  ].map(({ method, ...rest }) => ({
    id: `@michengai/dsh-archive-manager#workspaceRegistry/${method}`,
    service: "workspaceRegistry",
    namespace: "workspaceRegistry",
    method,
    invocation: { kind: "direct" as const },
    ...rest,
    sourceLocation: { file: "@michengai/dsh-archive-manager/lib/workspace.js", line: 1, column: 1 },
  }));
}
