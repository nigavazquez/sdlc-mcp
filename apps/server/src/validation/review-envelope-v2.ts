import type {
  ReviewEnvelopeInputV2,
  ReviewLevel,
  StoryReviewEnvelopeAny,
  ValidationIssue,
} from '@sdlc/core';
import { FindingSeverity, REVIEW_ENVELOPE_SCHEMA_V2, ReviewAxis } from '@sdlc/core';
import { isPlaceholderText } from './qa-envelope.js';

/**
 * Validación de `sdlc.review/v2`. Mismo contrato que v1: junta todos los
 * problemas y los devuelve juntos; chequea coherencia interna, no calidad.
 */

export type ReviewV2Context = {
  /** Nivel del último review.requested de la historia. Sin él no se compara. */
  expectedLevel?: ReviewLevel;
  /** Ronda de este review (1 = primera). */
  round?: number;
  /** Envelope de la ronda anterior. Si es v1 no hay ids y las reglas 6 y 7 no aplican. */
  previous?: StoryReviewEnvelopeAny;
  /** Candidatos que el server recibió; sirve para el aviso de la regla 8. */
  candidatesCount?: number;
};

export type ReviewV2Validation =
  | { ok: true; envelope: ReviewEnvelopeInputV2; warnings: ValidationIssue[] }
  | { ok: false; issues: ValidationIssue[] };

export const REVIEW_ENVELOPE_TEMPLATE_V2 = `{
  "schema": "${REVIEW_ENVELOPE_SCHEMA_V2}",
  "level": "standard",
  "standards": { "verdict": "ok", "findings": [] },
  "spec": { "verdict": "ok", "findings": [] },
  "correctness": { "verdict": "blocking", "findings": [
    { "id": "retry-sin-limite", "file": "src/checkout/pay.ts", "line": 42, "severity": "important",
      "why": "El reintento no tiene tope: con el provider caído se llama en loop." }
  ]},
  "discarded": [],
  "resolved_ids": []
}`;

const QUE_MIDE: Record<string, string> = {
  standards: 'las convenciones del repo y el piso de smells',
  spec: 'que el código haga lo que el RFC o la nota de cambio dijeron',
  correctness: 'bugs: entradas y caminos concretos donde el código falla',
};

type Hallazgo = { id?: string; severity?: string; file?: string; why?: string };

