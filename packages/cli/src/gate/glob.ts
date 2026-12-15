/**
 * Glob mínimo para las exclusiones del gate, sobre rutas relativas con `/`:
 * `**` es cualquier cantidad de directorios (cero incluido) y `*` cualquier cosa dentro
 * de un segmento. Sin dependencias: el gate es un único archivo que corre con `node`.
 */
export function globToRegExp(glob: string, flags = ''): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*' && glob[i + 1] === '*') {
      const slash = glob[i + 2] === '/';
      re += slash ? '(?:.*/)?' : '.*';
      i += slash ? 2 : 1;
    } else if (c === '*') {
      re += '[^/]*';
    } else if (c === '?') {
      re += '[^/]';
    } else if (c === '[') {
      const cls = parseClass(glob, i);
      if (cls) {
        re += cls.re;
        i = cls.end;
      } else re += '\\[';
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`, flags);
}

/** Como `globToRegExp`, pero `undefined` si el glob no compila (ej. el rango invertido `[z-a]`). */
export function tryGlobToRegExp(glob: string, flags = ''): RegExp | undefined {
  try {
    return globToRegExp(glob, flags);
  } catch {
    return undefined;
  }
}

/**
 * Clase de caracteres `[abc]`, `[0-9]`, `[!a-z]` (o `[^a-z]`) que empieza en `start`.
 * `undefined` si no cierra: entonces el `[` es un literal. Nunca matchea `/`.
 */
function parseClass(glob: string, start: number): { re: string; end: number } | undefined {
  let i = start + 1;
  const neg = glob[i] === '!' || glob[i] === '^';
  if (neg) i++;
  let body = '';
  const first = i;
  for (; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === ']' && i > first) {
      if (body === '') return undefined;
      return { re: neg ? `[^/${body}]` : `(?!/)[${body}]`, end: i };
    }
    body += c === '\\' || c === '[' || c === ']' || c === '^' ? `\\${c}` : c;
  }
  return undefined;
}

/** Una cadena concreta que cumple el glob (para pruebas del doctor). */
export function sampleForGlob(glob: string): string {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*' && glob[i + 1] === '*') {
      i += glob[i + 2] === '/' ? 2 : 1;
      if (glob[i] !== '/') out += 'x';
    } else if (c === '*' || c === '?') out += 'x';
    else if (c === '[') {
      const cls = parseClass(glob, i);
      if (!cls) {
        out += c;
        continue;
      }
      const raw = glob.slice(i + 1, cls.end);
      const neg = /^[!^]/.test(raw);
      const body = neg ? raw.slice(1) : raw;
      const re = new RegExp(`^${cls.re}$`);
      const pick = neg ? ['x', '0', '_', '~'].find((ch) => re.test(ch)) ?? '~' : body[0]!;
      out += pick;
      i = cls.end;
    } else out += c;
  }
  return out;
}

export function matchesAny(relPath: string, globs: readonly string[]): boolean {
  return globs.some((g) => globToRegExp(g).test(relPath));
}
