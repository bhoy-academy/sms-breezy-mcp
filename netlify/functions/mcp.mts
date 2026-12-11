// ============================================================================
// Sandwich Montessori School — Breezy MCP server
// Netlify serverless function, zero dependencies.
// Speaks the MCP "Streamable HTTP" transport: POST JSON-RPC to this path.
//
// Purpose: let Claude read Breezy candidate ratings and move candidates between
// pipeline stages, so team leads only have to interview and score.
// ============================================================================

// ---------------------------- CONFIG ----------------------------------------
const SERVER_INFO = { name: "sms-breezy-mcp", version: "1.5.0" };

const API_BASE = "https://api.breezy.hr/v3";

// Breezy sends the raw token, with no "Bearer" prefix.
const TOKEN_ENV = "BREEZY_TOKEN";
const COMPANY_ENV = "BREEZY_COMPANY_ID";
const REQUIRED_ENV = [TOKEN_ENV, COMPANY_ENV];

// The school's bar. A candidate at or above this advances; below it they go to
// Holding rather than being disqualified.
const PASS_MARK = 70;

// End states. A candidate here keeps whatever rating they had when they were
// last considered, so scoring them again would drag hired and rejected people
// back into the pipeline. See SAFETY.md.
const TERMINAL_STAGES = new Set(["hired", "disqualified", "holding"]);

// Stages a score must never move anyone out of, because a person decides there.
// Candidate Review sits directly before Hired, so without this a good score
// tells the connector to hire somebody. Hiring is the team's call, made in a
// meeting, and no number gets to make it.
const DECISION_STAGES = new Set(["candidate review"]);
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

// ---------------------------- SCORING ---------------------------------------
// Breezy puts the overall candidate rating on the candidate record, like this:
//
//   overall_score: {
//     very_good: [], good: ["<user id>"], neutral: [], poor: [], very_poor: [],
//     scored_count: 1, average_score: 7.5, score: 1
//   }
//
// average_score runs 0 to 10, where very poor is 0, poor 2.5, neutral 5,
// good 7.5 and very good 10. Multiply by ten for a percentage, so neutral is
// 50 percent and a thumbs up is 75 percent. It is null until somebody rates.
//
// Breezy does NOT expose the individual scorecard criteria through the API.
// Those still guide the interview and remain visible in Breezy for the record,
// but the gate below runs on this overall rating.

const BUCKETS = ["very_good", "good", "neutral", "poor", "very_poor"] as const;

function readOverall(c: any) {
  const o = c?.overall_score || {};
  const avg = typeof o.average_score === "number" ? o.average_score : null;
  const counts: Record<string, number> = {};
  for (const b of BUCKETS) counts[b] = Array.isArray(o[b]) ? o[b].length : 0;
  return {
    scored_count: typeof o.scored_count === "number" ? o.scored_count : 0,
    average_score: avg,
    score_percent: avg === null ? null : Math.round(avg * 10 * 10) / 10,
    ratings: counts,
  };
}

function stageName(c: any): string {
  return String(c?.stage?.name ?? c?.stage ?? "");
}

function verdict(pct: number | null, scoredCount: number, stage: string) {
  const s = stage.trim().toLowerCase();
  if (TERMINAL_STAGES.has(s)) {
    return {
      action: "skip",
      why: `${stage} is an end state. Nobody is moved out of it by score; that is a decision for the Monday review.`,
    };
  }
  if (DECISION_STAGES.has(s)) {
    return {
      action: "decide",
      why: `${stage} is where the team decides, and the next stage is Hired. Nobody is hired on a score. Bring this candidate to the meeting.`,
    };
  }
  if (scoredCount === 0 || pct === null) {
    return { action: "wait", why: "Nobody has rated this candidate yet." };
  }
  if (pct >= PASS_MARK) {
    return { action: "advance", why: `${pct}% is at or above the ${PASS_MARK}% bar.` };
  }
  return {
    action: "hold",
    why: `${pct}% is below the ${PASS_MARK}% bar, so this is a move to Holding, not a rejection.`,
  };
}
// ----------------------------------------------------------------------------

async function getCandidate(positionId: string, candidateId: string) {
  return api(`/company/${companyId()}/position/${positionId}/candidate/${candidateId}`);
}

