import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import { is } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import * as schema from '../src/state/schema.js';
import { untreatedWorkspaceColumns } from '../src/workspaces/merge.js';

/**
 * Criterio 5 de #632, sin base de datos (corre en CI): una tabla nueva, o una columna de workspace
 * nueva, que la unión no contempla hace fallar la suite y nombra la tabla. Se mira el esquema de
 * drizzle y, aparte, el que resulta de aplicar los SQL de migraciones en orden.
 */
const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../migrations');

function drizzleSchema(): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const value of Object.values(schema)) {
    if (is(value, PgTable)) {
      const cfg = getTableConfig(value);
      out[cfg.name] = cfg.columns.map((c) => c.name);
    }
  }
  return out;
}

/** Esquema que dejan las migraciones: CREATE TABLE, ADD/DROP/RENAME COLUMN y RENAME TO, en orden. */
export function migrationSchema(): Record<string, string[]> {
  const tables: Record<string, string[]> = {};
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  for (const f of files) {
    const sql = readFileSync(join(MIGRATIONS_DIR, f), 'utf8').replace(/--.*$/gm, '');
    for (const m of sql.matchAll(/CREATE TABLE(?: IF NOT EXISTS)?\s+"?(\w+)"?\s*\(([\s\S]*?)\n\);/g)) {
      const cols = m[2]!
        .split('\n')
        .map((l) => /^\s*"(\w+)"\s+\w/.exec(l)?.[1])
        .filter((c): c is string => Boolean(c));
      tables[m[1]!] = [...new Set([...(tables[m[1]!] ?? []), ...cols])];
    }
    for (const m of sql.matchAll(/ALTER TABLE\s+"?(\w+)"?\s+([^;]+);/g)) {
      const table = m[1]!;
      for (const part of m[2]!.split(/,\s*(?=ADD|DROP|RENAME|ALTER)/)) {
        let r: RegExpExecArray | null;
        if ((r = /^RENAME TO\s+"?(\w+)"?/.exec(part.trim()))) {
          tables[r[1]!] = tables[table] ?? [];
          delete tables[table];
          break;
        }
        if ((r = /^ADD COLUMN(?: IF NOT EXISTS)?\s+"?(\w+)"?/.exec(part.trim()))) tables[table] = [...new Set([...(tables[table] ?? []), r[1]!])];
        else if ((r = /^DROP COLUMN(?: IF EXISTS)?\s+"?(\w+)"?/.exec(part.trim()))) tables[table] = (tables[table] ?? []).filter((c) => c !== r![1]);
        else if ((r = /^RENAME COLUMN\s+"?(\w+)"?\s+TO\s+"?(\w+)"?/.exec(part.trim()))) {
          tables[table] = (tables[table] ?? []).map((c) => (c === r![1] ? r![2]! : c));
        }
      }
    }
    for (const m of sql.matchAll(/DROP TABLE(?: IF EXISTS)?\s+"?(\w+)"?/g)) delete tables[m[1]!];
  }
  delete tables._sdlc_migrations;
  return tables;
}

describe('la unión de workspaces cubre todas las tablas (criterio 5, sin Postgres)', () => {
  it('el esquema de drizzle no tiene tablas ni columnas de workspace sin tratar', () => {
    // drizzle no declara todas las tablas (catalog_claims se maneja con SQL): acá sólo se buscan faltantes en MERGE_TABLES.
    expect(untreatedWorkspaceColumns(drizzleSchema(), { checkMissing: false })).toEqual([]);
  });

  it('el esquema de las migraciones tampoco', () => {
    const s = migrationSchema();
    expect(Object.keys(s).length).toBeGreaterThan(15);
    expect(untreatedWorkspaceColumns(s)).toEqual([]);
  });

  it('drizzle y las migraciones tienen las mismas tablas y columnas de workspace', () => {
    const d = drizzleSchema();
    const pick = (s: Record<string, string[]>) =>
      Object.fromEntries(
        Object.entries(s)
          .filter(([t]) => t in d)
          .map(([t, c]) => [t, c.filter((x) => /workspace|project/i.test(x)).sort()]),
      );
    expect(pick(migrationSchema())).toEqual(pick(d));
  });

  it('una tabla nueva sin tratar falla y nombra la tabla', () => {
    const msgs = untreatedWorkspaceColumns({ ...migrationSchema(), reportes_nuevos: ['id', 'workspace_id'] });
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toContain('reportes_nuevos');
  });

  it('una columna de workspace nueva en una tabla conocida falla y nombra tabla y columna', () => {
    const s = migrationSchema();
    s.stories = [...s.stories!, 'project_origen'];
    const msgs = untreatedWorkspaceColumns(s);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toContain('stories');
    expect(msgs[0]).toContain('project_origen');
  });

  it('una tabla que ya no existe en el esquema también se avisa', () => {
    const s = migrationSchema();
    delete s.eval_runs;
    expect(untreatedWorkspaceColumns(s).join('\n')).toContain('eval_runs');
  });
});
