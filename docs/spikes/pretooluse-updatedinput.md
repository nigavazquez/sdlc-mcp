# Spike #106: `updatedInput` de PreToolUse sobre tools MCP

Historia #106 del flow `optimizer-tokens` (épica #105). Resuelve la pregunta abierta del RFC
`optimizer-tokens`: ¿el hook `PreToolUse` de Claude Code puede modificar el input de las tools
`mcp__sdlc__*` para que el CLI declare el catálogo local (`catalog: {digest, have}`)?

**Decisión: sí aplica. La historia 5 (#110) sigue el plan del RFC: el CLI inyecta `catalog`
por `updatedInput`.** El fallback (contenido completo + aviso de `sdlc doctor`) queda solo para
versiones de Claude Code en las que la inyección no llegue al server.

## Entorno probado

- Claude Code **2.1.326**, sesiones headless (`claude -p`) con `--settings` aparte, sin tocar
  `.claude/settings.json` del repo.
- Node v25.8.1, macOS (Darwin 25.6.0), 2026-12-01.
- Server: la instancia nigav (`http://localhost:3100/mcp`, transporte HTTP) y un MCP stdio de
  prueba (`echo-server.mjs`) que registra los argumentos crudos que llegan por el cable, con el
  mismo `inputSchema` estricto (`additionalProperties: false`) que el server real.

Archivos en [`pretooluse-updatedinput/`](pretooluse-updatedinput/).

## Resultados

| #   | Prueba                                                                                                                                                                                             | Resultado                                                                                                                                                                                                                                        |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | `hook.mjs` reemplaza `flow_id: "spike-106-probe"` por un flow real; llamada a la instancia nigav                                                                                                   | La respuesta trae el flow real: el server ejecutó con el input modificado (`run-swap.jsonl`).                                                                                                                                                    |
| 2   | Igual, pero además agrega `catalog`; 3 llamadas a la instancia nigav                                                                                                                               | Las 3 responden `ok:true`. La instancia (versión previa a #107) no registra inputs, así que no prueba la recepción del campo (`run-catalog.jsonl`).                                                                                              |
| 3   | Igual contra el MCP de prueba                                                                                                                                                                      | El server **recibió** `{"flow_id": "<real>", "catalog": {"digest": "sha256:000…", "have": []}}`. Claude Code no valida `updatedInput` contra el `inputSchema` de la tool: el campo extra llega aunque el schema sea estricto (`run-echo.jsonl`). |
| 4   | `pre-sdlc.ts` (prototipo realista con `localCatalogClaim` de #109) sobre un catálogo 0.16.0 real instalado con `installCatalog` (40 entradas), **sin `permissionDecision`**, con la tool permitida | El server recibió `catalog` con el digest `sha256:f29e5029…` y los 40 sha de `have`.                                                                                                                                                             |
| 5   | Igual que 4, con la tool **sin permiso**                                                                                                                                                           | La llamada queda denegada como siempre y el server no recibe nada: el hook no saltea permisos.                                                                                                                                                   |

Conclusiones para #110:

- `updatedInput` aplica a tools MCP y llega al server tal cual.
- **No hay que emitir `permissionDecision`.** Con `updatedInput` solo, el input se modifica
  y la decisión de permisos sigue siendo la normal (prueba 5). Emitir `"allow"` aprobaría
  la tool sin preguntar, y eso no es lo que queremos.
- Hay que devolver el input **completo** (`{...tool_input, catalog}`), porque `updatedInput`
  reemplaza el input entero.
- El modo tiene que fallar abierto: si no hay catálogo local o hay un error, sale sin
  imprimir nada y la tool corre con su input original.

## Tiempo por llamada (presupuesto del RFC: 30 ms)

Proceso completo (spawn de `node` + lectura de stdin + salida), 40 corridas por fila:

| Qué                                                        | p50     | p95     | máx     |
| ---------------------------------------------------------- | ------- | ------- | ------- |
| `node -e ''` (piso del runtime)                            | 20,7 ms | 21,9 ms | 22,9 ms |
| `hook.mjs` (sin I/O de catálogo)                           | 23,8 ms | 25,3 ms | —       |
| `pre-sdlc.mjs` (`localCatalogClaim`, 40 stats)             | 24,5 ms | 26,6 ms | 33,6 ms |
| `gate.mjs --version` (bundle del gate, 34 KB, sin trabajo) | 25,1 ms | 28,3 ms | 36,6 ms |

Lo que mide el hook por dentro, sin contar el arranque de node, es de 1,8 a 4,3 ms.

Entra en el presupuesto en p50 y p95, pero con poco margen. Casi todo el costo es el arranque de
node (~21 ms), no el trabajo del hook. Si #110 corre como modo del bundle del gate
(`sdlc-gate.mjs pre-sdlc`), hay que esperar ~26-29 ms en p95 en esta máquina. En una máquina
más lenta puede pasar de 30 ms. Recomendaciones para #110:

- Despachar `pre-sdlc` lo antes posible en `gate/main.ts`, antes de importar o ejecutar lo que
  usa el gate de commits. Si el costo de parseo del bundle importa, conviene un bundle aparte y
  chico solo para este modo.
- `localCatalogClaim` no hashea, solo hace `stat`: su costo es marginal (~1 ms con 40 archivos).
- Medir de nuevo en el test de #110 con el bundle final y fijar un tope (por ejemplo, p95 < 30 ms
  en CI, como reporte y no como bloqueo, porque los runners varían).

## Cómo reproducir

```sh
D=$PWD/docs/spikes/pretooluse-updatedinput
# 1-3: hook mínimo (SPIKE_MODE=swap-only solo reemplaza flow_id)
SPIKE_DIR=$D SPIKE_LOG=$D/run.jsonl SPIKE_REAL_FLOW=<flow real> \
  claude -p 'Llamá a mcp__sdlc__get_flow_state con flow_id "spike-106-probe"' \
  --settings $D/settings.spike.json --allowedTools mcp__sdlc__get_flow_state
# 3-5: contra el MCP de prueba (agregar --mcp-config con las variables resueltas)
SPIKE_DIR=$D REPO=$PWD ... --mcp-config $D/mcp.spike.json --strict-mcp-config
# 4-5: prototipo realista (bundle con esbuild; SPIKE_HOME con un catálogo instalado)
esbuild $D/pre-sdlc.ts --bundle --platform=node --format=esm --outfile=$D/pre-sdlc.mjs
```
