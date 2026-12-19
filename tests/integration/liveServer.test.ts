/**
 * 真实 DSH 服务器集成冒烟（可选）：仅在本地 dsh 服务可达时执行。
 * 批 2（RPC 层）范围：探测改为新契约（cookie 认证 + 斜杠端点 + args 包装），
 * 只保留 session/list 形状用例；WS 流（remote.mux）与 SessionManager 播种用例依赖
 * 批 3/4 交付物，届时补回。服务不可达/凭据不可读时整组 skip。
 */
import { afterAll, beforeAll, describe, expect, it, type TestContext } from "vitest";
import { DshClient, TRANSPORT_ERROR_CODES, TransportFailure } from "../../src/transport/client";
import { DshCookieAuth, DshAuthError } from "../../src/transport/auth";
import { DshTlsCaProvider } from "../../src/transport/tls";

const BASE = process.env.DSH_URL ?? "http://127.0.0.1:3080";
const CA_CERT_PATH = process.env.DSH_CA_CERT_PATH || undefined;
const EXTRA_CA_CERTS = process.env.NODE_EXTRA_CA_CERTS || undefined;
const CREDENTIALS_PATH = process.env.DSH_CREDENTIALS_PATH || undefined;
/** 显式传入任一目标连接/CA/凭据环境变量时，失败必须直接报错，不得静默 skip 掩盖回归。 */
const EXPLICIT_TARGET = [
  process.env.DSH_URL,
  process.env.DSH_CA_CERT_PATH,
  process.env.DSH_CREDENTIALS_PATH,
].some((value) => value !== undefined);
/** 单次 RPC 超时压缩至 5s，避免与 Vitest 默认 15s hookTimeout/testTimeout 竞态。 */
const RPC_TIMEOUT_MS = 5000;

let alive = false;
let client: DshClient | undefined;
let tlsProvider: DshTlsCaProvider | undefined;

/** 服务不可达时跳过本用例（TestContext.skip 在部分 vitest 版本类型缺失，做一次窄化）。 */
function skipWith(ctx: TestContext, reason: string): void {
  (ctx as unknown as { skip(reason?: string): void }).skip(reason);
}

function skipIfDead(ctx: TestContext): void {
  if (!alive) skipWith(ctx, "本地 DSH 服务不可达");
}

beforeAll(async () => {
  try {
    tlsProvider = new DshTlsCaProvider({
      caCertPath: CA_CERT_PATH,
      extraCaCertsEnv: EXTRA_CA_CERTS,
    });
    const auth = new DshCookieAuth({ baseUrl: BASE, credentialsPath: CREDENTIALS_PATH });
    client = new DshClient({ baseUrl: BASE, timeoutMs: RPC_TIMEOUT_MS, auth, tls: tlsProvider });
    const res = await client.list();
    if (!res.ok) {
      throw new Error(`[live-server] DSH 探测失败（业务错误 ${res.error.code}）: ${res.error.message}`);
    }
    alive = true;
  } catch (err) {
    alive = false;
    if (EXPLICIT_TARGET) {
      throw err;
    }
    if (err instanceof DshAuthError) {
      console.warn(`[live-server] DSH 凭据不可读（${err.message}），跳过集成冒烟`);
      return;
    }
    if (
      err instanceof TransportFailure &&
      (err.code === TRANSPORT_ERROR_CODES.connectionFailed || err.code === TRANSPORT_ERROR_CODES.timeout)
    ) {
      console.warn(`[live-server] 本地 DSH 不可达（${err.code}），跳过集成冒烟`);
      return;
    }
    throw err;
  }
});

afterAll(() => {
  client?.mux.stop();
  tlsProvider?.dispose();
});

describe("live DSH server", () => {
  it("session.list（新契约）返回可用的会话数组（信封/结果形状契约）", async (ctx: TestContext) => {
    skipIfDead(ctx);
    const res = await client!.list();
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(Array.isArray(res.value.items)).toBe(true);
    for (const s of res.value.items) {
      expect(typeof s.sessionId).toBe("string");
      expect(typeof s.updatedAt).toBe("number");
      expect(typeof s.running).toBe("boolean");
      expect(typeof s.blank).toBe("boolean");
      if (s.projections) {
        expect(typeof s.projections.asOfSeq).toBe("number");
        expect(typeof s.projections.values).toBe("object");
      }
    }
  });

  it("session/page 对 throughSeq:-1 返回合法空页形状（records 数组 + hasMore 布尔）", async (ctx: TestContext) => {
    skipIfDead(ctx);
    const list = await client!.list();
    expect(list.ok).toBe(true);
    if (!list.ok) return;
    if (list.value.items.length === 0) {
      skipWith(ctx, "DSH 暂无会话可供分页探测");
      return;
    }
    // 只对普通会话探测（subagent / side 会话的 page 形态或生命周期不同于普通对话）
    const regular = list.value.items.find((s) => s.origin !== "subagent" && s.origin !== "side");
    if (!regular) {
      skipWith(ctx, "DSH 暂无普通会话可供分页探测");
      return;
    }
    const res = await client!.page({ address: { kind: "session", sessionId: regular.sessionId }, throughSeq: -1, maxMessages: 3 });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(Array.isArray(res.value.records)).toBe(true);
    expect(typeof res.value.hasMore).toBe("boolean");
  });

  it("WS /api/remote.mux（$events）建连并收到首帧 ready（验证 HTTP RPC 与 WSS 同源/自定义 CA 链路一致）", async (ctx: TestContext) => {
    skipIfDead(ctx);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error("timed out waiting for $events ready frame")), 5000);
    let iter: AsyncIterator<unknown> | undefined;
    try {
      const stream = await client!.openStream("$events", {}, ac.signal);
      iter = stream[Symbol.asyncIterator]();
      const first = await iter.next();
      expect(first.done).toBe(false);
      expect(first.value).toMatchObject({ type: "ready" });
      const ready = first.value as { clientId?: unknown };
      expect(typeof ready.clientId).toBe("string");
      expect((ready.clientId as string).length).toBeGreaterThan(0);
    } finally {
      clearTimeout(timer);
      ac.abort();
      await iter?.return?.().catch(() => {});
    }
  });
});