// Stages do not live under the position. They live on the company's pipelines.
// /company/{id}/pipelines returns an object keyed by pipeline id, and each
// pipeline carries its stages in a `pipeline` array. Custom stages have numeric
// ids (creation timestamps); the built-in ones are strings such as "applied",
// "hired" and "disqualified".
function shapePipeline(p: any) {
  return {
    pipeline_id: p?._id,
    pipeline_name: p?.name,
    stages: (Array.isArray(p?.pipeline) ? p.pipeline : []).map((s: any) => ({
      id: s?.id,
      name: s?.name,
      type: s?.type?.id ?? s?.type ?? null,
    })),
  };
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
        "List the pipeline stages for one position, with the stage id and name. You need a stage id to move a candidate. Stages belong to the company's pipeline, not to the position, so this looks up the position's pipeline and reads its stages.",
      inputSchema: {
        type: "object",
        properties: {
          position_id: { type: "string", description: "The Breezy position id." },
          pipeline_id: {
            type: "string",
            description: "Optional. The pipeline id, which skips the position lookup.",
          },
        },
      },
    },
    run: async (args: any) => {
      const cid = companyId();

      let pipelineId = String(args?.pipeline_id || "").trim();
      if (!pipelineId && args?.position_id) {
        const pos = await api(`/company/${cid}/position/${args.position_id}`);
        if (!pos.ok) return { httpStatus: pos.status, error: pos.data };
        pipelineId = String(pos.data?.pipeline_id || "").trim();
      }

      const r = await api(`/company/${cid}/pipelines`);
      if (!r.ok) return { httpStatus: r.status, error: r.data };

      const all = r.data && typeof r.data === "object" && !Array.isArray(r.data) ? r.data : {};
      const chosen = pipelineId ? (all as any)[pipelineId] : null;
      if (chosen) return shapePipeline(chosen);

      return {
        note: pipelineId
          ? `Pipeline ${pipelineId} was not in the company's pipeline list, so all of them are below.`
          : "No pipeline id was given or resolved, so all of them are below.",
        pipelines: Object.values(all).map(shapePipeline),
      };
    },
  },

  breezy_candidates: {
    def: {
      name: "breezy_candidates",
      description:
        "List candidates on one position with their current stage, overall rating percentage and what to do with them.",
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
      return list.map((c: any) => {
        const o = readOverall(c);
        const st = stageName(c);
        return {
          id: c._id || c.id,
          name: c.name,
          email: c.email_address || c.email,
          stage: st,
          stage_id: c.stage?._id || c.stage?.id || c.stage_id,
          scored_count: o.scored_count,
          score_percent: o.score_percent,
          verdict: verdict(o.score_percent, o.scored_count, st).action,
          updated: c.updated_date || c.updated,
        };
      });
    },
  },

  breezy_candidate: {
    def: {
      name: "breezy_candidate",
      description:
        "Full raw record for one candidate, including their application answers, resume, work history and overall rating.",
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
      const r = await getCandidate(args.position_id, args.candidate_id);
      if (!r.ok) return { httpStatus: r.status, error: r.data };
      return r.data;
    },
  },

  breezy_candidate_score: {
    def: {
      name: "breezy_candidate_score",
      description:
        "A candidate's overall rating as a percentage, and whether it clears the school's 70 percent bar. Breezy's scale runs very poor 0, poor 25, neutral 50, thumbs up 75, two thumbs up 100, averaged across everyone who rated. Returns 'wait' when nobody has rated, 'decide' when the team has to meet, and 'skip' when the candidate is in an end state.",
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
      const r = await getCandidate(args.position_id, args.candidate_id);
      if (!r.ok) return { httpStatus: r.status, error: r.data };
      const c = r.data || {};
      const o = readOverall(c);
      const st = stageName(c);
      return {
        candidate_id: args.candidate_id,
        name: c.name,
        stage: st,
        stage_id: c.stage?._id || c.stage?.id || c.stage_id,
        scored_count: o.scored_count,
        score_percent: o.score_percent,
        ratings: o.ratings,
        pass_mark: PASS_MARK,
        ...verdict(o.score_percent, o.scored_count, st),
      };
    },
  },

  breezy_review_queue: {
    def: {
      name: "breezy_review_queue",
      description:
        "Across every published position, list who is ready to advance, who should drop to Holding, who is waiting on a rating, and who is sitting in Candidate Review waiting on the team's decision. Candidates already in Hired, Disqualified or Holding are reported separately and never proposed for a move. This is the one call to make on a daily run before moving anybody.",
      inputSchema: { type: "object", properties: {} },
    },
    run: async () => {
      const pr = await api(`/company/${companyId()}/positions`, { state: "published" });
      if (!pr.ok) return { httpStatus: pr.status, error: pr.data };
      const positions = Array.isArray(pr.data) ? pr.data : pr.data?.positions || [];
      const out: any[] = [];
      const errors: any[] = [];
      for (const p of positions) {
        const pid = p._id || p.id;
        const cr = await api(
          `/company/${companyId()}/position/${pid}/candidates`,
          { page_size: 100 },
        );
        if (!cr.ok) {
          errors.push({ position: p.name, status: cr.status, error: cr.data });
          continue;
        }
        const list = Array.isArray(cr.data) ? cr.data : cr.data?.candidates || [];
        for (const c of list) {
          const o = readOverall(c);
          const st = stageName(c);
          const v = verdict(o.score_percent, o.scored_count, st);
          out.push({
            position: p.name,
            position_id: pid,
            candidate_id: c._id || c.id,
            name: c.name,
            stage: st,
            stage_id: c.stage?._id || c.stage?.id || c.stage_id,
            scored_count: o.scored_count,
            score_percent: o.score_percent,
            action: v.action,
            why: v.why,
          });
        }
      }
      return {
        pass_mark: PASS_MARK,
        ready_to_advance: out.filter((x) => x.action === "advance"),
        ready_to_hold: out.filter((x) => x.action === "hold"),
        waiting_on_a_rating: out.filter((x) => x.action === "wait"),
        needs_a_team_decision: out.filter((x) => x.action === "decide"),
        in_an_end_state: out.filter((x) => x.action === "skip"),
        errors,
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
            description: "For example /company/abc123/position/def456/candidates",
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
        "Move one candidate into a different pipeline stage. This is the only tool here that changes anything in Breezy. Moving a candidate fires that stage's automations, so the candidate may be emailed. Check breezy_review_queue first, and never move anyone whose action is skip, wait or decide. Moving anyone to Hired is refused outright: that is the team's decision and is done by hand in Breezy.",
      inputSchema: {
        type: "object",
        properties: {
          position_id: { type: "string" },
          candidate_id: { type: "string" },
          stage_id: {
            type: "string",
            description:
              "The destination stage id from breezy_stages. Custom stages have numeric ids; pass them as a string and they are sent to Breezy as numbers.",
          },
        },
        required: ["position_id", "candidate_id", "stage_id"],
      },
    },
    run: async (args: any) => {
      const cid = companyId();

      // Breezy stores custom stage ids as numbers (creation timestamps) and the
      // built-in ones as strings. Send each back in the shape Breezy keeps it.
      const raw = String(args?.stage_id ?? "").trim();
      if (!raw) return { moved: false, error: "stage_id is required" };

      // Hard stop. Hiring is a decision the team makes in the candidate review
      // meeting, and nothing automated gets to make it. This refusal stands
      // whatever the candidate scored and whatever stage they are coming from.
      if (raw.toLowerCase() === "hired") {
        return {
          moved: false,
          refused: true,
          error:
            "This connector never moves anyone to Hired. Hiring is the team's decision, made in the candidate review meeting with Ken. Once they have decided, move the candidate by hand in Breezy.",
        };
      }
      const stageId: any = /^\d+$/.test(raw) ? Number(raw) : raw;

      const base = `/company/${cid}/position/${args.position_id}/candidate/${args.candidate_id}`;
      const attempts: any[] = [];
      for (const path of [`${base}/stage`, base]) {
        const r = await api(path, undefined, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ stage_id: stageId }),
        });
        attempts.push({ path, status: r.status });
        if (r.ok) {
          return { moved: true, path, stage_id: stageId, httpStatus: r.status, data: r.data };
        }
      }
      return {
        moved: false,
        error: "No stage update endpoint accepted the change",
        stage_id: stageId,
        attempts,
      };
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
      passMark: PASS_MARK,
      terminalStages: Array.from(TERMINAL_STAGES),
      decisionStages: Array.from(DECISION_STAGES),
      neverMovesTo: ["hired"],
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
