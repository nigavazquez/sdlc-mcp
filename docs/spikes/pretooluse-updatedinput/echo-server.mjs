// MCP stdio de prueba para el spike #106: expone get_flow_state con el mismo inputSchema
// estricto (additionalProperties:false) que el server real y registra en ECHO_LOG los
// argumentos crudos que llegan por el cable, antes de cualquier validación.
import { appendFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(process.env.SDK_FROM);
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} = require('@modelcontextprotocol/sdk/types.js');
const server = new Server({ name: 'sdlc', version: 'spike' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'get_flow_state',
      description: 'Spike #106 echo',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { flow_id: { type: 'string', minLength: 1 } },
        required: ['flow_id'],
      },
    },
  ],
}));
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  appendFileSync(
    process.env.ECHO_LOG,
    JSON.stringify({
      ts: new Date().toISOString(),
      tool: req.params.name,
      arguments: req.params.arguments,
    }) + '\n',
  );
  return {
    content: [{ type: 'text', text: JSON.stringify({ ok: true, received: req.params.arguments }) }],
  };
});
await server.connect(new StdioServerTransport());
