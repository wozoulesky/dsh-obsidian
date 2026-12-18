/**
 * DSH 0.1.2-rc.1 browser-session cookie 认证（批 1）。
 *
 * 契约事实（对照本机 0.1.2-rc.1 官方 dsh-client-connection 源码核实）：
 * - cookie 名：`dsh-auth-` + base64url(sha256(authority))（authority 必须与请求 Host header 严格一致）
 * - cookie 值：`v1.<body>.<sig>`，body = base64url(utf8(JSON.stringify({version,authority,issuedAt,expiresAt})))，
 *   sig = base64url(hmac-sha256(secret, utf8(body))) —— HMAC 的输入是 base64url 编码后的 body 字符串本身。
 * - secret：`<用户主目录>/.dsh/.credentials.yaml`（经 `os.homedir()` 获取主目录）→
 *   `records["client-connection/browser-session"].payload.secret`（32 字节 base64url 字符串，签名前 decode 成 Buffer）。
 *
 * 运行环境：本文件在 Obsidian 渲染进程（nodeIntegration=false，Obsidian 提供 require shim）与
 * Node 单测环境同时运行。沿用 nodeShims.ts 的模式：`declare function require(...)` + `require("crypto")` /
 * `require("fs")` / `require("os")`，esbuild 已把 Node builtins 全部 external。
 * 注意：渲染进程没有 `process` 全局，本文件不得出现裸 `process` 引用（主目录走 os.homedir()，
 * 它在 Windows 上走 GetHomeDirectoryW，不依赖 process.env）。YAML 为简易逐行解析，无第三方依赖。
 *
 * cookie 不落盘、不持久化（每进程内存缓存，复用窗口内不重签）；credentials 文件 mtime 变化时重读，
 * 若解析出的 secret 字节未变则保留缓存不重签（防止 DSH 0.3.0 设备账本写盘引发重签循环）。
 */

import { describeUnknown } from "../utils/describe";

declare function require(module: string): unknown;

interface CryptoLike {
  createHash(algorithm: string): HashLike;
  createHmac(algorithm: string, key: Buffer): HmacLike;
  randomBytes(size: number): Buffer;
}
interface HashLike {
  update(data: string | Buffer): HashLike;
  digest(): Buffer;
}
interface HmacLike {
  update(data: string | Buffer): HmacLike;
  digest(): Buffer;
}

interface StatsLike {
  mtimeMs: number;
  isFile(): boolean;
}
interface FsLike {
  readFile(path: string, encoding: "utf8", cb: (err: unknown, data?: string) => void): void;
  stat(path: string, cb: (err: unknown, stats?: StatsLike) => void): void;
}

interface OsLike {
  homedir(): string;
}

function loadCrypto(): CryptoLike {
  return require("crypto") as CryptoLike;
}
function loadFs(): FsLike {
  return require("fs") as FsLike;
}
function loadOs(): OsLike {
  return require("os") as OsLike;
}

/**
 * 认证层本地错误码（**稳定契约**：UI 层按 code 查自己的 i18n 文案，不得随意改名）。
 *
 * 为什么不是「直接写中文」：语言在运行时才由 `main.ts` 决定（`src/i18n.ts`），
 * 而 transport/core 层不 import i18n 单例（否则核心层反向依赖 UI 文案）。
 * 因此核心层统一给「稳定 code + 英文兜底 message」：UI 能映射就用本地文案，
 * 没映射（或日志、控制台、错误上报）也至少是英文，不会让英文用户看到中文。
 *
 * 命名沿用 DSH 线上错误码的 `域/短横线短语` 风格（如 `session/not-found`）。
 * message 里刻意保留 "credentials" 一词：`diagnose.classifyDshFailure()` 靠
 * `/凭据|credentials/i` 把凭据类故障归类为 authFailed，改文案不得丢掉该线索。
 */
