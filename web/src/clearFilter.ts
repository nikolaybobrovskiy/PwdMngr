import type { vault_domain_EntryType } from "../../generated/ak0/ClientCore/ClientCore.ts";

/** An empty list means no restriction. As in the vault filter: any of the types AND any of the tags. */
export interface ClearFilter {
  readonly types: readonly vault_domain_EntryType[];
  readonly tagIds: readonly string[];
}

export interface ClearCandidate {
  readonly entryId: string;
  readonly title: string;
  readonly entryType: vault_domain_EntryType;
  readonly tagIds: readonly string[];
}

export interface ClearResult {
  readonly ok: boolean;
  readonly deleted: number;
  /** Confirmed entries that were not deleted: changed, already gone, or a failed write. */
  readonly left: number;
  readonly code?: string;
}

export function matchesClearFilter(
  entry: { readonly entryType: vault_domain_EntryType; readonly tagIds?: readonly string[] | null }, filter: ClearFilter,
): boolean {
  return (!filter.types.length || filter.types.includes(entry.entryType)) &&
    (!filter.tagIds.length || (entry.tagIds ?? []).some(id => filter.tagIds.includes(id)));
}
