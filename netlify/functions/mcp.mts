// ============================================================================
// Sandwich Montessori School — Breezy MCP server
// Netlify serverless function, zero dependencies.
// Speaks the MCP "Streamable HTTP" transport: POST JSON-RPC to this path.
//
// Purpose: let Claude read Breezy scorecards and move candidates between
// pipeline stages, so team leads only have to interview and score.
// ============================================================================

// ---------------------------- CONFIG ----------------------------------------
const SERVER_INFO = { name: "sms-breezy-mcp", version: "1.0.0" };

const API_BASE = "https://api.breezy.hr/v3";

// Breezy sends the raw token, with no "Bearer" prefix.
const TOKEN_ENV = "BREEZY_TOKEN";
const COMPANY_ENV = "BREEZY_COMPANY_ID";
const REQUIRED_ENV = [TOKEN_ENV, COMPANY_ENV];
// ----------------------------------------------------------------------------

const PROTOCOL_VERSION = "2024-11-05";

function env(key: string): string | undefined {
  // @ts-ignore Netlify global exists at runtime
  const fromNetlify = (globalThis as any).Netlify?.env?.get?.(key);
  return fromNetlify ?? (globalThis as any).process?.env?.[key];
}

function companyId(): string {
  return (env(COMPANY_ENV) || "").trim();
}

async function api(
  path: string,
  params?: Record<string, any>,
  init?: RequestInit,
) {
  const token = env(TOKEN_ENV);
  if (!token) return { status: 0, ok: false, data: `${TOKEN_ENV} env var is not set` };
  const url = new URL(API_BASE + path);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    }
  }
  const headers: Record<string, string> = {
    Authorization: token.trim(),
    Accept: "application/json",
    ...(init?.headers as Record<string, string> | undefined),
  };
  let res: Response;
  try {
    res = await fetch(url.toString(), { ...init, headers });
  } catch (e: any) {
    return { status: 0, ok: false, data: `network error: ${e?.message || e}` };
  }
  const raw = await res.text();
  let data: any;
  try { data = JSON.parse(raw); } catch { data = raw; }
  return { status: res.status, ok: res.ok, data };
}

// Breezy scorecards rate each criterion on a five point scale. The API returns
// these as numbers; this maps whatever shape comes back to 1..5 so the gate can
// be expressed as a plain percentage.
function ratingToNumber(v: any): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") {
    if (v >= 1 && v <= 5) return v;          // already 1..5
    if (v >= -2 && v <= 2) return v + 3;     // -2..2 scale
    return null;
  }
  const s = String(v).toLowerCase().trim();
  const words: Record<string, number> = {
    "strong_no": 1, "strong no": 1, "definitely_no": 1, "double_thumbs_down": 1,
    "no": 2, "thumbs_down": 2,
    "neutral": 3, "mixed": 3, "maybe": 3,
    "yes": 4, "thumbs_up": 4,
    "strong_yes": 5, "strong yes": 5, "definitely_yes": 5, "double_thumbs_up": 5,
  };
  if (s in words) return words[s];
  const n = Number(s);
  if (!Number.isNaN(n)) return ratingToNumber(n);
  return null;
}

// Walks an arbitrary scorecard payload and pulls out every numeric rating.
function collectRatings(node: any, out: number[] = []): number[] {
  if (node === null || node === undefined) return out;
  if (Array.isArray(node)) {
    for (const item of node) collectRatings(item, out);
    return out;
  }
  if (typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      const key = k.toLowerCase();
      if (
        (key === "rating" || key === "score" || key === "value" || key === "result") &&
        (typeof v === "number" || typeof v === "string")
      ) {
        const n = ratingToNumber(v);
        if (n !== null) out.push(n);
      } else {
        collectRatings(v, out);
      }
    }
  }
  return out;
}

function scorePercent(ratings: number[]): number | null {
  if (!ratings.length) return null;
  const total = ratings.reduce((a, b) => a + b, 0);
  return Math.round((total / (ratings.length * 5)) * 1000) / 10;
}

