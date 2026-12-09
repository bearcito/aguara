// Servidor local para probar sin Vercel ni base de datos (todo en memoria).
import { createServer } from "node:http";
import { handle, HttpError } from "./lib/core.js";

process.env.TEAM_CODE ??= "prueba";
const port = Number(process.env.PORT ?? 8787);
createServer(async (req, res) => {
  const cors = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
  };
  if (req.method === "OPTIONS") return res.writeHead(204, cors).end();
  let raw = "";
  for await (const c of req) raw += c;
  const route = new URL(req.url, "http://x").pathname.replace(/^\/api\//, "");
  try {
    const out = await handle(route, req.method, req.headers, raw ? JSON.parse(raw) : {});
    res.writeHead(200, { ...cors, "Content-Type": "application/json" }).end(JSON.stringify(out));
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    res.writeHead(status, { ...cors, "Content-Type": "application/json" }).end(JSON.stringify({ error: e.message }));
  }
}).listen(port, () => console.log(`logros en http://localhost:${port} (código de equipo: ${process.env.TEAM_CODE})`));
