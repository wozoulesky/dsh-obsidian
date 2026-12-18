/**
 * 批 1 认证层单测：签名向量（官方 encodeCookie 算法对拍）、YAML 解析、错误路径、重读语义。
 * 测试内用 node:crypto 独立重算作为参考实现（与被测代码的 require("crypto") 通道互不干扰）。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  authorityOf,
  COOKIE_LIFETIME_MS,
  COOKIE_NONCE_BYTES,
  COOKIE_REUSE_WINDOW_MS,
  COOKIE_UNAUTHORIZED_COOLDOWN_MS,
  cookieName,
  decodeBase64Url,
  defaultCredentialsPath,
  DshAuthError,
  DshCookieAuth,
  encodeBase64Url,
  extractSecretFromYaml,
  readDshHomeEnv,
  signCookie,
} from "../../src/transport/auth";

const SECRET_A = Buffer.from("0123456789abcdef0123456789abcdef"); // 32 字节
const AUTHORITY = "127.0.0.1:3080";

// ---- 参考实现（node:crypto 独立重算，与被测 require("crypto") 通道对拍） ----

function refB64url(b: Buffer): string {
  return b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function refCookieName(authority: string): string {
  return "dsh-auth-" + refB64url(createHash("sha256").update(authority).digest());
}
function refSign(payload: { version: number; authority: string; issuedAt: number; expiresAt: number }, secret: Buffer): string {
  const body = refB64url(Buffer.from(JSON.stringify(payload), "utf8"));
  return `v1.${body}.${refB64url(createHmac("sha256", secret).update(body).digest())}`;
}

function parseCookie(header: string): {
  name: string;
  version: string;
  body: string;
  sig: string;
  payload: { version: number; authority: string; issuedAt: number; expiresAt: number; nonce?: string };
} {
  const at = header.indexOf("=");
  expect(at).toBeGreaterThan(0);
  const name = header.slice(0, at);
  const value = header.slice(at + 1);
  const parts = value.split(".");
  expect(parts).toHaveLength(3);
  expect(parts[0]).toBe("v1");
  const body = parts[1];
  const sig = parts[2];
  const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as { version: number; authority: string; issuedAt: number; expiresAt: number };
  expect(payload.version).toBe(1);
  return { name, version: parts[0], body, sig, payload };
}

function expectSignedWith(header: string, secret: Buffer): void {
  const { name, body, sig, payload } = parseCookie(header);
  expect(name).toBe(refCookieName(payload.authority));
  expect(refB64url(createHmac("sha256", secret).update(body).digest())).toBe(sig);
}

function credsYaml(secretB64url: string): string {
  return [
    "version: 1",
    "refs: {}",
    "records:",
    "  client-connection/browser-session:",
    "    kind: grant",
    "    payload:",
    "      version: 1",
    `      secret: ${secretB64url}`,
    "",
  ].join("\n");
}

describe("签名向量（官方 encodeCookie 算法对拍）", () => {
  it("golden 向量与官方算法完全一致（固定 secret/authority/时间戳，expiresAt=issuedAt+12h）", () => {
    const secret = Buffer.from("0123456789abcdef0123456789abcdef");
    const authority = "127.0.0.1:3080";
    const payload = { version: 1 as const, authority, issuedAt: 1700000000000, expiresAt: 1700043200000 };
    // 向量由 tmp/golden-vector.mjs（node:crypto 独立实现）生成
    expect(cookieName(authority)).toBe("dsh-auth-VPhEEcLKeqRDBoBalzN2Nm7CnfxKhLE00pKIDWxt1sw");
    expect(signCookie(payload, secret)).toBe(
      "v1.eyJ2ZXJzaW9uIjoxLCJhdXRob3JpdHkiOiIxMjcuMC4wLjE6MzA4MCIsImlzc3VlZEF0IjoxNzAwMDAwMDAwMDAwLCJleHBpcmVzQXQiOjE3MDAwNDMyMDAwMDB9._6d1f4VDD6a6489SoqE0R2BqxdGTnd4TOqj_jHUvTBc"
    );
  });

  it("随机向量：signCookie/cookieName 与 node:crypto 独立重算一致", () => {
    for (let i = 0; i < 5; i++) {
      const secret = randomBytes(32);
      const authority = i % 2 === 0 ? "127.0.0.1:3080" : "localhost:9999";
      const issuedAt = 1700000000000 + i * 1000;
      const expiresAt = issuedAt + COOKIE_LIFETIME_MS;
      const payload = { version: 1 as const, authority, issuedAt, expiresAt };
      expect(signCookie(payload, secret)).toBe(refSign(payload, secret));
      expect(cookieName(authority)).toBe(refCookieName(authority));
    }
  });

  it("base64url：无 +/= 字符，编解码往返一致，非法输入拒绝", () => {
    const raw = randomBytes(40);
    const enc = encodeBase64Url(raw);
    expect(enc).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeBase64Url(enc).equals(raw)).toBe(true);
    // 带 padding 的普通 base64 与非法字符都应被拒绝
    expect(() => decodeBase64Url(raw.toString("base64"))).toThrow(DshAuthError);
    expect(() => decodeBase64Url("not valid!")).toThrow(DshAuthError);
    expect(() => decodeBase64Url("a")).toThrow(DshAuthError); // 长度 % 4 === 1
  });

  it("authority 归一：hostname 小写、显式端口保留、默认端口剥离、非法地址拒绝", () => {
    expect(authorityOf("http://127.0.0.1:3080")).toBe("127.0.0.1:3080");
    expect(authorityOf("http://127.0.0.1:3080/")).toBe("127.0.0.1:3080");
    expect(authorityOf("http://LOCALHOST:3080/x")).toBe("localhost:3080");
    expect(authorityOf("http://127.0.0.1")).toBe("127.0.0.1");
    expect(() => authorityOf("not-a-url")).toThrow(DshAuthError);
    expect(() => authorityOf("ftp://x")).toThrow(DshAuthError);
    expect(() => authorityOf("https://127.0.0.1:3080?")).toThrow(DshAuthError);
    expect(() => authorityOf("https://127.0.0.1:3080#")).toThrow(DshAuthError);
  });
});

describe("YAML 凭据解析", () => {
  it("正常提取 client-connection/browser-session 的 32 字节 secret", () => {
    const key = extractSecretFromYaml(credsYaml(encodeBase64Url(SECRET_A)));
    expect(key.equals(SECRET_A)).toBe(true);
  });

  it("带引号的 secret 同样可提取", () => {
    const key = extractSecretFromYaml(credsYaml(`"${encodeBase64Url(SECRET_A)}"`));
    expect(key.equals(SECRET_A)).toBe(true);
  });

  it("无 browser-session 记录 → 抛带记录名的明确错误", () => {
    const yaml = ["records:", "  other/record:", "    kind: grant", "    payload:", "      version: 1", "      secret: xyz", ""].join("\n");
    expect(() => extractSecretFromYaml(yaml)).toThrow(/client-connection\/browser-session/);
  });

  it("记录缺少 payload.secret → 抛明确错误", () => {
    const yaml = ["records:", "  client-connection/browser-session:", "    kind: grant", "    payload:", "      version: 1", ""].join("\n");
    expect(() => extractSecretFromYaml(yaml)).toThrow(/payload\.secret/);
  });

  it("secret 非法（非 base64url / 长度不是 32 字节）→ 抛明确错误", () => {
    const bad1 = ["records:", "  client-connection/browser-session:", "    kind: grant", "    payload:", "      version: 1", "      secret: a+b/c==", ""].join("\n");
    expect(() => extractSecretFromYaml(bad1)).toThrow(/base64url/);
    const short = encodeBase64Url(randomBytes(16));
    // P1-3：兜底文案改英文（错误码 auth/secret-length-invalid 稳定不变）
    expect(() => extractSecretFromYaml(credsYaml(short))).toThrow(/invalid length/);
  });
});

describe("defaultCredentialsPath（os.homedir 实现）", () => {
  it("拼接 <homedir>/.dsh/.credentials.yaml；尾斜杠归一", () => {
    expect(defaultCredentialsPath(() => "C:\\Users\\tester")).toBe("C:\\Users\\tester/.dsh/.credentials.yaml");
    expect(defaultCredentialsPath(() => "/home/tester")).toBe("/home/tester/.dsh/.credentials.yaml");
    expect(defaultCredentialsPath(() => "C:\\Users\\tester\\")).toBe("C:\\Users\\tester/.dsh/.credentials.yaml");
    expect(defaultCredentialsPath(() => "/home/tester/")).toBe("/home/tester/.dsh/.credentials.yaml");
  });

  it("homedir 为空 / 抛异常 → 抛 DshAuthError（渲染进程无 process 全局，不得裸抛）", () => {
    expect(() => defaultCredentialsPath(() => "")).toThrow(DshAuthError);
    expect(() => defaultCredentialsPath(() => { throw new Error("homedir 不可用"); })).toThrow(DshAuthError);
  });

  it("缺省走 require(\"os\").homedir()，等于 node:os.homedir()", () => {
    expect(defaultCredentialsPath()).toBe(`${homedir()}/.dsh/.credentials.yaml`);
  });

  it("TASK-034：注入 DSH home 时用 <dshHome>/.credentials.yaml（DSH 官方 $DSH_HOME 语义），尾斜杠归一", () => {
    expect(defaultCredentialsPath(() => "C:\\Users\\tester", "D:\\dsh-home")).toBe("D:\\dsh-home/.credentials.yaml");
    expect(defaultCredentialsPath(() => "/home/tester", "/opt/dsh/")).toBe("/opt/dsh/.credentials.yaml");
  });

  it("TASK-034：dshHome 优先于 homedir（不再落到 ~/.dsh）", () => {
    const out = defaultCredentialsPath(() => "C:\\Users\\tester", "D:\\custom");
    expect(out).not.toContain(".dsh/.credentials.yaml");
    expect(out).toBe("D:\\custom/.credentials.yaml");
  });

  it("TASK-034：空串 dshHome 视为未提供，退回 homedir 分支", () => {
    expect(defaultCredentialsPath(() => "/home/tester", "")).toBe("/home/tester/.dsh/.credentials.yaml");
  });
});

describe("readDshHomeEnv（$DSH_HOME 尽力而为读取）", () => {
  const g = window as unknown as Record<string, unknown>;
  const original = g.process;

  afterEach(() => {
    g.process = original;
  });

  it("process.env.DSH_HOME 可达时返回其值", () => {
    g.process = { env: { DSH_HOME: "/opt/dsh" } };
    expect(readDshHomeEnv()).toBe("/opt/dsh");
  });

  it("process 不可达（渲染进程常态）→ 返回 undefined，绝不抛", () => {
    g.process = undefined;
    expect(readDshHomeEnv()).toBeUndefined();
  });

  it("process 存在但无 env / DSH_HOME 为空或非字符串 → undefined", () => {
    g.process = {};
    expect(readDshHomeEnv()).toBeUndefined();
    g.process = { env: {} };
    expect(readDshHomeEnv()).toBeUndefined();
    g.process = { env: { DSH_HOME: "" } };
    expect(readDshHomeEnv()).toBeUndefined();
    g.process = { env: { DSH_HOME: 123 } };
    expect(readDshHomeEnv()).toBeUndefined();
  });

  it("env 是「会抛的 getter」时也不抛 → undefined（本函数在 onload 路径上，抛会毁掉整个插件）", () => {
    const throwing = {};
    Object.defineProperty(throwing, "env", {
      get() {
        throw new Error("hostile env getter");
      },
    });
    g.process = throwing;
    expect(() => readDshHomeEnv()).not.toThrow();
    expect(readDshHomeEnv()).toBeUndefined();
  });
});

describe("DshCookieAuth（注入读取函数）", () => {
  it("cookieHeader 返回完整 Cookie 头值：名称按 authority 哈希、时间窗 = now..now+12h", async () => {
    const now = 1700000000000;
    const auth = new DshCookieAuth({
      baseUrl: "http://127.0.0.1:3080",
      readCredentialsFile: async () => credsYaml(encodeBase64Url(SECRET_A)),
      nowMs: () => now,
    });
    const header = await auth.cookieHeader();
    const { name, payload } = parseCookie(header);
    expect(name).toBe(refCookieName(AUTHORITY));
    expect(payload.authority).toBe(AUTHORITY);
    expect(payload.issuedAt).toBe(now);
    expect(payload.expiresAt - payload.issuedAt).toBe(COOKIE_LIFETIME_MS);
    expect(COOKIE_LIFETIME_MS).toBe(12 * 60 * 60 * 1000);
    expectSignedWith(header, SECRET_A);
  });

  it("6h 复用窗内复用同一份 Cookie（防 DSH 0.3.0 设备账本刷盘），超窗或时钟回拨后重签", async () => {
    const reuseWindow = COOKIE_LIFETIME_MS / 2;
    let now = 100_000;
    const auth = new DshCookieAuth({
      baseUrl: "http://127.0.0.1:3080",
      readCredentialsFile: async () => credsYaml(encodeBase64Url(SECRET_A)),
      nowMs: () => now,
    });
    const h1 = await auth.cookieHeader();
    expect(parseCookie(h1).payload.issuedAt).toBe(100_000);

    // 窗口内：时间推进但不超过 6h，返回完全相同的 Cookie 头
    now = 100_000 + reuseWindow - 1;
    const h2 = await auth.cookieHeader();
    expect(h2).toBe(h1);

    // 到达/超过 6h 窗口：重签
    now = 100_000 + reuseWindow;
    const h3 = await auth.cookieHeader();
    expect(parseCookie(h3).payload.issuedAt).toBe(now);
    expect(h3).not.toBe(h1);

    // 时钟回拨（now < cachedIssuedAt）：立即重签，避免服务端 issuedAt > now 拒收
    now -= 5_000;
    const h4 = await auth.cookieHeader();
    expect(parseCookie(h4).payload.issuedAt).toBe(now);
    expect(h4).not.toBe(h3);
  });

  it("跨 6h 重签与时钟回拨沿用固定 16 字节 base64url nonce，DSH 0.3.0 登录 fingerprint 保持同一 Peer", async () => {
    const fingerprintOf = (authority: string, nonce: string, secret: Buffer) =>
      refB64url(createHmac("sha256", secret).update(`dsh-host-authentication-token/browser-login\0${authority}\0${nonce}`).digest());

    let now = 1_000_000;
    const auth = new DshCookieAuth({
      baseUrl: "http://127.0.0.1:3080",
      readCredentialsFile: async () => credsYaml(encodeBase64Url(SECRET_A)),
      nowMs: () => now,
    });
    const h1 = await auth.cookieHeader();
    const p1 = parseCookie(h1).payload;
    expect(typeof p1.nonce).toBe("string");
    const rawNonce = decodeBase64Url(p1.nonce as string);
    expect(rawNonce.byteLength).toBe(COOKIE_NONCE_BYTES);
    expect(encodeBase64Url(rawNonce)).toBe(p1.nonce);

    // 跨过 6h 复用窗重签：签名刷新，但 nonce 与 0.3.0 Peer fingerprint 完全不变
    now += COOKIE_REUSE_WINDOW_MS;
    const h2 = await auth.cookieHeader();
    const p2 = parseCookie(h2).payload;
    expect(h2).not.toBe(h1);
    expect(p2.issuedAt).toBe(now);
    expect(p2.nonce).toBe(p1.nonce);
    expect(fingerprintOf(p2.authority, p2.nonce as string, SECRET_A)).toBe(
      fingerprintOf(p1.authority, p1.nonce as string, SECRET_A)
    );

    // 时钟回拨重签同样沿用同一 nonce
    now -= 10_000;
    const h3 = await auth.cookieHeader();
    expect(parseCookie(h3).payload.nonce).toBe(p1.nonce);

    // 不同实例各自拥有独立随机 nonce
    const other = new DshCookieAuth({
      baseUrl: "http://127.0.0.1:3080",
      readCredentialsFile: async () => credsYaml(encodeBase64Url(SECRET_A)),
      nowMs: () => now,
    });
    expect(parseCookie(await other.cookieHeader()).payload.nonce).not.toBe(p1.nonce);
  });

  it("invalidateOnUnauthorized：401 清缓存并轮换 nonce（同旧 Cookie 并发不双轮换，冷却窗内限频不刷设备）", async () => {
    let reads = 0;
    let now = 500_000;
    const auth = new DshCookieAuth({
      baseUrl: "http://127.0.0.1:3080",
      readCredentialsFile: async () => {
        reads += 1;
        return credsYaml(encodeBase64Url(SECRET_A));
      },
      nowMs: () => now,
    });

    const h1 = await auth.cookieHeader();
    const nonce1 = parseCookie(h1).payload.nonce;
    expect(reads).toBe(1);

    // 首次 401：轮换 nonce 并清缓存
    expect(auth.invalidateOnUnauthorized(h1)).toBe("rotated");
    // 另一并发请求携带同一个被拒 h1 到达：不再重复轮换，仍允许它用新 Cookie 重试
    expect(auth.invalidateOnUnauthorized(h1)).toBe("already-rotated");

    const h2 = await auth.cookieHeader();
    const nonce2 = parseCookie(h2).payload.nonce;
    expect(h2).not.toBe(h1);
    expect(nonce2).not.toBe(nonce1);
    expect(decodeBase64Url(nonce2 as string).byteLength).toBe(COOKIE_NONCE_BYTES);
    // 401 后应重读一次凭据（覆盖文件同毫秒写入 secret 变化但 mtime 未变的情形）
    expect(reads).toBe(2);

    // 迟到的旧请求携带 h1：发现缓存已换新，返回 already-rotated 且保留 h2
    expect(auth.invalidateOnUnauthorized(h1)).toBe("already-rotated");
    expect(await auth.cookieHeader()).toBe(h2);

    // 冷却窗内新 Cookie h2 又收到 401：限频拒绝轮换，避免反复 401 刷爆设备账本
    now += COOKIE_UNAUTHORIZED_COOLDOWN_MS - 1;
    expect(auth.invalidateOnUnauthorized(h2)).toBe("throttled");
    expect(await auth.cookieHeader()).toBe(h2);

    // 冷却窗到期后再次 401：允许再次轮换
    now += 1;
    expect(auth.invalidateOnUnauthorized(h2)).toBe("rotated");
    const h3 = await auth.cookieHeader();
    expect(parseCookie(h3).payload.nonce).not.toBe(nonce2);
  });

  it("https:// 同时附带 origin 与 host 两枚 Cookie（兼容 0.3.0 原生 TLS 与反代），http:// 仍发单枚", async () => {
    const now = 1700000000000;
    const httpsAuth = new DshCookieAuth({
      baseUrl: "https://127.0.0.1:8443",
      readCredentialsFile: async () => credsYaml(encodeBase64Url(SECRET_A)),
      nowMs: () => now,
    });
    const parts = (await httpsAuth.cookieHeader()).split("; ");
    expect(parts).toHaveLength(2);
    const originCookie = parseCookie(parts[0]);
    const hostCookie = parseCookie(parts[1]);
    expect(originCookie.name).toBe(refCookieName("https://127.0.0.1:8443"));
    expect(originCookie.payload.authority).toBe("https://127.0.0.1:8443");
    expect(hostCookie.name).toBe(refCookieName("127.0.0.1:8443"));
    expect(hostCookie.payload.authority).toBe("127.0.0.1:8443");
    expectSignedWith(parts[0], SECRET_A);
    expectSignedWith(parts[1], SECRET_A);

    const defaultPortHttps = new DshCookieAuth({
      baseUrl: "https://DSH.EXAMPLE.COM:443/sub",
      readCredentialsFile: async () => credsYaml(encodeBase64Url(SECRET_A)),
      nowMs: () => now,
    });
    const defaultParts = (await defaultPortHttps.cookieHeader()).split("; ");
    expect(defaultParts).toHaveLength(2);
    expect(parseCookie(defaultParts[0]).payload.authority).toBe("https://dsh.example.com");
    expect(parseCookie(defaultParts[1]).payload.authority).toBe("dsh.example.com");

    const httpAuth = new DshCookieAuth({
      baseUrl: "http://127.0.0.1:3080",
      readCredentialsFile: async () => credsYaml(encodeBase64Url(SECRET_A)),
      nowMs: () => now,
    });
    expect((await httpAuth.cookieHeader()).split("; ")).toHaveLength(1);
  });

  it("读取失败 → 抛 DshAuthError（上层可提示「DSH 凭据不可读」）", async () => {
    const auth = new DshCookieAuth({
      baseUrl: "http://127.0.0.1:3080",
      readCredentialsFile: async () => {
        throw new Error("ENOENT: 文件不存在");
      },
    });
    await expect(auth.cookieHeader()).rejects.toBeInstanceOf(DshAuthError);
    await expect(auth.cookieHeader()).rejects.toThrow(/ENOENT/);
  });

  it("失败后自动重读：凭据恢复后下一次 cookieHeader 成功", async () => {
    let fail = true;
    const auth = new DshCookieAuth({
      baseUrl: "http://127.0.0.1:3080",
      readCredentialsFile: async () => {
        if (fail) throw new Error("ENOENT: 文件不存在");
        return credsYaml(encodeBase64Url(SECRET_A));
      },
    });
    await expect(auth.cookieHeader()).rejects.toBeInstanceOf(DshAuthError);
    fail = false;
    const header = await auth.cookieHeader();
    expectSignedWith(header, SECRET_A);
  });

  it("refresh() 强制重读：secret 未变保留缓存；secret 字节变化后立即用新 secret 签名", async () => {
    const secretB = randomBytes(32);
    let current = encodeBase64Url(SECRET_A);
    let now = 1000;
    const auth = new DshCookieAuth({
      baseUrl: "http://127.0.0.1:3080",
      readCredentialsFile: async () => credsYaml(current),
      nowMs: () => now,
    });
    const h1 = await auth.cookieHeader();
    expectSignedWith(h1, SECRET_A);
    now = 2000;
    await auth.refresh();
    expect(await auth.cookieHeader()).toBe(h1);
    current = encodeBase64Url(secretB);
    await auth.refresh();
    const h2 = await auth.cookieHeader();
    expectSignedWith(h2, secretB);
    expect(h2).not.toBe(h1);
  });
});

describe("DshCookieAuth（真实文件路径：<homedir>/.dsh/.credentials.yaml，注入 homedir）", () => {
  let dir: string;
  let credsPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "dsh-auth-test-"));
    mkdirSync(join(dir, ".dsh"), { recursive: true });
    credsPath = join(dir, ".dsh", ".credentials.yaml");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("读真实凭据路径并自签；文件 mtime 变化后自动用新 secret 重签（DSH 重启换 secret）", async () => {
    const secretB = randomBytes(32);
    writeFileSync(credsPath, credsYaml(encodeBase64Url(SECRET_A)));
    const auth = new DshCookieAuth({ baseUrl: "http://127.0.0.1:3080", homedir: () => dir });
    const h1 = await auth.cookieHeader();
    expectSignedWith(h1, SECRET_A);

    // 模拟 DSH 重启换 secret：重写文件并强制推进 mtime
    writeFileSync(credsPath, credsYaml(encodeBase64Url(secretB)));
    const later = new Date(Date.now() + 5000);
    utimesSync(credsPath, later, later);

    const h2 = await auth.cookieHeader();
    expectSignedWith(h2, secretB);
    expect(h2).not.toBe(h1);
  });

  it("文件 mtime 变化但 secret 字节未变（如 DSH 0.3.0 写设备账本）时保留缓存 Cookie 不重签", async () => {
    let now = 10_000;
    writeFileSync(credsPath, credsYaml(encodeBase64Url(SECRET_A)));
    const auth = new DshCookieAuth({ baseUrl: "http://127.0.0.1:3080", homedir: () => dir, nowMs: () => now });
    const h1 = await auth.cookieHeader();

    // 模拟 DSH 0.3.0 向同一文件追加 device-credentials 记录并改写 mtime，但 secret 字节不变
    const withDeviceLedger = [
      credsYaml(encodeBase64Url(SECRET_A)).trimEnd(),
      "  host-authentication-token/device-credentials-abc:",
      "    kind: grant",
      "    payload:",
      "      version: 1",
      "",
    ].join("\n");
    writeFileSync(credsPath, withDeviceLedger);
    const later = new Date(Date.now() + 5000);
    utimesSync(credsPath, later, later);

    now = 20_000;
    const h2 = await auth.cookieHeader();
    expect(h2).toBe(h1);
  });

  it("凭据文件缺失 → 抛含路径的明确错误；文件重建后自动恢复", async () => {
    const auth = new DshCookieAuth({ baseUrl: "http://127.0.0.1:3080", homedir: () => dir });
    // P1-3：兜底文案改英文（错误码 auth/credentials-unreadable 稳定不变），路径仍必须带出
    await expect(auth.cookieHeader()).rejects.toThrow(/Cannot read DSH credentials file/);
    writeFileSync(credsPath, credsYaml(encodeBase64Url(SECRET_A)));
    const header = await auth.cookieHeader();
    expectSignedWith(header, SECRET_A);
  });

  it("TASK-034：dshHome 注入 → 读 <dshHome>/.credentials.yaml（DSH 官方 $DSH_HOME 语义）", async () => {
    // DSH_HOME 语义下凭据就在 home 根下，而不是 <home>/.dsh/ 里
    writeFileSync(join(dir, ".credentials.yaml"), credsYaml(encodeBase64Url(SECRET_A)));
    const auth = new DshCookieAuth({ baseUrl: "http://127.0.0.1:3080", dshHome: dir });
    expectSignedWith(await auth.cookieHeader(), SECRET_A);
  });

  it("TASK-034：credentialsPath 显式路径优先于 homedir 与 dshHome", async () => {
    const explicit = join(dir, "custom-creds.yaml");
    writeFileSync(explicit, credsYaml(encodeBase64Url(SECRET_A)));
    // homedir 指向一个**没有**凭据的目录：若优先级错了会抛「无法读取」
    const emptyHome = join(dir, "empty-home");
    mkdirSync(emptyHome, { recursive: true });
    const auth = new DshCookieAuth({
      baseUrl: "http://127.0.0.1:3080",
      credentialsPath: explicit,
      homedir: () => emptyHome,
      dshHome: join(dir, "no-such-home"),
    });
    expectSignedWith(await auth.cookieHeader(), SECRET_A);
  });

  it("TASK-034：credentialsPath 为空串视为未设置，退回自动解析", async () => {
    writeFileSync(credsPath, credsYaml(encodeBase64Url(SECRET_A)));
    const auth = new DshCookieAuth({ baseUrl: "http://127.0.0.1:3080", credentialsPath: "", homedir: () => dir });
    expectSignedWith(await auth.cookieHeader(), SECRET_A);
  });

  it("并发取 cookie 只读一次凭据文件（refresh 去抖）", async () => {
    let reads = 0;
    writeFileSync(credsPath, credsYaml(encodeBase64Url(SECRET_A)));
    const fixedNow = 1700000000000;
    const auth = new DshCookieAuth({
      baseUrl: "http://127.0.0.1:3080",
      readCredentialsFile: async () => {
        reads++;
        return credsYaml(encodeBase64Url(SECRET_A));
      },
      nowMs: () => fixedNow, // 固定时钟：两个并发的 issuedAt 一致，h1===h2 断言不受毫秒差影响（flaky 根因）
    });
    const [h1, h2] = await Promise.all([auth.cookieHeader(), auth.cookieHeader()]);
    expect(reads).toBe(1);
    expect(h1).toBe(h2);
  });
});

/**
 * P1-3：底层错误国际化。auth 层的错误对象必须带**稳定错误码**（供 UI 映射 i18n key），
 * `message` 是**英文兜底**（日志/未映射时也不会让英文用户看到中文）。
 */
