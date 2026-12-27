// פונקציית השרת: ניהול אנשים, הזמנות, מפתחות בוט, וגישת קריאה לבוט.
import { createClient } from "npm:@supabase/supabase-js@2";

const URL_ = Deno.env.get("SUPABASE_URL")!;
const SECRET = (() => {
  const many = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (many) {
    const k = JSON.parse(many);
    const v = k.default ?? Object.values(k)[0];
    if (v) return v as string;
  }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
})();
const db = createClient(URL_, SECRET, { auth: { persistSession: false, autoRefreshToken: false } });

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-api-key",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });

class Fail extends Error {
  constructor(public code: string, public status = 400) { super(code); }
}
// deno-lint-ignore no-explicit-any
const ok = <T>(r: { data: T; error: any }): T => {
  if (r.error) throw r.error.code === "23505" ? new Fail("already_exists", 409) : r.error;
  return r.data;
};

const token = (prefix = "") =>
  prefix + [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha = async (s: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

type Member = { id: string; user_id: string | null; email: string; name: string; role: string; can_edit: boolean };

async function caller(req: Request): Promise<Member> {
  const jwt = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const { data } = jwt ? await db.auth.getUser(jwt) : { data: { user: null } };
  if (!data.user) throw new Fail("not_signed_in", 401);
  const m = ok(await db.from("members").select("*").eq("user_id", data.user.id).maybeSingle());
  if (!m) throw new Fail("no_access", 403);
  return m as Member;
}

async function target(me: Member, id: unknown): Promise<Member> {
  const m = ok(await db.from("members").select("*").eq("id", str(id, 40)).maybeSingle()) as Member | null;
  if (!m) throw new Fail("not_found", 404);
  // מנהל לא נוגע בבעלים או במנהלים אחרים, אחרת הוא יכול להשתלט על החשבון שלהם
  if (m.role === "owner" || (m.role === "admin" && me.role !== "owner")) throw new Fail("forbidden", 403);
  return m;
}

const role = (me: Member, r: unknown) => {
  if (r !== "admin" && r !== "all" && r !== "limited") throw new Fail("bad_role");
  if (r === "admin" && me.role !== "owner") throw new Fail("forbidden", 403);
  return r;
};

async function newInvite(memberId: string) {
  const t = token();
  ok(await db.from("invites").delete().eq("member_id", memberId));
  ok(await db.from("invites").insert({ token_hash: await sha(t), member_id: memberId }));
  return t;
}

async function liveInvite(t: unknown) {
  const hash = await sha(str(t, 100));
  const inv = ok(await db.from("invites").select("token_hash, members(*)").eq("token_hash", hash)
    .is("used_at", null).gt("expires_at", new Date().toISOString()).maybeSingle());
  if (!inv) throw new Fail("invite_invalid", 410);
  return { hash, member: inv.members as unknown as Member };
}

// deno-lint-ignore no-explicit-any
type Body = Record<string, any>;

const open: Record<string, (b: Body) => Promise<unknown>> = {
  async invite_info(b) {
    const { member } = await liveInvite(b.token);
    return { email: member.email, name: member.name, existing: !!member.user_id };
  },
  async invite_accept(b) {
    const password = typeof b.password === "string" ? b.password : "";
    if (password.length < 8 || password.length > 72) throw new Fail("weak_password");
    const { hash, member } = await liveInvite(b.token);
    const used = ok(await db.from("invites").update({ used_at: new Date().toISOString() })
      .eq("token_hash", hash).is("used_at", null).select("token_hash")) as unknown[];
    if (!used.length) throw new Fail("invite_invalid", 410);
    try {
      if (member.user_id) {
        ok(await db.auth.admin.updateUserById(member.user_id, { password }));
      } else {
        // חשבון שמישהו פתח מראש עם המייל הזה, בלי הזמנה, נמחק ולא מקבל גישה
        const stray = ok(await db.rpc("auth_user_by_email", { addr: member.email }));
        if (stray) ok(await db.auth.admin.deleteUser(stray as string));
        const made = ok(await db.auth.admin.createUser({ email: member.email, password, email_confirm: true }));
        ok(await db.from("members").update({ user_id: made.user!.id }).eq("id", member.id));
      }
    } catch (e) {
      await db.from("invites").update({ used_at: null }).eq("token_hash", hash);
      // deno-lint-ignore no-explicit-any
      if ((e as any)?.code === "weak_password") throw new Fail("weak_password");
      throw e;
    }
    return { email: member.email };
  },
};

const admin: Record<string, (me: Member, b: Body) => Promise<unknown>> = {
  async member_add(me, b) {
    const email = str(b.email, 200).toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Fail("bad_email");
    const r = role(me, b.role);
    const m = ok(await db.from("members")
      .insert({ email, name: str(b.name, 120), role: r, can_edit: r === "admin" || !!b.can_edit })
      .select("id").single()) as { id: string };
    return { id: m.id, token: await newInvite(m.id) };
  },
  async member_update(me, b) {
    const m = await target(me, b.id);
    const r = role(me, b.role);
    ok(await db.from("members")
      .update({ name: str(b.name, 120), role: r, can_edit: r === "admin" || !!b.can_edit }).eq("id", m.id));
    return {};
  },
  async member_remove(me, b) {
    const m = await target(me, b.id);
    ok(await db.from("members").delete().eq("id", m.id));
    if (m.user_id) ok(await db.auth.admin.deleteUser(m.user_id));
    return {};
  },
  async member_link(me, b) {
    const m = await target(me, b.id);
    return { token: await newInvite(m.id) };
  },
  async transfer(me, b) {
    if (me.role !== "owner") throw new Fail("forbidden", 403);
    const { error } = await db.rpc("transfer_ownership", { from_member: me.id, to_member: str(b.id, 40) });
    if (error) throw new Fail("transfer_failed");
    return {};
  },
  async bot_key_add(_me, b) {
    const name = str(b.name, 80);
    if (!name) throw new Fail("missing_name");
    const key = token("crm_");
    ok(await db.from("bot_keys").insert({ name, key_hash: await sha(key), key_hint: key.slice(-4) }));
    return { key };
  },
  async bot_key_remove(_me, b) {
    ok(await db.from("bot_keys").delete().eq("id", str(b.id, 40)));
    return {};
  },
};

// GET /api/clients ,  /api/clients?search=...  ,  /api/clients?id=...
async function bot(req: Request, url: URL) {
  const key = req.headers.get("x-api-key") ??
    (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const row = key.startsWith("crm_")
    ? ok(await db.from("bot_keys").select("id").eq("key_hash", await sha(key)).maybeSingle())
    : null;
  if (!row) throw new Fail("bad_api_key", 401);
  await db.from("bot_keys").update({ last_used_at: new Date().toISOString() }).eq("id", row.id);

  // deno-lint-ignore no-explicit-any
  const rows: any[] = [];
  const id = url.searchParams.get("id");
  if (id && !/^[0-9a-f-]{36}$/i.test(id)) throw new Fail("bad_id");
  for (let from = 0; ; from += 1000) {
    let q = db.from("clients").select("*").order("name").order("id").range(from, from + 999);
    if (id) q = q.eq("id", id);
    const page = ok(await q)!;
    rows.push(...page);
    if (page.length < 1000) break;
  }
  const s = (url.searchParams.get("search") ?? "").trim().toLowerCase();
  const found = s ? rows.filter((c) => `${c.name}\n${c.occupation}`.toLowerCase().includes(s)) : rows;

  const paths = found.flatMap((c) => [c.strategy_file_path, c.creative_file_path]).filter(Boolean);
  const signed = new Map<string, string>();
  for (let i = 0; i < paths.length; i += 500) {
    const part = ok(await db.storage.from("client-files").createSignedUrls(paths.slice(i, i + 500), 86400));
    for (const f of part!) if (f.path && f.signedUrl) signed.set(f.path, f.signedUrl);
  }
  const file = (path: string | null, name: string | null) =>
    path ? { name, url: signed.get(path) ?? null } : null;

  return {
    generated_at: new Date().toISOString(),
    count: found.length,
    clients: found.map((c) => ({
      id: c.id,
      name: c.name,
      occupation: c.occupation,
      joined_on: c.joined_on,
      strategy_meeting_on: c.strategy_meeting_on,
      strategy: { link: c.strategy_url, file: file(c.strategy_file_path, c.strategy_file_name) },
      creative_meeting_on: c.creative_meeting_on,
      creative: {
        link: c.creative_url,
        file: file(c.creative_file_path, c.creative_file_name),
        status: c.creative_status,
      },
      shoot_on: c.shoot_on,
      editing_deadline: c.editing_deadline,
      videos_link: c.videos_url,
      landing_page_link: c.landing_url,
      updated_at: c.updated_at,
    })),
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  try {
    const url = new URL(req.url);
    if (req.method === "GET") {
      if (!/\/clients\/?$/.test(url.pathname)) throw new Fail("not_found", 404);
      return json(await bot(req, url));
    }
    if (req.method !== "POST") throw new Fail("not_found", 404);
    const b = (await req.json().catch(() => null)) as Body | null;
    const action = str(b?.action, 40);
    if (b && Object.hasOwn(open, action)) return json(await open[action](b));
    if (!b || !Object.hasOwn(admin, action)) throw new Fail("not_found", 404);
    const me = await caller(req);
    if (me.role !== "owner" && me.role !== "admin") throw new Fail("forbidden", 403);
    return json(await admin[action](me, b));
  } catch (e) {
    if (e instanceof Fail) return json({ error: e.code }, e.status);
    console.error(e);
    return json({ error: "server_error" }, 500);
  }
});
