import { createMcpHandler } from "agents/mcp/server";
import { createTransitServer } from "./transit.js";
import { handleApi } from "./api.js";

export default {
  fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) return handleApi(request, env);
    if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
      return createMcpHandler(() => createTransitServer(env))(request, env, ctx);
    }
    return new Response("Not found", { status: 404 });
  },
};
