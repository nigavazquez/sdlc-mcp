import { validateJiraSettings } from '../adapters/jira-task-system.js';
import { validateNotionSettings } from '../adapters/notion-settings.js';
import { isTicketSourceKind } from '../adapters/ticket-source.js';
import { sameRepo } from '../repos/identity.js';
import { docStoreList, ProcessConfig, reviewRepoKey, type IntegrationConfig } from './types.js';

/** Un error de configuración: la ruta del campo y el valor permitido, ya dentro del mensaje. */
export interface IntegrationConfigError {
  /** Ruta del campo, p. ej. `process.default_origin` o `doc_store[1].kind`. */
  path: string;
  /** Qué valor se acepta en ese campo. */
  allowed: string;
  message: string;
}

function err(path: string, allowed: string, problem: string): IntegrationConfigError {
  return { path, allowed, message: `${path}: ${problem}. Valor permitido: ${allowed}.` };
}

/**
 * La única validación de la config de integración de un workspace (RFC
 * jira-y-flujo-configurable): la usan el panel admin (`PUT /admin/api/workspaces/:id/integration`),
 * `seed:integrations` y el CLI. Devuelve todos los errores juntos, vacío si la config es válida.
 *
 * Es pura: no lee secretos ni llama a ningún servicio. Una config sin `process` se valida con
 * los defaults (origen estándar, creación `managed`), que son el comportamiento de hoy.
 */
export function validateIntegrationConfig(config: IntegrationConfig): IntegrationConfigError[] {
  const errors: IntegrationConfigError[] = [];
  const parsed = ProcessConfig.safeParse(config.process ?? {});
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const path = ['process', ...issue.path].join('.');
      const allowed =
        issue.code === 'invalid_enum_value'
          ? issue.options.join(' | ')
          : issue.code === 'custom' && /^process\.(review|gate|creation)\.by_repo/.test(path)
            ? 'una sola clave por repo (mayúsculas, URL y forma corta cuentan como el mismo)'
            : 'ver el esquema de process';
      errors.push(err(path, allowed, issue.message));
    }
    return errors;
  }
  const process = parsed.data;
  for (const key of Object.keys(process.review.by_repo)) {
    if (reviewRepoKey(key) === null) {
      errors.push(
        err(
          `process.review.by_repo.${key}`,
          'owner/repo, org/project/repo o la URL del repo (GitHub o Azure DevOps)',
          `la clave "${key}" no es un repo que el server sepa identificar; el nivel por repo nunca se aplicaría`,
        ),
      );
    }
  }
  const taskSystem = config.task_system;
  const isJira = taskSystem?.kind === 'jira';

  if (isJira) errors.push(...validateJiraSettings(taskSystem?.settings ?? {}));
  if (taskSystem?.kind === 'notion') errors.push(...validateNotionSettings(taskSystem.settings ?? {}));

  if (process.flow_origins.includes('ticket')) {
    if (!isTicketSourceKind(taskSystem?.kind)) {
      errors.push(
        err('process.flow_origins', 'standard (ticket exige task_system.kind = "jira" o "notion")', 'ticket sin Jira ni Notion como task_system'),
      );
    } else {
      const map = taskSystem?.settings?.component_map;
      const ok = typeof map === 'object' && map !== null && !Array.isArray(map) && Object.keys(map).length > 0;
      if (!ok) {
        errors.push(
          err(
            'task_system.settings.component_map',
            'un objeto con al menos un componente → { repo, base_branch } (el Component de Jira o el valor de la propiedad de componente de Notion)',
            'ticket exige component_map no vacío',
          ),
        );
      }
    }
  }

  if (!process.flow_origins.includes(process.default_origin)) {
    errors.push(
      err(
        'process.default_origin',
        process.flow_origins.join(' | '),
        `"${process.default_origin}" no está en process.flow_origins`,
      ),
    );
  }

  if (isJira) {
    const problem = 'con Jira sdlc-mcp no crea tareas en esta entrega';
    if (process.creation.default === 'managed') {
      errors.push(err('process.creation.default', 'external | none', problem));
    }
    for (const [key, { mode }] of Object.entries(process.creation.by_repo ?? {})) {
      if (mode === 'managed') errors.push(err(`process.creation.by_repo.${key}.mode`, 'none', problem));
    }
  }

  const seen = new Set<string>();
  docStoreList(config.doc_store).forEach((ref, i) => {
    if (seen.has(ref.kind)) {
      errors.push(
        err(`doc_store[${i}].kind`, 'un destino por kind (sin repetir)', `hay dos destinos de documentos con kind "${ref.kind}"`),
      );
    }
    seen.add(ref.kind);
  });

  return errors;
}

/** Los errores en una sola cadena, para mensajes de tool y de CLI. */
export function formatIntegrationConfigErrors(errors: IntegrationConfigError[]): string {
  return errors.map((e) => e.message).join(' ');
}

/**
 * Los repos que el workspace declara: los del `component_map` y el `owner/repo` de un
 * task_system de GitHub. Vacío si no declara ninguno (no hay contra qué comparar).
 */
function workspaceRepos(config: WarningsInput): string[] {
  const s = config.task_system?.settings ?? {};
  const repos: string[] = [];
  const map = s['component_map'];
  if (typeof map === 'object' && map !== null && !Array.isArray(map)) {
    for (const t of Object.values(map as Record<string, unknown>)) {
      const r = (t as { repo?: unknown } | null)?.repo;
      if (typeof r === 'string' && r) repos.push(r);
    }
  }
  if (typeof s['owner'] === 'string' && typeof s['repo'] === 'string' && s['owner'] && s['repo']) {
    repos.push(`${s['owner']}/${s['repo']}`);
  }
  return repos;
}

/** Lo único que leen los avisos: acepta tanto el `IntegrationConfig` como el proyecto ya parseado. */
export interface WarningsInput {
  task_system?: { settings?: Record<string, unknown> | undefined } | undefined;
  process?: unknown;
}

/**
 * Avisos (no errores) de la config: una clave de `process.gate.by_repo` o `process.creation.by_repo`
 * que no coincide con ningún repo del workspace no frena el guardado (el repo puede no estar en el
 * `component_map`), pero casi siempre es un error de tipeo y la entrada nunca se aplicaría. Sin
 * repos declarados no hay contra qué comparar y no avisa.
 */
export function integrationConfigWarnings(config: WarningsInput): string[] {
  const parsed = ProcessConfig.safeParse(config.process ?? {});
  if (!parsed.success) return [];
  const repos = workspaceRepos(config);
  if (repos.length === 0) return [];
  const unknown = (field: string, byRepo: Record<string, unknown>, effect: string) =>
    Object.keys(byRepo)
      .filter((k) => !repos.some((r) => sameRepo(k, r)))
      .map(
        (k) =>
          `${field}.${k}: no coincide con ningún repo del workspace (${[...new Set(repos)].join(', ')}); ${effect}.`,
      );
  return [
    ...unknown('process.gate.by_repo', parsed.data.gate.by_repo, 'la puerta no se aplicaría'),
    ...unknown('process.creation.by_repo', parsed.data.creation.by_repo ?? {}, 'la excepción no se aplicaría'),
  ];
}
