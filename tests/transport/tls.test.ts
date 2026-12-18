import { mkdtempSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as tls from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DshTlsCaError,
  DshTlsCaProvider,
  TLS_CA_ERROR_CODES,
  extractPemCertificates,
  normalizeCaCertPath,
  readExtraCaCertsEnv,
  validateCaPem,
} from "../../src/transport/tls";
import {
  TEST_LEAF_CERT_PEM,
  TEST_LEAF_KEY_PEM,
  TEST_ROOT_CA_PEM,
  TEST_SELF_SIGNED_CERT_PEM,
} from "../fixtures/tlsCerts";

const tempDirs: string[] = [];
function makeTempDir(prefix = "dsh-tls-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("normalizeCaCertPath & readExtraCaCertsEnv", () => {
  it("去除首尾空白、外层成对引号并展开开头 ~", () => {
    expect(normalizeCaCertPath('  "~/certs/rootCA.pem"  ', () => "/Users/alice/")).toBe("/Users/alice/certs/rootCA.pem");
    expect(normalizeCaCertPath(" '~\\certs\\rootCA.pem' ", () => "C:\\Users\\alice\\")).toBe(
      "C:\\Users\\alice\\certs\\rootCA.pem"
    );
    expect(normalizeCaCertPath("~", () => "/home/bob")).toBe("/home/bob");
    expect(normalizeCaCertPath("/etc/ssl/ca.pem", () => "/home/bob")).toBe("/etc/ssl/ca.pem");
  });

  it("readExtraCaCertsEnv 从 window.process.env 安全读取且永不抛错", () => {
    const g = window as unknown as Record<string, unknown>;
    const prev = g.process;
    try {
      g.process = { env: { NODE_EXTRA_CA_CERTS: "  /tmp/extra-ca.pem  " } };
      expect(readExtraCaCertsEnv()).toBe("/tmp/extra-ca.pem");

      g.process = { env: { NODE_EXTRA_CA_CERTS: "   " } };
      expect(readExtraCaCertsEnv()).toBeUndefined();

      g.process = {
        get env() {
          throw new Error("denied");
        },
      };
      expect(readExtraCaCertsEnv()).toBeUndefined();
    } finally {
      g.process = prev;
    }
  });
});

describe("extractPemCertificates & validateCaPem", () => {
  it("接受根 CA、fullchain（叶子+根 CA）与单张自签证书", () => {
    expect(validateCaPem(TEST_ROOT_CA_PEM, "root.pem")).toHaveLength(1);
    const fullchain = `${TEST_LEAF_CERT_PEM}\n${TEST_ROOT_CA_PEM}`;
    expect(extractPemCertificates(fullchain)).toHaveLength(2);
    expect(validateCaPem(fullchain, "fullchain.pem")).toHaveLength(2);
    expect(validateCaPem(TEST_SELF_SIGNED_CERT_PEM, "self-signed.pem")).toHaveLength(1);
  });

  it("拒绝私钥、非 PEM 文本、畸形 X.509 与纯叶子证书", () => {
    expect(() => validateCaPem(TEST_LEAF_KEY_PEM, "key.pem")).toThrowError(DshTlsCaError);
    try {
      validateCaPem(TEST_LEAF_KEY_PEM, "key.pem");
    } catch (err) {
      expect((err as DshTlsCaError).code).toBe(TLS_CA_ERROR_CODES.invalid);
      expect((err as DshTlsCaError).message).toContain("private key");
    }

    expect(() => validateCaPem("not a pem", "bad.pem")).toThrowError(DshTlsCaError);

    const malformed = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----";
    expect(() => validateCaPem(malformed, "malformed.pem")).toThrowError(DshTlsCaError);

    try {
      validateCaPem(TEST_LEAF_CERT_PEM, "cert.pem");
      throw new Error("expected leaf-only rejection");
    } catch (err) {
      expect(err).toBeInstanceOf(DshTlsCaError);
      expect((err as DshTlsCaError).code).toBe(TLS_CA_ERROR_CODES.invalid);
      expect((err as DshTlsCaError).message).toContain("rootCA.pem");
    }
  });
});

