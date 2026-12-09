import { validateJiraSettings } from '../adapters/jira-task-system.js';
import { docStoreList, ProcessConfig, type IntegrationConfig } from './types.js';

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
          : issue.code === 'custom' && path.startsWith('process.review.by_repo')
            ? 'una sola clave por repo, sin distinguir mayúsculas'
            : 'ver el esquema de process';
      errors.push(err(path, allowed, issue.message));
    }
    return errors;
  }
  const process = parsed.data;
  const taskSystem = config.task_system;
  const isJira = taskSystem?.kind === 'jira';

  if (isJira) errors.push(...validateJiraSettings(taskSystem?.settings ?? {}));

  if (process.flow_origins.includes('ticket')) {
    if (!isJira) {
      errors.push(
        err('process.flow_origins', 'standard (ticket exige task_system.kind = "jira")', 'ticket sin Jira como task_system'),
      );
    } else {
      const map = taskSystem?.settings?.component_map;
      const ok = typeof map === 'object' && map !== null && !Array.isArray(map) && Object.keys(map).length > 0;
      if (!ok) {
        errors.push(
          err(
            'task_system.settings.component_map',
            'un objeto con al menos un Component de Jira → { repo, base_branch }',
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

  if (isJira && process.creation.default === 'managed') {
    errors.push(err('process.creation.default', 'external', 'con Jira sdlc-mcp no crea tareas en esta entrega'));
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
