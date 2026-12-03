/** Clave de un ticket de Jira al comienzo de un nombre de rama (`PRJ-102-apagar-la-luz`). */
const LEADING_KEY = /^([A-Za-z][A-Za-z0-9_]*-\d+)(?![0-9])/;

/** La clave con la que empieza `branch_name`, o `undefined` si no empieza con ninguna. */
export function ticketKeyOf(branchName: string): string | undefined {
  return LEADING_KEY.exec(branchName)?.[1];
}

/**
 * La rama de trabajo lleva la clave del ticket de la rama sugerida (`branch_name` del lease).
 * Empieza con la clave y la sigue algo que no es alfanumérico: `PRJ-1` no está en `PRJ-10-x`.
 * Sin clave en `branch_name` no hay nada que exigir.
 */
export function branchHasTicketKey(branch: string, branchName: string): boolean {
  const key = ticketKeyOf(branchName);
  if (!key) return true;
  if (branch.length < key.length || branch.slice(0, key.length).toLowerCase() !== key.toLowerCase())
    return false;
  return !/[A-Za-z0-9]/.test(branch.charAt(key.length));
}

/** Aviso (no deniega) cuando la rama no lleva la clave del ticket; `undefined` si está bien. */
export function branchKeyWarning(
  branch: string,
  branchName: string | undefined,
): string | undefined {
  if (!branchName || branchHasTicketKey(branch, branchName)) return undefined;
  return (
    `sdlc: la rama ${branch} no empieza con la clave del ticket (${ticketKeyOf(branchName)}). ` +
    `La rama sugerida es ${branchName}: renombrala con \`git branch -m ${branchName}\`. No bloquea el trabajo.`
  );
}
