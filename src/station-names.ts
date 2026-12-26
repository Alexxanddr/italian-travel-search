// Only known translation suffixes are aliases. Parentheses can identify a physical stop.
const translation = /\s+\((?:Rome|Milan|Venice|Florence|Naples|Turin|Genoa)\)$/i;
const group = /\s+\(\s*tutte(?:\s+le\s+stazioni)?\s*\)$/i;
export const stationSearchTerm = (name: string) => name.trim().replace(translation, "").replace(group, "");

export function stationMatches<T extends { name: string }>(rows: T[], query: string): T[] {
  const name = query.trim().toLocaleLowerCase("it");
  const exact = rows.filter(row => row.name.trim().toLocaleLowerCase("it") === name);
  if (exact.length) return exact;
  const aliases = rows.filter(row => row.name.trim().toLocaleLowerCase("it").replace(translation, "") === name.replace(translation, ""));
  if (aliases.length) return aliases;
  return rows.filter(row => group.test(row.name) && stationSearchTerm(row.name).toLocaleLowerCase("it") === name);
}
