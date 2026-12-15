/**
 * Segmento del comando que disparó una regla de texto del gate (RFC gate-valida-desde-git, REQ-6).
 *
 * El CLI manda hasta `RAW_CAP` caracteres: el server redacta los secretos y recién después trunca a
 * 200 (`detail.trigger`). Si el CLI truncara a 200 antes, un token cortado por la mitad ya no
 * coincidiría con los patrones de redacción.
 */
const RAW_CAP = 1000;

export function triggerSegment(command: string, matches: (segment: string) => boolean): string {
  const segments = command.split(/[;&|\n]+/).map((s) => s.trim());
  const hit = segments.find((s) => s !== '' && matches(s));
  return (hit ?? command.trim()).slice(0, RAW_CAP);
}
