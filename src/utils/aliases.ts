import { PackageAliases } from "../types";

export const MINE_ROOT_STORAGE_KEY = "logcat_studio_mine_root";

/** Merge detected applicationIds into the `mine` alias, keeping user entries and avoiding duplicates. */
export function mergeMineAlias(prev: PackageAliases, ids: string[]): PackageAliases {
  if (ids.length === 0) return prev;
  return {
    ...prev,
    mine: Array.from(new Set([...(prev.mine ?? []), ...ids])),
  };
}

/** Detection runs once per project root so that a user-deleted `mine` entry is not re-added on every launch. */
export function shouldDetectMine(projectRoot: string, lastDetectedRoot: string | null): boolean {
  return projectRoot.trim() !== "" && lastDetectedRoot !== projectRoot;
}