// ------------------------------ TOOLS ---------------------------------------
const TOOLS: Record<string, { def: any; run: (args: any) => Promise<any> }> = {

  breezy_positions: {
    def: {
      name: "breezy_positions",
      description:
        "List the school's Breezy positions, with their id, name and state. Use this to find a position id before asking for candidates.",
      inputSchema: {
        type: "object",
        properties: {
          state: {
            type: "string",
            description: "Optional filter, for example published, draft, archived, closed.",
          },
        },
      },
    },
    run: async (args: any) => {
      const r = await api(`/company/${companyId()}/positions`, { state: args?.state });
      if (!r.ok) return { httpStatus: r.status, error: r.data };
      const list = Array.isArray(r.data) ? r.data : r.data?.positions || r.data;
      if (!Array.isArray(list)) return list;
      return list.map((p: any) => ({
        id: p._id || p.id,
        name: p.name || p.title,
        state: p.state,
        pipeline: p.pipeline_id || p.pipeline,
        candidate_count: p.candidates,
      }));
    },
  },

  breezy_stages: {
    def: {
      name: "breezy_stages",
      description:
        "List the pipeline stages for one position, with the stage id and name. You need a stage id to move a candidate.",
      inputSchema: {
        type: "object",
        properties: {
          position_id: { type: "string", description: "The Breezy position id." },
        },
        required: ["position_id"],
      },
    },
    run: async (args: any) => {
      const r = await api(`/company/${companyId()}/position/${args.position_id}/pipeline`);
      if (!r.ok) return { httpStatus: r.status, error: r.data };
      const stages = r.data?.stages || r.data;
      if (!Array.isArray(stages)) return r.data;
      return stages.map((s: any) => ({ id: s._id || s.id, name: s.name, type: s.type }));
    },
  },

  breezy_candidates: {
    def: {
      name: "breezy_candidates",
      description:
        "List candidates on one position. Returns each candidate's id, name, current stage and when they last moved.",
      inputSchema: {
        type: "object",
        properties: {
          position_id: { type: "string", description: "The Breezy position id." },
          stage_id: { type: "string", description: "Optional. Only candidates in this stage." },
        },
        required: ["position_id"],
      },
    },
    run: async (args: any) => {
      const r = await api(
        `/company/${companyId()}/position/${args.position_id}/candidates`,
        { stage_id: args?.stage_id, page_size: 100 },
      );
      if (!r.ok) return { httpStatus: r.status, error: r.data };
      const list = Array.isArray(r.data) ? r.data : r.data?.candidates || r.data;
      if (!Array.isArray(list)) return r.data;
      return list.map((c: any) => ({
        id: c._id || c.id,
        name: c.name,
        email: c.email_address || c.email,
        stage: c.stage?.name || c.stage,
        stage_id: c.stage?._id || c.stage_id,
        updated: c.updated_date || c.updated,
        created: c.creation_date || c.created,
      }));
    },
  },

  breezy_candidate: {
    def: {
      name: "breezy_candidate",
      description:
        "Full record for one candidate, including whatever scorecard data Breezy returns. Use breezy_candidate_score for the computed percentage.",
      inputSchema: {
        type: "object",
        properties: {
          position_id: { type: "string" },
          candidate_id: { type: "string" },
        },
        required: ["position_id", "candidate_id"],
      },
    },
    run: async (args: any) => {
      const r = await api(
        `/company/${companyId()}/position/${args.position_id}/candidate/${args.candidate_id}`,
      );
      if (!r.ok) return { httpStatus: r.status, error: r.data };
      return r.data;
    },
  },

  breezy_candidate_score: {
    def: {
      name: "breezy_candidate_score",
      description:
        "Work out a candidate's scorecard percentage. Breezy rates each criterion on a five point scale, so this returns the average as a percentage of 100. The school's bar is 70 percent or better to advance; below that goes to Holding. Returns null when nobody has scored them yet.",
      inputSchema: {
        type: "object",
        properties: {
          position_id: { type: "string" },
          candidate_id: { type: "string" },
        },
        required: ["position_id", "candidate_id"],
      },
    },
    run: async (args: any) => {
      const r = await api(
        `/company/${companyId()}/position/${args.position_id}/candidate/${args.candidate_id}`,
      );
      if (!r.ok) return { httpStatus: r.status, error: r.data };
      const c = r.data || {};
      const source = c.scorecards ?? c.scorecard ?? c.feedback ?? c;
      const ratings = collectRatings(source);
      const pct = scorePercent(ratings);
      return {
        candidate_id: args.candidate_id,
        name: c.name,
        stage: c.stage?.name || c.stage,
        ratings_found: ratings.length,
        ratings,
        score_percent: pct,
        meets_bar: pct === null ? null : pct >= 70,
        note:
          ratings.length === 0
            ? "No ratings found on this candidate. Either nobody has filled the scorecard in yet, or the API returns scorecards on a different endpoint. Try breezy_candidate to inspect the raw record."
            : undefined,
      };
    },
  },

  breezy_get: {
    def: {
      name: "breezy_get",
      description:
        "Read-only escape hatch. GET any Breezy API path, for exploring endpoints this server does not wrap yet. Path is appended to https://api.breezy.hr/v3 and must start with a slash.",
      inputSchema: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "For example /company/abc123/position/def456/candidate/ghi789/scorecards",
          },
        },
        required: ["path"],
      },
    },
    run: async (args: any) => {
      const p = String(args?.path || "");
      if (!p.startsWith("/")) return { error: "path must start with /" };
      const r = await api(p);
      return { httpStatus: r.status, ok: r.ok, data: r.data };
    },
  },

  breezy_move_candidate: {
    def: {
      name: "breezy_move_candidate",
      description:
        "Move one candidate into a different pipeline stage. This is the only tool here that changes anything in Breezy. Moving a candidate fires that stage's automations, so the candidate may be emailed. Always check the score first.",
      inputSchema: {
        type: "object",
        properties: {
          position_id: { type: "string" },
          candidate_id: { type: "string" },
          stage_id: { type: "string", description: "The destination stage id, from breezy_stages." },
        },
        required: ["position_id", "candidate_id", "stage_id"],
      },
    },
    run: async (args: any) => {
      const r = await api(
        `/company/${companyId()}/position/${args.position_id}/candidate/${args.candidate_id}/stage`,
        undefined,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ stage_id: args.stage_id }),
        },
      );
      if (!r.ok) return { httpStatus: r.status, error: r.data };
      return { moved: true, httpStatus: r.status, data: r.data };
    },
  },
};
// ----------------------------------------------------------------------------

