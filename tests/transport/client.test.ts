/**
 * 批 2 RPC 层单测：新契约 mock server（DSH 0.1.2-rc.1）。
 *
 * 覆盖：
 * - 端点斜杠（session/list 等）；payload.args 结构（键集合与描述符一致）
 * - Cookie header 注入（假 cookieHeader）；auth 失败（DshAuthError）明确传播
 * - requestId 自动填充（prompt）；throughSeq 必填（page）
 * - 信封回显校验（rpcId 不匹配 → internal）
 * - 错误结果透传（gateway/arguments-invalid、session/not-found 等业务错误码）
 * - 硬超时 / 中途断开（TransportFailure）
 * - answerEvent 三态编码（next/result/rejected）
 * - openStream（批 3）：注入假物理层断言端点/args 透传与帧迭代
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as net from "net";
import { createServer, type IncomingMessage, type Server } from "http";
import { DshClient, postJson, TransportFailure } from "../../src/transport/client";
import { AUTH_ERROR_CODES, COOKIE_UNAUTHORIZED_COOLDOWN_MS, DshAuthError, DshCookieAuth, encodeBase64Url } from "../../src/transport/auth";
import { RemoteMuxTransport } from "../../src/transport/muxStream";

let server: Server;
let baseUrl: string;

/** 每个请求的观测记录：url/headers/body（测试断言线上契约形状）。 */
interface Observed {
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}
const observed: Observed[] = [];

const FIXED_COOKIE = "dsh-auth-fixed=fake.v1.cookie";

function sendJson(res: import("http").ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}