export const AUTH_ERROR_CODES = {
  /** secret 不是合法 base64url（含 canonical 往返校验失败）。 */
  secretInvalid: "auth/secret-invalid",
  /** baseUrl 无法按 URL 解析。 */
  baseUrlInvalid: "auth/base-url-invalid",
  /** baseUrl 协议不是 http/https。 */
  baseUrlSchemeInvalid: "auth/base-url-scheme-invalid",
  /** 凭据文件里没有目标 record（DSH 未初始化 browser session）。 */
  credentialsRecordMissing: "auth/credentials-record-missing",
  /** record 存在但缺少 payload.secret。 */
  credentialsSecretMissing: "auth/credentials-secret-missing",
  /** secret 解码后长度不是 32 字节。 */
  secretLengthInvalid: "auth/secret-length-invalid",
  /** 拿不到用户主目录（homedir 为空或抛错）。 */
  homeUnresolved: "auth/home-unresolved",
  /** 凭据文件读不出来（不存在 / 无权限 / IO 错误）。 */
  credentialsUnreadable: "auth/credentials-unreadable",
  /** 凭据文件 stat 失败（拿不到 mtime）。 */
  credentialsStatUnreadable: "auth/credentials-stat-unreadable",
  /** 凭据路径存在但不是普通文件。 */
  credentialsNotAFile: "auth/credentials-not-a-file",
  /** 非 DshAuthError 的异常归一化（cookieHeader 注入实现抛了别的东西）。 */
  unexpected: "auth/unexpected",
} as const;

export type DshAuthErrorCode = (typeof AUTH_ERROR_CODES)[keyof typeof AUTH_ERROR_CODES];

/**
 * DSH 凭据读取 / cookie 签名失败（供上层 UI 提示「DSH 凭据不可读」）。
 *
 * `code` 是给 UI 的稳定契约；`message` 是**英文兜底**（非本地化文案）。
 * 构造顺序 `(code, message, cause?)`：code 必填，避免新增抛点忘了给码。
 */
export class DshAuthError extends Error {
  constructor(readonly code: DshAuthErrorCode, message: string, readonly cause?: unknown) {
    super(message);
    this.name = "DshAuthError";
  }
}

/** base64url：base64 后 `+`→`-`、`/`→`_`、去掉 `=`。 */
export function encodeBase64Url(data: Buffer): string {
  return data.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/u, "");
}

/** 对 base64url 字符串解码（签名 secret 使用；非法输入抛错）。 */
export function decodeBase64Url(text: string): Buffer {
  if (!/^[A-Za-z0-9_-]*$/u.test(text) || text.length % 4 === 1) {
    throw new DshAuthError(AUTH_ERROR_CODES.secretInvalid, "DSH credentials secret is not valid base64url");
  }
  const padding = "=".repeat((4 - (text.length % 4)) % 4);
  const decoded = Buffer.from(text.replace(/-/g, "+").replace(/_/g, "/") + padding, "base64");
  // 官方 decodeBase64Url 会校验 canonical 往返，这里同样防带 padding 位垃圾的输入
  if (encodeBase64Url(decoded) !== text) {
    throw new DshAuthError(AUTH_ERROR_CODES.secretInvalid, "DSH credentials secret is not valid base64url");
  }
  return decoded;
}

