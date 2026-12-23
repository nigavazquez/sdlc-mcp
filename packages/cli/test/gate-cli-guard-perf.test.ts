import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cliDenial } from '../src/gate/cli-guard.js';
import { decidePre, MAX_COMMAND_LENGTH } from '../src/gate/decide.js';

// Entradas patológicas de ~60 KB (el tope es 64 KB) (una unidad repetida que dispara cada regex o lazo nuevo del guard y del lector): el costo
// tiene que ser lineal. Un hook que pasa del timeout (60 s) deja pasar o traba la sesión. Umbral holgado: con la máquina
// quieta cada llamada completa de decidePre tarda unas decenas de ms.
// En CI los tests corren en paralelo con otros paquetes: el umbral sube (sigue lejos del timeout de 60 s del hook).
const LIMIT_MS = process.env.CI ? 15_000 : 3000;

describe('rendimiento del guard con entradas patológicas', () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-perf-')));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  writeFileSync(join(repo, 'a'), 'x');
  const config = { version: 1, server_url: 'http://x', workspace: 'w', default_branch: 'main', exclude: [] };
  const pre = (command: string) => decidePre({ tool_name: 'Bash', tool_input: { command }, cwd: repo }, repo, config as never);

  const units = [
    '${(', '${X[', "$'", '\\\\', '"', '(', ';', '{', '}', 'sdlc ', 'sdlc -a ', 'sdlc init ', '${X:-', '${${', '$(', '`', '|', '<<', '&&',
    // Envoltorios repetidos.
    'eval ', 'eval "$X" ', "X='a b' ", '${(e)X} ', "<<'a'\n", "<<'a'\nx\n", '<<"E"\n', '<<\\E\nx\n', 'x(y)z ', 'x (', 'x (a) ', "'!sdlc $(a)b' ", 'git -c alias.x= ', '{,}', '{a..z}', '$X\'\'', 'foo -c ', '*', 'X="$(a ', "X='$(a (b) ' ", 'PS4=x ', '${(%)X} ','${(', 'f() { ', 'alias x=y ', 'trap "a b" EXIT ', 'sh -c "a" ', '. ', '<(a) ', '-sdlc ', 'sdlc@', "sd$X''lc ", '{i,}', '\\i', '{a,b}{c,d}', 'sdlc {i,}nit ', 'sdlc init ', '$X ', 'git ', 'git -C . ', 'git -c a=b ', 'env ', 'env -i ', 'env A=1 ', 'xargs ', 'sudo ', 'nohup ', 'command ', 'exec ', 'nice ', 'timeout 1 ', 'time ',
  ];
  let worst = { ms: 0, what: '' };

  it.each(units)('60 KB de %j', (unit) => {
    const cmd = unit.repeat(Math.ceil(60_000 / unit.length));
    // En la suite normal sólo decidePre (incluye a cliDenial); con SDLC_BENCH=1 también cliDenial suelto.
    for (const [name, run] of [
      ...(process.env.SDLC_BENCH === '1' ? [['cliDenial', () => cliDenial(cmd)] as const] : []),
      ['decidePre', () => pre(cmd)] as const,
    ]) {
      const t = performance.now();
      run();
      const ms = performance.now() - t;
      if (ms > worst.ms) worst = { ms, what: `${JSON.stringify(unit)} ${name}` };
      expect(ms, `${JSON.stringify(unit)} ${name}`).toBeLessThan(LIMIT_MS);
    }
  }, 30_000);

  // Todas las combinaciones de 1 a 3 tokens de sintaxis de shell, cada una repetida hasta ~60 KB. Con SDLC_BENCH=1 corren
  // todas; en la suite normal, una muestra fija (cada `STRIDE`-ésima), para que el costo no crezca.
  const TOKENS = [
    '(', ')', '$(', '<(', '>(', '(#', '${', '${(', '{', '}', "'", '"', '\\', '\n', '#', '*', '[', ']', ';', '|', '&', '<', '>', 'sdlc ', 'eval ',
  ];
  const combos: string[] = [];
  for (const a of TOKENS) {
    combos.push(a);
    for (const b of TOKENS) {
      combos.push(a + b);
      for (const c of TOKENS) combos.push(a + b + c);
    }
  }
  const STRIDE = process.env.SDLC_BENCH === '1' ? 1 : 150;
  const sample = combos.filter((_, i) => i % STRIDE === 0);

  it(`todas las combinaciones de 1 a 3 tokens (${sample.length} de ${combos.length} unidades) repetidas a 60 KB`, () => {
    const slow: string[] = [];
    let worstCombo = { ms: 0, unit: '' };
    for (const unit of sample) {
      const cmd = unit.repeat(Math.ceil(60_000 / unit.length));
      const t = performance.now();
      pre(cmd);
      const ms = performance.now() - t;
      if (ms > worstCombo.ms) worstCombo = { ms, unit };
      if (ms > LIMIT_MS) slow.push(`${JSON.stringify(unit)} ${Math.round(ms)} ms`);
    }
    if (process.env.SDLC_BENCH === '1') {
      console.log(`combinaciones: ${sample.length} unidades; peor ${JSON.stringify(worstCombo.unit)} ${Math.round(worstCombo.ms)} ms`);
    }
    if (worstCombo.ms > worst.ms) worst = { ms: worstCombo.ms, what: `${JSON.stringify(worstCombo.unit)} decidePre (combinaciones)` };
    expect(slow).toEqual([]);
  }, 1_800_000);

  it('informa el peor tiempo medido', () => {
    if (process.env.SDLC_BENCH === '1') console.log(`peor tiempo: ${worst.what} ${Math.round(worst.ms)} ms`);
    expect(worst.ms).toBeLessThan(LIMIT_MS);
  });

  it('un comando de más de 64 KB se niega sin analizarlo', () => {
    const d = pre(' '.repeat(MAX_COMMAND_LENGTH + 1) + 'echo hola');
    expect(d.decision).toBe('deny');
    expect(JSON.stringify(d)).toMatch(/demasiado largo/);
    expect(pre(' '.repeat(1000) + 'echo hola').decision).not.toBe('deny');
  });

  it('más de 32 envoltorios apilados con un commit se niegan en cualquier modo', () => {
    expect(pre(`${'env '.repeat(40)}git commit -m x`).decision).toBe('deny');
    expect(pre('env env git status').decision).not.toBe('deny');
  });
});
