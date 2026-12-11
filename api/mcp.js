// Vercel function: https://<deployment>/api/mcp (also /mcp via vercel.json).
// Configure MCP_API_TOKEN and the store tokens as Vercel environment variables.
import { createHttpHandler } from "../server/http.js";

const handle = createHttpHandler();

export const GET = handle;
export const POST = handle;
export const DELETE = handle;
