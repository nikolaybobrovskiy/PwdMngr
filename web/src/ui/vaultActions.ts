export type VaultTab = "all" | "favorites" | "recent";

// The core's recents are ordered independently of the filtered matches.
export function selectRows<T extends { entryId: string; favorite: boolean }>(
  tab: VaultTab, matches: readonly T[], recents: readonly T[],
): readonly T[] {
  if (tab === "all") return matches;
  if (tab === "favorites") return matches.filter((item) => item.favorite);
  const ids = new Set(matches.map((item) => item.entryId));
  return recents.filter((item) => ids.has(item.entryId));
}

type CopyState = "pending" | "failed" | "password" | "copied";

// Keep only a request counter. Never read or overwrite the user's later clipboard contents.
export function createCopyAction(
  write: (value: string) => Promise<void>,
  notify: (state: CopyState, label: string) => void,
) {
  let revision = 0;
  return {
    reset() { revision++; },
    async run(value: string, label: string, password = false): Promise<void> {
      const request = ++revision;
      notify("pending", label);
      try {
        await write(value);
      } catch {
        if (request === revision) notify("failed", label);
        return;
      }
      if (request === revision) notify(password ? "password" : "copied", label);
    },
  };
}
