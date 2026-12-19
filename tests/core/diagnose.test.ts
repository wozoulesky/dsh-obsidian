import { createHash as refCreateHash } from "node:crypto";
import * as http from "node:http";
import { describe, expect, it, vi } from "vitest";
import {
  DSH_CLI_URL,
  DSH_DESKTOP_URL,
  candidateDshUrls,
  classifyDshFailure,
  cookieNameForPort,
  defaultEphemeralRange,
  discoverDshUrls,
  failureHintKeyFor,
  fingerprintDshPort,
  firstReachableDshUrl,
  formatDshActionError,
  portsFromCookieBuffer,
  portsFromProcNetTcp,
  probeDshConnection,
} from "../../src/core/diagnose";
import { cookieName as authCookieName } from "../../src/transport/auth";

describe("classifyDshFailure", () => {
  it("端口拒绝 → DSH 未运行", () => {
    expect(classifyDshFailure("connect ECONNREFUSED 127.0.0.1:3080")).toBe("notRunning");
    expect(failureHintKeyFor("connect ECONNREFUSED 127.0.0.1:3080")).toBe("diag.notRunning");
  });

  it("HTTP 404 → 版本不兼容（旧 DSH 没有该 API）", () => {
    expect(classifyDshFailure("HTTP 404 for http://127.0.0.1:3080/api/session/list")).toBe("versionMismatch");
    expect(failureHintKeyFor("HTTP 404 for http://x/api")).toBe("diag.versionMismatch");
  });

  it("HTTP 401/403 → 认证不可用", () => {
    expect(classifyDshFailure("HTTP 401 for http://127.0.0.1:3080/api/session/list")).toBe("authFailed");
    expect(classifyDshFailure("HTTP 403 for http://127.0.0.1:3080/api/respond")).toBe("authFailed");
  });

  it("凭据文件错误串（无 HTTP 码）同样归到认证", () => {
    expect(classifyDshFailure("无法读取 DSH 凭据文件 C:/Users/x/.dsh/.credentials.yaml：ENOENT")).toBe("authFailed");
    expect(classifyDshFailure("DSH 凭据文件中没有 client-connection/browser-session 记录")).toBe("authFailed");
  });

  /**
   * code-first 归类：底层错误已带稳定错误码（`auth/*`、`transport/*`），
   * 分类器应优先认码，而不是去猜英文/中文文案里的关键词。
   *
   * 为什么重要：文案会随 i18n 改动（我们刚把所有底层中文兜底改成英文），
   * 靠 message 关键词判类随时可能悄悄降级成 unknown，让「认证失败」变成「未知错误」。
   * 码是契约，文案不是。
   */
  it("带 auth/* 错误码时无需依赖文案即可判定认证失败", () => {
    // 文案里刻意不含 credentials/凭据 等关键词，验证真的走了码
    expect(classifyDshFailure("auth/secret-invalid: The secret is bad")).toBe("authFailed");
    expect(classifyDshFailure("auth/home-unresolved: no home")).toBe("authFailed");
    expect(classifyDshFailure("auth/credentials-record-missing: missing")).toBe("authFailed");
    // 旧中文文案仍要能判（向后兼容：日志里可能还有历史文案）
    expect(classifyDshFailure("凭据读取失败")).toBe("authFailed");
  });

  it("带 transport/* 错误码时按码归类", () => {
    expect(classifyDshFailure("transport/timeout: no response")).toBe("notResponding");
    expect(classifyDshFailure("transport/connection-failed: refused")).toBe("unknown");
    // http-status 码后面跟着真实 HTTP 状态，仍由状态码决定细分
    expect(classifyDshFailure("transport/http-status: HTTP 401")).toBe("authFailed");
    expect(classifyDshFailure("transport/http-status: HTTP 404")).toBe("versionMismatch");
  });

  it("DNS 解析失败 → 地址错误", () => {
    expect(classifyDshFailure("getaddrinfo ENOTFOUND dsb.local")).toBe("unreachable");
  });

  it("超时 → 无响应", () => {
    expect(classifyDshFailure("timeout after 15000ms")).toBe("notResponding");
    expect(classifyDshFailure("connect ETIMEDOUT 10.0.0.5:3080")).toBe("notResponding");
  });

  it("归类不了就诚实返回 unknown，且不编造提示键", () => {
    expect(classifyDshFailure("some unexpected failure")).toBe("unknown");
    expect(failureHintKeyFor("some unexpected failure")).toBeNull();
  });

  it("TLS 证书校验失败与自定义 CA 不可用分别归类为 tlsFailed / caInvalid，非法 URL 归类为 unreachable", () => {
    expect(classifyDshFailure("DEPTH_ZERO_SELF_SIGNED_CERT: self-signed certificate")).toBe("tlsFailed");
    expect(classifyDshFailure("UNABLE_TO_VERIFY_LEAF_SIGNATURE: unable to verify the first certificate")).toBe("tlsFailed");
    expect(classifyDshFailure("SELF_SIGNED_CERT_IN_CHAIN: self-signed certificate in certificate chain")).toBe("tlsFailed");
    expect(classifyDshFailure("ERR_TLS_CERT_ALTNAME_INVALID: Hostname/IP does not match certificate's altnames")).toBe("tlsFailed");
    expect(classifyDshFailure("CERT_HAS_EXPIRED: certificate has expired")).toBe("tlsFailed");
    expect(failureHintKeyFor("DEPTH_ZERO_SELF_SIGNED_CERT")).toBe("diag.tlsFailed");

    expect(classifyDshFailure("transport/ca-unreadable: Cannot stat custom CA certificate file /x/ca.pem")).toBe("caInvalid");
    expect(classifyDshFailure("transport/ca-invalid: Custom CA file /x/cert.pem contains only a leaf certificate")).toBe("caInvalid");
    expect(failureHintKeyFor("transport/ca-invalid: bad")).toBe("diag.caInvalid");

    expect(classifyDshFailure("auth/base-url-invalid: baseUrl is not a parseable URL")).toBe("unreachable");
  });

  it("优先级：连接层先于 HTTP 码判定", () => {
    // 同时含 ECONNREFUSED 与 404 字样时，以连接层为准
    expect(classifyDshFailure("ECONNREFUSED while fetching HTTP 404 page")).toBe("notRunning");
  });
});

