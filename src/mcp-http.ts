// Shared by the Shelf HTTP endpoint and its single-call JSON clients.
export const revision = "2026-07-28";
export const protocol = "io.modelcontextprotocol/protocolVersion";
export const capabilities = "io.modelcontextprotocol/clientCapabilities";

export function toolRequest(id: number, name: string, args: Record<string, unknown>, token: string): RequestInit {
  return {
    method: "POST",
    headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + token,
      "MCP-Protocol-Version": revision, "Mcp-Method": "tools/call", "Mcp-Name": name,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: {
      name, arguments: args, _meta: { [protocol]: revision, [capabilities]: {} },
    } }),
    signal: AbortSignal.timeout(30_000),
  };
}
