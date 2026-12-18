import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { classifyDshFailure } from "../../src/core/diagnose";
import { DshCookieAuth, cookieName, encodeBase64Url } from "../../src/transport/auth";
import { DshClient, TRANSPORT_ERROR_CODES, TransportFailure } from "../../src/transport/client";
import { RemoteMuxTransport } from "../../src/transport/muxStream";
import { DshTlsCaProvider } from "../../src/transport/tls";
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
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as { port: number }).port;
}

async function closeServer(server: HttpsServer, wss: WebSocketServer): Promise<void> {
  for (const client of wss.clients) client.terminate();
  await new Promise<void>((resolve) => wss.close(() => resolve()));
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
    await expect(iter.next()).rejects.toThrow();
    mux.stop();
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
      tlsProvider.dispose();
    }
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
});