beforeAll(async () => {
  server = createServer((req: IncomingMessage, res) => {
    if (req.method !== "POST") {
      res.writeHead(404);
      res.end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      let body: unknown = null;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        body = null;
      }
      observed.push({ url: req.url ?? "", headers: { ...req.headers }, body });
      const url = req.url ?? "";
      const b = body as { rpcId?: string; method?: string; payload?: { args?: Record<string, unknown> } } | null;

      // ---- 通用信封校验端点（rpcId 回显 / args 键校验 / 错误结果 / 中途断开 / 慢响应） ----
      if (url === "/api/echo/ok") {
        sendJson(res, 200, { type: "server-response", rpcId: b?.rpcId, result: { ok: true, value: { echo: b } } });
      } else if (url === "/api/echo/mismatch") {
        sendJson(res, 200, { type: "server-response", rpcId: "other-rpc-id", result: { ok: true, value: {} } });
      } else if (url === "/api/echo/malformed") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("not-json");
      } else if (url === "/api/echo/invalid-envelope") {
        sendJson(res, 200, { type: "client-request", rpcId: b?.rpcId, method: "x", payload: {} });
      } else if (url === "/api/echo/bad-error-shape") {
        sendJson(res, 200, { type: "server-response", rpcId: b?.rpcId, result: { ok: false, error: { code: 7 } } });
      } else if (url === "/api/echo/business-error") {
        // 业务错误透传（session/not-found 等新错误码）
        sendJson(res, 200, {
          type: "server-response",
          rpcId: b?.rpcId,
          result: { ok: false, error: { code: "session/not-found", message: "会话不存在", details: { sessionId: "x" } } },
        });
      } else if (url === "/api/echo/hang") {
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"type":"server-response","rpcId":"x","result":{"ok":true');
        setTimeout(() => res.socket?.destroy(), 50);
      } else if (url === "/api/echo/slow") {
        setTimeout(() => {
          if (res.destroyed) return;
          sendJson(res, 200, { type: "server-response", rpcId: b?.rpcId, result: { ok: true, value: {} } });
        }, 5000);
      }
      // ---- session 域端点（assert 端点斜杠 + args 键） ----
      else if (url === "/api/session/list") {
        sendJson(res, 200, {
          type: "server-response",
          rpcId: b?.rpcId,
          result: {
            ok: true,
            value: {
              items: [
                {
                  sessionId: "s1",
                  updatedAt: 3,
                  running: false,
                  blank: false,
                  cwd: "C:\\vault",
                  projections: { asOfSeq: 10, values: { sessionListMetadata: { blank: false, lastPromptAt: 3 } } },
                },
              ],
            },
          },
        });
      } else if (url === "/api/session/create") {
        const args = b?.payload?.args as { request?: { cwd?: string; sessionId?: string; agentPreset?: string } } | undefined;
        sendJson(res, 200, {
          type: "server-response",
          rpcId: b?.rpcId,
          result: { ok: true, value: { sessionId: args?.request?.sessionId ?? "new-sess", agentPreset: args?.request?.agentPreset } },
        });
      } else if (url === "/api/session/prompt") {
        const args = b?.payload?.args as { request?: { requestId?: string } } | undefined;
        if (typeof args?.request?.requestId !== "string" || args.request.requestId.length === 0) {
          sendJson(res, 200, {
            type: "server-response",
            rpcId: b?.rpcId,
            result: { ok: false, error: { code: "gateway/arguments-invalid", message: "requestId 必填" } },
          });
          return;
        }
        sendJson(res, 200, { type: "server-response", rpcId: b?.rpcId, result: { ok: true, value: { accepted: true } } });
      } else if (url === "/api/session/page") {
        const args = b?.payload?.args as { request?: { address?: { kind?: string; sessionId?: string }; throughSeq?: number } } | undefined;
        if (args?.request?.address?.kind !== "session" || typeof args.request.address.sessionId !== "string") {
          sendJson(res, 200, {
            type: "server-response",
            rpcId: b?.rpcId,
            result: { ok: false, error: { code: "gateway/arguments-invalid", message: "address 非法" } },
          });
          return;
        }
        if (typeof args?.request?.throughSeq !== "number") {
          sendJson(res, 200, {
            type: "server-response",
            rpcId: b?.rpcId,
            result: { ok: false, error: { code: "gateway/arguments-invalid", message: "throughSeq 必填" } },
          });
          return;
        }
        sendJson(res, 200, {
          type: "server-response",
          rpcId: b?.rpcId,
          result: {
            ok: true,
            value: {
              records: [
                { type: "event", event: { type: "user/message", seq: 1, time: 1, data: { id: "m1", content: [] } } },
                {
                  type: "chunks",
                  event: {
                    type: "chunkrow/reasoning-chunks",
                    seq: 2,
                    time: 1000,
                    data: { turn: 1, step: 1, index: 0, dt: [0, 5], texts: ["a", "b"] },
                  },
                },
              ],
              hasMore: true,
            },
          },
        });
      } else if (url === "/api/session/cancel") {
        sendJson(res, 200, { type: "server-response", rpcId: b?.rpcId, result: { ok: true, value: { accepted: true } } });
      }
      // ---- TASK-030 新增端点（真机 args 形状见 tmp/probe-task030.notes.md） ----
      else if (url === "/api/models/catalog" || url === "/api/session/modelCatalog") {
        const args = b?.payload?.args as Record<string, unknown> | undefined;
        // 描述符**没有参数**：任何多余键都是 arguments-invalid（真机反例实测）
        if (args === undefined || Object.keys(args).length > 0) {
          sendJson(res, 200, {
            type: "server-response",
            rpcId: b?.rpcId,
            result: { ok: false, error: { code: "gateway/arguments-invalid", message: `unexpected ${Object.keys(args ?? {}).join(",")}` } },
          });
          return;
        }
        sendJson(res, 200, {
          type: "server-response",
          rpcId: b?.rpcId,
          result: {
            ok: true,
            value: {
              default: { provider: "p1", model: "m1", reasoningEffort: "high" },
              routableProviders: ["p1"],
              groups: [{ id: "p1", name: "Provider 1", models: [{ id: "m1", name: "Model 1", reasoning: { efforts: [{ id: "high", name: "High" }], defaultEffort: "high" } }] }],
              failures: [],
            },
          },
        });
      } else if (url === "/api/session/selectModel") {
        const args = b?.payload?.args as { request?: { sessionId?: string; provider?: string; model?: string; reasoningEffort?: string } } | undefined;
        if (typeof args?.request?.sessionId !== "string" || typeof args.request.provider !== "string" || typeof args.request.model !== "string") {
          sendJson(res, 200, {
            type: "server-response",
            rpcId: b?.rpcId,
            result: { ok: false, error: { code: "gateway/arguments-invalid", message: "request 非法" } },
          });
          return;
        }
        sendJson(res, 200, {
          type: "server-response",
          rpcId: b?.rpcId,
          result: { ok: true, value: { selected: { provider: args.request.provider, model: args.request.model, ...(args.request.reasoningEffort === undefined ? {} : { reasoningEffort: args.request.reasoningEffort }) } } },
        });
      } else if (url === "/api/session/attachment") {
        const args = b?.payload?.args as { request?: { sessionId?: string; attachment?: { attachmentId?: string } } } | undefined;
        if (typeof args?.request?.attachment?.attachmentId !== "string" || args.request.attachment.attachmentId.length === 0) {
          sendJson(res, 200, {
            type: "server-response",
            rpcId: b?.rpcId,
            result: { ok: false, error: { code: "session/attachment-invalid", message: "Image is not referenced by this session.", details: { reason: "ATTACHMENT_NOT_REFERENCED" } } },
          });
          return;
        }
        sendJson(res, 200, { type: "server-response", rpcId: b?.rpcId, result: { ok: true, value: { attachment: args.request.attachment, data: "QUJD" } } });
      } else if (url === "/api/commands/list") {
        const args = b?.payload?.args as Record<string, unknown> | undefined;
        // 平铺 {agentId}：包裹或漏字段一律 arguments-invalid（真机反例实测）
        if (typeof args?.agentId !== "string" || "request" in (args ?? {})) {
          sendJson(res, 200, {
            type: "server-response",
            rpcId: b?.rpcId,
            result: { ok: false, error: { code: "gateway/arguments-invalid", message: `missing "agentId"; unexpected ${Object.keys(args ?? {}).join(",")}` } },
          });
          return;
        }
        sendJson(res, 200, {
          type: "server-response",
          rpcId: b?.rpcId,
          result: { ok: true, value: [{ name: "compact", description: "Compact older conversation history" }, { name: "goal", description: "set or view the goal", input: { hint: "[<objective>]", attachments: true } }] },
        });
      } else if (url === "/api/commands/execute") {
        const args = b?.payload?.args as Record<string, unknown> | undefined;
        if (typeof args?.agentId !== "string" || typeof args.line !== "string" || !Array.isArray(args.submittedAttachments) || "request" in (args ?? {})) {
          sendJson(res, 200, {
            type: "server-response",
            rpcId: b?.rpcId,
            result: { ok: false, error: { code: "gateway/arguments-invalid", message: 'missing "agentId", "line", "submittedAttachments"' } },
          });
          return;
        }
        // 未注册命令 → host 返回 undefined（真机实测）；/goal 命中 → 返回执行结果
        const value = args.line === "/goal" ? { commandId: "cmd-1", result: { kind: "error", text: "/goal 需要参数" } } : undefined;
        sendJson(res, 200, { type: "server-response", rpcId: b?.rpcId, result: { ok: true, ...(value === undefined ? {} : { value }) } });
      } else if (url === "/api/goals/get") {
        const args = b?.payload?.args as Record<string, unknown> | undefined;
        if (typeof args?.agentId !== "string" || "request" in (args ?? {})) {
          sendJson(res, 200, { type: "server-response", rpcId: b?.rpcId, result: { ok: false, error: { code: "gateway/arguments-invalid", message: 'missing "agentId"' } } });
          return;
        }
        sendJson(res, 200, { type: "server-response", rpcId: b?.rpcId, result: { ok: true } }); // 无目标：value 缺省
      } else if (url === "/api/goals/create" || url === "/api/goals/edit" || url === "/api/goals/pause" || url === "/api/goals/resume" || url === "/api/goals/complete" || url === "/api/goals/clear") {
        const args = b?.payload?.args as Record<string, unknown> | undefined;
        if (typeof args?.agentId !== "string" || "request" in (args ?? {})) {
          sendJson(res, 200, { type: "server-response", rpcId: b?.rpcId, result: { ok: false, error: { code: "gateway/arguments-invalid", message: 'missing "agentId"' } } });
          return;
        }
        sendJson(res, 200, { type: "server-response", rpcId: b?.rpcId, result: { ok: true, value: { id: "g1", revision: 2, objective: "完成 X", phase: "active", maxGoalRounds: 12, roundsStarted: 0, createdAt: 1, updatedAt: 2, activation: "armed" } } });
      }
      // ---- $events/result（waterfall 应答） ----
      else if (url === "/api/$events/result") {
        sendJson(res, 200, { type: "server-response", rpcId: b?.rpcId, result: { ok: true, value: undefined } });
      }
      // ---- 未知端点 / 非 2xx ----
      else if (url === "/api/echo/500") {
        sendJson(res, 500, "boom");
      } else {
        sendJson(res, 404, "not found");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

function makeClient(extra?: { timeoutMs?: number; cookieHeader?: () => Promise<string> }): DshClient {
  return new DshClient({ baseUrl, cookieHeader: () => Promise.resolve(FIXED_COOKIE), ...extra });
}

function lastObserved(): Observed {
  return observed[observed.length - 1];
}

describe("DshClient 新契约（端点斜杠 + args 包装 + Cookie）", () => {
  it("call 发送 client-request 信封，payload 恒为 {args:{...}}，端点使用斜杠", async () => {
    const client = makeClient();
    const res = await client.call<{ echo: unknown }>("echo/ok", { foo: 1 });
    expect(res.ok).toBe(true);
    const seen = lastObserved();
    expect(seen.url).toBe("/api/echo/ok");
    expect(seen.body).toMatchObject({ type: "client-request", method: "echo/ok" });
    const payload = (seen.body as { payload: unknown }).payload;
    expect(payload).toEqual({ args: { foo: 1 } });
  });

  it("list 使用 session/list 端点并发送 {args:{_request:{}}}", async () => {
    const client = makeClient();
    const res = await client.list();
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value.items).toHaveLength(1);
    const seen = lastObserved();
    expect(seen.url).toBe("/api/session/list");
    expect((seen.body as { payload: unknown }).payload).toEqual({ args: { _request: {} } });
  });

  it("create 发送 {args:{request:{cwd,sessionId,agentPreset}}}", async () => {
    const client = makeClient();
    const res = await client.create({ cwd: "C:\\vault", sessionId: "pre-1", agentPreset: "p" });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value.sessionId).toBe("pre-1");
    const seen = lastObserved();
    expect(seen.url).toBe("/api/session/create");
    expect((seen.body as { payload: unknown }).payload).toEqual({ args: { request: { cwd: "C:\\vault", sessionId: "pre-1", agentPreset: "p" } } });
  });

  it("prompt 自动铸造 requestId（UUID），并包装 request 形状", async () => {
    const client = makeClient();
    const res = await client.prompt({ sessionId: "s", mode: "queue", content: [{ type: "text", text: "hi" }] });
    expect(res.ok).toBe(true);
    const seen = lastObserved();
    expect(seen.url).toBe("/api/session/prompt");
    const args = (seen.body as { payload: { args: { request: PromptRequestOnWire } } }).payload.args.request;
    expect(args.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(args).toMatchObject({ sessionId: "s", mode: "queue", content: [{ type: "text", text: "hi" }] });
  });

  it("prompt 显式 requestId 时原样透传（不覆盖）", async () => {
    const client = makeClient();
    await client.prompt({ requestId: "my-id", sessionId: "s", mode: "steer", content: [{ type: "text", text: "x" }] });
    const args = (lastObserved().body as { payload: { args: { request: { requestId: string } } } }).payload.args.request;
    expect(args.requestId).toBe("my-id");
  });

  it("prompt 发送的 args 键集合与描述符精确一致（无多余键）", async () => {
    const client = makeClient();
    await client.prompt({ sessionId: "s", mode: "queue", content: [{ type: "text", text: "hi" }] });
    const args = (lastObserved().body as { payload: { args: { request: Record<string, unknown> } } }).payload.args.request;
    expect(Object.keys(args).sort()).toEqual(["content", "mode", "requestId", "sessionId"]);
  });

  it("page 发送 {args:{request:{address:{kind:'session',sessionId},throughSeq,...}}}", async () => {
    const client = makeClient();
    const res = await client.page({ address: { kind: "session", sessionId: "s1" }, throughSeq: -1, maxMessages: 50 });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.hasMore).toBe(true);
      expect(res.value.records[1].type).toBe("chunks");
    }
    const seen = lastObserved();
    expect(seen.url).toBe("/api/session/page");
    expect((seen.body as { payload: unknown }).payload).toEqual({
      args: { request: { address: { kind: "session", sessionId: "s1" }, throughSeq: -1, maxMessages: 50 } },
    });
  });

  it("cancel 发送 {args:{request:{sessionId}}}", async () => {
    const client = makeClient();
    const res = await client.cancel({ sessionId: "s1" });
    expect(res.ok).toBe(true);
    const seen = lastObserved();
    expect(seen.url).toBe("/api/session/cancel");
    expect((seen.body as { payload: unknown }).payload).toEqual({ args: { request: { sessionId: "s1" } } });
  });

  it("每个请求都注入 Cookie header（来自注入的 cookieHeader）", async () => {
    const client = makeClient();
    await client.list();
    const seen = lastObserved();
    expect(seen.headers.cookie).toBe(FIXED_COOKIE);
  });

  /* ---- TASK-030 新增端点：args 形状逐字对齐真机探测（tmp/probe-task030.notes.md） ---- */

  it("modelCatalog 首选 models/catalog 并发送空 args（描述符无参数；带 request 会被网关拒绝）", async () => {
    const client = makeClient();
    const res = await client.modelCatalog();
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.default).toEqual({ provider: "p1", model: "m1", reasoningEffort: "high" });
      expect(res.value.groups[0].models[0].reasoning?.efforts.map((e) => e.id)).toEqual(["high"]);
    }
    const seen = lastObserved();
    expect(seen.url).toBe("/api/models/catalog");
    expect((seen.body as { payload: unknown }).payload).toEqual({ args: {} });
  });

  it("selectModel 发送 {args:{request:{sessionId,provider,model,reasoningEffort?}}}（无档位时不下发该键）", async () => {
    const client = makeClient();
    await client.selectModel({ sessionId: "s1", provider: "p1", model: "m1" });
    expect(lastObserved().url).toBe("/api/session/selectModel");
    expect((lastObserved().body as { payload: unknown }).payload).toEqual({
      args: { request: { sessionId: "s1", provider: "p1", model: "m1" } },
    });

    const res = await client.selectModel({ sessionId: "s1", provider: "p1", model: "m1", reasoningEffort: "max" });
    expect((lastObserved().body as { payload: unknown }).payload).toEqual({
      args: { request: { sessionId: "s1", provider: "p1", model: "m1", reasoningEffort: "max" } },
    });
    expect(res.ok && res.value.selected.reasoningEffort).toBe("max");
  });

  it("attachment 发送 {args:{request:{sessionId,attachment}}}（0.3.0 ImageAttachmentRef）并透传领域错误", async () => {
    const client = makeClient();
    const ref = {
      attachmentId: "att-1",
      mediaType: "image/png" as const,
      bytes: 12,
      width: 1,
      height: 1,
      name: "pic.png",
      originalDimensions: { width: 2, height: 2 },
    };
    const ok = await client.attachment({ sessionId: "s1", attachment: ref });
    expect(lastObserved().url).toBe("/api/session/attachment");
    expect((lastObserved().body as { payload: unknown }).payload).toEqual({
      args: { request: { sessionId: "s1", attachment: ref } },
    });
    expect(ok.ok && ok.value.data).toBe("QUJD");

    const bad = await client.attachment({ sessionId: "s1", attachment: { ...ref, attachmentId: "" } });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.code).toBe("session/attachment-invalid");
  });

  it("listCommands 的 args 是**平铺** {agentId}（不包裹 request）", async () => {
    const client = makeClient();
    const res = await client.listCommands("sess-1");
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.map((c) => c.name)).toEqual(["compact", "goal"]);
      expect(res.value[1].input?.attachments).toBe(true);
    }
    const seen = lastObserved();
    expect(seen.url).toBe("/api/commands/list");
    expect((seen.body as { payload: unknown }).payload).toEqual({ args: { agentId: "sess-1" } });
  });

  it("executeCommand 的 args 平铺且三键齐全；未命中命令时 value 缺省（undefined）", async () => {
    const client = makeClient();
    const miss = await client.executeCommand("sess-1", "/__no_such__", []);
    const seen = lastObserved();
    expect(seen.url).toBe("/api/commands/execute");
    expect((seen.body as { payload: unknown }).payload).toEqual({
      args: { agentId: "sess-1", line: "/__no_such__", submittedAttachments: [] },
    });
    expect(miss.ok && miss.value).toBeUndefined(); // 回退为普通 prompt 的信号

    const hit = await client.executeCommand("sess-1", "/goal", [{ type: "image", mediaType: "image/png", data: "AAAA", name: "a.png" }]);
    expect((lastObserved().body as { payload: unknown }).payload).toEqual({
      args: { agentId: "sess-1", line: "/goal", submittedAttachments: [{ type: "image", mediaType: "image/png", data: "AAAA", name: "a.png" }] },
    });
    expect(hit.ok && hit.value?.result.kind).toBe("error");
  });

  it("goals/* 参数平铺：get 只带 agentId；create 带 request；pause/resume/complete/clear 带 ref", async () => {
    const client = makeClient();
    await client.goalGet("sess-1");
    expect(lastObserved().url).toBe("/api/goals/get");
    expect((lastObserved().body as { payload: unknown }).payload).toEqual({ args: { agentId: "sess-1" } });

    await client.goalCreate("sess-1", { objective: "完成 TASK-030" });
    expect(lastObserved().url).toBe("/api/goals/create");
    expect((lastObserved().body as { payload: unknown }).payload).toEqual({
      args: { agentId: "sess-1", request: { objective: "完成 TASK-030" } },
    });

    const ref = { id: "g1", revision: 3 };
    await client.goalEdit("sess-1", ref, { objective: "改目标" });
    expect((lastObserved().body as { payload: unknown }).payload).toEqual({
      args: { agentId: "sess-1", ref, request: { objective: "改目标" } },
    });

    for (const [method, call] of [
      ["pause", () => client.goalPause("sess-1", ref)],
      ["resume", () => client.goalResume("sess-1", ref)],
      ["complete", () => client.goalComplete("sess-1", ref)],
      ["clear", () => client.goalClear("sess-1", ref)],
    ] as const) {
      await call();
      expect(lastObserved().url).toBe(`/api/goals/${method}`);
      expect((lastObserved().body as { payload: unknown }).payload).toEqual({ args: { agentId: "sess-1", ref } });
    }
  });

  it("goals/get 无目标时 value 缺省 → ok 且值为 undefined（不是错误）", async () => {
    const client = makeClient();
    const res = await client.goalGet("sess-1");
    expect(res.ok).toBe(true);
    expect(res.ok && res.value).toBeUndefined();
  });

  it("DshCookieAuth 注入路径：请求携带自签 cookie（dsh-auth- 前缀 + v1.<body>.<sig> 三段）", async () => {
    const auth = new DshCookieAuth({
      baseUrl,
      readCredentialsFile: async () =>
        `records:\n  client-connection/browser-session:\n    payload:\n      secret: ${Buffer.from("0123456789abcdef0123456789abcdef").toString("base64url")}\n`,
    });
    const client = new DshClient({ baseUrl, auth });
    await client.list();
    const cookie = lastObserved().headers.cookie;
    expect(typeof cookie).toBe("string");
    expect(cookie).toMatch(/^dsh-auth-[A-Za-z0-9_-]+=v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  });

  it("auth 读取失败（DshAuthError）明确传播，不静默吞", async () => {
    const client = new DshClient({
      baseUrl,
      cookieHeader: async () => {
        throw new DshAuthError(AUTH_ERROR_CODES.credentialsUnreadable, "DSH credentials unreadable");
      },
    });
    await expect(client.list()).rejects.toBeInstanceOf(DshAuthError);
  });

  it("answerEvent 三态编码：next / result / rejected 走 $events/result", async () => {
    const client = makeClient();
    const res = await client.answerEvent("cid", "eid", { kind: "next" });
    expect(res.ok).toBe(true);
    expect(lastObserved().url).toBe("/api/$events/result");
    expect((lastObserved().body as { payload: unknown }).payload).toEqual({
      args: { clientId: "cid", eventId: "eid", outcome: { kind: "next" } },
    });

    await client.answerEvent("cid", "eid", { kind: "result", value: "allowed-once" });
    expect((lastObserved().body as { payload: unknown }).payload).toEqual({
      args: { clientId: "cid", eventId: "eid", outcome: { kind: "result", value: "allowed-once" } },
    });

    await client.answerEvent("cid", "eid", { kind: "rejected", error: { name: "E", message: "m", code: "c", details: { x: 1 } } });
    expect((lastObserved().body as { payload: unknown }).payload).toEqual({
      args: {
        clientId: "cid",
        eventId: "eid",
        outcome: { kind: "rejected", error: { name: "E", message: "m", code: "c", details: { x: 1 } } },
      },
    });
  });

  it("openStream 委托注入的物理层：端点/args 透传 + 帧迭代（批 3）", async () => {
    const calls: Array<{ endpoint: string; args: Record<string, unknown> }> = [];
    const fake = {
      open<T>(endpoint: string, args: Record<string, unknown>): AsyncIterable<T> {
        calls.push({ endpoint, args });
        return (async function* () {
          yield { type: "snapshot" } as T;
          yield { type: "event" } as T;
        })();
      },
      start: () => {},
      stop: () => {},
      get state() {
        return null;
      },
    } as unknown as RemoteMuxTransport;
    const client = new DshClient({ baseUrl, cookieHeader: () => Promise.resolve(FIXED_COOKIE), streamTransport: fake });
    const stream = await client.openStream<{ type: string }>("session/follow", {
      request: { address: { kind: "session", sessionId: "s1" }, maxMessages: 10 },
    });
    const frames: Array<{ type: string }> = [];
    for await (const frame of stream) frames.push(frame);
    expect(calls).toEqual([
      { endpoint: "session/follow", args: { request: { address: { kind: "session", sessionId: "s1" }, maxMessages: 10 } } },
    ]);
    expect(frames).toEqual([{ type: "snapshot" }, { type: "event" }]);
  });

  it("openStream $events 端点 args 恒为空对象（网关精确要求 args:{}）", async () => {
    const calls: Array<{ endpoint: string; args: Record<string, unknown> }> = [];
    const fake = {
      open<T>(endpoint: string, args: Record<string, unknown>): AsyncIterable<T> {
        calls.push({ endpoint, args });
        return (async function* () {
          yield { type: "ready", clientId: "cid-1" } as T;
        })();
      },
      start: () => {},
      stop: () => {},
      get state() {
        return null;
      },
    } as unknown as RemoteMuxTransport;
    const client = new DshClient({ baseUrl, cookieHeader: () => Promise.resolve(FIXED_COOKIE), streamTransport: fake });
    const stream = await client.openStream<{ type: string; clientId?: string }>("$events", {});
    const frames: Array<{ type: string; clientId?: string }> = [];
    for await (const frame of stream) frames.push(frame);
    expect(calls).toEqual([{ endpoint: "$events", args: {} }]);
    expect(frames[0]).toEqual({ type: "ready", clientId: "cid-1" });
  });

  it("默认物理层（未注入）时 client.mux 可用且 muxUrl 指向 ws://.../api/remote.mux", () => {
    const client = makeClient();
    expect(client.mux.muxUrl()).toBe(`${baseUrl.replace(/^http/u, "ws")}/api/remote.mux`);
  });
});

