// Entorno mínimo para los procesos que lanza `sdlc eval` (checks `command`, adaptadores).
// Nunca se pasa `process.env` entero: un check o un agente no tienen por qué ver los secrets
// del CI de otros proveedores.

export const BASE_ENV_KEYS = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'CI'] as const;

export function pick(
  names: readonly string[],
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const n of names) {
    const v = source[n];
    if (v !== undefined) out[n] = v;
  }
  return out;
}

export function baseEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return pick(BASE_ENV_KEYS, source);
}
