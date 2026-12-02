const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * ¿`text` lleva la clave del ticket como palabra? Misma regla que `branchHasTicketKey` del CLI:
 * sin letra ni dígito pegados a los costados, así `PRJ-1` no está en `PRJ-10 | título`.
 */
export function hasTicketKey(text: string, key: string): boolean {
  return new RegExp(`(?<![A-Za-z0-9])${escape(key)}(?![A-Za-z0-9])`, 'i').test(text);
}
