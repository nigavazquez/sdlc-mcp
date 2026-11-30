---
id: skill-catalogo-local
version: 0.1.0
description: "En toda fase, cuando get_role_prompt devuelve un índice o una respuesta trae refs al catálogo o un detail: cómo leer los archivos locales por path, qué leer primero, qué releer después de compactar el contexto y dónde está lo que una respuesta compacta no trae."
---

# Skill: Catálogo local y respuestas compactas

Los prompts, skills y templates del catálogo pueden estar en tu máquina: el CLI `sdlc` los
sincroniza y le avisa al server qué archivos tenés verificados. Cuando los tenés, el server
no te los manda: te dice dónde leerlos.

## El índice de `get_role_prompt`

`get_role_prompt` devuelve `{role, phase, version, read_first, on_demand, base_path}` en vez
del markdown cuando tenés todos los archivos de la fase.

- `base_path` es la carpeta del catálogo local. Los paths de `read_first` y de `on_demand`
  son relativos a ella: el archivo es `base_path` + path.
- **`~` es literal.** `base_path` empieza con `~/`: reemplazalo por el home del usuario
  (`$HOME`) antes de leer. Tu herramienta de lectura no lo expande.
- `read_first` es el prompt del rol y el de la fase. Leelos completos antes de la primera
  acción de la fase: son tus instrucciones.
- `on_demand` son skills y templates, cada uno con `summary` y `when`. Leé una entrada cuando
  un paso de la fase la nombra o cuando su `when` describe lo que estás por hacer.

## Refs en las demás respuestas

`claim_story`, `get_implementation_context` y el bundle de `get_role_prompt` traen cada skill
como ref `{id, version, sha256, path, summary}` cuando la tenés. Acá `path` es completo, no
relativo: leé el archivo de ahí, expandiendo el `~` igual que con `base_path`.

Una skill que llega con `markdown` en vez de `path` es una que tu catálogo local no tenía
verificada: usá ese texto, que es el vigente.

## Después de compactar el contexto

Si tu contexto se compactó o se resumió, el texto de las skills ya no está aunque recuerdes
sus nombres. Antes de seguir, releé por `path` (o `base_path` + path) los archivos que estás
aplicando: como mínimo los de `read_first` de la fase y las skills del paso en el que estás.
Para releer no hace falta llamar al server.

## Respuestas compactas

Las tools que cambian estado (`claim_story`, `report_progress`, `generate_qa_plan`,
`submit_qa_results`, `request_code_review`, `submit_review_outcome`, `block_story`,
`discard_story`) devuelven sólo ids, estado y lo que usa el paso siguiente, más
`next_actions` y `detail`: la tool donde está el resto. Lo que no está en la respuesta se
pide ahí, no se deduce:

- La historia completa —título, criterios de aceptación, `rfc_ref`, `architecture_mode`,
  `qa_plan`, `qa_block_reason`, `qa_results`—: `get_implementation_context({story_id})`.
- El flow, sus aprobaciones y los últimos eventos sin payload: `get_flow_state({flow_id})`.
  Los eventos con payload: `get_flow_state({flow_id, verbose:true})`.
- `verbose:true` en cualquiera de esas tools devuelve el shape completo de esa llamada.
  Usalo cuando el `detail` no trae lo que buscás. Algunos workspaces reciben siempre el
  shape completo: lo que dice esta skill vale igual.