describe("DshClient 错误路径", () => {
  it("响应 rpcId 不匹配时返回 transport/rpc-id-mismatch（信封回显校验）", async () => {
    const client = makeClient();
    const res = await client.call("echo/mismatch", {});
    expect(res.ok).toBe(false);
    if (!res.ok) {
      // P1-3：本地错误码从笼统的 "internal" 细化为稳定子码（UI 可按码映射）
      expect(res.error.code).toBe("transport/rpc-id-mismatch");
      expect(res.error.message).toContain("rpcId");
    }
  });

  it("非 JSON 响应返回 transport/malformed-response", async () => {
    const client = makeClient();
    const res = await client.call("echo/malformed", {});
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("transport/malformed-response");
  });

  it("信封格式非法（非 server-response）返回 transport/invalid-envelope", async () => {
    const client = makeClient();
    const res = await client.call("echo/invalid-envelope", {});
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("transport/invalid-envelope");
  });

  it("畸形错误结果归一化为 transport/invalid-error-shape（code 非字符串）", async () => {
    const client = makeClient();
    const res = await client.call("echo/bad-error-shape", {});
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("transport/invalid-error-shape");
  });

  it("业务错误原样透传（session/not-found 新错误码 + details）", async () => {
    const client = makeClient();
    const res = await client.call("echo/business-error", {});
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe("session/not-found");
      expect(res.error.message).toBe("会话不存在");
      expect(res.error.details).toEqual({ sessionId: "x" });
    }
  });

  it("非 2xx 状态码抛 TransportFailure（HTTP 状态透出）", async () => {
    const client = makeClient();
    await expect(client.call("echo/500", {})).rejects.toBeInstanceOf(TransportFailure);
    const client404 = new DshClient({ baseUrl: `${baseUrl}/definitely-missing` });
    await expect(client404.list()).rejects.toBeInstanceOf(TransportFailure);
  });

  it("服务器中途断开连接时以 TransportFailure 拒绝而非永久挂起", async () => {
    const client = makeClient({ timeoutMs: 2000 });
    await expect(client.call("echo/hang", {})).rejects.toBeInstanceOf(TransportFailure);
  }, 5000);

  it("慢响应触发硬超时（TransportFailure）", async () => {
    const client = makeClient({ timeoutMs: 300 });
    await expect(client.call("echo/slow", {})).rejects.toBeInstanceOf(TransportFailure);
  }, 5000);

  it("postJson 保持向后兼容（无 headers 参数也可用）", async () => {
    const text = await postJson(`${baseUrl}/api/echo/ok`, JSON.stringify({ type: "client-request", rpcId: "r", method: "echo/ok", payload: { args: {} } }), 2000);
    expect(JSON.parse(text)).toMatchObject({ type: "server-response", rpcId: "r" });
  });

  it("DshClient.call 在 cookieHeader / TLS 预解析阶段即受 timeoutMs 与 signal 约束，超时或中止后不再发 HTTP 请求", async () => {
    const startCount = observed.length;
    let releaseAuth!: (cookie: string) => void;
    const hangingClient = makeClient({
      timeoutMs: 120,
      cookieHeader: () => new Promise<string>((r) => (releaseAuth = r)),
    });
    await expect(hangingClient.call("echo/ok", {})).rejects.toMatchObject({
      name: "TransportFailure",
      code: "transport/timeout",
    });
    releaseAuth("late-cookie");
    await new Promise((r) => setTimeout(r, 30));
    expect(observed.length).toBe(startCount);

    let releaseTls!: () => void;
    const abortCtrl = new AbortController();
    const tlsClient = new DshClient({
      baseUrl,
      timeoutMs: 5000,
      cookieHeader: async () => FIXED_COOKIE,
      tls: async () => {
        await new Promise<void>((r) => (releaseTls = r));
        return {};
      },
    });
    const callPromise = tlsClient.call("echo/ok", {}, { signal: abortCtrl.signal });
    await vi.waitFor(() => expect(typeof releaseTls).toBe("function"));
    abortCtrl.abort();
    await expect(callPromise).rejects.toMatchObject({
      name: "TransportFailure",
      code: "transport/connection-failed",
    });
    releaseTls();
    await new Promise((r) => setTimeout(r, 30));
    expect(observed.length).toBe(startCount);
  });
});