function parseHttpUrl(baseUrl: string): URL {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new DshAuthError(AUTH_ERROR_CODES.baseUrlInvalid, `baseUrl is not a parseable URL: ${JSON.stringify(baseUrl)}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new DshAuthError(
      AUTH_ERROR_CODES.baseUrlSchemeInvalid,
      `baseUrl must be an http/https address: ${JSON.stringify(baseUrl)}`
    );
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "" || /[?#]/u.test(baseUrl)) {
    throw new DshAuthError(
      AUTH_ERROR_CODES.baseUrlInvalid,
      `baseUrl must not include credentials, query string, or hash fragment: ${JSON.stringify(baseUrl)}`
    );
  }
  return url;
}

/** authority = `url.host` 归一（hostname 小写；显式端口保留，默认端口剥离）。 */
export function authorityOf(baseUrl: string): string {
  return parseHttpUrl(baseUrl).host;
}

/**
 * 签名所使用的 audience 列表：
 * - `http://`：单枚 `url.host`；
 * - `https://`：同时签发 `url.origin`（DSH 0.3.0 原生 TLS 口径）与 `url.host`（反向代理 / 旧版口径）。
 */
export function audiencesOf(baseUrl: string): string[] {
  const url = parseHttpUrl(baseUrl);
  return url.protocol === "https:" ? [url.origin, url.host] : [url.host];
}

/** cookie 名：`dsh-auth-` + base64url(sha256(authority))。 */
export function cookieName(authority: string): string {
  return "dsh-auth-" + encodeBase64Url(loadCrypto().createHash("sha256").update(authority).digest());
}

export interface CookiePayload {
  version: 1;
  authority: string;
  issuedAt: number;
  expiresAt: number;
  /** 16 字节随机 base64url 登录标识：跨 6h 重签沿用同一值，使 DSH 0.3.0 保持同一 Peer；旧版 DSH 忽略该字段。 */
  nonce?: string;
}

/** 0.3.0 browser-auth 要求的 nonce 原始字节长度（16 字节 → 22 字符无填充 base64url）。 */
export const COOKIE_NONCE_BYTES = 16;

function mintCookieNonce(): string {
  return encodeBase64Url(loadCrypto().randomBytes(COOKIE_NONCE_BYTES));
}

/**
 * 自签 cookie 值 `v1.<body>.<sig>`（纯函数，供单测与 tmp/probe-auth.mjs 对拍）。
 * @param payload   载荷（issuedAt/expiresAt 为 epoch 毫秒）
 * @param secretKey 已解码的 32 字节 secret Buffer（来自 credentials 文件）
 */
export function signCookie(payload: CookiePayload, secretKey: Buffer): string {
  const body = encodeBase64Url(Buffer.from(JSON.stringify(payload), "utf8"));
  const sig = encodeBase64Url(loadCrypto().createHmac("sha256", secretKey).update(body).digest());
  return `v1.${body}.${sig}`;
}

/**
 * cookie 有效时长：12 小时。
 *
 * 结构性安全值：服务端对每个 cookie 校验 `expiresAt - issuedAt <= cookieMaxAgeDays`，
 * 而 `cookieMaxAgeDays` 是部署方可配置的（官方 schema `z.natural().min(1).default(30)`），
 * 插件无法感知该配置。取严格小于任何合法配置最小值（1 天）的 12 小时，保证任何合法
 * 部署下签名都不会被 maxAge 校验拒绝（结构性 401）。
 */
export const COOKIE_LIFETIME_MS = 12 * 60 * 60 * 1000;

/**
 * 内存缓存 Cookie 的复用窗口：6 小时（Cookie 生命期的一半）。
 *
 * 0.3.0 起服务端每次看到新签名的无 nonce v1 Cookie 都会往 `~/.dsh/.credentials.yaml`
 * 追加一条设备记录；窗口内复用同一签名可避免刷出大量幽灵设备与 mtime 抖动循环。
 */
export const COOKIE_REUSE_WINDOW_MS = COOKIE_LIFETIME_MS / 2;

/**
 * 收到 HTTP/WS 401 后允许主动轮换 nonce 重签的冷却窗口（60 秒）。
 *
 * 用户在 DSH 0.3.0 设备列表注销插件设备后，需要作废缓存与 nonce 以恢复连接；
 * 加冷却窗可防止服务端因其他原因（如旧版 <0.1.2 或密钥不匹配）持续返回 401 时反复刷出幽灵设备。
 */
export const COOKIE_UNAUTHORIZED_COOLDOWN_MS = 60 * 1000;

export type UnauthorizedInvalidationResult = "rotated" | "already-rotated" | "throttled";

export interface DshCookieAuthOptions {
  /** DSH web 根地址（如 http://127.0.0.1:3080）。authority 取其 host:port。 */
  baseUrl: string;
  /** 读取 credentials YAML 文本；默认读真实 `<主目录>/.dsh/.credentials.yaml`。单测注入假文本。 */
  readCredentialsFile?: () => Promise<string>;
  /** 当前时间（毫秒）；默认 Date.now。单测注入固定时间以对齐签名向量。 */
  nowMs?: () => number;
  /**
   * 用户主目录（默认 os.homedir()；渲染进程无 process 全局，不得回退到 process.env）。
   * 单测注入临时目录以测试真实文件路径分支。
   */
  homedir?: () => string;
  /**
   * 凭据文件的**完整路径**覆盖（设置项 `dshCredentialsPath`）。
   * 非空时直接使用，忽略 homedir / dshHome——用于 DSH home 非默认且环境变量不可达的场景。
   */
  credentialsPath?: string;
  /**
   * DSH home 目录（DSH 官方的 `$DSH_HOME` 语义）。组合根（main.ts）经 `readDshHomeEnv()` 注入；
   * 非空时凭据路径 = `<dshHome>/.credentials.yaml`。
   */
  dshHome?: string;
}

const CREDENTIALS_RECORD_KEY = "client-connection/browser-session";
const SECRET_BYTES = 32;

/** 简易 YAML 逐行解析：提取 `records.<key>.payload.secret`（2 空格缩进层级；无第三方依赖）。 */
export function extractSecretFromYaml(yamlText: string, recordKey: string = CREDENTIALS_RECORD_KEY): Buffer {
  const lines = yamlText.split(/\r?\n/u);
  // 记录头可能是缩进的（`records:` 下的 2 空格子键），按去尾空白后相等匹配
  const recordIndex = lines.findIndex((line) => line.trim() === `${recordKey}:`);
  if (recordIndex === -1) {
    throw new DshAuthError(
      AUTH_ERROR_CODES.credentialsRecordMissing,
      `DSH credentials file has no ${recordKey} record (browser session credentials not initialized)`
    );
  }
  const recordIndent = lines[recordIndex].length - lines[recordIndex].trimStart().length;
  // 记录块结束：下一个缩进 ≤ 记录头缩进的非空行（同级记录/上层键）
  const stopAt = lines.findIndex(
    (line, i) => i > recordIndex && line.trim() !== "" && line.length - line.trimStart().length <= recordIndent
  );
  const end = stopAt === -1 ? lines.length : stopAt;
  let keyFound = false;
  let secret: string | undefined;
  for (let i = recordIndex + 1; i < end; i++) {
    const line = lines[i];
    if (/^\s+secret:\s*/u.test(line)) {
      secret = line.trim().replace(/^secret:\s*/u, "").trim();
      keyFound = true;
      break;
    }
  }
  if (!keyFound || secret === undefined || secret === "") {
    throw new DshAuthError(
      AUTH_ERROR_CODES.credentialsSecretMissing,
      `DSH credentials record ${recordKey} is missing payload.secret`
    );
  }
  if (/^["']/u.test(secret)) {
    const unquoted = secret.replace(/^(["'])(.*)\1$/u, "$2");
    if (unquoted !== secret) secret = unquoted;
  }
  const key = decodeBase64Url(secret);
  if (key.length !== SECRET_BYTES) {
    throw new DshAuthError(
      AUTH_ERROR_CODES.secretLengthInvalid,
      `DSH credentials secret has invalid length (expected ${SECRET_BYTES} bytes, got ${key.length} bytes)`
    );
  }
  return key;
}

/**
 * 读取 `$DSH_HOME` 环境变量（DSH 官方用它可以改变 home 目录，凭据随之落在 `<DSH_HOME>/.credentials.yaml`）。
 *
 * 渲染进程没有 `process` 全局，故沿 `nodeShims.ts` 的做法用 `window` 探测、
 * 拿不到就返回 undefined——这是尽力而为的兜底，不是唯一途径。
 * 用户目录经 GUI 启动时环境变量常不传递，因此另有设置项 `dshCredentialsPath` 作为确定性途径。
 *
 * **本函数保证绝不抛**（整体 try/catch）：它在插件 `onload` 路径上被调用，
 * 一旦抛出会让整个插件加载失败（onload 的 catch 只写 load-error.log 后 rethrow）。
 * 而 `window.process` 可能是宿主注入的垫片对象，其 `env` 甚至有可能是会抛的 getter——
 * 任何异常都必须吞掉并退回「没有该变量」。
 */
export function readDshHomeEnv(): string | undefined {
  try {
    if (typeof window === "undefined") return undefined;
    const g = window as unknown as Record<string, unknown>;
    const proc = g.process as { env?: Record<string, string | undefined> } | undefined;
    const value = proc?.env?.DSH_HOME;
    return typeof value === "string" && value.length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 解析凭据文件路径（**纯函数：只依赖入参，不读环境变量、不碰全局**）。
 *
 * 优先级：
 * 1. `dshHome`：DSH home 目录（DSH 官方的 `$DSH_HOME` 语义）→ `<dshHome>/.credentials.yaml`
 * 2. `<用户主目录>/.dsh/.credentials.yaml`（DSH 默认位置）
 *
 * `$DSH_HOME` 的读取刻意放在组合根（`main.ts` 经 `readDshHomeEnv()` 注入 `dshHome`），
 * 不放在这里——否则本函数的行为会随宿主进程环境漂移，注入的 homedir 会被环境变量劫持（已实测踩到）。
 *
 * 渲染进程没有 `process` 全局（nodeIntegration=false），主目录一律经 `os.homedir()` 获取
 * （Windows 上走 GetHomeDirectoryW，不依赖 process.env）。homedir 为空/异常时抛 DshAuthError，
 * 保证 `new DshCookieAuth({baseUrl})` 同步路径不裸抛 ReferenceError/TypeError。
 */
export function defaultCredentialsPath(homedir?: () => string, dshHome?: string): string {
  if (dshHome !== undefined && dshHome.length > 0) {
    return `${dshHome.replace(/[\\/]+$/u, "")}/.credentials.yaml`;
  }
  let userHome: string;
  try {
    userHome = (homedir ?? loadOs().homedir)();
  } catch (err) {
    throw new DshAuthError(AUTH_ERROR_CODES.homeUnresolved, "Cannot resolve the user home directory (DSH credentials location unknown)", err);
  }
  if (!userHome) {
    throw new DshAuthError(AUTH_ERROR_CODES.homeUnresolved, "Cannot resolve the user home directory (DSH credentials location unknown)");
  }
  return `${userHome.replace(/[\\/]+$/u, "")}/.dsh/.credentials.yaml`;
}

/**
 * DSH browser-session cookie 认证器。
 *
 * 惰性读取 + 失败自动重读 + 复用缓存：首次取 cookie 时读 credentials 文件并缓存 secret 与签名；
 * mtime 变化时重读，仅当 secret 字节真正变化（或缓存超窗 / 时钟回拨）时重新签发。
 * cookieHeader() 返回完整 `Cookie` 请求头值（`http://` 单枚；`https://` 含 origin 与 host 两枚）。
 */
export class DshCookieAuth {
  private readonly audiences: string[];
  private readonly readFile: () => Promise<string>;
  private readonly readMtime: () => Promise<number>;
  private readonly now: () => number;

  private secret: Buffer | undefined;
  private nonce: string;
  private cachedHeader: string | undefined;
  private cachedIssuedAt: number | undefined;
  private lastUnauthorizedRotationAt: number | undefined;
  private lastInvalidatedHeader: string | undefined;
  private forceRefreshOnNextRead = false;
  private fileMtimeMs: number | undefined;
  private lastReadFailed = false;
  private lastError: DshAuthError | undefined;
  private refreshInFlight: Promise<void> | undefined;

  constructor(opts: DshCookieAuthOptions) {
    this.audiences = audiencesOf(opts.baseUrl);
    this.now = opts.nowMs ?? (() => Date.now());
    this.nonce = mintCookieNonce();
    const fs = loadFs();
    if (opts.readCredentialsFile) {
      // 注入读取函数：跳过真实文件（mtime 检查退化为「读取失败才重读」）
      this.readFile = opts.readCredentialsFile;
      this.readMtime = () => Promise.resolve(0);
    } else {
      // 设置项显式路径优先（用户指定），否则按 dshHome($DSH_HOME) → <主目录>/.dsh 解析
      const override = opts.credentialsPath;
      const path = override !== undefined && override.length > 0 ? override : defaultCredentialsPath(opts.homedir, opts.dshHome);
      this.readFile = () =>
        new Promise<string>((resolve, reject) => {
          fs.readFile(path, "utf8", (err, data) => {
            if (err) {
              reject(
                new DshAuthError(
                  AUTH_ERROR_CODES.credentialsUnreadable,
                  `Cannot read DSH credentials file ${path}: ${describeUnknown(err)}`,
                  err
                )
              );
            } else {
              resolve(data ?? "");
            }
          });
        });
      this.readMtime = () =>
        new Promise<number>((resolve, reject) => {
          fs.stat(path, (err, stats) => {
            if (err || stats === undefined) {
              reject(
                new DshAuthError(
                  AUTH_ERROR_CODES.credentialsStatUnreadable,
                  `Cannot stat DSH credentials file ${path}: ${err instanceof Error ? err.message : String(err)}`,
                  err
                )
              );
            } else if (!stats.isFile()) {
              reject(
                new DshAuthError(AUTH_ERROR_CODES.credentialsNotAFile, `DSH credentials path ${path} is not a regular file`)
              );
            } else {
              resolve(stats.mtimeMs);
            }
          });
        });
    }
  }

  /** 强制重读 credentials（下一次 cookieHeader 立即用新 secret）。 */
  async refresh(): Promise<void> {
    if (this.refreshInFlight) return this.refreshInFlight;
    this.refreshInFlight = this.doRefresh();
    try {
      await this.refreshInFlight;
    } finally {
      this.refreshInFlight = undefined;
    }
  }

  private async doRefresh(): Promise<void> {
    try {
      let mtime: number;
      try {
        mtime = await this.readMtime();
      } catch {
        mtime = 0; // mtime 不可读时仍尝试读内容（内容读取的错误信息更具体）
      }
      const text = await this.readFile();
      const nextSecret = extractSecretFromYaml(text);
      const secretChanged = this.secret === undefined || !nextSecret.equals(this.secret);
      this.secret = nextSecret;
      if (secretChanged) {
        this.cachedHeader = undefined;
        this.cachedIssuedAt = undefined;
        this.lastUnauthorizedRotationAt = undefined;
        this.lastInvalidatedHeader = undefined;
      }
      this.fileMtimeMs = mtime;
      this.lastReadFailed = false;
      this.lastError = undefined;
    } catch (err) {
      this.secret = undefined;
      this.cachedHeader = undefined;
      this.cachedIssuedAt = undefined;
      this.lastReadFailed = true;
      this.lastError =
        err instanceof DshAuthError
          ? err
          : new DshAuthError(
              AUTH_ERROR_CODES.credentialsUnreadable,
              // 包一层上下文：既保留原始错误串（含 ENOENT 等可诊断线索），
              // 也保住 "credentials" 关键词（diagnose 据此归类 authFailed）
              `Cannot read DSH credentials: ${err instanceof Error ? err.message : String(err)}`,
              err
            );
      throw this.lastError; // 归一为 DshAuthError 供上层 UI 提示「DSH 凭据不可读」
    }
  }

  private async ensureSecret(): Promise<Buffer> {
    const firstLoad = this.secret === undefined;
    if (firstLoad || this.lastReadFailed || this.forceRefreshOnNextRead) {
      this.forceRefreshOnNextRead = false;
      await this.refresh();
      return this.secret as Buffer;
    }
    try {
      const mtime = await this.readMtime();
      if (mtime !== this.fileMtimeMs) await this.refresh();
    } catch {
      // mtime 检查失败：文件可能被删除/换名，重读以获得明确错误
      await this.refresh();
    }
    return this.secret as Buffer;
  }

  /** 检查当前 secret 是否仍然新鲜（mtime 未变且无失败记录）；不新鲜则自动重读。 */
  async refreshIfStale(): Promise<void> {
    if (this.secret === undefined || this.lastReadFailed) {
      await this.refresh();
      return;
    }
    try {
      const mtime = await this.readMtime();
      if (mtime !== this.fileMtimeMs) await this.refresh();
    } catch {
      await this.refresh();
    }
  }

  /**
   * 返回完整的 `Cookie` 请求头值：`dsh-auth-...=v1.<body>.<sig>`
   * （含 `Cookie:` 前缀与否由调用方决定；此处不含前缀）。
   */
  async cookieHeader(): Promise<string> {
    const secret = await this.ensureSecret();
    const issuedAt = this.now();
    if (
      this.cachedHeader !== undefined &&
      this.cachedIssuedAt !== undefined &&
      issuedAt >= this.cachedIssuedAt &&
      issuedAt - this.cachedIssuedAt < COOKIE_REUSE_WINDOW_MS
    ) {
      return this.cachedHeader;
    }
    const expiresAt = issuedAt + COOKIE_LIFETIME_MS;
    const header = this.audiences
      .map((aud) => `${cookieName(aud)}=${signCookie({ version: 1, authority: aud, issuedAt, expiresAt, nonce: this.nonce }, secret)}`)
      .join("; ");
    this.cachedHeader = header;
    this.cachedIssuedAt = issuedAt;
    return header;
  }

  /**
   * 收到服务端 401（例如设备在 DSH 设备列表被注销）时作废缓存并轮换 nonce。
   * - 若并发请求携带着已被上一次 401 作废的同一旧 Cookie，返回 `"already-rotated"`（不重复轮换，避免多刷设备）；
   * - 若冷却窗内新 Cookie 再次 401，返回 `"throttled"`（不轮换，防止持续 401 刷爆设备账本）；
   * - 否则清缓存、轮换 nonce 并强制下次重读凭据，返回 `"rotated"`。
   */
  invalidateOnUnauthorized(rejectedHeader?: string): UnauthorizedInvalidationResult {
    if (rejectedHeader !== undefined) {
      if (this.lastInvalidatedHeader !== undefined && rejectedHeader === this.lastInvalidatedHeader) {
        return "already-rotated";
      }
      if (this.cachedHeader !== undefined && rejectedHeader !== this.cachedHeader) {
        return "already-rotated";
      }
    }
    const now = this.now();
    if (
      this.lastUnauthorizedRotationAt !== undefined &&
      now >= this.lastUnauthorizedRotationAt &&
      now - this.lastUnauthorizedRotationAt < COOKIE_UNAUTHORIZED_COOLDOWN_MS
    ) {
      return "throttled";
    }
    this.lastInvalidatedHeader = rejectedHeader ?? this.cachedHeader;
    this.lastUnauthorizedRotationAt = now;
    this.nonce = mintCookieNonce();
    this.cachedHeader = undefined;
    this.cachedIssuedAt = undefined;
    this.fileMtimeMs = undefined;
    this.forceRefreshOnNextRead = true;
    return "rotated";
  }

  /** 上一次刷新失败的错误（未失败过为 undefined），供上层 UI 提示「DSH 凭据不可读」。 */
  get lastFailure(): DshAuthError | undefined {
    return this.lastError;
  }
}
