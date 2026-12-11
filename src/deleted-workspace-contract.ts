import { record } from "./contracts.js";

export interface DeletedWorkspaceResidual {
  cwd: string;
  title: string;
  directoryExists: boolean;
  unarchivedCount: number;
  archivedCount: number;
  hiddenCount: number;
  totalCount: number;
  hasActive: boolean;
  totalSizeBytes: number;
}

export interface DeletedWorkspaceDiagnosis {
  count: number;
  totalSessions: number;
  totalSizeBytes: number;
  items: DeletedWorkspaceResidual[];
}

export interface CleanDeletedWorkspacesTarget {
  cwds?: string[];
}

export interface CleanDeletedWorkspacesFailure {
  cwd: string;
  message: string;
  code?: "ACTIVE_SESSION";
  activeCount?: number;
}

export interface CleanDeletedWorkspacesResult {
  cleanedCwds: string[];
  cleanedSessionIds: string[];
  skippedCwds: string[];
  failures: CleanDeletedWorkspacesFailure[];
}

function parseNonNegInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new TypeError(`${field} must be a non-negative integer`);
  }
  return value;
}

const deletedWorkspaceResidualSchema = {
  parse(input: unknown): DeletedWorkspaceResidual {
    const val = record(input);
    if (
      !val ||
      typeof val.cwd !== "string" ||
      val.cwd.length === 0 ||
      typeof val.title !== "string" ||
      val.title.length === 0 ||
      typeof val.directoryExists !== "boolean" ||
      typeof val.hasActive !== "boolean"
    ) {
      throw new TypeError("invalid deleted workspace residual item");
    }
    const unarchivedCount = parseNonNegInt(val.unarchivedCount, "unarchivedCount");
    const archivedCount = parseNonNegInt(val.archivedCount, "archivedCount");
    const hiddenCount = parseNonNegInt(val.hiddenCount, "hiddenCount");
    const totalCount = parseNonNegInt(val.totalCount, "totalCount");
    const totalSizeBytes = typeof val.totalSizeBytes === "number" && Number.isFinite(val.totalSizeBytes) && val.totalSizeBytes >= 0
      ? val.totalSizeBytes
      : (() => { throw new TypeError("totalSizeBytes must be a non-negative finite number"); })();
    return {
      cwd: val.cwd,
      title: val.title,
      directoryExists: val.directoryExists,
      unarchivedCount,
      archivedCount,
      hiddenCount,
      totalCount,
      hasActive: val.hasActive,
      totalSizeBytes,
    };
  },
};

export const deletedWorkspaceDiagnosisSchema = {
  parse(input: unknown): DeletedWorkspaceDiagnosis {
    const val = record(input);
    if (!val || !Array.isArray(val.items)) {
      throw new TypeError("invalid deleted workspace diagnosis");
    }
    const count = parseNonNegInt(val.count, "count");
    const totalSessions = parseNonNegInt(val.totalSessions, "totalSessions");
    if (count !== val.items.length) {
      throw new TypeError("deleted workspace diagnosis count mismatch");
    }
    if (typeof val.totalSizeBytes !== "number" || !Number.isFinite(val.totalSizeBytes) || val.totalSizeBytes < 0) {
      throw new TypeError("invalid deleted workspace totalSizeBytes");
    }
    return {
      count,
      totalSessions,
      totalSizeBytes: val.totalSizeBytes,
      items: val.items.map((item) => deletedWorkspaceResidualSchema.parse(item)),
    };
  },
};

export const cleanDeletedWorkspacesTargetSchema = {
  parse(input: unknown): CleanDeletedWorkspacesTarget {
    if (input === undefined || input === null) return {};
    const val = record(input);
    if (!val || Array.isArray(input)) {
      throw new TypeError("target must be an object");
    }
    if (val.cwds !== undefined) {
      if (!Array.isArray(val.cwds) || val.cwds.some((cwd) => typeof cwd !== "string" || cwd.length === 0)) {
        throw new TypeError("cwds must be an array of non-empty strings");
      }
      return { cwds: [...val.cwds] };
    }
    return {};
  },
};

export const cleanDeletedWorkspacesResultSchema = {
  parse(input: unknown): CleanDeletedWorkspacesResult {
    const val = record(input);
    if (!val) throw new TypeError("invalid clean deleted workspaces result");
    for (const key of ["cleanedCwds", "cleanedSessionIds", "skippedCwds"] as const) {
      if (!Array.isArray(val[key]) || (val[key] as unknown[]).some((item) => typeof item !== "string")) {
        throw new TypeError(`${key} must be a string array`);
      }
    }
    if (
      !Array.isArray(val.failures) ||
      val.failures.some((item) => {
        const entry = record(item);
        if (!entry || typeof entry.cwd !== "string" || typeof entry.message !== "string") return true;
        if (entry.code !== undefined && entry.code !== "ACTIVE_SESSION") return true;
        if (
          entry.activeCount !== undefined &&
          (typeof entry.activeCount !== "number" || !Number.isInteger(entry.activeCount) || entry.activeCount < 1)
        ) {
          return true;
        }
        return false;
      })
    ) {
      throw new TypeError("invalid clean deleted workspaces failures");
    }
    return val as unknown as CleanDeletedWorkspacesResult;
  },
};

export function deletedWorkspaceInvocations() {
  const codec = (name: string, schema: object) => ({
    mode: "strict" as const,
    typeSymbol: `@michengai/dsh-archive-manager/types#${name}`,
    create: () => schema,
    schema,
  });
  return [
    {
      method: "diagnoseDeletedWorkspaces",
      parameters: [],
      result: codec("DeletedWorkspaceDiagnosis", deletedWorkspaceDiagnosisSchema),
    },
    {
      method: "cleanDeletedWorkspaces",
      parameters: [
        {
          name: "target",
          wire: "target",
          source: "json" as const,
          acceptsUndefined: true,
          codec: codec("CleanDeletedWorkspacesTarget", cleanDeletedWorkspacesTargetSchema),
        },
      ],
      result: codec("CleanDeletedWorkspacesResult", cleanDeletedWorkspacesResultSchema),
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