export function validateReviewEnvelopeV2(
  raw: ReviewEnvelopeInputV2,
  ctx: ReviewV2Context = {},
): ReviewV2Validation {
  const issues: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];
  const problema = (message: string, section = 'review_envelope') =>
    issues.push({ severity: 'error', section, message });

  if (raw.schema !== REVIEW_ENVELOPE_SCHEMA_V2) {
    problema(
      `"schema" tiene que ser "${REVIEW_ENVELOPE_SCHEMA_V2}" (llegó ${JSON.stringify(raw.schema)}).`,
    );
  }

  if (ctx.expectedLevel && raw.level !== ctx.expectedLevel) {
    problema(
      `"level" es ${JSON.stringify(raw.level)} y el review se pidió en "${ctx.expectedLevel}". ` +
        'El agente no puede bajar el nivel.',
      'level',
    );
  }

  const vistos = new Map<string, number>();
  let totalHallazgos = 0;
  const ids = new Set<string>();

  for (const eje of ReviewAxis.options) {
    const reporte = raw[eje];
    if (!reporte) {
      problema(
        `Falta el eje "${eje}", que mide ${QUE_MIDE[eje]}. Los tres ejes son obligatorios: ` +
          'un review que se saltea uno deja pasar exactamente lo que ese eje busca.',
        eje,
      );
      continue;
    }

    const { verdict } = reporte;
    const findings = (reporte.findings ?? []) as Hallazgo[];
    totalHallazgos += findings.length;

    if (verdict === 'ok' && findings.length > 0) {
      problema(
        `El eje "${eje}" dice "ok" y trae ${findings.length} hallazgo(s). Si son reales el ` +
          'veredicto es "advisory" o "blocking"; si no, sacalos.',
        eje,
      );
    }
    if (verdict !== 'ok' && findings.length === 0) {
      problema(
        `El eje "${eje}" dice "${verdict}" y no trae ningún hallazgo. Un veredicto que no dice ` +
          'qué arreglar deja a quien lo recibe releyendo el diff entero.',
        eje,
      );
    }
    if (
      verdict === 'blocking' &&
      findings.length > 0 &&
      !findings.some((f) => f.severity === 'important')
    ) {
      problema(
        `El eje "${eje}" dice "blocking" y ningún hallazgo es "important" (sólo nit o pre_existing). ` +
          'Un eje no bloquea con eso: agregá al menos un hallazgo important o bajá el veredicto a "advisory".',
        eje,
      );
    }

    findings.forEach((f, i) => {
      const donde = `${eje}.findings[${i}]`;
      if (!f.severity || !FindingSeverity.safeParse(f.severity).success) {
        problema(
          `${donde} no tiene severidad válida (llegó ${JSON.stringify(f.severity)}). ` +
            `Usá ${FindingSeverity.options.join(', ')}.`,
          eje,
        );
      }
      if (!f.id) {
        problema(`${donde} no tiene id.`, eje);
      } else {
        vistos.set(f.id, (vistos.get(f.id) ?? 0) + 1);
        ids.add(f.id);
      }
      if (f.file !== undefined && isPlaceholderText(f.file)) {
        problema(`${donde}.file es un placeholder (${JSON.stringify(f.file)}).`, eje);
      }
      if (f.why !== undefined && isPlaceholderText(f.why)) {
        problema(
          `${donde}.why es un placeholder (${JSON.stringify(f.why)}). Escribí qué está mal y por qué importa.`,
          eje,
        );
      }
    });
  }

  for (const [id, n] of vistos) {
    if (n > 1)
      problema(`El id "${id}" aparece ${n} veces. Los ids son únicos en todo el envelope.`);
  }

  const resolved = raw.resolved_ids ?? [];
  const previous = ctx.previous;
  if (previous && previous.schema === REVIEW_ENVELOPE_SCHEMA_V2 && (ctx.round ?? 2) >= 2) {
    const abiertos = new Map<string, boolean>(); // id -> es important
    const yaResueltos = new Set(previous.resolved_ids ?? []);
    for (const eje of ReviewAxis.options) {
      for (const f of previous[eje].findings) {
        if (!yaResueltos.has(f.id)) abiertos.set(f.id, f.severity === 'important');
      }
    }
    for (const [id, important] of abiertos) {
      if (important && !ids.has(id) && !resolved.includes(id)) {
        problema(
          `El hallazgo important "${id}" de la ronda anterior no aparece en ningún eje ni en resolved_ids. ` +
            'Si se arregló, ponelo en resolved_ids; si sigue, repetilo.',
          'resolved_ids',
        );
      }
    }
    for (const id of resolved) {
      if (ids.has(id)) {
        problema(
          `El id "${id}" está en un eje y en resolved_ids a la vez: o sigue abierto (dejalo en el eje) o se arregló (dejalo en resolved_ids).`,
          'resolved_ids',
        );
      } else if (!abiertos.has(id)) {
        problema(
          `resolved_ids nombra "${id}", que no es un hallazgo abierto de una ronda anterior.`,
          'resolved_ids',
        );
      }
    }
  } else {
    for (const id of resolved) {
      problema(
        `resolved_ids nombra "${id}", que no es un hallazgo abierto de una ronda anterior.`,
        'resolved_ids',
      );
    }
  }

  if (
    ctx.candidatesCount !== undefined &&
    (raw.discarded ?? []).length === 0 &&
    totalHallazgos < ctx.candidatesCount
  ) {
    warnings.push({
      severity: 'warning',
      section: 'discarded',
      message:
        `Había ${ctx.candidatesCount} candidato(s), el envelope trae ${totalHallazgos} hallazgo(s) y ` +
        'discarded está vacío. Si no son duplicados, registrá qué descartaste y por qué.',
    });
  }

  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, envelope: raw, warnings };
}
