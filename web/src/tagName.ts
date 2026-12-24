/** Must match the core's search normalization: names differing only in case or spacing are one tag. */
export function normalizeTagName(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

export const TAG_NAME_MAX = 64;