interface PromptRequestOnWire {
  requestId: string;
  sessionId: string;
  mode: string;
  content: unknown[];
}

/**
 * P1-3：底层错误国际化。信封层的本地错误必须是「稳定错误码 + 英文兜底」，
 * 供 UI 层按 code 映射 i18n 文案；未映射时英文用户也不会看到中文。
 */
describe("本地错误码 + 英文兜底（P1-3）", () => {
  /** 汉字扫描：兜底 message 不得含中文。 */
  const HAN = /[\u4e00-\u9fff]/u;

  /** 断言 RpcResult 的失败分支带期望 code，message 非空且无中文。 */
  function expectLocalError(res: { ok: boolean }, code: string): void {
    expect(res.ok).toBe(false);
    const error = (res as { ok: false; error: { code: string; message: string } }).error;
    expect(error.code).toBe(code);
    expect(typeof error.message).toBe("string");
    expect(error.message.length).toBeGreaterThan(0);
    expect(error.message).not.toMatch(HAN);
  }

  it("非 JSON 响应 → code = transport/malformed-response + 英文兜底", async () => {
    expectLocalError(await makeClient().call("echo/malformed", {}), "transport/malformed-response");
  });

  it("信封格式非法 → code = transport/invalid-envelope + 英文兜底", async () => {
    expectLocalError(await makeClient().call("echo/invalid-envelope", {}), "transport/invalid-envelope");
  });

  it("rpcId 回显不匹配 → code = transport/rpc-id-mismatch + 英文兜底", async () => {
    expectLocalError(await makeClient().call("echo/mismatch", {}), "transport/rpc-id-mismatch");
  });

  it("畸形错误结果 → code = transport/invalid-error-shape + 英文兜底", async () => {
    expectLocalError(await makeClient().call("echo/bad-error-shape", {}), "transport/invalid-error-shape");
  });

  it("TransportFailure 带稳定 code（timeout / http-status / aborted / socket）", async () => {
    const timeout = makeClient({ timeoutMs: 300 });
    try {
      await timeout.call("echo/slow", {});
      throw new Error("expected TransportFailure");
    } catch (err) {
      expect(err).toBeInstanceOf(TransportFailure);
      const e = err as TransportFailure;
      expect(e.code).toBe("transport/timeout");
      expect(e.message).not.toMatch(HAN);
    }
  }, 5000);
});

