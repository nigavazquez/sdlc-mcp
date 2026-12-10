/**
 * ¿El glob de `protected_paths` compila en el gate? Replica el armado de clases `[...]` de
 * `packages/cli/src/gate/glob.ts` (rangos invertidos como `[z-a]` o `[a-\\]` tiran en `RegExp`).
 * Si cambia el glob del CLI, cambia acá.
 */
export function isValidGlob(glob: string): boolean {
  for (let i = 0; i < glob.length; i++) {
    if (glob[i] !== '[') continue;
    let j = i + 1;
    const neg = glob[j] === '!' || glob[j] === '^';
    if (neg) j++;
    const first = j;
    let body = '';
    let closed = false;
    for (; j < glob.length; j++) {
      const c = glob[j]!;
      if (c === ']' && j > first) {
        closed = true;
        break;
      }
      body += c === '\\' || c === '[' || c === ']' || c === '^' ? `\\${c}` : c;
    }
    if (!closed || body === '') continue; // el `[` es un literal
    try {
      new RegExp(neg ? `[^/${body}]` : `(?!/)[${body}]`);
    } catch {
      return false;
    }
    i = j;
  }
  return true;
}
