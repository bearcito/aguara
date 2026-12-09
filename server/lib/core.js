// Servidor de logros de Aguará: cuentas de compañeros (nombre + contraseña), sus logros y el
// ranking del equipo. Solo guarda logros (nivel, XP, racha, chocotortas, metas del día); nunca
// cuentas de los teléfonos.
import { randomBytes, scryptSync, timingSafeEqual, createHash } from "node:crypto";

const EMOJIS = ["🦊", "🐼", "🐯", "🦁", "🐸", "🐙", "🦄", "🐧", "🐨", "🐵", "🐺", "🦉"];

// ---------- Almacenamiento: Postgres (Neon) si hay DATABASE_URL; si no, memoria (pruebas). ----------
let storePromise;
export function store() {
  storePromise ??= process.env.DATABASE_URL ? pgStore() : Promise.resolve(memoryStore());
  return storePromise;
}

function memoryStore() {
  const users = [];
  const tokens = new Map();
  const stats = new Map();
  return {
    async userByName(key) {
      return users.find((u) => u.name_key === key) ?? null;
    },
    async createUser(name, key, passHash, emoji) {
      const u = { id: users.length + 1, name, name_key: key, pass_hash: passHash, emoji };
      users.push(u);
      return u;
    },
    async saveToken(hash, userId) {
      tokens.set(hash, userId);
    },
    async userByToken(hash) {
      const id = tokens.get(hash);
      return users.find((u) => u.id === id) ?? null;
    },
    async saveStats(userId, data, save) {
      stats.set(userId, { data, save, updated_at: new Date().toISOString() });
    },
    async loadSave(userId) {
      return stats.get(userId)?.save ?? null;
    },
    async board() {
      return users.map((u) => {
        const st = stats.get(u.id);
        return { id: u.id, name: u.name, emoji: u.emoji, data: st?.data ?? null, updated_at: st?.updated_at ?? null };
      });
    },
  };
}

async function pgStore() {
  const { neon } = await import("@neondatabase/serverless");
  const sql = neon(process.env.DATABASE_URL);
  await sql`CREATE TABLE IF NOT EXISTS users (
    id SERIAL PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE,
    pass_hash TEXT NOT NULL, emoji TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`;
  await sql`CREATE TABLE IF NOT EXISTS tokens (
    token_hash TEXT PRIMARY KEY, user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now())`;
  await sql`CREATE TABLE IF NOT EXISTS stats (
    user_id INT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, data JSONB NOT NULL,
    save JSONB, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`;
  return {
    async userByName(key) {
      return (await sql`SELECT * FROM users WHERE name_key = ${key}`)[0] ?? null;
    },
    async createUser(name, key, passHash, emoji) {
      return (await sql`INSERT INTO users (name, name_key, pass_hash, emoji) VALUES (${name}, ${key}, ${passHash}, ${emoji}) RETURNING *`)[0];
    },
    async saveToken(hash, userId) {
      await sql`INSERT INTO tokens (token_hash, user_id) VALUES (${hash}, ${userId})`;
    },
    async userByToken(hash) {
      return (await sql`SELECT u.* FROM tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ${hash}`)[0] ?? null;
    },
    async saveStats(userId, data, save) {
      await sql`INSERT INTO stats (user_id, data, save, updated_at)
                VALUES (${userId}, ${JSON.stringify(data)}, ${save === null ? null : JSON.stringify(save)}, now())
                ON CONFLICT (user_id) DO UPDATE SET data = EXCLUDED.data, save = COALESCE(EXCLUDED.save, stats.save), updated_at = now()`;
    },
    async loadSave(userId) {
      return (await sql`SELECT save FROM stats WHERE user_id = ${userId}`)[0]?.save ?? null;
    },
    async board() {
      return sql`SELECT u.id, u.name, u.emoji, s.data, s.updated_at FROM users u LEFT JOIN stats s ON s.user_id = u.id`;
    },
  };
}