describe("错误码 + 英文兜底（P1-3）", () => {
  /** 汉字扫描：兜底 message 不得含中文。 */
  const HAN = /[\u4e00-\u9fff]/u;

  /** 断言是带期望 code 的 DshAuthError，且 message 非空、纯英文。 */
  function expectCodedAuthError(fn: () => unknown, code: string): void {
    try {
      fn();
    } catch (err) {
      expect(err).toBeInstanceOf(DshAuthError);
      const e = err as DshAuthError;
      expect(e.code).toBe(code);
      expect(typeof e.message).toBe("string");
      expect(e.message.length).toBeGreaterThan(0);
      expect(e.message).not.toMatch(HAN);
      return;
    }
    throw new Error(`expected DshAuthError(${code}) to be thrown`);
  }

  it("secret 非法 base64url（两处抛点）→ code = auth/secret-invalid + 英文兜底", () => {
    // 带 padding 的普通 base64（字典校验失败）与 % 4 === 1 的短串（长度校验失败）各命中一处抛点
    expectCodedAuthError(() => decodeBase64Url(SECRET_A.toString("base64")), "auth/secret-invalid");
    expectCodedAuthError(() => decodeBase64Url("a"), "auth/secret-invalid");
  });

  it("YAML 里的 secret 非法 → 同一 code 透传（两处抛点共用同一码）", () => {
    const yaml = ["records:", "  client-connection/browser-session:", "    kind: grant", "    payload:", "      version: 1", "      secret: a+b/c==", ""].join("\n");
    expectCodedAuthError(() => extractSecretFromYaml(yaml), "auth/secret-invalid");
  });

  it("凭据类兜底文案保留 credentials 关键词（diagnose 据此归类 authFailed）", async () => {
    // src/core/diagnose.ts 用 /凭据|credentials/i 把凭据故障归到 authFailed；
    // 文案改英文后必须保住这个线索，否则设置面板的诊断提示会退化成 unknown。
    const cases: Array<() => Promise<unknown>> = [
      async () => extractSecretFromYaml("records:\n  other/record:\n    payload:\n      secret: x\n"),
      async () => extractSecretFromYaml(credsYaml(encodeBase64Url(randomBytes(16)))),
      async () => {
        const auth = new DshCookieAuth({
          baseUrl: "http://127.0.0.1:3080",
          readCredentialsFile: async () => {
            throw new Error("ENOENT");
          },
        });
        await auth.cookieHeader();
      },
    ];
    for (const run of cases) {
      let message = "";
      try {
        await run();
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toMatch(/credentials/i);
    }
  });

  it("无法获取用户主目录（返回空串 / homedir 抛异常）→ code = auth/home-unresolved + 英文兜底", () => {
    expectCodedAuthError(() => defaultCredentialsPath(() => ""), "auth/home-unresolved");
    expectCodedAuthError(
      () => defaultCredentialsPath(() => {
        throw new Error("homedir unavailable");
      }),
      "auth/home-unresolved"
    );
  });
});
