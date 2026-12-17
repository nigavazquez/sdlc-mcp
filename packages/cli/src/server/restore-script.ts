/**
 * Bloque de shell para volver atrás de una unión de workspaces. Es el mismo texto que trae
 * docs/runbook-organizacion.md (un test los compara): una sola lógica para el CLI, el camino B y el C.
 *
 * Sin `exit` ni `set -e` (no cierran la terminal de quien lo pega) y sin comentarios (en zsh interactivo,
 * sin `interactivecomments`, un `# …` al final de una línea pasa como argumento).
 */
export const VERIFICAR_FN = `verificar() { gunzip -t "$1" && gunzip -c "$1" | tail -n 20 | grep -q 'PostgreSQL database dump complete'; }`;

export const RESTAURAR_FN = `restaurar() {
  verificar "$BK" || { echo "NO se restauró: $BK está cortado o incompleto. No se tocó nada."; return 1; }
  dc stop server || { echo "NO se restauró: no pude frenar el server. No se tocó la base."; return 1; }
  AV=$(dirname "$BK")/antes-de-volver-$(date +%F-%H%M%S).sql.gz
  (umask 077; dc exec -T postgres pg_dump -U sdlc --lock-wait-timeout=30s sdlc </dev/null | gzip > "$AV")
  verificar "$AV" || { rm -f "$AV"; echo "NO se restauró: no pude guardar el estado actual en $AV (¿hay una sesión trabada?). La base está como estaba y el server frenado: levantalo con dc up -d server, o cerrá la sesión trabada y reintentá."; return 1; }
  (echo "SET lock_timeout = '30s'; BEGIN; DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;"; gunzip -c "$BK" && echo "GRANT USAGE ON SCHEMA public TO PUBLIC; COMMIT; SELECT 'restaurado-ok';") | dc exec -T postgres psql -U sdlc -d sdlc -tA -v ON_ERROR_STOP=1 -q | grep -qx restaurado-ok || { echo "NO se restauró: no llegó la confirmación de la restauración (falló, se cortó o se cayó la conexión). Lo más probable es que la base esté como estaba, pero comprobalo: dc exec -T postgres psql -U sdlc -d sdlc -c \\"SELECT workspace_id, merged_into FROM workspaces WHERE workspace_id IN ($O)\\" </dev/null; con merged_into lleno en los orígenes sigue unida, vacío se restauró (si el backup que usaste es posterior a una unión, es al revés). El server sigue frenado: levantalo con dc up -d server, o cerrá la sesión trabada y reintentá."; return 1; }
  echo "Base restaurada. El estado anterior quedó en $AV."
}`;

export const LEVANTAR_FN = `levantar() {
  dc up -d --wait --wait-timeout 120 server || { echo "La base se restauró, pero el server no levantó o no quedó sano: mirá dc logs server."; return 1; }
  echo "Server levantado y sano."
}`;

const q = (p: string): string => `'${p.replace(/'/g, `'\\''`)}'`;

/** `O` para la consulta de comprobación: los orígenes de la unión, como lista SQL. */
export function originsAssignment(origins: string[]): string {
  const list = origins.map((o) => `'${o.replace(/'/g, "''")}'`).join(',');
  return /^[\w.,'-]+$/.test(list) ? `O="${list}"` : `O=${q(list)}`;
}

/** El bloque del camino B con las rutas reales de la instancia y los orígenes de la unión. */
export function restoreBlockLines(dir: string, backupPath: string, origins: string[]): string[] {
  return [
    `D=${q(dir)}`,
    `BK=${q(backupPath)}`,
    originsAssignment(origins),
    'dc() { docker compose --project-directory "$D" -f "$D/compose.yml" "$@"; }',
    VERIFICAR_FN,
    RESTAURAR_FN,
    LEVANTAR_FN,
    'restaurar && levantar',
  ];
}
