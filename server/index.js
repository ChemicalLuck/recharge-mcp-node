// stdio entry: Claude Desktop (.mcpb) and local MCP clients.
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { loadStoresFromEnv, StoreError } from "./stores.js";
import { createServer } from "./app.js";

let registry;
try {
  registry = loadStoresFromEnv();
} catch (err) {
  console.error(err instanceof StoreError ? err.message : err);
  process.exit(1);
}

const server = createServer({ registry });

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