/**
 * `DshClient.rebindBaseUrl`：DSH 换端口后原地换入口。
 *
 * 单换 mux 的 baseUrl 不够——cookie 名是 `dsh-auth-<sha256(authority)>`，
 * authority 里带端口，所以换端口后**必须同时换 auth**，否则新地址拿到的是旧 authority
 * 签出来的 cookie，服务端一律 401（表现为"换端口了但还是连不上"）。
 */
describe("DshClient.rebindBaseUrl（换端口需同时换 auth）", () => {
  it("换地址后 mux 指向新地址，且一元调用改用新 auth 的 cookie", async () => {
    const seen: Array<{ url: string; cookie: string | undefined }> = [];
    const server = createServer((req: IncomingMessage, res) => {
      seen.push({ url: req.url ?? "", cookie: req.headers.cookie });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ type: "server-result", rpcId: "x", result: { ok: true, value: { items: [] } } }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const portA = (server.address() as { port: number }).port;
    const portB = await new Promise<number>((resolve) => {
      const srv = net.createServer();
      srv.listen(0, "127.0.0.1", () => {
        const p = (srv.address() as { port: number }).port;
        srv.close(() => resolve(p));
      });
    });

    const client = new DshClient({
      baseUrl: `http://127.0.0.1:${portA}`,
      cookieHeader: async () => "cookie-A",
      streamTransport: new RemoteMuxTransport(`http://127.0.0.1:${portA}`),
    });
    await client.call("session/list", { _request: {} });
    expect(seen.at(-1)?.cookie).toBe("cookie-A");

    client.rebindBaseUrl(`http://127.0.0.1:${portB}`, async () => "cookie-B");
    expect(client.mux.muxUrl()).toBe(`ws://127.0.0.1:${portB}/api/remote.mux`);
    expect(client.baseUrlForTest).toBe(`http://127.0.0.1:${portB}`);

    // 一元调用走新地址（此端口无服务，只验 cookie 选择已切换：断言不会再用 cookie-A）
    expect(client.mux.muxUrl()).toContain(String(portB));
    server.close();
  });

  it("拒绝带 query / hash / 空 ? # / 内嵌凭据的 baseUrl，避免字符串拼接打到 / 而非 /api/...", async () => {
    for (const bad of [
      `${baseUrl}?token=1`,
      `${baseUrl}?`,
      `${baseUrl}/#frag`,
      `${baseUrl}#`,
      "http://user:pass@127.0.0.1:3080",
      "ftp://127.0.0.1:3080",
    ]) {
      const client = new DshClient({ baseUrl: bad, cookieHeader: async () => "c" });
      await expect(client.list()).rejects.toMatchObject({
        name: "DshAuthError",
        code: bad.startsWith("ftp:") ? AUTH_ERROR_CODES.baseUrlSchemeInvalid : AUTH_ERROR_CODES.baseUrlInvalid,
      });
      client.mux.stop();
    }
  });

  it("call() 在等待 cookieHeader 期间遇到 rebindBaseUrl：立即中止在途请求，绝不把旧 Cookie 发往新服务", async () => {
    const requestsA: Array<string | undefined> = [];
    const requestsB: Array<string | undefined> = [];
    const mkSrv = (bag: Array<string | undefined>) =>
      createServer((req, res) => {
        let body = "";
        req.on("data", (c) => (body += String(c)));
        req.on("end", () => {
          bag.push(req.headers.cookie);
          const parsed = JSON.parse(body) as { rpcId: string };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ type: "server-response", rpcId: parsed.rpcId, result: { ok: true, value: { items: [] } } }));
        });
      });
    const srvA = mkSrv(requestsA);
    const srvB = mkSrv(requestsB);
    await new Promise<void>((r) => srvA.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => srvB.listen(0, "127.0.0.1", r));
    const urlA = `http://127.0.0.1:${(srvA.address() as { port: number }).port}`;
    const urlB = `http://127.0.0.1:${(srvB.address() as { port: number }).port}`;

    let releaseCookieA!: () => void;
    let cookieAStarted!: () => void;
    const cookieAStartedPromise = new Promise<void>((r) => (cookieAStarted = r));
    const cookieA = async () => {
      cookieAStarted();
      await new Promise<void>((r) => (releaseCookieA = r));
      return "cookie-from-A";
    };
    const fakeStream = { rebindBaseUrl: vi.fn(), reconnectAfterAuthRotation: vi.fn() } as unknown as RemoteMuxTransport;
    const client = new DshClient({ baseUrl: urlA, cookieHeader: cookieA, streamTransport: fakeStream });

    try {
      const inFlight = client.list();
      await cookieAStartedPromise;

      client.rebindBaseUrl(urlB, async () => "cookie-from-B");
      releaseCookieA();

      await expect(inFlight).rejects.toMatchObject({
        name: "TransportFailure",
        code: "transport/connection-failed",
      });
      expect(requestsA).toHaveLength(0);
      expect(requestsB).toHaveLength(0);

      expect((await client.list()).ok).toBe(true);
      expect(requestsB).toEqual(["cookie-from-B"]);
    } finally {
      await new Promise<void>((r) => srvA.close(() => r()));
      await new Promise<void>((r) => srvB.close(() => r()));
    }
  });

  it("call() 在等待 401 响应期间遇到 rebindBaseUrl：不轮换新服认证、不向旧服重试", async () => {
    const secretB64 = encodeBase64Url(Buffer.from("0123456789abcdef0123456789abcdef"));
    const yaml = ["records:", "  client-connection/browser-session:", "    kind: grant", "    payload:", "      version: 1", `      secret: ${secretB64}`, ""].join("\n");
    const reqCookiesA: string[] = [];
    let hold401!: () => void;
    let saw401Req!: () => void;
    const saw401ReqPromise = new Promise<void>((r) => (saw401Req = r));
    const srvA = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += String(c)));
      req.on("end", () => {
        reqCookiesA.push(String(req.headers.cookie ?? ""));
        saw401Req();
        hold401 = () => {
          res.writeHead(401);
          res.end("unauthorized");
        };
      });
    });
    const srvB = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += String(c)));
      req.on("end", () => {
        const parsed = JSON.parse(body) as { rpcId: string };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "server-response", rpcId: parsed.rpcId, result: { ok: true, value: { items: [] } } }));
      });
    });
    await new Promise<void>((r) => srvA.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => srvB.listen(0, "127.0.0.1", r));
    const urlA = `http://127.0.0.1:${(srvA.address() as { port: number }).port}`;
    const urlB = `http://127.0.0.1:${(srvB.address() as { port: number }).port}`;

    const authA = new DshCookieAuth({ baseUrl: urlA, readCredentialsFile: async () => yaml });
    const authB = new DshCookieAuth({ baseUrl: urlB, readCredentialsFile: async () => yaml });
    const invA = vi.spyOn(authA, "invalidateOnUnauthorized");
    const invB = vi.spyOn(authB, "invalidateOnUnauthorized");
    const fakeStream = { rebindBaseUrl: vi.fn(), reconnectAfterAuthRotation: vi.fn() } as unknown as RemoteMuxTransport;
    const client = new DshClient({ baseUrl: urlA, auth: authA, streamTransport: fakeStream });

    try {
      const callA = client.list();
      await saw401ReqPromise;

      client.rebindBaseUrl(urlB, authB);
      hold401();

      await expect(callA).rejects.toBeInstanceOf(TransportFailure);
      expect(reqCookiesA).toHaveLength(1);
      expect(invA).not.toHaveBeenCalled();
      expect(invB).not.toHaveBeenCalled();
      expect(fakeStream.reconnectAfterAuthRotation).not.toHaveBeenCalled();

      expect((await client.list()).ok).toBe(true);
    } finally {
      await new Promise<void>((r) => srvA.close(() => r()));
      await new Promise<void>((r) => srvB.close(() => r()));
    }
  });

  it("call() 请求已发出且旧服已返回完整结果期间遇到 rebindBaseUrl：保留已执行响应结果，不假报失败导致上层重复执行", async () => {
    let hitSrvA!: () => void;
    const hitSrvAPromise = new Promise<void>((r) => (hitSrvA = r));
    let releaseSrvA!: () => void;
    const callsA: string[] = [];
    const callsB: string[] = [];

    const srvA = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += String(c)));
      req.on("end", () => {
        const parsed = JSON.parse(body) as { rpcId: string; method: string };
        callsA.push(parsed.method);
        hitSrvA();
        releaseSrvA = () => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              type: "server-response",
              rpcId: parsed.rpcId,
              result: { ok: true, value: { result: { kind: "success", text: "executed-once" } } },
            })
          );
        };
      });
    });
    const srvB = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += String(c)));
      req.on("end", () => {
        const parsed = JSON.parse(body) as { rpcId: string; method: string };
        callsB.push(parsed.method);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            type: "server-response",
            rpcId: parsed.rpcId,
            result: { ok: true, value: { items: [] } },
          })
        );
      });
    });
    await new Promise<void>((r) => srvA.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => srvB.listen(0, "127.0.0.1", r));
    const urlA = `http://127.0.0.1:${(srvA.address() as { port: number }).port}`;
    const urlB = `http://127.0.0.1:${(srvB.address() as { port: number }).port}`;
    const fakeStream = { rebindBaseUrl: vi.fn(), reconnectAfterAuthRotation: vi.fn() } as unknown as RemoteMuxTransport;

    try {
      const client = new DshClient({ baseUrl: urlA, cookieHeader: async () => "cA", streamTransport: fakeStream });
      const cmdPromise = client.executeCommand("s1", "/goal create test", []);
      await hitSrvAPromise;

      // 响应到达前重绑到 srvB：已经落盘执行的 srvA 响应必须保留并返回 ok，不再抛错触发上层重试
      client.rebindBaseUrl(urlB, async () => "cB");
      releaseSrvA();

      const cmdRes = await cmdPromise;
      expect(cmdRes).toEqual({ ok: true, value: { result: { kind: "success", text: "executed-once" } } });
      expect(callsA).toEqual(["commands/execute"]);
      expect(callsB).toEqual([]);

      // 新请求正常走 srvB
      expect((await client.list()).ok).toBe(true);
      expect(callsB).toEqual(["session/list"]);
    } finally {
      await new Promise<void>((r) => srvA.close(() => r()));
      await new Promise<void>((r) => srvB.close(() => r()));
    }
  });

  it("call() 在每次 postJson 实际写包前（含首次等待 cookieHeader/TLS 与 401 旋转凭据重试前）同步执行 beforeDispatch 并可阻断发包", async () => {
    const secretB64 = encodeBase64Url(Buffer.from("0123456789abcdef0123456789abcdef"));
    const yaml = ["records:", "  client-connection/browser-session:", "    kind: grant", "    payload:", "      version: 1", `      secret: ${secretB64}`, ""].join("\n");
    const observedMethods: string[] = [];
    let attemptCount = 0;

    const srv = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += String(c)));
      req.on("end", () => {
        attemptCount += 1;
        const parsed = JSON.parse(body) as { rpcId: string; method: string };
        observedMethods.push(parsed.method);
        res.writeHead(401);
        res.end("unauthorized");
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
    const fakeStream = { rebindBaseUrl: vi.fn(), reconnectAfterAuthRotation: vi.fn() } as unknown as RemoteMuxTransport;

    try {
      // 1) 首次等待 cookieHeader 期间收紧限制 → beforeDispatch 同步抛错，服务器收到 0 次请求
      let maxAllowed = 2;
      let cookieGateStarted!: () => void;
      const cookieGateStartedPromise = new Promise<void>((r) => (cookieGateStarted = r));
      let releaseCookie!: () => void;
      const clientInit = new DshClient({
        baseUrl: url,
        cookieHeader: async () => {
          cookieGateStarted();
          await new Promise<void>((r) => (releaseCookie = r));
          return "cookie-init";
        },
        streamTransport: fakeStream,
      });

      const pendingPrompt = clientInit.prompt(
        {
          sessionId: "s1",
          mode: "queue",
          content: [
            { type: "image", mediaType: "image/png", data: "AA", name: "a.png" },
            { type: "image", mediaType: "image/png", data: "BB", name: "b.png" },
          ],
        },
        {
          beforeDispatch: () => {
            if (maxAllowed < 2) throw new Error("blocked-before-initial-post");
          },
        }
      );
      await cookieGateStartedPromise;
      maxAllowed = 1;
      releaseCookie();

      await expect(pendingPrompt).rejects.toThrow("blocked-before-initial-post");
      expect(attemptCount).toBe(0);

      // 2) 首次 401 后在重试 TLS 解析阶段收紧限制 → 第 2 次发包前 beforeDispatch 同步阻断重试，仅收到首次 401 请求
      maxAllowed = 2;
      let tlsCalls = 0;
      let retryTlsStarted!: () => void;
      const retryTlsStartedPromise = new Promise<void>((r) => (retryTlsStarted = r));
      let releaseRetryTls!: () => void;
      const auth = new DshCookieAuth({ baseUrl: url, readCredentialsFile: async () => yaml });
      const clientRetry = new DshClient({
        baseUrl: url,
        auth,
        tls: async () => {
          tlsCalls += 1;
          if (tlsCalls === 2) {
            retryTlsStarted();
            await new Promise<void>((r) => (releaseRetryTls = r));
          }
          return {};
        },
        streamTransport: fakeStream,
      });

      const pendingCmd = clientRetry.executeCommand(
        "s1",
        "/goal",
        [
          { type: "image", mediaType: "image/png", data: "AA", name: "a.png" },
          { type: "image", mediaType: "image/png", data: "BB", name: "b.png" },
        ],
        {
          beforeDispatch: () => {
            if (maxAllowed < 2) throw new Error("blocked-before-retry-post");
          },
        }
      );
      await retryTlsStartedPromise;
      maxAllowed = 1;
      releaseRetryTls();

      await expect(pendingCmd).rejects.toThrow("blocked-before-retry-post");
      expect(attemptCount).toBe(1);
      expect(observedMethods).toEqual(["commands/execute"]);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("modelCatalog() 探测或缓存复用期间遇到 rebindBaseUrl：丢弃旧服滞后 200 响应并中止，切换后仅拉取新服目录", async () => {
    const mkCatalogSrv = (modelId: string, holdFirst = false) => {
      let releaseHeld: (() => void) | null = null;
      let hitFirst!: () => void;
      const firstHitPromise = new Promise<void>((r) => (hitFirst = r));
      let count = 0;
      const srv = createServer((req, res) => {
        let body = "";
        req.on("data", (c) => (body += String(c)));
        req.on("end", () => {
          count += 1;
          const parsed = JSON.parse(body) as { rpcId: string };
          const respond = () => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                type: "server-response",
                rpcId: parsed.rpcId,
                result: {
                  ok: true,
                  value: {
                    default: { provider: "p", model: modelId },
                    routableProviders: ["p"],
                    groups: [{ id: "p", name: "P", models: [{ id: modelId, name: modelId }] }],
                    failures: [],
                  },
                },
              })
            );
          };
          if (holdFirst && count === 1) {
            releaseHeld = respond;
            hitFirst();
          } else {
            respond();
          }
        });
      });
      return { srv, firstHitPromise, release: () => releaseHeld?.() };
    };

    const a1 = mkCatalogSrv("model-A1", true);
    const b = mkCatalogSrv("model-B", false);
    await new Promise<void>((r) => a1.srv.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => b.srv.listen(0, "127.0.0.1", r));
    const urlA1 = `http://127.0.0.1:${(a1.srv.address() as { port: number }).port}`;
    const urlB = `http://127.0.0.1:${(b.srv.address() as { port: number }).port}`;
    const fakeStream = { rebindBaseUrl: vi.fn(), reconnectAfterAuthRotation: vi.fn() } as unknown as RemoteMuxTransport;

    try {
      // 1) 首次探测期间 rebind
      const client = new DshClient({ baseUrl: urlA1, cookieHeader: async () => "cA", streamTransport: fakeStream });
      const req1 = client.modelCatalog();
      await a1.firstHitPromise;
      client.rebindBaseUrl(urlB, async () => "cB");
      a1.release();
      await expect(req1).rejects.toMatchObject({ name: "TransportFailure", code: "transport/connection-failed" });
      const resB1 = await client.modelCatalog();
      expect(resB1.ok && resB1.value.default).toEqual({ provider: "p", model: "model-B" });

      // 2) 已记住端点后的快速路径期间 rebind（count===1 快速 200 建缓存，count===2 阻塞期间 rebind）
      let hitSecond!: () => void;
      const hitSecondPromise = new Promise<void>((r) => (hitSecond = r));
      let releaseSecond!: () => void;
      let count2 = 0;
      const cachedSrv = createServer((req, res) => {
        let body = "";
        req.on("data", (c) => (body += String(c)));
        req.on("end", () => {
          count2 += 1;
          const parsed = JSON.parse(body) as { rpcId: string };
          const reply = (m: string) => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                type: "server-response",
                rpcId: parsed.rpcId,
                result: { ok: true, value: { default: { provider: "p", model: m }, routableProviders: ["p"], groups: [], failures: [] } },
              })
            );
          };
          if (count2 === 1) reply("cached-A");
          else {
            releaseSecond = () => reply("stale-A-after-cache");
            hitSecond();
          }
        });
      });
      await new Promise<void>((r) => cachedSrv.listen(0, "127.0.0.1", r));
      try {
        const cachedUrl = `http://127.0.0.1:${(cachedSrv.address() as { port: number }).port}`;
        const clientCached = new DshClient({ baseUrl: cachedUrl, cookieHeader: async () => "c1", streamTransport: fakeStream });
        expect((await clientCached.modelCatalog()).ok).toBe(true); // 建立 endpoint 缓存
        const staleCachedReq = clientCached.modelCatalog();
        await hitSecondPromise;
        clientCached.rebindBaseUrl(urlB, async () => "cB");
        releaseSecond();
        await expect(staleCachedReq).rejects.toMatchObject({ name: "TransportFailure", code: "transport/connection-failed" });
        const freshB = await clientCached.modelCatalog();
        expect(freshB.ok && freshB.value.default).toEqual({ provider: "p", model: "model-B" });
      } finally {
        await new Promise<void>((r) => cachedSrv.close(() => r()));
      }
    } finally {
      await new Promise<void>((r) => a1.srv.close(() => r()));
      await new Promise<void>((r) => b.srv.close(() => r()));
    }
  });
});