// ---------- Utilidades ----------
const nameKey = (name) => name.normalize("NFKC").trim().toLowerCase();
function hashPass(pass) {
  const salt = randomBytes(16);
  return `${salt.toString("hex")}:${scryptSync(pass, salt, 32).toString("hex")}`;
}
function checkPass(pass, stored) {
  const [salt, hash] = stored.split(":");
  const a = scryptSync(pass, Buffer.from(salt, "hex"), 32);
  const b = Buffer.from(hash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}
const tokenHash = (t) => createHash("sha256").update(t).digest("hex");
async function newToken(db, userId) {
  const token = randomBytes(32).toString("base64url");
  await db.saveToken(tokenHash(token), userId);
  return token;
}
const publicUser = (u) => ({ id: u.id, name: u.name, emoji: u.emoji });

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const bad = (msg) => new HttpError(400, msg);

function str(v, field, min, max) {
  if (typeof v !== "string") throw bad(`falta ${field}`);
  const s = v.trim();
  if (s.length < min || s.length > max) throw bad(`${field}: entre ${min} y ${max} caracteres`);
  return s;
}
const num = (v, max = 1e9) => (Number.isFinite(v) ? Math.max(0, Math.min(max, Math.round(v))) : 0);

/** Solo se guardan números y textos cortos de logros: nada de datos de los teléfonos. */
function cleanStats(d) {
  if (!d || typeof d !== "object") throw bad("faltan los logros");
  const goals = Array.isArray(d.today?.goals) ? d.today.goals.slice(0, 20) : [];
  return {
    xp: num(d.xp),
    weekXp: num(d.weekXp),
    weekStart: typeof d.weekStart === "string" ? d.weekStart.slice(0, 10) : "",
    level: num(d.level, 1e6),
    streak: num(d.streak, 1e5),
    chocos: num(d.chocos, 1e5),
    today: {
      day: typeof d.today?.day === "string" ? d.today.day.slice(0, 10) : "",
      goals: goals.map((g) => ({
        title: typeof g?.title === "string" ? g.title.slice(0, 80) : "",
        n: num(g?.n, 1e5),
        target: num(g?.target, 1e5),
      })),
    },
  };
}

// ---------- Rutas ----------
async function authed(db, headers) {
  const auth = headers.authorization ?? headers.Authorization ?? "";
  const m = /^Bearer (.+)$/.exec(auth);
  const u = m ? await db.userByToken(tokenHash(m[1])) : null;
  if (!u) throw new HttpError(401, "sesión vencida: entrá de nuevo");
  return u;
}

export async function handle(route, method, headers, body) {
  const db = await store();
  if (route === "register" && method === "POST") {
    const code = process.env.TEAM_CODE;
    if (!code || typeof body?.team !== "string" || body.team.trim() !== code) throw new HttpError(403, "código de equipo incorrecto");
    const name = str(body.name, "nombre", 2, 24);
    const pass = str(body.password, "contraseña", 6, 100);
    const key = nameKey(name);
    if (await db.userByName(key)) throw new HttpError(409, "ese nombre ya está usado");
    const count = (await db.board()).length;
    const u = await db.createUser(name, key, hashPass(pass), EMOJIS[count % EMOJIS.length]);
    return { token: await newToken(db, u.id), user: publicUser(u) };
  }
  if (route === "login" && method === "POST") {
    const name = str(body?.name, "nombre", 1, 24);
    const pass = str(body?.password, "contraseña", 1, 100);
    const u = await db.userByName(nameKey(name));
    if (!u || !checkPass(pass, u.pass_hash)) throw new HttpError(401, "nombre o contraseña incorrectos");
    return { token: await newToken(db, u.id), user: publicUser(u) };
  }
  if (route === "me" && method === "PUT") {
    const u = await authed(db, headers);
    // "save": el progreso propio (metas, días, pendientes) para recuperarlo desde otra PC. Es
    // privado: el ranking solo muestra "stats".
    let save = null;
    if (body?.save !== undefined) {
      if (JSON.stringify(body.save).length > 200_000) throw bad("progreso demasiado grande");
      save = body.save;
    }
    await db.saveStats(u.id, cleanStats(body?.stats), save);
    return { ok: true };
  }
  if (route === "me" && method === "GET") {
    const u = await authed(db, headers);
    return { user: publicUser(u), save: await db.loadSave(u.id) };
  }
  if (route === "board" && method === "GET") {
    const u = await authed(db, headers);
    const rows = await db.board();
    return {
      me: u.id,
      users: rows.map((r) => ({ id: r.id, name: r.name, emoji: r.emoji, stats: r.data ?? null, updatedAt: r.updated_at })),
    };
  }
  throw new HttpError(404, "no existe");
}

/** Adaptador para funciones de Vercel (Node): CORS, JSON y errores. */
export function vercel(route) {
  return async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS");
    if (req.method === "OPTIONS") return res.status(204).end();
    try {
      let body = req.body;
      if (typeof body === "string") body = body ? JSON.parse(body) : {};
      res.status(200).json(await handle(route, req.method, req.headers, body ?? {}));
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      res.status(status).json({ error: status === 500 ? "error del servidor" : e.message });
    }
  };
}
export { HttpError };
