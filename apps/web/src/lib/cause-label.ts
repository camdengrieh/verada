/**
 * The name to show for a cause id: the charity's name, else its ENS name, else a short id.
 *
 * The cause registry (`/api/causes`) carries no names, and its client fills `name` with the cause
 * id, so a registry "name" that is just a hex id never wins over the catalogue's org name
 * (`/api/catalog/causes`). A catalogue org with an ENS label but no name shows as
 * `<label>.org.<parent>`.
 */

export interface CauseLabelSources {
  /** Registry causes by lowercase cause id. */
  causes?: ReadonlyMap<string, { name: string }>;
  /** Catalogue orgs by lowercase cause id. */
  catalog?: ReadonlyMap<string, { name: string; label?: string | null }>;
  /** ENS parent (`varada.eth`) for `<label>.org.<parent>`. */
  ensParent?: string;
}

/** Shortened id for a cause nothing names: `0x8f95da…be72`. */
export function shortCauseId(id: string): string {
  return id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
}

/** A real name, not empty and not a hex id standing in for one. */
function realName(name: string | null | undefined, id: string): string | null {
  const n = name?.trim();
  if (!n || n.toLowerCase() === id || /^0x[0-9a-f]*$/i.test(n)) return null;
  return n;
}

export function causeLabel(id: string, s: CauseLabelSources): string {
  const key = id.toLowerCase();
  const org = s.catalog?.get(key);
  const label = org?.label?.trim();
  return (
    realName(org?.name, key) ??
    realName(s.causes?.get(key)?.name, key) ??
    (label && s.ensParent ? `${label}.org.${s.ensParent}` : null) ??
    shortCauseId(id)
  );
}
