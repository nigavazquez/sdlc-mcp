# Evals del catálogo en tu repo

Corren las instrucciones de tu catálogo (`CLAUDE.md`, skills, subagentes) contra un agente real y
chequean, sin un modelo de juez, qué tools llamó y qué escribió. Detalle del formato en el
RFC `playbook-metricas-evals-puertas`.

1. Copiá `config.yaml` y `catalog/` a `evals/` de tu repo. `config.yaml` define los destinos
   (agente y modelos por nivel); sólo los `required: true` deciden el código de salida.
2. Copiá `workflow.yml` a `.github/workflows/evals.yml`. Corre en PRs que tocan instrucciones o
   `evals/`, y una vez por semana con el set completo. No corre en PRs desde forks. No lo marques
   como required.
3. Cargá los secrets de los destinos que uses (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
   `GEMINI_API_KEY`) y `SDLC_EVAL_TOKEN` para reportar. Para `claude` podés usar
   `CLAUDE_CODE_OAUTH_TOKEN` (de `claude setup-token`, plan de suscripción) en vez de
   `ANTHROPIC_API_KEY`. Un destino sin secret se saltea con aviso.
4. Escribí tus casos con `sdlc eval new --from-flow <flow_id>` a partir de un arreglo real.

Local: `sdlc eval --dir evals --target claude --server-cmd "node apps/server/dist/index.js"`.
Los casos de `catalog/` asumen un server con `BACKLOG_APPROVAL_REQUIRED=false` y
`APPROVALS_REQUIRED=false`. Cada intento tiene un tope de 0,5 USD.
