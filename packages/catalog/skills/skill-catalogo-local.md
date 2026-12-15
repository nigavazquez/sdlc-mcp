---
id: skill-catalogo-local
version: 0.4.4
description: "En toda fase, cuando get_role_prompt devuelve un índice o una respuesta trae refs al catálogo o un detail: cómo leer los archivos locales por path, qué hacer si falta uno, qué releer después de compactar el contexto y dónde está lo que una respuesta compacta no trae."
---

# Skill: Catálogo local y respuestas compactas

Los prompts, skills y templates del catálogo pueden estar en tu máquina: el CLI `sdlc` los
sincroniza y le avisa al server qué archivos tenés verificados. Cuando los tenés, el server
no te los manda: te dice dónde leerlos.

El aviso se hace **una vez por sesión**: al arrancar, el hook `SessionStart` sincroniza el
catálogo y se lo declara al server, que lo recuerda para tu usuario. Vos no agregás nada a
las llamadas: no escribas `catalog` en el input de ninguna tool.

## Dónde está cada archivo

Toda respuesta que te manda al catálogo local trae `base_path`, la carpeta del catálogo
(`~/.@nigav-sdlc-mcp/catalog/<digest>/`). El archivo es siempre `base_path` + un path relativo:

- **`~` es literal.** `base_path` empieza con `~/`: reemplazalo por el home del usuario
  (`$HOME`) antes de leer. Tu herramienta de lectura no lo expande.
- Una **skill** está en `skills/{id}.md` y un **template** en `templates/{id}.md`. Las refs y
  las entradas de `on_demand` no traen el path: lo armás vos con el `id` y el tipo.
- Los prompts del rol y de la fase vienen con su path explícito en `read_first`.

Ejemplo: con `base_path` `~/.@nigav-sdlc-mcp/catalog/ab12…/` y la skill `skill-qa-plan`,
leés `$HOME/.@nigav-sdlc-mcp/catalog/ab12…/skills/skill-qa-plan.md`.

## El índice de `get_role_prompt`

`get_role_prompt` devuelve `{role, phase, version, read_first, on_demand, base_path}` en vez
del markdown cuando tenés todos los archivos de la fase.

- `read_first` es el prompt del rol y el de la fase, como paths relativos a `base_path`.
  Leelos completos antes de la primera acción de la fase: son tus instrucciones.
- `on_demand` son skills y templates, cada uno con `id`, `kind` (`skill` o `template`, de ahí
  sale la carpeta) y `when`. Leé una entrada cuando un paso de la fase la nombra o cuando su
  `when` describe lo que estás por hacer.

## Refs en las demás respuestas

`claim_story`, `get_implementation_context` y el bundle de `get_role_prompt` traen cada skill
que tenés como ref `{id, version, summary}`, y `base_path` una sola vez en la respuesta. Una
ref en `skills` es `base_path` + `skills/{id}.md`; una en `templates`, `base_path` +
`templates/{id}.md`.

Una skill que llega con `markdown` en vez de ref es una que tu catálogo local no tenía
verificada: usá ese texto, que es el vigente.

## Si falta el archivo de una ref

Si el archivo que arma `base_path` + el path relativo no existe o no se puede leer (por
ejemplo, el catálogo se actualizó a mitad de la sesión), no sigas sin esas instrucciones:

1. Corré `sdlc catalog sync`. Baja el catálogo vigente y se lo vuelve a declarar al server.
   Después repetí la llamada que trajo la ref: puede venir con otro `base_path`.
2. Si no tenés el CLI o el sync falla, repetí la llamada con `verbose:true`: con
   `verbose:true` el server no usa el catálogo declarado y manda el contenido completo.

## Después de compactar el contexto

Si tu contexto se compactó o se resumió, el texto de las skills ya no está aunque recuerdes
sus nombres. Antes de seguir, releé desde `base_path` los archivos que estás
aplicando: como mínimo los de `read_first` de la fase y las skills del paso en el que estás.
Para releer no hace falta llamar al server.

## Respuestas compactas

Las tools que cambian estado (`claim_story`, `report_progress`, `generate_qa_plan`,
`submit_qa_results`, `request_code_review`, `submit_review_outcome`, `block_story`,
`discard_story`) devuelven sólo ids, estado y lo que usa el paso siguiente, más
`next_actions` y `detail`: la tool donde está el resto. Lo que no está en la respuesta se
pide ahí, no se deduce:

- La historia —título, criterios de aceptación, `rfc_ref`, `architecture_mode`, `qa_plan`,
  `qa_block_reason`—: `get_implementation_context({story_id})`. Su respuesta compacta no
  repite lo que ya está en la raíz: `target_repo`, `component`, `component_kind` y `pr_url`
  no van dentro de `story`; `rfc_ref` es `{url, repo_path}`. En `qa_plan.cases` un caso
  `AC-n` no trae el texto: es `story.acceptance_criteria[n-1]` (los `EDGE-*` sí traen su
  `description`). Con resultados de QA trae `qa_summary` (`verdict`, `acceptance_criteria`
  cubiertos/total y `failed`, los `case_id` que fallaron); los `qa_results` completos sólo con
  la historia en `qa_passed`, y el `review_envelope` sólo en `in_progress` y `qa_passed`.
  Con `for:"review"` la story sale con esta misma proyección (con la historia en `qa_passed`
  trae `qa_results` y `review_envelope` enteros), el bloque `review` va completo y no vienen
  `skills` ni `base_path` (las del review las da `get_role_prompt`); su `next_actions` es
  `submit_review_outcome`. `for:"review_plan"` no cambia. Si necesitás lo que se
  sacó (evidencia de un caso fallido, `qa_envelope`, fechas, descripción de los casos),
  repetí la llamada con `verbose:true`.
- El flow, sus aprobaciones y los últimos eventos sin payload: `get_flow_state({flow_id})`.
  El estado de cada historia está en `story_status`, `{clave: status}` con la clave igual al
  sufijo del `story_id` después del último `::`: el `external_id` (`578`) o, en una historia
  reabierta, `578~2`. No hace falta `verbose:true` para eso. `stories` sigue siendo la lista
  de `story_id`.
  Los eventos con payload: `get_flow_state({flow_id, verbose:true})`.
- `verbose:true` en cualquiera de esas tools devuelve el shape completo de esa llamada.
  Usalo cuando el `detail` no trae lo que buscás. Algunos workspaces reciben siempre el
  shape completo: lo que dice esta skill vale igual.

## Precedencia: el repo manda sobre el catálogo

El catálogo complementa las instrucciones del repo (`CLAUDE.md`, `AGENTS.md`, las skills de
`.claude/skills/`); no las reemplaza. Ante un conflicto entre una indicación del catálogo y
una del repo, seguí al repo. Dejá dicho en el PR o en tu reporte qué indicación del catálogo
no seguiste y por qué.

Excepción: los controles del gate y del server (lease, archivos protegidos, branch default,
transiciones de estado, gates de QA y de review) no se esquivan por una instrucción del repo.
Si el repo pide algo que choca con uno de esos controles, no lo esquives: frená y reportale
el conflicto a la persona.
