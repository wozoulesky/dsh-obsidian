import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as tls from "node:tls";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { classifyDshFailure, probeDshConnection } from "../../src/core/diagnose";
import { DshCookieAuth, cookieName, encodeBase64Url } from "../../src/transport/auth";
import { DshClient, TRANSPORT_ERROR_CODES, TransportFailure } from "../../src/transport/client";
import { RemoteMuxTransport, RemoteStreamCarrierError } from "../../src/transport/muxStream";
import { DshTlsCaProvider, readExtraCaCertsEnv } from "../../src/transport/tls";
import {
  OTHER_ROOT_CA_PEM,
  TEST_LEAF_CERT_PEM,
  TEST_LEAF_KEY_PEM,
  TEST_ROOT_CA_PEM,
  TEST_SELF_SIGNED_CERT_PEM,
  TEST_SELF_SIGNED_KEY_PEM,
} from "../fixtures/tlsCerts";

function createTestServer(cert: string, key: string) {
  const seenHttpCookies: string[] = [];
  const seenWsCookies: string[] = [];

  const server: HttpsServer = createHttpsServer({ cert, key }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seenHttpCookies.push(String(req.headers.cookie ?? ""));
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { rpcId: string };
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

  const wss = new WebSocketServer({ server, path: "/api/remote.mux" });
  wss.on("connection", (ws, req) => {
    seenWsCookies.push(String(req.headers.cookie ?? ""));
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as { type: string; streamId: string; endpoint?: string };
      if (msg.type === "open" && msg.endpoint === "$events") {
        ws.send(JSON.stringify({ type: "item", streamId: msg.streamId, value: { type: "ready", clientId: "tls-c1" } }));
        ws.send(JSON.stringify({ type: "end", streamId: msg.streamId }));
      }
    });
  });

  return { server, wss, seenHttpCookies, seenWsCookies };
}

async function listen(server: HttpsServer): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    const onErr = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onErr);
      resolve();
    };
    server.once("error", onErr);
    server.once("listening", onListening);
    server.listen(0, "127.0.0.1");
  });
  return (server.address() as { port: number }).port;
}