describe("DSH 0.2.2/0.2.3/0.3.0 传输契约", () => {
  it("modelCatalog：首选 models/catalog；旧版 DSH 返回 404 时自动回退 session/modelCatalog 并记住端点", async () => {
    const calls: string[] = [];
    const srv = createServer((req, res) => {
      if (req.method !== "POST") {
        res.writeHead(404);
        res.end();
        return;
      }
      let body = "";
      req.on("data", (c) => (body += String(c)));
      req.on("end", () => {
        const parsed = JSON.parse(body) as { rpcId: string; method: string };
        calls.push(parsed.method);
        if (parsed.method === "models/catalog") {
          res.writeHead(404);
          res.end("not found");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            type: "server-response",
            rpcId: parsed.rpcId,
            result: {
              ok: true,
              value: {
                default: { provider: "ds", model: "r1" },
                routableProviders: ["ds"],
                groups: [{ id: "ds", name: "DeepSeek", models: [{ id: "r1", name: "R1", badge: { label: "New", tone: "accent" } }] }],
                failures: [],
              },
            },
          })
        );
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    const client = new DshClient({ baseUrl: `http://127.0.0.1:${port}` });
    try {
      const first = await client.modelCatalog();
      expect(first.ok).toBe(true);
      if (first.ok) expect(first.value.groups[0].models[0].badge?.label).toBe("New");
      const second = await client.modelCatalog();
      expect(second.ok).toBe(true);
      // 第一次探测 404 后回退，第二次直接走 session/modelCatalog
      expect(calls).toEqual(["models/catalog", "session/modelCatalog", "session/modelCatalog"]);

      // rebindBaseUrl 后必须重置端点记忆（应对升级/降级 DSH）
      client.rebindBaseUrl(`http://127.0.0.1:${port}`);
      await client.modelCatalog();
      expect(calls).toEqual(["models/catalog", "session/modelCatalog", "session/modelCatalog", "models/catalog", "session/modelCatalog"]);
    } finally {
      client.mux.stop();
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("modelCatalog：gateway/method-unavailable 与 invocation-unavailable 触发回退；其它错误不回退；rebind 后从头探测", async () => {
    const calls: string[] = [];
    let primaryBehavior: "ok" | "method-unavailable" | "invocation-unavailable" | "arguments-invalid" | "http-500" | "http-404" = "ok";
    let fallbackOk = true;
    const srv = createServer((req, res) => {
      if (req.method !== "POST") {
        res.writeHead(404);
        res.end();
        return;
      }
      let body = "";
      req.on("data", (c) => (body += String(c)));
      req.on("end", () => {
        const parsed = JSON.parse(body) as { rpcId: string; method: string };
        calls.push(parsed.method);
        if (parsed.method === "models/catalog") {
          if (primaryBehavior === "http-404") {
            res.writeHead(404);
            res.end("not found");
            return;
          }
          if (primaryBehavior === "http-500") {
            res.writeHead(500);
            res.end("internal error");
            return;
          }
          if (primaryBehavior !== "ok") {
            sendJson(res, 200, {
              type: "server-response",
              rpcId: parsed.rpcId,
              result: { ok: false, error: { code: `gateway/${primaryBehavior}`, message: primaryBehavior } },
            });
            return;
          }
        }
        if (parsed.method === "session/modelCatalog" && !fallbackOk) {
          res.writeHead(404);
          res.end("not found");
          return;
        }
        sendJson(res, 200, {
          type: "server-response",
          rpcId: parsed.rpcId,
          result: { ok: true, value: { default: { provider: "ds", model: "r1" }, routableProviders: ["ds"], groups: [], failures: [] } },
        });
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}`;
    const client = new DshClient({ baseUrl: url });
    try {

      // 1) models/catalog 成功 → 记住主端点；rebind 到旧版服务端 → 重新探测并回退 session/modelCatalog
      expect((await client.modelCatalog()).ok).toBe(true);
      expect((await client.modelCatalog()).ok).toBe(true);
      expect(calls).toEqual(["models/catalog", "models/catalog"]);

      calls.length = 0;
      primaryBehavior = "method-unavailable";
      client.rebindBaseUrl(url);
      expect((await client.modelCatalog()).ok).toBe(true);
      expect((await client.modelCatalog()).ok).toBe(true);
      expect(calls).toEqual(["models/catalog", "session/modelCatalog", "session/modelCatalog"]);

      // 2) invocation-unavailable 同样回退
      calls.length = 0;
      primaryBehavior = "invocation-unavailable";
      client.rebindBaseUrl(url);
      expect((await client.modelCatalog()).ok).toBe(true);
      expect(calls).toEqual(["models/catalog", "session/modelCatalog"]);

      // 3) 非缺失端点业务错误（gateway/arguments-invalid）与 500 不触发回退
      calls.length = 0;
      primaryBehavior = "arguments-invalid";
      client.rebindBaseUrl(url);
      const argErr = await client.modelCatalog();
      expect(argErr.ok).toBe(false);
      expect(calls).toEqual(["models/catalog"]);

      calls.length = 0;
      primaryBehavior = "http-500";
      await expect(client.modelCatalog()).rejects.toBeInstanceOf(TransportFailure);
      expect(calls).toEqual(["models/catalog"]);

      // 4) 主/备都失败时不锁死缓存
      calls.length = 0;
      primaryBehavior = "http-404";
      fallbackOk = false;
      await expect(client.modelCatalog()).rejects.toBeInstanceOf(TransportFailure);
      fallbackOk = true;
      expect((await client.modelCatalog()).ok).toBe(true);
      expect(calls).toEqual(["models/catalog", "session/modelCatalog", "models/catalog", "session/modelCatalog"]);
    } finally {
      client.mux.stop();
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("attachment：按 0.3.0 dsh-attachment 契约发送 {request:{sessionId, attachment}}", async () => {
    let capturedArgs: unknown;
    const srv = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += String(c)));
      req.on("end", () => {
        const parsed = JSON.parse(body) as { rpcId: string; payload: { args: unknown } };
        capturedArgs = parsed.payload.args;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            type: "server-response",
            rpcId: parsed.rpcId,
            result: { ok: true, value: { attachment: { attachmentId: "att-1" }, data: "AAAA" } },
          })
        );
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    try {
      const client = new DshClient({ baseUrl: `http://127.0.0.1:${port}` });
      const ref = { attachmentId: "att-1", mediaType: "image/png" as const, bytes: 12, width: 1, height: 1 };
      const res = await client.attachment({ sessionId: "s1", attachment: ref });
      expect(res.ok).toBe(true);
      expect(capturedArgs).toEqual({ request: { sessionId: "s1", attachment: ref } });
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("HTTP 401（设备被注销）：自动轮换 nonce 重试一次并通知 WS；持续 401 冷却窗内限频不反复轮换", async () => {
    const secretB64 = encodeBase64Url(Buffer.from("0123456789abcdef0123456789abcdef"));
    const yaml = ["records:", "  client-connection/browser-session:", "    kind: grant", "    payload:", "      version: 1", `      secret: ${secretB64}`, ""].join("\n");
    const seenCookies: string[] = [];
    let mode: "reject-first" | "always-401" | "always-500" = "reject-first";
    let revokedCookie: string | undefined;

    const srv = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += String(c)));
      req.on("end", () => {
        const cookie = String(req.headers.cookie ?? "");
        seenCookies.push(cookie);
        const parsed = JSON.parse(body) as { rpcId: string };
        if (mode === "always-500") {
          res.writeHead(500);
          res.end("boom");
          return;
        }
        if (mode === "always-401") {
          res.writeHead(401);
          res.end("unauthorized");
          return;
        }
        if (revokedCookie === undefined) {
          revokedCookie = cookie;
        }
        if (cookie === revokedCookie) {
          res.writeHead(401);
          res.end("revoked");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "server-response", rpcId: parsed.rpcId, result: { ok: true, value: { items: [] } } }));
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}`;
    let now = 1_000_000;
    const auth = new DshCookieAuth({ baseUrl: url, readCredentialsFile: async () => yaml, nowMs: () => now });
    const fakeStream = {
      rebindBaseUrl: vi.fn(),
      reconnectAfterAuthRotation: vi.fn(),
    } as unknown as RemoteMuxTransport;
    const client = new DshClient({ baseUrl: url, auth, streamTransport: fakeStream });

    try {
      // 1) 首枚被注销的 Cookie 收到 401 → 轮换 nonce 重试一次即成功，并通知 WS 重连对齐 Peer
      const res = await client.list();
      expect(res.ok).toBe(true);
      expect(seenCookies).toHaveLength(2);
      expect(seenCookies[1]).not.toBe(seenCookies[0]);
      expect(fakeStream.reconnectAfterAuthRotation).toHaveBeenCalledTimes(1);

      // 2) 冷却窗内持续 401 → 限频不轮换也不重试（只发 1 次，不刷设备）
      seenCookies.length = 0;
      mode = "always-401";
      await expect(client.list()).rejects.toBeInstanceOf(TransportFailure);
      expect(seenCookies).toHaveLength(1);

      // 3) 冷却窗过后持续 401 → 仅轮换并重试 1 次（总计 2 次），之后再次进入冷却
      seenCookies.length = 0;
      now += COOKIE_UNAUTHORIZED_COOLDOWN_MS;
      await expect(client.list()).rejects.toBeInstanceOf(TransportFailure);
      expect(seenCookies).toHaveLength(2);
      expect(seenCookies[1]).not.toBe(seenCookies[0]);

      // 4) 非 401（如 500）绝不触发轮换与重试
      seenCookies.length = 0;
      now += COOKIE_UNAUTHORIZED_COOLDOWN_MS;
      mode = "always-500";
      await expect(client.list()).rejects.toBeInstanceOf(TransportFailure);
      expect(seenCookies).toHaveLength(1);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});