describe("DshTlsCaProvider", () => {
  it("http:// 与 ws:// 绝不触碰文件系统（即使配置了不存在的 CA 路径）", async () => {
    const readFile = vi.fn(async () => TEST_ROOT_CA_PEM);
    const readMtime = vi.fn(async () => 1);
    const provider = new DshTlsCaProvider({
      caCertPath: "/definitely/missing/ca.pem",
      readFile,
      readMtime,
    });
    expect(await provider.resolveForUrl("http://127.0.0.1:3080/api/session/list")).toEqual({});
    expect(await provider.resolveForUrl("ws://127.0.0.1:3080/api/remote.mux")).toEqual({});
    expect(readFile).not.toHaveBeenCalled();
    expect(readMtime).not.toHaveBeenCalled();
    provider.dispose();
  });

  it("留空且无 NODE_EXTRA_CA_CERTS 时返回空对象（保持默认信任库）", async () => {
    const provider = new DshTlsCaProvider({ caCertPath: "   ", extraCaCertsEnv: "   " });
    expect(await provider.resolveForUrl("https://100.64.0.10:3080/api/session/list")).toEqual({});
    provider.dispose();
  });

  it("将自定义 CA 追加到默认根证书之后、复用 Agent，并在 mtime 变更时重载且销毁旧 Agent", async () => {
    const dir = makeTempDir();
    const caPath = join(dir, "rootCA.pem");
    const linkPath = join(dir, "rootCA-link.pem");
    writeFileSync(caPath, TEST_ROOT_CA_PEM, "utf8");
    symlinkSync(caPath, linkPath);

    const provider = new DshTlsCaProvider({ caCertPath: linkPath });
    const first = await provider.resolveForUrl("https://100.64.0.10:3080/api/session/list");
    const second = await provider.resolveForUrl("wss://100.64.0.10:3080/api/remote.mux");

    const tlsExt = tls as typeof tls & { getCACertificates?: (type?: string) => readonly string[] };
    const expectedRoots =
      typeof tlsExt.getCACertificates === "function" ? tlsExt.getCACertificates("default") : tls.rootCertificates;
    expect(first.ca).toBeDefined();
    expect(first.ca!.length).toBe(expectedRoots.length + 1);
    expect(first.ca!.slice(0, expectedRoots.length)).toEqual([...expectedRoots]);
    expect(first.ca!.at(-1)).toBe(TEST_ROOT_CA_PEM);
    expect(first.agent).toBeDefined();
    expect(second.agent).toBe(first.agent);

    const destroySpy = vi.spyOn(first.agent!, "destroy");
    const nextDate = new Date(Date.now() + 10_000);
    utimesSync(caPath, nextDate, nextDate);

    const reloaded = await provider.resolveForUrl("https://100.64.0.10:3080/api/session/list");
    expect(reloaded.agent).toBeDefined();
    expect(reloaded.agent).not.toBe(first.agent);
    expect(destroySpy).toHaveBeenCalledTimes(1);

    const reloadedDestroySpy = vi.spyOn(reloaded.agent!, "destroy");
    provider.dispose();
    expect(reloadedDestroySpy).toHaveBeenCalledTimes(1);
  });

  it("并发请求只读取一次磁盘并复用同一个 Agent", async () => {
    let mtime = 100;
    const readFile = vi.fn(async () => TEST_ROOT_CA_PEM);
    const readMtime = vi.fn(async () => mtime);
    const provider = new DshTlsCaProvider({
      caCertPath: "/virtual/rootCA.pem",
      readFile,
      readMtime,
      rootCertificates: ["BUILTIN_ROOT"],
    });
    const [a, b] = await Promise.all([
      provider.resolveForUrl("https://100.64.0.10:3080/api/session/list"),
      provider.resolveForUrl("wss://100.64.0.10:3080/api/remote.mux"),
    ]);
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(a.agent).toBe(b.agent);
    expect(a.ca).toEqual(["BUILTIN_ROOT", TEST_ROOT_CA_PEM]);

    mtime = 200;
    const c = await provider.resolveForUrl("https://100.64.0.10:3080/api/session/list");
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(c.agent).not.toBe(a.agent);
    provider.dispose();
  });

  it("显式路径优先于 NODE_EXTRA_CA_CERTS；缺失路径或目录抛 transport/ca-unreadable", async () => {
    const dir = makeTempDir();
    const validPath = join(dir, "rootCA.pem");
    const subDir = join(dir, "subdir");
    writeFileSync(validPath, TEST_ROOT_CA_PEM, "utf8");
    mkdirSync(subDir);

    const overrideMissing = new DshTlsCaProvider({
      caCertPath: join(dir, "missing.pem"),
      extraCaCertsEnv: validPath,
    });
    await expect(overrideMissing.resolveForUrl("https://100.64.0.10:3080")).rejects.toMatchObject({
      code: TLS_CA_ERROR_CODES.unreadable,
    });
    overrideMissing.dispose();

    const dirTarget = new DshTlsCaProvider({ caCertPath: subDir });
    await expect(dirTarget.resolveForUrl("https://100.64.0.10:3080")).rejects.toMatchObject({
      code: TLS_CA_ERROR_CODES.unreadable,
    });
    dirTarget.dispose();
  });

  it("仅 NODE_EXTRA_CA_CERTS 不可用时只告警一次并温和降级为默认信任库", async () => {
    const warnings: string[] = [];
    const provider = new DshTlsCaProvider({
      extraCaCertsEnv: "/nonexistent/node-extra-ca.pem",
      onWarn: (msg) => warnings.push(msg),
    });
    expect(await provider.resolveForUrl("https://100.64.0.10:3080/api/session/list")).toEqual({});
    expect(await provider.resolveForUrl("wss://100.64.0.10:3080/api/remote.mux")).toEqual({});
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("NODE_EXTRA_CA_CERTS");
    provider.dispose();
  });

  it("同时存在 NODE_EXTRA_CA_CERTS 与显式 CA 路径时合并去重，并在环境变量文件 mtime 变化时重载", async () => {
    const dir = makeTempDir();
    const explicitPath = join(dir, "self-signed.pem");
    const extraEnvPath = join(dir, "extra-root.pem");
    writeFileSync(explicitPath, TEST_SELF_SIGNED_CERT_PEM, "utf8");
    writeFileSync(extraEnvPath, TEST_ROOT_CA_PEM, "utf8");

    const provider = new DshTlsCaProvider({
      caCertPath: explicitPath,
      extraCaCertsEnv: extraEnvPath,
      rootCertificates: ["RUNTIME_ROOT", `${TEST_ROOT_CA_PEM}\n`],
    });
    const first = await provider.resolveForUrl("https://100.64.0.10:3080/api/session/list");
    expect(first.ca).toBeDefined();
    expect(first.ca).toContain("RUNTIME_ROOT");
    expect(first.ca).toContain(TEST_SELF_SIGNED_CERT_PEM);
    // 已存在于 runtime root（仅末尾换行不同）时按证书体去重，不重复塞入
    expect(first.ca!.filter((c) => c.trim() === TEST_ROOT_CA_PEM.trim())).toHaveLength(1);
    expect(first.agent).toBeDefined();

    // 当 extraCaCertsEnv 文件更新 mtime 时应重建 Agent
    const nextDate = new Date(Date.now() + 10_000);
    utimesSync(extraEnvPath, nextDate, nextDate);
    const second = await provider.resolveForUrl("https://100.64.0.10:3080/api/session/list");
    expect(second.agent).toBeDefined();
    expect(second.agent).not.toBe(first.agent);
    provider.dispose();
  });

  it("异步读取期间调用 dispose() 不会构造或残留缓存 Agent，且后续解析返回空对象", async () => {
    let resolveRead!: (pem: string) => void;
    const readFile = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveRead = resolve;
        })
    );
    const provider = new DshTlsCaProvider({
      caCertPath: "/virtual/in-flight-ca.pem",
      readFile,
      readMtime: async () => 1,
    });

    const pending = provider.resolveForUrl("https://100.64.0.10:3080/api/session/list");
    await vi.waitFor(() => expect(readFile).toHaveBeenCalledTimes(1));

    provider.dispose();
    resolveRead(TEST_ROOT_CA_PEM);

    expect(await pending).toEqual({});
    expect(await provider.resolveForUrl("https://100.64.0.10:3080/api/session/list")).toEqual({});
  });

  it("异步读取 CA 期间依次调用 retire() → dispose() 后才完成读取：绝不泄漏 Agent 且 hasPendingWork 归零", async () => {
    let resolveRead!: (pem: string) => void;
    const readFile = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveRead = resolve;
        })
    );
    const provider = new DshTlsCaProvider({
      caCertPath: "/virtual/retire-during-load.pem",
      readFile,
      readMtime: async () => 1,
    });

    const pending = provider.resolveForUrl("https://100.64.0.10:3080/api/session/list");
    await vi.waitFor(() => expect(readFile).toHaveBeenCalledTimes(1));

    // 读取尚未完成时退役：此时 pendingRetiredAgentCount 仍为 0，但 hasPendingWork 必须为 true
    provider.retire();
    expect(provider.pendingRetiredAgentCount).toBe(0);
    expect(provider.hasPendingWork).toBe(true);

    // 卸载前清理：dispose() 后再完成读取，不得构造或残留 Agent
    provider.dispose();
    expect(provider.hasPendingWork).toBe(false);
    resolveRead(TEST_ROOT_CA_PEM);

    expect(await pending).toEqual({});
    expect(provider.pendingRetiredAgentCount).toBe(0);
    expect(provider.hasPendingWork).toBe(false);
  });
});