async function closeServer(server: HttpsServer, wss: WebSocketServer): Promise<void> {
  for (const client of wss.clients) client.terminate();
  await new Promise<void>((resolve) => wss.close(() => resolve()));
  if (!server.listening) return;
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

const SECRET_B64 = encodeBase64Url(Buffer.from("0123456789abcdef0123456789abcdef"));
const CREDS_YAML = [
  "records:",
  "  client-connection/browser-session:",
  "    kind: grant",
  "    payload:",
  "      version: 1",
  `      secret: ${SECRET_B64}`,
  "",
].join("\n");

describe("HTTPS + WSS 自定义 CA 端到端链路", () => {
  let dir: string;
  let rootCaPath: string;
  let otherCaPath: string;
  let selfSignedPath: string;
  let srv: ReturnType<typeof createTestServer>;
  let port = 0;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "dsh-https-e2e-"));
    rootCaPath = join(dir, "rootCA.pem");
    otherCaPath = join(dir, "otherCA.pem");
    selfSignedPath = join(dir, "self-signed.pem");
    writeFileSync(rootCaPath, TEST_ROOT_CA_PEM, "utf8");
    writeFileSync(otherCaPath, OTHER_ROOT_CA_PEM, "utf8");
    writeFileSync(selfSignedPath, TEST_SELF_SIGNED_CERT_PEM, "utf8");

    srv = createTestServer(TEST_LEAF_CERT_PEM, TEST_LEAF_KEY_PEM);
    port = await listen(srv.server);
  });

  afterAll(async () => {
    await closeServer(srv.server, srv.wss);
    rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    srv.seenHttpCookies.length = 0;
    srv.seenWsCookies.length = 0;
  });

  it("未传 CA 时 https.request 与 wss:// 均拒绝不可信证书并保留 TLS 错误码供诊断归类", async () => {
    const baseUrl = `https://127.0.0.1:${port}`;
    const auth = new DshCookieAuth({ baseUrl, readCredentialsFile: async () => CREDS_YAML });
    const client = new DshClient({
      baseUrl,
      auth,
      timeoutMs: 2000,
      transportOptions: { backoffBaseMs: 500, backoffMaxMs: 500 },
    });

    try {
      await client.list();
      throw new Error("expected TLS failure");
    } catch (err) {
      expect(err).toBeInstanceOf(TransportFailure);
      const failure = err as TransportFailure;
      expect(failure.code).toBe(TRANSPORT_ERROR_CODES.connectionFailed);
      expect(classifyDshFailure(failure.message)).toBe("tlsFailed");
    } finally {
      client.mux.stop();
    }

    const mux = new RemoteMuxTransport(baseUrl, {
      auth,
      backoffBaseMs: 500,
      backoffMaxMs: 500,
    });
    const iter = mux.open("$events", {})[Symbol.asyncIterator]();
    let wsErr: unknown;
    try {
      await iter.next();
      throw new Error("expected WSS TLS failure");
    } catch (err) {
      wsErr = err;
    } finally {
      mux.stop();
    }
    expect(wsErr).toBeInstanceOf(RemoteStreamCarrierError);
    const carrierErr = wsErr as RemoteStreamCarrierError;
    expect(carrierErr.code).toBe("UNABLE_TO_VERIFY_LEAF_SIGNATURE");
    expect(classifyDshFailure(carrierErr.message)).toBe("tlsFailed");
    const outcome = await probeDshConnection(async () => {
      throw wsErr;
    });
    expect(outcome).toMatchObject({ ok: false, kind: "tlsFailed", hintKey: "diag.tlsFailed" });
  });

  it("传错 CA 时同样校验失败并归类为 tlsFailed", async () => {
    const baseUrl = `https://127.0.0.1:${port}`;
    const tlsProvider = new DshTlsCaProvider({ caCertPath: otherCaPath });
    const client = new DshClient({
      baseUrl,
      auth: new DshCookieAuth({ baseUrl, readCredentialsFile: async () => CREDS_YAML }),
      tls: tlsProvider,
      timeoutMs: 2000,
    });
    try {
      await client.list();
      throw new Error("expected wrong-CA failure");
    } catch (err) {
      expect(err).toBeInstanceOf(TransportFailure);
      expect(classifyDshFailure((err as TransportFailure).message)).toBe("tlsFailed");
    } finally {
      client.mux.stop();
      tlsProvider.dispose();
    }
  });

  it("传入签发该站点的根 CA 后：HTTPS RPC、WSS 流与双 Cookie（origin + host）全部端到端成功", async () => {
    const baseUrl = `https://127.0.0.1:${port}`;
    const auth = new DshCookieAuth({ baseUrl, readCredentialsFile: async () => CREDS_YAML });
    const tlsProvider = new DshTlsCaProvider({ caCertPath: rootCaPath });
    const client = new DshClient({ baseUrl, auth, tls: tlsProvider, timeoutMs: 2000 });

    try {
      const res = await client.list();
      expect(res.ok).toBe(true);

      const frames: unknown[] = [];
      for await (const frame of await client.openStream("$events", {})) {
        frames.push(frame);
      }
      expect(frames).toEqual([{ type: "ready", clientId: "tls-c1" }]);

      const originCookie = cookieName(`https://127.0.0.1:${port}`);
      const hostCookie = cookieName(`127.0.0.1:${port}`);
      expect(srv.seenHttpCookies[0]).toContain(`${originCookie}=`);
      expect(srv.seenHttpCookies[0]).toContain(`${hostCookie}=`);
      expect(srv.seenWsCookies[0]).toContain(`${originCookie}=`);
      expect(srv.seenWsCookies[0]).toContain(`${hostCookie}=`);
    } finally {
      client.mux.stop();
      tlsProvider.dispose();
    }
  });

  it("传入根 CA 后仍严格校验 SAN/主机名（localhost 对仅签 IP:127.0.0.1 的证书报错）", async () => {
    const baseUrl = `https://localhost:${port}`;
    const tlsProvider = new DshTlsCaProvider({ caCertPath: rootCaPath });
    const client = new DshClient({
      baseUrl,
      auth: new DshCookieAuth({ baseUrl, readCredentialsFile: async () => CREDS_YAML }),
      tls: tlsProvider,
      timeoutMs: 2000,
    });

    try {
      await client.list();
      throw new Error("expected SAN mismatch");
    } catch (err) {
      expect(err).toBeInstanceOf(TransportFailure);
      const msg = (err as TransportFailure).message;
      expect(msg).toContain("ERR_TLS_CERT_ALTNAME_INVALID");
      expect(classifyDshFailure(msg)).toBe("tlsFailed");
    } finally {
      client.mux.stop();
    }

    const mux = new RemoteMuxTransport(baseUrl, {
      auth: new DshCookieAuth({ baseUrl, readCredentialsFile: async () => CREDS_YAML }),
      tls: (wsUrl) => tlsProvider.resolveForUrl(wsUrl),
      backoffBaseMs: 500,
      backoffMaxMs: 500,
    });
    const iter = mux.open("$events", {})[Symbol.asyncIterator]();
    let wsErr: unknown;
    try {
      await iter.next();
      throw new Error("expected WSS SAN mismatch");
    } catch (err) {
      wsErr = err;
    } finally {
      mux.stop();
      tlsProvider.dispose();
    }
    expect(wsErr).toBeInstanceOf(RemoteStreamCarrierError);
    expect((wsErr as RemoteStreamCarrierError).code).toBe("ERR_TLS_CERT_ALTNAME_INVALID");
    expect(classifyDshFailure((wsErr as RemoteStreamCarrierError).message)).toBe("tlsFailed");
  });

  it("原地 rebindBaseUrl 切换 TLS 提供器后，HTTP RPC 与 WSS 立即恢复连通", async () => {
    const baseUrl = `https://127.0.0.1:${port}`;
    const auth = new DshCookieAuth({ baseUrl, readCredentialsFile: async () => CREDS_YAML });
    const badProvider = new DshTlsCaProvider();
    const goodProvider = new DshTlsCaProvider({ caCertPath: rootCaPath });
    const client = new DshClient({
      baseUrl,
      auth,
      tls: badProvider,
      timeoutMs: 2000,
      transportOptions: { backoffBaseMs: 500, backoffMaxMs: 500 },
    });

    try {
      await expect(client.list()).rejects.toBeInstanceOf(TransportFailure);

      client.rebindBaseUrl(baseUrl, auth, goodProvider);
      expect((await client.list()).ok).toBe(true);
      const frames: unknown[] = [];
      for await (const frame of await client.openStream("$events", {})) {
        frames.push(frame);
      }
      expect(frames).toEqual([{ type: "ready", clientId: "tls-c1" }]);
    } finally {
      client.mux.stop();
      badProvider.dispose();
      goodProvider.dispose();
    }
  });

  it("单张自签证书也可作为自定义 CA 正常建立 HTTPS + WSS 连接", async () => {
    const ssSrv = createTestServer(TEST_SELF_SIGNED_CERT_PEM, TEST_SELF_SIGNED_KEY_PEM);
    const ssPort = await listen(ssSrv.server);
    const baseUrl = `https://127.0.0.1:${ssPort}`;
    const tlsProvider = new DshTlsCaProvider({ caCertPath: selfSignedPath });
    const client = new DshClient({
      baseUrl,
      auth: new DshCookieAuth({ baseUrl, readCredentialsFile: async () => CREDS_YAML }),
      tls: tlsProvider,
      timeoutMs: 2000,
    });
    try {
      expect((await client.list()).ok).toBe(true);
      const frames: unknown[] = [];
      for await (const frame of await client.openStream("$events", {})) {
        frames.push(frame);
      }
      expect(frames).toEqual([{ type: "ready", clientId: "tls-c1" }]);
    } finally {
      client.mux.stop();
      tlsProvider.dispose();
      await closeServer(ssSrv.server, ssSrv.wss);
    }
  });

  it("同时配置 NODE_EXTRA_CA_CERTS 与显式 CA 路径并保留默认信任库时，可同时连接不同 CA 签发的服务", async () => {
    const ssSrv = createTestServer(TEST_SELF_SIGNED_CERT_PEM, TEST_SELF_SIGNED_KEY_PEM);
    const ssPort = await listen(ssSrv.server);
    const provider = new DshTlsCaProvider({
      caCertPath: selfSignedPath,
      extraCaCertsEnv: rootCaPath,
    });
    const urlCa1 = `https://127.0.0.1:${port}`;
    const urlCa2 = `https://127.0.0.1:${ssPort}`;
    const client1 = new DshClient({
      baseUrl: urlCa1,
      auth: new DshCookieAuth({ baseUrl: urlCa1, readCredentialsFile: async () => CREDS_YAML }),
      tls: provider,
      timeoutMs: 2000,
    });
    const client2 = new DshClient({
      baseUrl: urlCa2,
      auth: new DshCookieAuth({ baseUrl: urlCa2, readCredentialsFile: async () => CREDS_YAML }),
      tls: provider,
      timeoutMs: 2000,
    });
    try {
      const resolved = await provider.resolveForUrl(urlCa1);
      const tlsExt = tls as typeof tls & { getCACertificates?: (type?: string) => readonly string[] };
      const expectedRoots =
        typeof tlsExt.getCACertificates === "function" ? tlsExt.getCACertificates("default") : tls.rootCertificates;
      expect(resolved.ca).toBeDefined();
      expect(resolved.ca!.length).toBeGreaterThanOrEqual(expectedRoots.length + 2);
      expect((await client1.list()).ok).toBe(true);
      expect((await client2.list()).ok).toBe(true);
    } finally {
      client1.mux.stop();
      client2.mux.stop();
      provider.dispose();
      await closeServer(ssSrv.server, ssSrv.wss);
    }
  });

  it("证书重载（mtime 变更）或 retire() 不中断正在进行的慢 HTTPS RPC，等待活跃 socket 关闭后再销毁旧 Agent", async () => {
    let releaseFirstRequest!: () => void;
    let firstRequestArrived!: () => void;
    const arrivedPromise = new Promise<void>((r) => {
      firstRequestArrived = r;
    });
    let reqIndex = 0;
    const slowSrv = createHttpsServer({ cert: TEST_LEAF_CERT_PEM, key: TEST_LEAF_KEY_PEM }, (req, res) => {
      let body = "";
      req.on("data", (c) => (body += String(c)));
      req.on("end", () => {
        reqIndex += 1;
        const parsed = JSON.parse(body) as { rpcId: string };
        const respond = () => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              type: "server-response",
              rpcId: parsed.rpcId,
              result: { ok: true, value: { items: [] } },
            })
          );
        };
        if (reqIndex === 1) {
          firstRequestArrived();
          releaseFirstRequest = respond;
        } else {
          respond();
        }
      });
    });
    const slowPort = await listen(slowSrv);
    const localDir = mkdtempSync(join(tmpdir(), "dsh-https-retire-"));
    const localCaPath = join(localDir, "rootCA.pem");
    writeFileSync(localCaPath, TEST_ROOT_CA_PEM, "utf8");
    const baseUrl = `https://127.0.0.1:${slowPort}`;
    const provider = new DshTlsCaProvider({ caCertPath: localCaPath });
    const client = new DshClient({
      baseUrl,
      auth: new DshCookieAuth({ baseUrl, readCredentialsFile: async () => CREDS_YAML }),
      tls: provider,
      timeoutMs: 3000,
    });
    try {
      const firstResolved = await provider.resolveForUrl(`${baseUrl}/api/session/list`);
      const agent1 = firstResolved.agent!;
      const destroySpy1 = vi.spyOn(agent1, "destroy");

      const slowCall = client.list();
      await arrivedPromise;

      const nextDate = new Date(Date.now() + 20_000);
      utimesSync(localCaPath, nextDate, nextDate);
      const fastRes = await client.list();
      expect(fastRes.ok).toBe(true);
      const agent2 = (await provider.resolveForUrl(`${baseUrl}/api/session/list`)).agent!;
      expect(agent2).not.toBe(agent1);

      expect(destroySpy1).not.toHaveBeenCalled();
      expect(provider.pendingRetiredAgentCount).toBe(1);

      releaseFirstRequest();
      expect((await slowCall).ok).toBe(true);
      await vi.waitFor(() => expect(destroySpy1).toHaveBeenCalledTimes(1), { timeout: 2000 });
      await vi.waitFor(() => expect(provider.pendingRetiredAgentCount).toBe(0), { timeout: 2000 });

      // 再验证 retire() 本身（如设置切换重建 provider）同样不打断在途请求
      const arrivedPromise2 = new Promise<void>((r) => {
        firstRequestArrived = r;
      });
      reqIndex = 0;
      const destroySpy2 = vi.spyOn(agent2, "destroy");
      const slowCall2 = client.list();
      await arrivedPromise2;

      provider.retire();
      expect(destroySpy2).not.toHaveBeenCalled();
      expect(provider.pendingRetiredAgentCount).toBe(1);

      releaseFirstRequest();
      expect((await slowCall2).ok).toBe(true);
      await vi.waitFor(() => expect(destroySpy2).toHaveBeenCalledTimes(1), { timeout: 2000 });
      await vi.waitFor(() => expect(provider.pendingRetiredAgentCount).toBe(0), { timeout: 2000 });
    } finally {
      client.mux.stop();
      provider.dispose();
      await new Promise<void>((r) => slowSrv.close(() => r()));
      rmSync(localDir, { recursive: true, force: true });
    }
  });

  it("缺少 tls.getCACertificates 的旧版运行时：通过无参 SecureContext + addCACert 保留运行时根信任，同时叠加自定义 CA（HTTPS + WSS）", async () => {
    const cjsTls = createRequire(import.meta.url)("tls") as typeof tls & {
      getCACertificates?: (type?: "default" | "system" | "bundled" | "extra") => readonly string[];
      createSecureContext: (options?: tls.SecureContextOptions) => tls.SecureContext & {
        context: { addCACert: (cert: string | Buffer) => void };
      };
    };
    const origGetCa = cjsTls.getCACertificates;
    const origCreateSc = cjsTls.createSecureContext;
    const ssSrv = createTestServer(TEST_SELF_SIGNED_CERT_PEM, TEST_SELF_SIGNED_KEY_PEM);
    const ssPort = await listen(ssSrv.server);

    // 确认 TEST_ROOT_CA_PEM 不在 tls.rootCertificates 里，只能靠模拟「运行时默认库」注入
    expect(tls.rootCertificates.some((c) => c.trim() === TEST_ROOT_CA_PEM.trim())).toBe(false);

    cjsTls.getCACertificates = undefined;
    cjsTls.createSecureContext = (options) => {
      const sc = origCreateSc.call(cjsTls, options);
      if (!options?.ca) {
        sc.context.addCACert(TEST_ROOT_CA_PEM);
      }
      return sc;
    };

    const provider = new DshTlsCaProvider({ caCertPath: selfSignedPath });
    const rogueCheckProvider = new DshTlsCaProvider({ caCertPath: otherCaPath });
    const runtimeUrl = `https://127.0.0.1:${port}`;
    const customUrl = `https://127.0.0.1:${ssPort}`;

    const runtimeClient = new DshClient({
      baseUrl: runtimeUrl,
      auth: new DshCookieAuth({ baseUrl: runtimeUrl, readCredentialsFile: async () => CREDS_YAML }),
      tls: provider,
      timeoutMs: 2000,
    });
    const customClient = new DshClient({
      baseUrl: customUrl,
      auth: new DshCookieAuth({ baseUrl: customUrl, readCredentialsFile: async () => CREDS_YAML }),
      tls: provider,
      timeoutMs: 2000,
    });
    const unverifiedClient = new DshClient({
      baseUrl: customUrl,
      auth: new DshCookieAuth({ baseUrl: customUrl, readCredentialsFile: async () => CREDS_YAML }),
      tls: rogueCheckProvider,
      timeoutMs: 2000,
      transportOptions: { backoffBaseMs: 500, backoffMaxMs: 500 },
    });

    try {
      const resolved = await provider.resolveForUrl(runtimeUrl);
      expect(resolved.secureContext).toBeDefined();

      // 1) 仅存在于运行时默认库的根 CA（TEST_ROOT_CA_PEM）与显式自定义 CA（TEST_SELF_SIGNED_CERT_PEM）在 HTTPS 与 WSS 下均连通
      expect((await runtimeClient.list()).ok).toBe(true);
      const framesRuntime: unknown[] = [];
      for await (const frame of await runtimeClient.openStream("$events", {})) framesRuntime.push(frame);
      expect(framesRuntime).toEqual([{ type: "ready", clientId: "tls-c1" }]);

      expect((await customClient.list()).ok).toBe(true);
      const framesCustom: unknown[] = [];
      for await (const frame of await customClient.openStream("$events", {})) framesCustom.push(frame);
      expect(framesCustom).toEqual([{ type: "ready", clientId: "tls-c1" }]);

      // 2) 未被任一信任库包含的站点依然严格校验失败（HTTPS + WSS 均拒）
      await expect(unverifiedClient.list()).rejects.toMatchObject({ name: "TransportFailure" });
      const rogueIter = unverifiedClient.mux.open("$events", {})[Symbol.asyncIterator]();
      await expect(rogueIter.next()).rejects.toMatchObject({ name: "RemoteStreamCarrierError" });
    } finally {
      cjsTls.getCACertificates = origGetCa;
      cjsTls.createSecureContext = origCreateSc;
      runtimeClient.mux.stop();
      customClient.mux.stop();
      unverifiedClient.mux.stop();
      provider.dispose();
      rogueCheckProvider.dispose();
      await closeServer(ssSrv.server, ssSrv.wss);
    }
  });

  async function readEventsWithTimeout(client: DshClient, timeoutMs = 3000): Promise<unknown[]> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error(`timed out reading $events after ${timeoutMs}ms`)), timeoutMs);
    const frames: unknown[] = [];
    let iter: AsyncIterator<unknown> | undefined;
    try {
      const stream = await client.openStream("$events", {}, ac.signal);
      iter = stream[Symbol.asyncIterator]();
      while (true) {
        const next = await iter.next();
        if (next.done) break;
        frames.push(next.value);
      }
      return frames;
    } finally {
      clearTimeout(timer);
      ac.abort();
      await iter?.return?.().catch(() => {});
    }
  }

  it("Issue #7 复现：服务端挂 fullchain（leaf+CA）未传 CA 时 HTTPS 与 WSS 均触发真实 SELF_SIGNED_CERT_IN_CHAIN，传入 rootCA.pem 或 fullchain.pem 后全部连通", async () => {
    const fullchainPem = `${TEST_LEAF_CERT_PEM}\n${TEST_ROOT_CA_PEM}`;
    const fullchainPath = join(dir, "fullchain.pem");
    writeFileSync(fullchainPath, fullchainPem, "utf8");

    let fcSrv: ReturnType<typeof createTestServer> | undefined;
    let bareClient: DshClient | undefined;
    let bareMux: RemoteMuxTransport | undefined;
    let rootClient: DshClient | undefined;
    let fullchainClient: DshClient | undefined;
    let rootProvider: DshTlsCaProvider | undefined;
    let fullchainProvider: DshTlsCaProvider | undefined;

    try {
      fcSrv = createTestServer(fullchainPem, TEST_LEAF_KEY_PEM);
      const fcPort = await listen(fcSrv.server);
      const baseUrl = `https://127.0.0.1:${fcPort}`;
      const auth = new DshCookieAuth({ baseUrl, readCredentialsFile: async () => CREDS_YAML });
      bareClient = new DshClient({
        baseUrl,
        auth,
        timeoutMs: 2000,
        transportOptions: { backoffBaseMs: 500, backoffMaxMs: 500 },
      });
      bareMux = new RemoteMuxTransport(baseUrl, {
        auth,
        backoffBaseMs: 500,
        backoffMaxMs: 500,
      });
      rootProvider = new DshTlsCaProvider({ caCertPath: rootCaPath });
      rootClient = new DshClient({ baseUrl, auth, tls: rootProvider, timeoutMs: 2000 });
      fullchainProvider = new DshTlsCaProvider({ caCertPath: fullchainPath });
      fullchainClient = new DshClient({ baseUrl, auth, tls: fullchainProvider, timeoutMs: 2000 });

      try {
        await bareClient.list();
        throw new Error("expected fullchain HTTPS failure without CA");
      } catch (err) {
        expect(err).toBeInstanceOf(TransportFailure);
        const failure = err as TransportFailure;
        expect(failure.code).toBe(TRANSPORT_ERROR_CODES.connectionFailed);
        expect(failure.message).toContain("SELF_SIGNED_CERT_IN_CHAIN");
        expect(classifyDshFailure(failure.message)).toBe("tlsFailed");
      }

      const wsAc = new AbortController();
      const wsTimer = setTimeout(() => wsAc.abort(new Error("timed out expecting WSS TLS failure")), 3000);
      const iter = bareMux.open("$events", {}, wsAc.signal)[Symbol.asyncIterator]();
      let wsErr: unknown;
      try {
        await iter.next();
        throw new Error("expected fullchain WSS failure without CA");
      } catch (err) {
        wsErr = err;
      } finally {
        clearTimeout(wsTimer);
        wsAc.abort();
        await iter.return?.().catch(() => {});
      }
      expect(wsErr).toBeInstanceOf(RemoteStreamCarrierError);
      expect((wsErr as RemoteStreamCarrierError).code).toBe("SELF_SIGNED_CERT_IN_CHAIN");
      const outcome = await probeDshConnection(async () => {
        throw wsErr;
      });
      expect(outcome).toMatchObject({ ok: false, kind: "tlsFailed", hintKey: "diag.tlsFailed" });

      expect((await rootClient.list()).ok).toBe(true);
      expect(await readEventsWithTimeout(rootClient)).toEqual([{ type: "ready", clientId: "tls-c1" }]);

      expect((await fullchainClient.list()).ok).toBe(true);
      expect(await readEventsWithTimeout(fullchainClient)).toEqual([{ type: "ready", clientId: "tls-c1" }]);
    } finally {
      bareClient?.mux.stop();
      bareMux?.stop();
      rootClient?.mux.stop();
      fullchainClient?.mux.stop();
      rootProvider?.dispose();
      fullchainProvider?.dispose();
      if (fcSrv) await closeServer(fcSrv.server, fcSrv.wss);
    }
  });

  it("Issue #7 建议 1：dshCaCertPath 留空时仅靠 NODE_EXTRA_CA_CERTS 环境变量兜底，HTTPS RPC 与 WSS 端到端连通", async () => {
    const g = window as unknown as Record<string, unknown>;
    const prevProcess = g.process;
    let extraCaCertsEnv: string | undefined;
    try {
      g.process = { env: { NODE_EXTRA_CA_CERTS: rootCaPath } };
      extraCaCertsEnv = readExtraCaCertsEnv();
    } finally {
      // 同步读取后立即恢复全局 process，避免异步 ws 操作触发 process.nextTick 缺失
      g.process = prevProcess;
    }
    const baseUrl = `https://127.0.0.1:${port}`;
    const provider = new DshTlsCaProvider({ caCertPath: "", extraCaCertsEnv });
    const client = new DshClient({
      baseUrl,
      auth: new DshCookieAuth({ baseUrl, readCredentialsFile: async () => CREDS_YAML }),
      tls: provider,
      timeoutMs: 2000,
    });
    try {
      expect(extraCaCertsEnv).toBe(rootCaPath);
      expect((await client.list()).ok).toBe(true);
      expect(await readEventsWithTimeout(client)).toEqual([{ type: "ready", clientId: "tls-c1" }]);
    } finally {
      client.mux.stop();
      provider.dispose();
    }
  });

  it("Issue #7 误配置排障：误填 mkcert 叶子 cert.pem、私钥 key.pem 或不存在路径时，HTTPS 与 WSS 均返回对应 CA 错误码并归类为 caInvalid", async () => {
    const leafOnlyPath = join(dir, "leaf-only.pem");
    const keyPath = join(dir, "leaf-key.pem");
    const missingPath = join(dir, "does-not-exist-ca.pem");
    writeFileSync(leafOnlyPath, TEST_LEAF_CERT_PEM, "utf8");
    writeFileSync(keyPath, TEST_LEAF_KEY_PEM, "utf8");

    const cases: Array<[string, string]> = [
      [leafOnlyPath, TRANSPORT_ERROR_CODES.caInvalid],
      [keyPath, TRANSPORT_ERROR_CODES.caInvalid],
      [missingPath, TRANSPORT_ERROR_CODES.caUnreadable],
    ];
    const baseUrl = `https://127.0.0.1:${port}`;
    for (const [caPath, expectedCode] of cases) {
      const provider = new DshTlsCaProvider({ caCertPath: caPath });
      const client = new DshClient({
        baseUrl,
        auth: new DshCookieAuth({ baseUrl, readCredentialsFile: async () => CREDS_YAML }),
        tls: provider,
        timeoutMs: 2000,
        transportOptions: { backoffBaseMs: 500, backoffMaxMs: 500 },
      });
      try {
        await expect(client.list()).rejects.toMatchObject({
          name: "TransportFailure",
          code: expectedCode,
        });
        const probe = await probeDshConnection(() => client.list());
        expect(probe).toMatchObject({ ok: false, kind: "caInvalid", hintKey: "diag.caInvalid" });

        const wsAc = new AbortController();
        const wsTimer = setTimeout(() => wsAc.abort(new Error(`timed out expecting WSS CA failure for ${caPath}`)), 3000);
        const iter = client.mux.open("$events", {}, wsAc.signal)[Symbol.asyncIterator]();
        let wsErr: unknown;
        try {
          await iter.next();
          throw new Error(`expected WSS CA failure for ${caPath}`);
        } catch (err) {
          wsErr = err;
        } finally {
          clearTimeout(wsTimer);
          wsAc.abort();
          await iter.return?.().catch(() => {});
        }
        expect(wsErr).toBeInstanceOf(RemoteStreamCarrierError);
        const carrierErr = wsErr as RemoteStreamCarrierError;
        expect(carrierErr.code).toBe(expectedCode);
        expect(classifyDshFailure(carrierErr.message)).toBe("caInvalid");
      } finally {
        client.mux.stop();
        provider.dispose();
      }
    }
  });

  it("Issue #7 Windows 路径兼容：外层双引号包裹的 CA 路径经规范化后在真实 HTTPS + WSS 下正常生效", async () => {
    const baseUrl = `https://127.0.0.1:${port}`;
    const provider = new DshTlsCaProvider({ caCertPath: `  "${rootCaPath}"  ` });
    const client = new DshClient({
      baseUrl,
      auth: new DshCookieAuth({ baseUrl, readCredentialsFile: async () => CREDS_YAML }),
      tls: provider,
      timeoutMs: 2000,
    });
    try {
      expect((await client.list()).ok).toBe(true);
      expect(await readEventsWithTimeout(client)).toEqual([{ type: "ready", clientId: "tls-c1" }]);
    } finally {
      client.mux.stop();
      provider.dispose();
    }
  });
});