function rpcResult(id: any, result: any) { return { jsonrpc: "2.0", id, result }; }
function rpcError(id: any, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

async function handleRpc(msg: any) {
  const { id, method, params } = msg || {};
  switch (method) {
    case "initialize":
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, { tools: Object.values(TOOLS).map((t) => t.def) });
    case "tools/call": {
      const tool = TOOLS[params?.name];
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${params?.name}`);
      try {
        const out = await tool.run(params?.arguments || {});
        return rpcResult(id, {
          content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
          isError: !!(out && out.error),
        });
      } catch (e: any) {
        return rpcResult(id, {
          content: [{ type: "text", text: `Tool error: ${e?.message || e}` }],
          isError: true,
        });
      }
    }
    default:
      if (id === undefined || id === null) return null;
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

function pathTokenOk(req: Request, context?: any): boolean {
  const required = env("MCP_PATH_TOKEN")?.trim();
  if (!required) return true;
  if (context?.params?.token && context.params.token === required) return true;
  try {
    const u = new URL(req.url);
    if (u.pathname.replace(/\/+$/, "").endsWith(`/${required}`)) return true;
    if (u.searchParams.get("token") === required) return true;
  } catch { /* fall through */ }
  return false;
}

export default async (req: Request, context?: any) => {
  if (req.method === "GET") {
    const envStatus: Record<string, boolean> = {};
    for (const k of REQUIRED_ENV) envStatus[k] = !!env(k);
    envStatus["MCP_PATH_TOKEN"] = !!env("MCP_PATH_TOKEN");
    envStatus["MCP_SHARED_SECRET"] = !!env("MCP_SHARED_SECRET");
    return new Response(JSON.stringify({
      server: SERVER_INFO,
      status: "ok",
      transport: "streamable-http (POST JSON-RPC to this path)",
      tools: Object.keys(TOOLS),
      env: envStatus,
      endpointLocked: !!env("MCP_PATH_TOKEN"),
      diagnostics: {
        observedPathname: (() => { try { return new URL(req.url).pathname; } catch { return null; } })(),
        routeParams: context?.params ?? null,
        pathTokenCheckWouldPass: pathTokenOk(req, context),
        companyIdSet: !!companyId(),
      },
    }, null, 2), { headers: { "content-type": "application/json" } });
  }
  if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });

  if (!pathTokenOk(req, context)) {
    return new Response(JSON.stringify(rpcError(null, -32001, "Unauthorized")),
      { status: 401, headers: { "content-type": "application/json" } });
  }

  const secret = env("MCP_SHARED_SECRET");
  if (secret) {
    const auth = req.headers.get("authorization") || "";
    if (auth !== `Bearer ${secret}`) {
      return new Response(JSON.stringify(rpcError(null, -32001, "Unauthorized")),
        { status: 401, headers: { "content-type": "application/json" } });
    }
  }

  let body: any;
  try { body = await req.json(); } catch {
    return new Response(JSON.stringify(rpcError(null, -32700, "Parse error")),
      { status: 400, headers: { "content-type": "application/json" } });
  }

  if (Array.isArray(body)) {
    const responses = (await Promise.all(body.map(handleRpc))).filter((r) => r !== null);
    return new Response(JSON.stringify(responses), { headers: { "content-type": "application/json" } });
  }
  const response = await handleRpc(body);
  if (response === null) return new Response(null, { status: 202 });
  return new Response(JSON.stringify(response), { headers: { "content-type": "application/json" } });
};

export const config = { path: ["/mcp", "/mcp/:token"] };