describe("probeDshConnection", () => {
  it("list 成功 → ok", async () => {
    const outcome = await probeDshConnection(async () => ({ ok: true, value: {} }));
    expect(outcome).toEqual({ ok: true });
  });

  it("RpcResult.ok === false → 带上 code/message 与归类", async () => {
    const outcome = await probeDshConnection(async () => ({
      ok: false,
      error: { code: "gateway/not-found", message: "HTTP 404 for /api/session/list" },
    }));
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("unreachable");
    expect(outcome.kind).toBe("versionMismatch");
    expect(outcome.hintKey).toBe("diag.versionMismatch");
    expect(outcome.detail).toContain("gateway/not-found");
  });

  it("抛错（连接层）→ 归类为未运行", async () => {
    const outcome = await probeDshConnection(async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:3080");
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("unreachable");
    expect(outcome.kind).toBe("notRunning");
    expect(outcome.hintKey).toBe("diag.notRunning");
  });

  it("非 Error 抛出物也被转成字符串，不抛给调用方", async () => {
    const outcome = await probeDshConnection(async () => {
      throw "boom";
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("unreachable");
    expect(outcome.detail).toBe("boom");
    expect(outcome.kind).toBe("unknown");
    expect(outcome.hintKey).toBeNull();
  });

  it("只调用一次（探测不得有副作用重试）", async () => {
    const list = vi.fn(async () => ({ ok: true, value: {} }) as const);
    await probeDshConnection(list);
    expect(list).toHaveBeenCalledTimes(1);
  });
});

describe("candidateDshUrls", () => {
  it("配置成 CLI 默认端口时，候选只剩桌面端口（去重 + 桌面优先）", () => {
    expect(candidateDshUrls("http://127.0.0.1:3080")).toEqual([DSH_DESKTOP_URL]);
    // 带尾斜杠/路径是同一个地址，仍应被去重
    expect(candidateDshUrls("http://127.0.0.1:3080/")).toEqual([DSH_DESKTOP_URL]);
  });

  it("配置成桌面端口时，候选是 CLI 端口", () => {
    expect(candidateDshUrls("http://127.0.0.1:19387")).toEqual([DSH_CLI_URL]);
  });

  it("自定义 loopback 端口：两个候选都在，且桌面端口排第一（两个都活时选桌面）", () => {
    expect(candidateDshUrls("http://127.0.0.1:8080")).toEqual([DSH_DESKTOP_URL, DSH_CLI_URL]);
  });

  it("localhost 也算 loopback：候选用 127.0.0.1，顺带修掉「localhost 先解析到 ::1」的连不上", () => {
    expect(candidateDshUrls("http://localhost:3080")).toEqual([DSH_DESKTOP_URL, DSH_CLI_URL]);
  });

  it("非 loopback 地址不给候选：远端地址不该被本地端口顶掉", () => {
    expect(candidateDshUrls("http://192.168.1.5:3080")).toEqual([]);
    expect(candidateDshUrls("http://100.64.0.10:3080")).toEqual([]);
    expect(candidateDshUrls("https://100.64.0.10:3080")).toEqual([]);
    expect(candidateDshUrls("https://dsh.example.com")).toEqual([]);
  });

  it("非法地址或携带 query/hash 返回空数组（不猜）", () => {
    expect(candidateDshUrls("not a url")).toEqual([]);
    expect(candidateDshUrls("")).toEqual([]);
    expect(candidateDshUrls("http://127.0.0.1:3080?x=1")).toEqual([]);
    expect(candidateDshUrls("http://127.0.0.1:3080/#frag")).toEqual([]);
  });

  it("手动配置 https:// 回环地址不返回本机 HTTP 候选（防止 HTTPS 失败时降级到 HTTP）", () => {
    expect(candidateDshUrls("https://127.0.0.1:3080")).toEqual([]);
    expect(candidateDshUrls("https://localhost:3080")).toEqual([]);
    expect(candidateDshUrls("https://[::1]:3080")).toEqual([]);
  });
});

describe("firstReachableDshUrl", () => {
  it("返回优先级最高的可用地址，而不是最快返回的那个", async () => {
    const probe = vi.fn(async (url: string) => {
      if (url === DSH_CLI_URL) return true; // CLI 先返回，但桌面端口优先级更高
      await new Promise((r) => setTimeout(r, 5));
      return url === DSH_DESKTOP_URL;
    });
    await expect(firstReachableDshUrl([DSH_DESKTOP_URL, DSH_CLI_URL], probe)).resolves.toBe(DSH_DESKTOP_URL);
  });

  it("都不可用 → null", async () => {
    await expect(firstReachableDshUrl([DSH_DESKTOP_URL, DSH_CLI_URL], async () => false)).resolves.toBeNull();
  });

  it("probe 抛错视为不可用，且不外溢", async () => {
    const probe = async (url: string) => {
      if (url === DSH_DESKTOP_URL) throw new Error("boom");
      return true;
    };
    await expect(firstReachableDshUrl([DSH_DESKTOP_URL, DSH_CLI_URL], probe)).resolves.toBe(DSH_CLI_URL);
  });

  it("并发探测（最坏耗时 = 1 × 超时，而不是 N × 超时）", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const probe = async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return false;
    };
    await firstReachableDshUrl([DSH_DESKTOP_URL, DSH_CLI_URL], probe);
    expect(maxInFlight).toBe(2);
  });

  it("空候选直接返回 null，不调用 probe", async () => {
    const probe = vi.fn(async () => true);
    await expect(firstReachableDshUrl([], probe)).resolves.toBeNull();
    expect(probe).not.toHaveBeenCalled();
  });
});

/* ================= 端口自动发现（DSH 0.2.1+ 系统分配端口） ================= */

/** 参考实现：与 auth.ts 的 cookieName 无关的独立重算（node:crypto）。 */
function refCookieNameForPort(port: number): string {
  const authority = `127.0.0.1:${port}`;
  return (
    "dsh-auth-" +
    refCreateHash("sha256")
      .update(authority)
      .digest("base64")
      .replace(/\+/gu, "-")
      .replace(/\//gu, "_")
      .replace(/=+$/u, "")
  );
}

describe("cookieNameForPort", () => {
  it("与 auth.ts 的 cookieName 对同一 authority 完全一致（防漂移）", () => {
    for (const port of [1024, 3080, 19387, 51740, 56516, 65535]) {
      expect(cookieNameForPort(port)).toBe(authCookieName(`127.0.0.1:${port}`));
    }
  });

  it("与独立 node:crypto 重算一致，且形如 dsh-auth-<43 字符 base64url>", () => {
    expect(cookieNameForPort(56516)).toBe(refCookieNameForPort(56516));
    expect(cookieNameForPort(56516)).toMatch(/^dsh-auth-[A-Za-z0-9_-]{43}$/u);
  });

  it("端口区间边界 1024 / 65535 都能算，且互不相同（无 off-by-one）", () => {
    expect(cookieNameForPort(1024)).toBe(refCookieNameForPort(1024));
    expect(cookieNameForPort(65535)).toBe(refCookieNameForPort(65535));
    expect(cookieNameForPort(1024)).not.toBe(cookieNameForPort(65535));
    expect(cookieNameForPort(65534)).not.toBe(cookieNameForPort(65535));
  });
});

describe("portsFromCookieBuffer", () => {
  it("从原始字节里解出 2-3 个端口（SQLite 文件直接子串匹配，无需 SQLite 库）", () => {
    const ports = [19387, 51740, 56516];
    // 模拟 Chromium Cookies（SQLite）：cookie 名散在二进制记录里，前后有不可打印字节
    const parts: Buffer[] = [Buffer.from("SQLite format 3\u0000", "latin1")];
    for (const port of ports) {
      parts.push(Buffer.from([0x00, 0x0f, 0x01]));
      parts.push(Buffer.from(`${cookieNameForPort(port)}`, "latin1"));
      parts.push(Buffer.from([0x00, 0x00, 0x03, 0x02]));
    }
    const buf = Buffer.concat(parts);
    expect(portsFromCookieBuffer(buf).sort((a, b) => a - b)).toEqual(ports);
  });

  it("只出现部分端口时只返回这些", () => {
    const buf = Buffer.from(`xx${cookieNameForPort(56516)}yy`, "latin1");
    expect(portsFromCookieBuffer(buf)).toEqual([56516]);
  });

  it("没有任何 dsh-auth cookie → 返回 []", () => {
    expect(portsFromCookieBuffer(Buffer.from("SQLite format 3 no cookies here", "latin1"))).toEqual([]);
    expect(portsFromCookieBuffer(Buffer.alloc(0))).toEqual([]);
  });

  it("结果稳定（同样输入两次结果一致，且不含重复）", () => {
    const name = cookieNameForPort(56516);
    const buf = Buffer.from(`${name}${name}`, "latin1");
    const a = portsFromCookieBuffer(buf);
    const b = portsFromCookieBuffer(buf);
    expect(a).toEqual(b);
    expect(a).toEqual([56516]);
  });

  it("自定义端口列表时只在该范围内匹配", () => {
    const buf = Buffer.from(`${cookieNameForPort(56516)}${cookieNameForPort(19387)}`, "latin1");
    expect(portsFromCookieBuffer(buf, [19387]).sort((a, b) => a - b)).toEqual([19387]);
  });
});

describe("discoverDshUrls", () => {
  const fakeCookieFile = "fake/Cookies";

  function bufferWith(ports: number[]): Buffer {
    return Buffer.concat([
      Buffer.from("SQLite format 3\u0000", "latin1"),
      ...ports.map((p) => Buffer.from(cookieNameForPort(p), "latin1")),
    ]);
  }

  it("Cookie 库解密出端口 → 返回候选 URL（含真实端口 56516），且不发网络请求", async () => {
    const readFile = vi.fn(async () => bufferWith([19387, 51740, 56516]));
    const urls = await discoverDshUrls({ cookieFilePaths: [fakeCookieFile], scan: false, readFile });
    expect(urls).toContain("http://127.0.0.1:56516");
    // 只调用了注入的 readFile，没有任何网络探测（验证交给 probeDshUrl）
    expect(readFile).toHaveBeenCalledTimes(1);
  });

  it("多个历史端口都返回，且当前端口排最前/靠前（调用方逐个验证）", async () => {
    const readFile = async () => bufferWith([19387, 51740, 56516]);
    const urls = await discoverDshUrls({ cookieFilePaths: [fakeCookieFile], scan: false, readFile });
    expect(urls).toEqual([
      "http://127.0.0.1:56516",
      "http://127.0.0.1:51740",
      "http://127.0.0.1:19387",
    ]);
  });

  it("readFile 抛错（文件不存在 / CLI 场景）→ 返回 [] 不抛", async () => {
    const readFile = vi.fn(async () => {
      throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
    });
    await expect(discoverDshUrls({ cookieFilePaths: [fakeCookieFile], scan: false, readFile })).resolves.toEqual([]);
  });

  it("所有路径都读失败也不抛，返回 []", async () => {
    const readFile = async () => {
      throw new Error("EACCES");
    };
    await expect(
      discoverDshUrls({ cookieFilePaths: ["a", "b"], scan: false, readFile })
    ).resolves.toEqual([]);
  });

  it("第一个文件失败后仍尝试下一个文件（多平台路径列表）", async () => {
    const readFile = vi.fn(async (path: string) => {
      if (path === "missing") throw new Error("ENOENT");
      return bufferWith([56516]);
    });
    const urls = await discoverDshUrls({ cookieFilePaths: ["missing", "present"], scan: false, readFile });
    expect(urls).toEqual(["http://127.0.0.1:56516"]);
    expect(readFile.mock.calls.map((c) => c[0])).toEqual(["missing", "present"]);
  });

  it("Cookie 库存在但没有 dsh-auth → 返回 []（不猜）", async () => {
    const readFile = async () => Buffer.from("SQLite format 3 no cookies", "latin1");
    await expect(discoverDshUrls({ cookieFilePaths: [fakeCookieFile], scan: false, readFile })).resolves.toEqual([]);
  });

  it("扫描兜底：Cookie 解不出时用注入的 scan 找到端口", async () => {
    const readFile = async () => Buffer.from("no cookies", "latin1");
    const scan = vi.fn(async () => [56516]);
    const urls = await discoverDshUrls({ cookieFilePaths: [fakeCookieFile], scan: true, readFile, scanPorts: scan });
    expect(urls).toEqual(["http://127.0.0.1:56516"]);
    expect(scan).toHaveBeenCalledTimes(1);
  });

  it("Cookie 已解出端口时不再扫描（省掉 1.3-1.9 s）", async () => {
    const readFile = async () => bufferWith([56516]);
    const scan = vi.fn(async () => [56516]);
    await discoverDshUrls({ cookieFilePaths: [fakeCookieFile], scan: true, readFile, scanPorts: scan });
    expect(scan).not.toHaveBeenCalled();
  });

  it("scan: false（onload 默认路径）时绝不扫描", async () => {
    const readFile = async () => Buffer.from("no cookies", "latin1");
    const scan = vi.fn(async () => [56516]);
    await expect(
      discoverDshUrls({ cookieFilePaths: [fakeCookieFile], scan: false, readFile, scanPorts: scan })
    ).resolves.toEqual([]);
    expect(scan).not.toHaveBeenCalled();
  });

  it("扫描结果去重并按端口降序（新端口靠前）", async () => {
    const readFile = async () => Buffer.from("no cookies", "latin1");
    const scan = vi.fn(async () => [60000, 56516, 56516, 56516]);
    const urls = await discoverDshUrls({ cookieFilePaths: [fakeCookieFile], scan: true, readFile, scanPorts: scan });
    expect(urls).toEqual(["http://127.0.0.1:60000", "http://127.0.0.1:56516"]);
  });

  it("扫描结果里的越界端口被丢弃（<1024 / >65535）", async () => {
    const readFile = async () => Buffer.from("no cookies", "latin1");
    const scan = vi.fn(async () => [80, 56516, 70000]);
    const urls = await discoverDshUrls({ cookieFilePaths: [fakeCookieFile], scan: true, readFile, scanPorts: scan });
    expect(urls).toEqual(["http://127.0.0.1:56516"]);
  });

  it("扫描挂死时按 maxScanMs 超时返回（不抛、不永久挂起）", async () => {
    const readFile = async () => {
      throw new Error("ENOENT");
    };
    const scan = vi.fn(() => new Promise<number[]>(() => {}));
    const startedAt = Date.now();
    const urls = await discoverDshUrls({
      cookieFilePaths: [fakeCookieFile],
      scan: true,
      readFile,
      scanPorts: scan,
      maxScanMs: 60,
    });
    expect(urls).toEqual([]);
    expect(Date.now() - startedAt).toBeLessThan(1000);
  }, 10000);

  it("扫描抛错时吞掉异常，返回 []", async () => {
    const readFile = async () => {
      throw new Error("ENOENT");
    };
    const scan = vi.fn(async () => {
      throw new Error("scan boom");
    });
    await expect(
      discoverDshUrls({ cookieFilePaths: [fakeCookieFile], scan: true, readFile, scanPorts: scan })
    ).resolves.toEqual([]);
  });

  it("扫描返回空也不抛，返回 []", async () => {
    const readFile = async () => Buffer.from("no cookies", "latin1");
    const scan = vi.fn(async () => []);
    await expect(
      discoverDshUrls({ cookieFilePaths: [fakeCookieFile], scan: true, readFile, scanPorts: scan })
    ).resolves.toEqual([]);
  });

  it("全空输入（无路径列表、不扫描）→ [] 且不抛", async () => {
    await expect(discoverDshUrls({ cookieFilePaths: [], scan: false })).resolves.toEqual([]);
  });

  it("Cookie 反解耗时会从扫描预算里扣掉（总预算封顶，不叠加）", async () => {
    // 注入时钟：读 Cookie 花掉 100 ms，总预算 150 ms → 扫描只剩 50 ms
    let clock = 0;
    const readFile = async (): Promise<Buffer> => {
      clock += 100;
      throw new Error("ENOENT");
    };
    const scan = vi.fn(() => new Promise<number[]>(() => {}));
    const startedAt = Date.now();
    const urls = await discoverDshUrls({
      cookieFilePaths: [fakeCookieFile],
      scan: true,
      readFile,
      scanPorts: scan,
      maxScanMs: 150,
      now: () => clock,
    });
    expect(urls).toEqual([]);
    expect(scan).toHaveBeenCalledTimes(1);
    // 扫描必须在剩余预算（50 ms）内被放弃，而不是再等完整的 150 ms
    expect(Date.now() - startedAt).toBeLessThan(140);
  });

  it("Cookie 反解已耗尽总预算时直接跳过扫描", async () => {
    let clock = 0;
    const readFile = async (): Promise<Buffer> => {
      clock += 500;
      throw new Error("ENOENT");
    };
    const scan = vi.fn(async () => [56516]);
    const urls = await discoverDshUrls({
      cookieFilePaths: [fakeCookieFile],
      scan: true,
      readFile,
      scanPorts: scan,
      maxScanMs: 200,
      now: () => clock,
    });
    expect(scan).not.toHaveBeenCalled();
    expect(urls).toEqual([]);
  });
});

describe("0.2.2 零外部命令多级端口发现与人话错误格式化", () => {
  it("portsFromProcNetTcp 只提取回环 LISTEN 端口（忽略非 LISTEN 与非回环）", () => {
    // 0100007F = 127.0.0.1, 00000000 = 0.0.0.0, 0200000A = 10.0.0.2
    // CF83 = 53123, 0C08 = 3080, 0050 = 80 (低于 1024 应过滤), 1F90 = 8080
    const sample = [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 0100007F:CF83 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 100",
      "   1: 00000000:0C08 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 101",
      "   2: 0100007F:1F90 0100007F:9999 01 00000000:00000000 00:00000000 00000000  1000        0 102",
      "   3: 0200000A:22B8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 103",
      "   4: 0100007F:0050 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 104",
      "   5: 0000000000000000FFFF00000100007F:D431 00000000000000000000000000000000:0000 0A 0:0 0:0 0 1000 0 105",
    ].join("\n");
    // D431 = 54321
    expect(portsFromProcNetTcp(sample)).toEqual([54321, 53123, 3080]);
  });

  it("portsFromProcNetTcp 支持 IPv6 ::1 / ::、大小写十六进制、去重并忽略异常行", () => {
    const sample = [
      "  sl  local_address rem_address   st",
      "   0: 00000000000000000000000001000000:cf83 00000000000000000000000000000000:0000 0a",
      "   1: 00000000000000000000000000000000:0c08 00000000000000000000000000000000:0000 0A",
      "   2: 0100007F:cf83 00000000:0000 0A",
      "   3: malformed-without-colon 00000000:0000 0A",
      "   4: 0100007F:ZZZZ 00000000:0000 0A",
      "   5: short",
    ].join("\n");
    expect(portsFromProcNetTcp(sample)).toEqual([53123, 3080]);
  });

  it("defaultEphemeralRange 按平台给出正确临时端口段", () => {
    expect(defaultEphemeralRange("darwin")).toEqual({ first: 49152, last: 65535 });
    expect(defaultEphemeralRange("win32")).toEqual({ first: 49152, last: 65535 });
    expect(defaultEphemeralRange("linux")).toEqual({ first: 32768, last: 60999 });
  });

  it("fingerprintDshPort 命中 401+no-store，拒绝 200/403/非 no-store/超时挂起", async () => {
    const startServer = (handler: http.RequestListener) =>
      new Promise<{ server: http.Server; port: number }>((resolve) => {
        const server = http.createServer(handler);
        server.listen(0, "127.0.0.1", () => {
          const addr = server.address();
          resolve({ server, port: typeof addr === "object" && addr ? addr.port : 0 });
        });
      });

    const dshLike = await startServer((_req, res) => {
      res.writeHead(401, { "cache-control": "no-store" });
      res.end();
    });
    const dshMixedCaseHeader = await startServer((_req, res) => {
      res.writeHead(401, { "Cache-Control": "private, NO-STORE" });
      res.end();
    });
    const other200 = await startServer((_req, res) => {
      res.writeHead(200, { "cache-control": "no-store" });
      res.end("ok");
    });
    const other401NoHeader = await startServer((_req, res) => {
      res.writeHead(401);
      res.end();
    });
    const hanging = await startServer((_req, _res) => {
      // intentionally never responds
    });

    try {
      expect(await fingerprintDshPort(dshLike.port, { timeoutMs: 300 })).toBe(true);
      expect(await fingerprintDshPort(dshMixedCaseHeader.port, { timeoutMs: 300 })).toBe(true);
      expect(await fingerprintDshPort(other200.port, { timeoutMs: 300 })).toBe(false);
      expect(await fingerprintDshPort(other401NoHeader.port, { timeoutMs: 300 })).toBe(false);
      expect(await fingerprintDshPort(hanging.port, { timeoutMs: 120 })).toBe(false);
      expect(await fingerprintDshPort(80, { timeoutMs: 120 })).toBe(false);
    } finally {
      dshLike.server.close();
      dshMixedCaseHeader.server.close();
      other200.server.close();
      other401NoHeader.server.close();
      hanging.server.close();
    }
  });

  it("discoverDshUrls：Linux /proc/net/tcp 命中后经过指纹过滤且跳过全段扫描", async () => {
    let scanned = false;
    const urls = await discoverDshUrls({
      platform: "linux",
      cookieFilePaths: [],
      procNetTcpPaths: ["/proc/net/tcp"],
      readFile: async () =>
        Buffer.from(
          "  sl local rem st\n" +
            "  0: 0100007F:CF83 00000000:0000 0A\n" +
            "  1: 0100007F:C1A0 00000000:0000 0A\n",
          "utf8"
        ),
      fingerprintPort: async (port) => port === 53123,
      scan: true,
      scanPorts: async () => {
        scanned = true;
        return [55555];
      },
    });
    expect(urls).toEqual(["http://127.0.0.1:53123"]);
    expect(scanned).toBe(false);
  });

  it("discoverDshUrls：Linux 默认同时读取 /proc/net/tcp 与 /proc/net/tcp6", async () => {
    const readPaths: string[] = [];
    const urls = await discoverDshUrls({
      platform: "linux",
      cookieFilePaths: [],
      readFile: async (path) => {
        readPaths.push(path);
        if (path === "/proc/net/tcp6") {
          return Buffer.from("  sl local rem st\n  0: 00000000000000000000000001000000:D431 00000000000000000000000000000000:0000 0A\n", "utf8");
        }
        throw new Error("ENOENT");
      },
      fingerprintPort: async (port) => port === 54321,
      scan: false,
    });
    expect(readPaths).toEqual(["/proc/net/tcp", "/proc/net/tcp6"]);
    expect(urls).toEqual(["http://127.0.0.1:54321"]);
  });

  it("discoverDshUrls：Cookie 为空（0.2.2 行为）时走扫描 + 指纹过滤", async () => {
    const urls = await discoverDshUrls({
      platform: "darwin",
      cookieFilePaths: ["/fake/Cookies"],
      readFile: async () => Buffer.from("SQLite format 3\0empty", "latin1"),
      scan: true,
      scanPorts: async () => [53123, 49568],
      fingerprintPort: async (port) => port === 53123,
    });
    expect(urls).toEqual(["http://127.0.0.1:53123"]);
  });

  it("discoverDshUrls：Linux /proc/net/tcp 端口均未命中指纹时回退到 Cookie / 扫描", async () => {
    const urls = await discoverDshUrls({
      platform: "linux",
      cookieFilePaths: [],
      procNetTcpPaths: ["/proc/net/tcp"],
      readFile: async () => Buffer.from("  sl local rem st\n  0: 0100007F:C1A0 00000000:0000 0A\n", "utf8"),
      fingerprintPort: async (port) => port === 53123,
      scan: true,
      scanPorts: async () => [53123, 49568],
    });
    expect(urls).toEqual(["http://127.0.0.1:53123"]);
  });

  it("discoverDshUrls：真实端口扫描 + 默认 fingerprintDshPort 端到端过滤掉非 DSH 端口", async () => {
    const dshServer = http.createServer((_req, res) => {
      res.writeHead(401, { "cache-control": "no-store" });
      res.end();
    });
    const otherServer = http.createServer((_req, res) => {
      res.writeHead(200, { "cache-control": "no-store" });
      res.end("not dsh");
    });
    await new Promise<void>((resolve) => dshServer.listen(0, "127.0.0.1", resolve));
    const addr1 = dshServer.address();
    const dshPort = typeof addr1 === "object" && addr1 ? addr1.port : 0;
    const preferredOther = dshPort < 65535 ? dshPort + 1 : dshPort - 1;
    await new Promise<void>((resolve) => {
      otherServer.once("error", () => otherServer.listen(0, "127.0.0.1", resolve));
      otherServer.listen(preferredOther, "127.0.0.1", resolve);
    });
    const addr2 = otherServer.address();
    const otherPort = typeof addr2 === "object" && addr2 ? addr2.port : 0;
    const first = Math.max(1024, Math.min(dshPort, otherPort));
    const last = Math.min(65535, Math.max(dshPort, otherPort));
    try {
      const urls = await discoverDshUrls({
        platform: "darwin",
        cookieFilePaths: [],
        scan: true,
        scanRange: { first, last },
        maxScanMs: 5000,
      });
      expect(urls).toContain(`http://127.0.0.1:${dshPort}`);
      expect(urls).not.toContain(`http://127.0.0.1:${otherPort}`);
    } finally {
      dshServer.close();
      otherServer.close();
    }
  });

  it("discoverDshUrls：开放端口存在挂起 HTTP 服务时，指纹探测仍受 maxScanMs 封顶且返回已命中的 DSH 端口", async () => {
    const dshServer = http.createServer((_req, res) => {
      res.writeHead(401, { "cache-control": "no-store" });
      res.end();
    });
    const hangingServer = http.createServer((_req, _res) => {
      // intentionally never responds
    });
    await new Promise<void>((resolve) => dshServer.listen(0, "127.0.0.1", resolve));
    const addr1 = dshServer.address();
    const dshPort = typeof addr1 === "object" && addr1 ? addr1.port : 0;
    const preferredHanging = dshPort < 65535 ? dshPort + 1 : dshPort - 1;
    await new Promise<void>((resolve) => {
      hangingServer.once("error", () => hangingServer.listen(0, "127.0.0.1", resolve));
      hangingServer.listen(preferredHanging, "127.0.0.1", resolve);
    });
    const addr2 = hangingServer.address();
    const hangingPort = typeof addr2 === "object" && addr2 ? addr2.port : 0;
    const first = Math.max(1024, Math.min(dshPort, hangingPort));
    const last = Math.min(65535, Math.max(dshPort, hangingPort));
    try {
      const startedAt = Date.now();
      const urls = await discoverDshUrls({
        platform: "darwin",
        cookieFilePaths: [],
        scan: true,
        scanRange: { first, last },
        maxScanMs: 150,
      });
      const elapsed = Date.now() - startedAt;
      expect(urls).toEqual([`http://127.0.0.1:${dshPort}`]);
      expect(elapsed).toBeLessThan(350);
    } finally {
      dshServer.close();
      hangingServer.close();
    }
  });

  it("discoverDshUrls：自定义 fingerprintPort 挂起与 Linux /proc/net/tcp 挂起服务同样受 maxScanMs 封顶", async () => {
    const startedInjected = Date.now();
    const injectedUrls = await discoverDshUrls({
      platform: "darwin",
      cookieFilePaths: [],
      scan: true,
      scanPorts: async () => [53123, 53124],
      fingerprintPort: (port) => (port === 53123 ? Promise.resolve(true) : new Promise(() => {})),
      maxScanMs: 120,
    });
    expect(injectedUrls).toEqual(["http://127.0.0.1:53123"]);
    expect(Date.now() - startedInjected).toBeLessThan(300);

    const dshServer = http.createServer((_req, res) => {
      res.writeHead(401, { "cache-control": "no-store" });
      res.end();
    });
    const hangingServer = http.createServer((_req, _res) => {});
    await new Promise<void>((resolve) => dshServer.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => hangingServer.listen(0, "127.0.0.1", resolve));
    const dshPort = (dshServer.address() as { port: number }).port;
    const hangingPort = (hangingServer.address() as { port: number }).port;
    const toHex = (p: number) => p.toString(16).toUpperCase().padStart(4, "0");
    try {
      const startedProc = Date.now();
      const procUrls = await discoverDshUrls({
        platform: "linux",
        cookieFilePaths: [],
        procNetTcpPaths: ["/proc/net/tcp"],
        readFile: async () =>
          Buffer.from(
            `  sl local rem st\n  0: 0100007F:${toHex(dshPort)} 00000000:0000 0A\n  1: 0100007F:${toHex(hangingPort)} 00000000:0000 0A\n`,
            "utf8"
          ),
        scan: false,
        maxScanMs: 120,
      });
      expect(procUrls).toEqual([`http://127.0.0.1:${dshPort}`]);
      expect(Date.now() - startedProc).toBeLessThan(300);
    } finally {
      dshServer.close();
      hangingServer.close();
    }
  });

  it("discoverDshUrls：扫描中途触发 maxScanMs 超时时放弃剩余端口并返回已命中结果", async () => {
    const dshServer = http.createServer((_req, res) => {
      res.writeHead(401, { "cache-control": "no-store" });
      res.end();
    });
    const listenPreferred = async (start: number): Promise<number> => {
      for (let candidate = start; candidate < start + 100; candidate++) {
        const bound = await new Promise<number | null>((resolve) => {
          const onErr = () => resolve(null);
          dshServer.once("error", onErr);
          dshServer.listen(candidate, "127.0.0.1", () => {
            dshServer.off("error", onErr);
            resolve(candidate);
          });
        });
        if (bound !== null) return bound;
      }
      await new Promise<void>((resolve) => dshServer.listen(0, "127.0.0.1", resolve));
      return (dshServer.address() as { port: number }).port;
    };
    const dshPort = await listenPreferred(20000);
    try {
      const startedAt = Date.now();
      const urls = await discoverDshUrls({
        platform: "darwin",
        cookieFilePaths: [],
        scan: true,
        // 从 dshPort 扫到 65535（>45,000 端口）必然在 120ms 内触发超时截断
        scanRange: { first: dshPort, last: 65535 },
        maxScanMs: 120,
      });
      expect(urls).toEqual([`http://127.0.0.1:${dshPort}`]);
      expect(Date.now() - startedAt).toBeLessThan(350);
    } finally {
      dshServer.close();
    }
  });

  it("discoverDshUrls：真实扫描若因事件循环抖动超期耗尽 remainingBudget，仍兑现预留指纹预算不丢已命中端口", async () => {
    const dshServer = http.createServer((_req, res) => {
      res.writeHead(401, { "cache-control": "no-store" });
      res.end();
    });
    await new Promise<void>((resolve) => dshServer.listen(0, "127.0.0.1", resolve));
    const addr = dshServer.address();
    const dshPort = typeof addr === "object" && addr ? addr.port : 0;
    try {
      // 模拟：启动时 clock=0，扫描阶段结束进入指纹阶段前 clock 已跃过 maxScanMs（剩余预算归零）
      let calls = 0;
      const now = () => {
        calls += 1;
        // 1=startedAt, 2=limit, 3=scanDeadline, 4=第一次 worker 检查（允许扫 dshPort），之后跃过 120ms
        return calls <= 4 ? 0 : 200;
      };
      const urls = await discoverDshUrls({
        platform: "darwin",
        cookieFilePaths: [],
        scan: true,
        scanRange: { first: dshPort, last: dshPort },
        maxScanMs: 120,
        now,
      });
      expect(urls).toEqual([`http://127.0.0.1:${dshPort}`]);
    } finally {
      dshServer.close();
    }
  });

  it("formatDshActionError：传输/鉴权错误拼接诊断建议，服务端业务自由文本与未知错误不误套诊断提示", () => {
    const dict: Record<string, string> = {
      "chat.sendFailed": "发送失败：{message}",
      "diag.notRunning": "本机 DSH 似乎没有在运行",
      "diag.authFailed": "认证失败（401）",
      "diag.notResponding": "DSH 无响应",
      "diag.tlsFailed": "HTTPS 证书校验失败",
      "diag.caInvalid": "自定义 CA 证书文件不可用",
    };
    const t = (k: string, p?: Record<string, string | number>) =>
      (dict[k] ?? k).replace(/\{(\w+)\}/g, (_, name: string) => String(p?.[name] ?? ""));

    expect(formatDshActionError("chat.sendFailed", new Error("connect ECONNREFUSED 127.0.0.1:53123"), t)).toContain(
      "本机 DSH 似乎没有在运行"
    );
    expect(formatDshActionError("chat.sendFailed", { code: "auth/secret-invalid", message: "bad secret" }, t)).toContain(
      "认证失败（401）"
    );
    expect(formatDshActionError("chat.sendFailed", { code: "transport/timeout", message: "no response" }, t)).toContain(
      "DSH 无响应"
    );
    expect(
      formatDshActionError("chat.sendFailed", { code: "transport/ca-invalid", message: "leaf cert only" }, t)
    ).toContain("自定义 CA 证书文件不可用");
    expect(
      formatDshActionError(
        "chat.sendFailed",
        Object.assign(new Error("self-signed certificate"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" }),
        t
      )
    ).toContain("HTTPS 证书校验失败");
    // 业务自由文本含 credentials / timed out：绝不能误套本地凭据或断连诊断
    expect(
      formatDshActionError("chat.sendFailed", new Error("Missing API credentials for provider openai"), t)
    ).toBe("发送失败：Missing API credentials for provider openai");
    expect(
      formatDshActionError("chat.sendFailed", new Error("tool call timed out"), t)
    ).toBe("发送失败：tool call timed out");
    expect(
      formatDshActionError(
        "chat.sendFailed",
        Object.assign(new Error("Missing API credentials"), { code: "provider/error" }),
        t
      )
    ).toBe("发送失败：Missing API credentials");
    expect(formatDshActionError("chat.sendFailed", new Error("weird opaque error"), t)).toBe(
      "发送失败：weird opaque error"
    );
    expect(formatDshActionError("chat.sendFailed", "plain string err", t)).toBe("发送失败：plain string err");
  });
});
