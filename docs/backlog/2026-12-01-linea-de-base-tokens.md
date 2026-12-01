# Línea de base de uso de tokens (2026-11-23 a 2026-12-01)

Historia: #154. Plan: `2026-12-01-menos-tokens-y-modelo-por-fase.md`.

## Cómo se midió

```
node scripts/token-usage.mjs --from 2026-11-23 --to 2026-12-01 --project nigav-sass [--sessions] [--json]
```

- Lee `~/.claude/projects/*/*.jsonl` y `*/<sesión>/subagents/*.jsonl`. No usa red ni escribe en el repo.
- Una llamada a la API = un `message.id` (se deduplican los registros repetidos).
- Contexto de una llamada = `input + cache read + cache creation`.
- Tokens estimados como caracteres / 3,5.
- Peso en contexto = tamaño del input y del resultado de una tool × llamadas que quedan en la sesión. Sobreestima (no descuenta compactaciones): sirve para ordenar, no como cifra absoluta.
- "Releído por historia" = suma de `cache read` de las llamadas de la sesión principal entre un `claim_story` y el siguiente. Las llamadas previas al primer claim no se atribuyen a ninguna historia.
- Alcance: proyectos de `nigav-sass` (31 sesiones principales y 31 de subagentes). Sólo cifras, sin contenido de transcripts.

## Resultados

| Métrica | Sesión principal | Subagentes |
|---|---|---|
| Sesiones | 31 | 31 |
| Llamadas a la API | 2.623 | 947 |
| **Contexto medio por llamada** | **240.706** | 110.036 |
| Cache read (releído) | 619,6 M | 101,0 M |
| Cache creation | 11,8 M | 3,2 M |
| Input sin caché | 5.845 | 1.932 |
| Output | 2,47 M | 0,68 M |

- Las dos sesiones más largas (807 y 554 llamadas, contexto medio de 284k y 332k, máximo de 673k y 669k) explican el 65 % de lo releído en la sesión principal (36 % y 29 %).
- **Releído por historia** (50 historias reclamadas en la sesión principal): media 9,9 M tokens, mediana 7,9 M, máximo 30,7 M.

### Tamaño de las respuestas del server (caracteres por llamada)

| Tool | Sesión principal: llamadas / medio / máx | Subagentes: llamadas / medio / máx |
|---|---|---|
| `claim_story` | 58 / 6.344 / 12.748 | 32 / 2.428 / 11.901 |
| `request_code_review` | 48 / 5.720 / 23.868 | 14 / 12.510 / 25.496 |
| `submit_review_outcome` | 45 / 6.856 / 24.871 | 17 / 11.127 / 27.213 |

Los máximos de `request_code_review` y `submit_review_outcome` (~24k a 27k caracteres, unos 7k tokens) son las respuestas verbose; la media más baja de la sesión principal indica que ahí ya había respuestas compactas.

### Peso en contexto por tool, sesión principal

| Tool | Peso % |
|---|---|
| `Bash` | 36,4 |
| `Write` (inputs) | 11,9 |
| `submit_rfc` (inputs) | 10,0 |
| `Read` | 5,4 |
| `claim_story` | 4,9 |
| `submit_review_outcome` | 4,9 |
| `submit_qa_results` | 4,5 |
| `request_code_review` | 4,0 |

En subagentes, `Bash` pesa el 71 % y `Write` el 7,9 %.

## Notas y límites

- Corrección (#216): al combinar sesiones, el contexto medio se ponderaba por todas las llamadas, incluidas las sin `usage`, que contaban como contexto cero y lo subestimaban. Ahora se pondera sólo por las llamadas con `usage`. Verificado el 2026-12-01: se recalculó con el mismo comando y rango (`--from 2026-11-23 --to 2026-12-01 --project nigav-sass`) con el script anterior y con el corregido, y el contexto medio es idéntico (sesión principal 243.511, subagentes 86.713). La corrección no cambia la cifra en este rango. La diferencia con la tabla (240.706 y 110.036) se debe a que los transcripts crecieron desde la medición original, no a la corrección. Las cifras de la tabla no se modificaron.

- Las cifras de este documento difieren algo de las del plan (570 M releídos allí contra 619,6 M acá) (probablemente por el universo de transcripts y el corte de fechas; no se verificó); el orden de las causas se mantiene.
- Para comparar contra esta línea de base después de aplicar las historias del plan, repetir el comando sobre un rango equivalente.
