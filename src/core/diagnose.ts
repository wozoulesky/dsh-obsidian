/**
 * 连接失败的归类与处置提示（纯函数 + 一次探测，无 DOM / 无 obsidian 依赖）。
 *
 * 存在理由：`HTTP 401 for http://127.0.0.1:3080/api/session/list`、`connect ECONNREFUSED` 这类
 * 原始错误串对用户没有任何可操作性——而竞品调研显示「DSH 版本兼容」是这一族的共性痛点
 * （头部插件专门把版本兼容表写进 README 首页）。这里把底层错误串收敛到有限的几种成因，
 * 每种成因对应一句可执行提示；UI（设置面板「诊断连接」按钮、状态栏）只负责取词与展示。
 *
 * 归类顺序刻意从「连接层」到「应用层」：先看socket/DNS/超时，再看 HTTP 状态码，最后看凭据错误。
 */
import type { RpcResult } from "../transport/types";
import { cookieName } from "../transport/auth";
import { describeUnknown } from "../utils/describe";
import { clearTimer, setTimer } from "../utils/timers";

/** 渲染进程无 `process` 全局（见 transport/auth.ts 头注释）：Node builtins 一律走 require shim。 */
declare function require(module: string): unknown;

export type DshFailureKind =
  /** 端口拒绝连接：DSH 没在跑（最常见）。 */
  | "notRunning"
  /** 域名/主机解析不了：地址填错。 */
  | "unreachable"
  /** 连上了但无响应：进程卡住或端口被别的服务占用。 */
  | "notResponding"
  /** HTTPS 证书校验失败：自签/mkcert 未配置根 CA 或证书 SAN 不包含目标主机/IP。 */
  | "tlsFailed"
  /** 用户指定的自定义 CA 证书文件不存在、不可读或内容无效。 */
  | "caInvalid"
  /** HTTP 404：本机 DSH 过旧，没有该 API（版本兼容问题）。 */
  | "versionMismatch"
  /** HTTP 401/403 或凭据文件不可读：认证不可用。 */
  | "authFailed"
  /** 归类不了：保留原始错误串，不编造结论。 */
  | "unknown";

const HINT_KEYS: Record<DshFailureKind, string | null> = {
  notRunning: "diag.notRunning",
  unreachable: "diag.unreachable",
  notResponding: "diag.notResponding",
  tlsFailed: "diag.tlsFailed",
  caInvalid: "diag.caInvalid",
  versionMismatch: "diag.versionMismatch",
  authFailed: "diag.authFailed",
  unknown: null,
};

const TLS_CERT_ERROR_CODE_REGEX =
  /\b(?:DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT(?:_LOCALLY)?|CERT_HAS_EXPIRED|CERT_NOT_YET_VALID|ERR_TLS_CERT_ALTNAME_INVALID|CERT_UNTRUSTED|INVALID_CA)\b/;

const TLS_CERT_PHRASE_REGEX =
  /self[- ]signed certificate|unable to verify the first certificate|unable to get local issuer certificate|certificate has expired|certificate is not yet valid|Hostname\/IP does not match certificate/i;

/**
 * 把底层错误串归类为可诊断的失败种类。
 *
 * **code-first**：底层错误现在带稳定错误码（`auth/*`、`transport/*`），优先按码判类。
 * 以前只靠 message 关键词（`/凭据|credentials/i`），而文案会随 i18n 改动（中文兜底已改英文），
 * 靠猜词随时可能悄悄降级成 unknown —— 码是契约，文案不是。
 * 关键词匹配保留为兜底：历史日志、服务端原文、第三方错误仍没有码。
 */
export function classifyDshFailure(message: string): DshFailureKind {
  // 0) 配置错误码先判（自定义 CA 文件不可用 / 非法 URL 格式）
  if (/\btransport\/ca-(?:unreadable|invalid)\b/.test(message)) return "caInvalid";
  if (/\bauth\/base-url-/.test(message)) return "unreachable";

  // 1) errno / TLS / HTTP 状态最具体，先判（`transport/http-status: HTTP 401` 要靠这里细分）
  if (/ECONNREFUSED/.test(message)) return "notRunning";
  if (/\bENOTFOUND\b|EAI_AGAIN|getaddrinfo/i.test(message)) return "unreachable";
  if (/ETIMEDOUT|timeout after|timed out|Timeout/i.test(message)) return "notResponding";
  if (TLS_CERT_ERROR_CODE_REGEX.test(message) || TLS_CERT_PHRASE_REGEX.test(message)) return "tlsFailed";
  if (/HTTP\s*404/.test(message)) return "versionMismatch";
  if (/HTTP\s*(401|403)/.test(message)) return "authFailed";

  // 2) 稳定错误码（不依赖任何文案措辞）
  if (/\bauth\//.test(message)) return "authFailed";

  // 3) 文案兜底（历史中文文案仍可能出现在日志里）
  if (/凭据|credentials/i.test(message)) return "authFailed";
  return "unknown";
}

/** 归类 → i18n 提示键；`unknown` 返回 null（调用方保留原始错误，不显示编造的结论）。 */
export function failureHintKey(kind: DshFailureKind): string | null {
  return HINT_KEYS[kind];
}

/** 一步到位：错误串 → i18n 提示键。 */
export function failureHintKeyFor(message: string): string | null {
  return failureHintKey(classifyDshFailure(message));
}

/** 探测结果：成功，或失败（原始详情 + 可选的归类提示键）。 */
export type DshProbeOutcome =
  | { ok: true }
  | { ok: false; detail: string; kind: DshFailureKind; hintKey: string | null };

/**
 * 用一次 `session.list` 探测三件事：**可达 / 认证可用 / 版本契约匹配**。
 *
 * 为什么用 list 而不是更轻的探针：它同时穿过认证（自签 cookie）与 RPC 信封两层，
 * 是插件每次启动都会走的真实路径——探测通过即代表核心链路可用。
 * 两种失败形态都要接：`RpcResult.ok === false`（服务端明确拒绝，如 404 路由缺失 → 归类为版本问题）
 * 与抛错（连接层失败 / 凭据不可读）。
 */
export async function probeDshConnection(list: () => Promise<RpcResult<unknown>>): Promise<DshProbeOutcome> {
  try {
    const result = await list();
    if (result.ok) return { ok: true };
    const detail = `${result.error.code}: ${result.error.message}`;
    const kind = classifyDshFailure(detail);
    return { ok: false, detail, kind, hintKey: failureHintKey(kind) };
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
    const detail = typeof code === "string" && code.length > 0 && !raw.includes(code) ? `${code}: ${raw}` : raw;
    const kind = classifyDshFailure(detail);
    return { ok: false, detail, kind, hintKey: failureHintKey(kind) };
  }
}

/* ---- 端口自动探测 ---- */

/**
 * DSH 的两个**静态**入口端口（只覆盖旧版桌面端与 CLI 默认值）：
 * - `DSH_DESKTOP_URL`：< 0.2.1 的桌面 App 固定 19387（`--port 19387`）。
 *   **0.2.1+ 已改为 `--port 0`（系统随机分配，实测 56516）**，所以这个地址在新版上必然连不上，
 *   只作为零成本的静态候选保留；真实端口靠 `discoverDshUrls()` 发现。
 * - `DSH_CLI_URL`：`dsh --profile web` 默认 3080（`dsh-web-app` 的 `port ?? 3080`），CLI 仍然适用。
 *
 * 事实来源与核查记录：docs/audit-2026-10-17-port.md（0.2.1 动态端口）第 3、6、7 节；
 * 旧结论（「桌面 App 固定 19387」）来自 docs/dsh-0.2-compat-audit-2026-10-01.md 第 5 节，已被证伪。
 * 顺序即优先级——两个都活着时选桌面端口。
 */
export const DSH_DESKTOP_URL = "http://127.0.0.1:19387";
export const DSH_CLI_URL = "http://127.0.0.1:3080";

/** 端口反解区间（含两端；无 off-by-one，1024 与 65535 都参与）。 */
export const DSH_PORT_RANGE_FIRST = 1024;
export const DSH_PORT_RANGE_LAST = 65535;
/** 各平台默认临时端口段；macOS/Windows 为 `49152–65535`，Linux 为 `32768–60999`。 */
const EPHEMERAL_RANGE_DEFAULT_FIRST = 49152;
const EPHEMERAL_RANGE_LINUX_FIRST = 32768;
const EPHEMERAL_RANGE_LINUX_LAST = 60999;
const DEFAULT_MAX_SCAN_MS = 2500;
const POOL_CONCURRENCY = 256;
const SCAN_TIMEOUT_MS = 80;
const FINGERPRINT_TIMEOUT_MS = 500;
const DEFAULT_PROC_NET_TCP_PATHS = ["/proc/net/tcp", "/proc/net/tcp6"];
const PROC_TCP_LOOPBACK_ADDRS = new Set([
  "0100007F", // 127.0.0.1
  "00000000", // 0.0.0.0
  "00000000000000000000000001000000", // ::1 (LE)
  "00000000000000000000000000000000", // ::
  "0000000000000000FFFF00000100007F", // ::ffff:127.0.0.1 (LE)
]);

/** Chromium Cookie 库里的 cookie 名前缀（`dsh-auth-` + base64url(sha256(authority))）。 */
const AUTH_COOKIE_PREFIX = "dsh-auth-";
/** 43 字符 = base64url(32 字节 sha256) 的固定长度。 */
const AUTH_COOKIE_HASH_LEN = 43;

/**
 * 端口 → cookie 名（`127.0.0.1:<port>` 的 authority）。
 *
 * 刻意**复用** `transport/auth.ts` 的 `cookieName`，而不是在这里复刻哈希：
 * 两处一旦漂移，反解就会永远 0 命中且极难发现。测试里另有一条「与 auth.ts 一致」的防漂移用例。
 */
export function cookieNameForPort(port: number): string {
  return cookieName(`127.0.0.1:${port}`);
}

/** 端口是否在合法反解区间内。 */
function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= DSH_PORT_RANGE_FIRST && port <= DSH_PORT_RANGE_LAST;
}

/** 从原始字节里抽出所有形如 `dsh-auth-<43 字符>` 的 cookie 名（纯字节扫描，不需要 SQLite）。 */
function authCookieTokensIn(buffer: Buffer): Set<string> {
  const tokens = new Set<string>();
  if (buffer.length === 0) return tokens;
  // latin1 是字节一一映射，ASCII cookie 名无损；避免 utf8 解码把二进制段落丢弃。
  const text = buffer.toString("latin1");
  let index = text.indexOf(AUTH_COOKIE_PREFIX);
  while (index !== -1) {
    const start = index + AUTH_COOKIE_PREFIX.length;
    const token = text.slice(start, start + AUTH_COOKIE_HASH_LEN);
    if (token.length === AUTH_COOKIE_HASH_LEN && /^[A-Za-z0-9_-]+$/u.test(token)) tokens.add(token);
    index = text.indexOf(AUTH_COOKIE_PREFIX, index + 1);
  }
  return tokens;
}

/**
 * 在 Cookie 库原始字节里反解出端口（升序、去重、稳定）。
 *
 * 原理：cookie 名只依赖 authority，所以对端口段每个端口算一次 cookie 名再查表即可。
 * 无需 SQLite 依赖——直接读文件原始字节做子串匹配（审计 §7.3 实测可行）。
 * `ports` 可限定反解范围（单测/加速用），默认全段 1024–65535。
 * 结果含**历史端口**（每重启一次就多一行 cookie，旧行不会被删），调用方必须逐个真实验证。
 */
export function portsFromCookieBuffer(buffer: Buffer, ports?: number[]): number[] {
  const tokens = authCookieTokensIn(buffer);
  if (tokens.size === 0) return [];
  const candidates = ports ?? null;
  if (candidates) {
    const present = candidates.filter((port) => isValidPort(port) && tokens.has(cookieNameForPort(port).slice(AUTH_COOKIE_PREFIX.length)));
    return Array.from(new Set(present)).sort((a, b) => a - b);
  }
  // 全段反解：命中全部 token 就提前收敛（常见 1–3 个 token，可少算一半哈希）。
  const found: number[] = [];
  for (let port = DSH_PORT_RANGE_FIRST; port <= DSH_PORT_RANGE_LAST; port++) {
    if (tokens.has(cookieNameForPort(port).slice(AUTH_COOKIE_PREFIX.length))) {
      found.push(port);
      if (found.length === tokens.size) break;
    }
  }
  return found;
}

/* ---- 运行环境垫片（渲染进程 / 裸 Node 都必须可用；全部延迟加载并吞异常） ---- */

interface FsLike {
  readFile(path: string, cb: (err: unknown, data?: Buffer) => void): void;
}
interface OsLike {
  homedir(): string;
  platform(): string;
}
interface NetSocketLike {
  setTimeout(ms: number, cb: () => void): void;
  on(event: string, cb: () => void): void;
  destroy(): void;
}
interface NetLike {
  connect(options: { host: string; port: number }): NetSocketLike;
}
interface HttpIncomingMessageLike {
  statusCode?: number;
  headers: Record<string, string | string[] | undefined>;
  resume(): void;
}
interface HttpClientRequestLike {
  on(event: string, cb: () => void): void;
  destroy(): void;
  end(): void;
}
interface HttpLike {
  request(
    options: { host: string; port: number; path: string; method: string },
    cb: (res: HttpIncomingMessageLike) => void
  ): HttpClientRequestLike;
}

function loadModule<T>(name: string): T | null {
  try {
    return require(name) as T;
  } catch {
    return null;
  }
}

/** 默认 readFile：回调式 `fs.readFile`（与 auth.ts 同一套 require 约定，不引入新依赖）。 */
function defaultReadFile(path: string): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const fs = loadModule<FsLike>("fs");
    if (!fs) {
      reject(new Error("fs unavailable"));
      return;
    }
    fs.readFile(path, (err, data) => {
      if (err) reject(err instanceof Error ? err : new Error(describeUnknown(err)));
      else resolve(data ?? Buffer.alloc(0));
    });
  });
}

/**
 * 各平台 Chromium Cookie 库路径（按命中概率排序）。
 *
 * Electron 新版把 cookie 存在 `Network/Cookies` 子目录，旧版在根目录，两处都试。
 * 不用 `process.env`：渲染进程没有 `process` 全局（见 auth.ts 头注释），
 * Windows 走 `os.homedir()` + `AppData/Roaming` 推断。
 */
export function defaultCookieFilePaths(): string[] {
  const os = loadModule<OsLike>("os");
  if (!os) return [];
  let home: string;
  let platform: string;
  try {
    home = os.homedir();
    platform = os.platform();
  } catch {
    return [];
  }
  if (!home) return [];
  const app = "@deepseek-ai/dsh-desktop";
  if (platform === "darwin") {
    const base = `${home}/Library/Application Support/${app}`;
    return [`${base}/Cookies`, `${base}/Network/Cookies`];
  }
  if (platform === "win32") {
    const base = `${home}/AppData/Roaming/${app}`;
    return [`${base}/Network/Cookies`, `${base}/Cookies`];
  }
  const base = `${home}/.config/${app}`;
  return [`${base}/Cookies`, `${base}/Network/Cookies`];
}

/**
 * 单个端口的 TCP 连通性探测（只 connect，不发任何数据）。
 * @returns true = 有人监听；false/抛错 = 没人监听。
 */
function probePort(port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const net = loadModule<NetLike>("net");
    if (!net) {
      resolve(false);
      return;
    }
    let settled = false;
    const done = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {
        /* 尽力而为 */
      }
      resolve(ok);
    };
    let socket: NetSocketLike;
    try {
      socket = net.connect({ host: "127.0.0.1", port });
    } catch {
      resolve(false);
      return;
    }
    socket.on("connect", () => done(true));
    socket.on("error", () => done(false));
    socket.setTimeout(SCAN_TIMEOUT_MS, () => done(false));
  });
}

function resolvePlatform(platform?: string): string {
  if (platform) return platform;
  const os = loadModule<OsLike>("os");
  if (!os) return "darwin";
  try {
    return os.platform() || "darwin";
  } catch {
    return "darwin";
  }
}

/**
 * 按平台返回系统默认临时端口段（ephemeral range）。
 * Linux 为 `32768–60999`；macOS / Windows 为 `49152–65535`。
 */
export function defaultEphemeralRange(platform?: string): { first: number; last: number } {
  if (resolvePlatform(platform) === "linux") {
    return { first: EPHEMERAL_RANGE_LINUX_FIRST, last: EPHEMERAL_RANGE_LINUX_LAST };
  }
  return { first: EPHEMERAL_RANGE_DEFAULT_FIRST, last: DSH_PORT_RANGE_LAST };
}

/**
 * 从 Linux `/proc/net/tcp` 或 `/proc/net/tcp6` 内容中解析监听在回环/通配地址上的合法端口（降序、去重）。
 * 只保留 `st === "0A"`（`TCP_LISTEN`），忽略非监听连接、非回环地址及 `<1024` 特权端口。
 */
export function portsFromProcNetTcp(content: string): number[] {
  const ports = new Set<number>();
  for (const line of content.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const cols = trimmed.split(/\s+/u);
    if (cols.length < 4) continue;
    if (cols[3].toUpperCase() !== "0A") continue;
    const localParts = cols[1].split(":");
    if (localParts.length !== 2) continue;
    const [addrHex, portHex] = localParts;
    if (!PROC_TCP_LOOPBACK_ADDRS.has(addrHex.toUpperCase())) continue;
    if (!/^[0-9A-Fa-f]{1,4}$/u.test(portHex)) continue;
    const port = Number.parseInt(portHex, 16);
    if (isValidPort(port)) ports.add(port);
  }
  return Array.from(ports).sort((a, b) => b - a);
}

/**
 * 用零凭据 `HEAD /` 验证本地端口是否为 DSH 服务。
 *
 * DSH 鉴权中间件对未认证请求固定返回 `401` + `Cache-Control: no-store`，
 * 借此在无需 Cookie 的情况下排除同机其他本地 HTTP 服务。绝不抛错。
 */
export function fingerprintDshPort(port: number, opts?: { timeoutMs?: number }): Promise<boolean> {
  if (!isValidPort(port)) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const http = loadModule<HttpLike>("http");
    if (!http) {
      resolve(false);
      return;
    }
    const timeoutMs = opts?.timeoutMs ?? FINGERPRINT_TIMEOUT_MS;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let req: HttpClientRequestLike | null = null;
    const done = (match: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimer(timer);
      timer = null;
      try {
        req?.destroy();
      } catch {
        /* 尽力而为 */
      }
      resolve(match);
    };
    timer = setTimer(() => done(false), timeoutMs);
    try {
      req = http.request({ host: "127.0.0.1", port, path: "/", method: "HEAD" }, (res) => {
        try {
          res.resume();
        } catch {
          /* 尽力而为 */
        }
        const cacheControl = String(res.headers["cache-control"] ?? "").toLowerCase();
        done(res.statusCode === 401 && cacheControl.includes("no-store"));
      });
      req.on("error", () => done(false));
      req.end();
    } catch {
      done(false);
    }
  });
}

/**
 * 滑动窗口并发扫描临时端口段，返回**有人监听**的端口（降序）。
 *
 * 256 个 worker 各自拉取下一个端口：`ECONNREFUSED` 立即释放槽位继续推进，
 * 避免固定分批等待个别挂起端口。
 */
async function defaultScanPorts(
  first: number,
  last: number,
  shouldStop?: () => boolean,
  listening: number[] = []
): Promise<number[]> {
  if (first > last) return listening;
  let next = first;
  const workerCount = Math.min(POOL_CONCURRENCY, last - first + 1);
  const worker = async (): Promise<void> => {
    while (next <= last && !shouldStop?.()) {
      const port = next++;
      if (await probePort(port)) {
        listening.push(port);
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return listening.sort((a, b) => b - a);
}

export interface DiscoverDshUrlsOptions {
  /** Cookie 库路径（默认各平台标准路径）；传 `[]` 表示不读文件。 */
  cookieFilePaths?: string[];
  /** 是否允许 TCP 扫描兜底（默认 false：只该在失败路径/诊断按钮里开）。 */
  scan?: boolean;
  /** 注入的读文件实现（单测用）；默认 `fs.readFile`。 */
  readFile?: (path: string) => Promise<Buffer>;
  /** 注入的时钟（单测用）；用于把前序探测耗时计入总预算。 */
  now?: () => number;
  /**
   * 整个发现流程（前序文件读 + 扫描）的总时长上限，默认 2500 ms。
   * 已花掉的时间会从扫描预算里扣掉；超时即放弃扫描并返回已有结果，绝不拖挂插件。
   */
  maxScanMs?: number;
  /** 注入的扫描实现（单测用）；默认纯 `net` 滑动窗口扫描。 */
  scanPorts?: () => Promise<number[]>;
  /** 扫描端口区间（默认按平台取临时端口段）。 */
  scanRange?: { first: number; last: number };
  /** 平台覆盖值（单测用，如 `"linux"` / `"darwin"` / `"win32"`）；默认 `os.platform()`。 */
  platform?: string;
  /** Linux `/proc/net/tcp` 路径列表（单测用）；默认 `["/proc/net/tcp", "/proc/net/tcp6"]`。 */
  procNetTcpPaths?: string[];
  /** 注入的端口指纹校验函数（单测用）；默认 `fingerprintDshPort`。 */
  fingerprintPort?: (port: number) => Promise<boolean>;
}

/**
 * 发现桌面端 DSH 的真实端口（DSH 0.2.1+ 用 `--port 0`，端口每次启动都变；0.2.2+ 不再向 Cookie 写端口）。
 *
 * 分级（零外部命令）：
 * - **Linux `/proc/net/tcp` + `/proc/net/tcp6`**：直接读内核监听表 + `HEAD /` 401 指纹过滤，命中后跳过 Cookie 与扫描。
 * - **Cookie 库（0.2.1 向后兼容）**：纯文件字节扫描反解 `dsh-auth-*`；命中后跳过扫描。
 * - **滑动窗口 TCP 扫描（兜底，需 `scan: true`）**：256 并发扫平台临时端口段，并用 `HEAD /` 401 指纹过滤非 DSH 端口，受 `maxScanMs` 封顶。
 *
 * 任何 IO/平台/网络异常都吞掉，绝不抛。
 *
 * @returns 按优先级降序排列的候选 URL，失败返回 `[]`。
 *          不含静态 19387/3080——那两个由 `candidateDshUrls` 提供，调用方合并后需去重。
 */
export async function discoverDshUrls(opts: DiscoverDshUrlsOptions = {}): Promise<string[]> {
  try {
    const ports = await discoverDshPorts(opts);
    return ports.map((port) => `http://127.0.0.1:${port}`);
  } catch {
    // 诊断是尽力而为：任何意外都退化成「没发现」，绝不把插件加载拖挂。
    return [];
  }
}

function makeFingerprintFn(
  custom: ((port: number) => Promise<boolean>) | undefined,
  budgetMs: number
): (port: number) => Promise<boolean> {
  if (custom) return custom;
  const timeoutMs = Math.max(1, Math.min(FINGERPRINT_TIMEOUT_MS, budgetMs));
  return (port: number) => fingerprintDshPort(port, { timeoutMs });
}

/** 并发执行 DSH 指纹过滤，在 `budgetMs` 预算内实时收集命中端口（超时即返回已匹配部分，降序、去重）。 */
async function filterPortsByFingerprint(
  ports: number[],
  fingerprint: (port: number) => Promise<boolean>,
  budgetMs: number
): Promise<number[]> {
  if (budgetMs <= 0) return [];
  const candidates = Array.from(new Set(ports.filter(isValidPort))).sort((a, b) => b - a);
  if (candidates.length === 0) return [];

  const matched: number[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  const checks = Promise.all(
    candidates.map((port) =>
      Promise.resolve()
        .then(() => fingerprint(port))
        .then(
          (ok) => {
            if (ok === true) matched.push(port);
          },
          () => {
            /* 单个端口指纹失败不影响其他候选 */
          }
        )
    )
  );
  const timeout = new Promise<void>((resolve) => {
    timer = setTimer(resolve, budgetMs);
  });
  try {
    await Promise.race([checks, timeout]);
  } finally {
    clearTimer(timer);
  }
  return matched.slice().sort((a, b) => b - a);
}

async function discoverProcNetTcpPorts(
  opts: DiscoverDshUrlsOptions,
  platform: string,
  readFile: (path: string) => Promise<Buffer>,
  remainingBudget: () => number
): Promise<number[]> {
  const shouldCheck =
    opts.procNetTcpPaths !== undefined ||
    (platform === "linux" && (opts.platform === "linux" || opts.readFile === undefined));
  if (!shouldCheck) return [];
  const procPaths = opts.procNetTcpPaths ?? DEFAULT_PROC_NET_TCP_PATHS;
  const rawPorts = new Set<number>();
  for (const path of procPaths) {
    try {
      const buffer = await readFile(path);
      for (const port of portsFromProcNetTcp(buffer.toString("utf8"))) {
        rawPorts.add(port);
      }
    } catch {
      // 文件不存在或无权限 → 换下一条路径，不抛
    }
  }
  if (rawPorts.size === 0) return [];
  const remaining = remainingBudget();
  const fingerprint = makeFingerprintFn(opts.fingerprintPort, remaining);
  return filterPortsByFingerprint(Array.from(rawPorts), fingerprint, remaining);
}

async function discoverCookiePorts(
  opts: DiscoverDshUrlsOptions,
  readFile: (path: string) => Promise<Buffer>
): Promise<number[]> {
  const found = new Set<number>();
  const paths = opts.cookieFilePaths ?? defaultCookieFilePaths();
  for (const path of paths) {
    try {
      const buffer = await readFile(path);
      for (const port of portsFromCookieBuffer(buffer)) found.add(port);
      if (found.size > 0) break; // 命中即停：多平台路径只是备选，不必全读
    } catch {
      // 文件不存在（CLI 场景 / 用户清了 cookie / 平台不同）→ 换下一条路径，不抛
    }
  }
  return Array.from(found).sort((a, b) => b - a);
}

/** 端口发现主体（与 URL 拼装分离，便于单测与复用）。 */
async function discoverDshPorts(opts: DiscoverDshUrlsOptions): Promise<number[]> {
  const now = opts.now ?? Date.now;
  const startedAt = now();
  const readFile = opts.readFile ?? defaultReadFile;
  const platform = resolvePlatform(opts.platform);
  const maxScanMs = opts.maxScanMs ?? DEFAULT_MAX_SCAN_MS;
  const remainingBudget = (): number => Math.max(0, maxScanMs - (now() - startedAt));

  const procPorts = await discoverProcNetTcpPorts(opts, platform, readFile, remainingBudget);
  if (procPorts.length > 0) return procPorts;

  const cookiePorts = await discoverCookiePorts(opts, readFile);
  if (cookiePorts.length > 0) return cookiePorts; // 已有精确结果，不浪费扫描时间
  if (opts.scan !== true) return [];

  // 总预算含前序读取与指纹过滤：若启用真实扫描，预留部分预算给最终指纹验证，避免扫满超时后零预算丢弃已命中端口。
  const limit = remainingBudget();
  const fingerprintReserve =
    opts.scanPorts === undefined && limit > 1 ? Math.min(200, Math.floor(limit * 0.3)) : 0;
  const scanBudget = fingerprintReserve > 0 ? Math.max(1, limit - fingerprintReserve) : limit;
  const scanned = await scanWithBudget(opts, scanBudget, platform, now);
  const validScanned = Array.from(new Set(scanned.filter(isValidPort))).sort((a, b) => b - a);
  if (validScanned.length === 0) return [];

  // 兼容仅注入 mock scanPorts 而不传 fingerprintPort 的既有单测；生产路径必跑指纹校验。
  if (opts.scanPorts !== undefined && opts.fingerprintPort === undefined) {
    return validScanned;
  }
  // 真实扫描若因回环高并发 ECONNREFUSED 轻微超期导致 remainingBudget() 归零，仍保底兑现已预留的指纹预算。
  const fingerprintBudget = Math.max(remainingBudget(), fingerprintReserve);
  const fingerprint = makeFingerprintFn(opts.fingerprintPort, fingerprintBudget);
  return filterPortsByFingerprint(validScanned, fingerprint, fingerprintBudget);
}

/** 在 `limit` 毫秒预算内跑扫描；超时返回截止前已发现的监听端口并停止继续探测，抛错降级为空。 */
async function scanWithBudget(
  opts: DiscoverDshUrlsOptions,
  limit: number,
  platform: string,
  now: () => number
): Promise<number[]> {
  if (limit <= 0) return [];
  let stopped = false;
  const scanDeadline = now() + limit;
  const range = opts.scanRange ?? defaultEphemeralRange(platform);
  const partialListening: number[] = [];
  const runner =
    opts.scanPorts ??
    (() => defaultScanPorts(range.first, range.last, () => stopped || now() >= scanDeadline, partialListening));
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<number[]>((resolve) => {
    timer = setTimer(() => {
      stopped = true;
      resolve(partialListening.slice().sort((a, b) => b - a));
    }, limit);
  });
  try {
    const scanned = await Promise.race([Promise.resolve().then(runner), timeout]);
    stopped = true;
    return Array.isArray(scanned) ? scanned : [];
  } catch {
    stopped = true;
    return [];
  } finally {
    clearTimer(timer);
  }
}

/** 归一化为 `URL.href`（`http://127.0.0.1:3080` → `http://127.0.0.1:3080/`）；非法地址返回 null。 */
function hrefOf(url: string): string | null {
  try {
    return new URL(url).href;
  } catch {
    return null;
  }
}

/**
 * 给出「配置地址之外」的候选探测地址，按优先级排列（桌面优先）。
 *
 * 只在配置地址指向 loopback 时才给候选——19387/3080 只对 loopback 成立，远端地址不该被本地端口顶掉。
 * 非法地址或非 loopback 一律返回空数组（不猜）。
 * `localhost` 也算 loopback：DSH 只绑 127.0.0.1，而 macOS 上 `localhost` 可能先解析到 ::1，
 * 此时探测 `127.0.0.1:3080` 正好把这种「地址写法导致的连不上」一起修掉。
 */
/**
 * 两个 DSH 地址是否指向同一入口（按 `URL.href` 归一化，容忍结尾斜杠差异）。
 *
 * 换端口自愈里用它跳过「就是当前这个连不上的地址」——否则发现结果会把当前地址
 * 又选一遍，自愈空转。非法地址退化为字符串比较（不抛错：地址来自用户设置/落盘文件）。
 */
export function sameUrl(a: string, b: string): boolean {
  const norm = (u: string): string => {
    try {
      return new URL(u).href;
    } catch {
      return u;
    }
  };
  return norm(a) === norm(b);
}

export function isValidHttpUrl(url: string): boolean {
  if (/[?#]/u.test(url)) return false;
  try {
    const parsed = new URL(url);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.username === "" &&
      parsed.password === "" &&
      parsed.search === "" &&
      parsed.hash === ""
    );
  } catch {
    return false;
  }
}

/**
 * 地址是否指向本机。`localhost` 也算（macOS 上可能先解析到 ::1，但插件探测的是 127.0.0.1）。
 *
 * 用途：**本机端口发现只对 loopback 成立**。用户若刻意配了远端 DSH，
 * 绝不能用本机随机端口把它顶掉。
 */
export function isLoopbackUrl(url: string): boolean {
  let hostname: string;
  try {
    hostname = new URL(url).hostname;
  } catch {
    return false;
  }
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]";
}

/**
 * 是否允许对当前配置地址执行本机 HTTP 端口自动发现（19387 / 3080 / 临时端口段）。
 *
 * 必须同时满足：
 * 1. 地址本身是合法 URL（无 query/hash）；
 * 2. 主机为本机回环（127.0.0.1 / localhost / [::1]）；
 * 3. 协议明确为明文 `http:` —— 用户手动配置 `https://127.0.0.1:<port>` 时，
 *    绝不能因证书校验失败或服务暂未就绪而静默降级/改写到另一个本机 `http://` 实例。
 */
export function canDiscoverLocalHttpUrl(url: string): boolean {
  if (!isValidHttpUrl(url) || !isLoopbackUrl(url)) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" && parsed.pathname === "/";
  } catch {
    return false;
  }
}

export function candidateDshUrls(configuredUrl: string): string[] {
  // 复用 canDiscoverLocalHttpUrl：仅对合法明文 http 回环入口提供本地候选，HTTPS 回环不降级
  if (!canDiscoverLocalHttpUrl(configuredUrl)) return [];
  const configured = hrefOf(configuredUrl);
  return [DSH_DESKTOP_URL, DSH_CLI_URL].filter((url) => hrefOf(url) !== configured);
}

/**
 * 并发探测全部候选，返回**优先级最高**的可用地址；都不行返回 null。
 *
 * 并发（而不是逐个串行）是为了给 onload 路径的最坏耗时封顶：串行 N 个候选最坏 N × 超时，
 * 并发只等于 1 × 超时。代价是「第一个就通」时多探一次——本地回环上可忽略。
 * `probe` 抛错一律视为不可用：探测是尽力而为，绝不能把插件加载拖挂。
 */
export async function firstReachableDshUrl(
  candidates: string[],
  probe: (url: string) => Promise<boolean>
): Promise<string | null> {
  if (candidates.length === 0) return null;
  const results = await Promise.all(
    candidates.map((url) =>
      probe(url).then(
        (ok) => ok === true,
        () => false
      )
    )
  );
  const index = results.findIndex(Boolean);
  return index === -1 ? null : candidates[index];
}

/** Node 网络层 / TLS 错误码白名单（未包装成 TransportFailure 时的底层 socket/TLS 错误）。 */
const NODE_NETWORK_ERRNOS = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "CERT_UNTRUSTED",
  "INVALID_CA",
]);

/**
 * 仅对传输层/认证层故障提取诊断提示键；服务端业务自由文本（如 "Missing API credentials for provider openai"
 * 或 "tool call timed out"）绝不误套本地 DSH 凭据/断连建议。
 */
function actionFailureHintKey(err: unknown, raw: string): string | null {
  const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
  if (typeof code === "string" && code.length > 0) {
    if (code.startsWith("auth/") || code.startsWith("transport/") || NODE_NETWORK_ERRNOS.has(code)) {
      return failureHintKeyFor(`${code}: ${raw}`);
    }
    return null;
  }
  // 无结构化 code 时，只匹配强传输/TLS/鉴权契约特征（errno / TLS 错误码与短语 / HTTP 状态 / 显式 auth/ 或 transport/ 码 / 传输超时前缀），
  // 跳过宽泛的自由文本关键词（如 credentials / timed out）。
  if (/\btransport\/ca-(?:unreadable|invalid)\b/.test(raw)) return failureHintKey("caInvalid");
  if (/\bauth\/base-url-/.test(raw)) return failureHintKey("unreachable");
  if (/ECONNREFUSED/.test(raw)) return failureHintKey("notRunning");
  if (/\bENOTFOUND\b|EAI_AGAIN|getaddrinfo/i.test(raw)) return failureHintKey("unreachable");
  if (/ETIMEDOUT|timeout after|\btransport\/timeout\b/i.test(raw)) return failureHintKey("notResponding");
  if (TLS_CERT_ERROR_CODE_REGEX.test(raw) || TLS_CERT_PHRASE_REGEX.test(raw)) return failureHintKey("tlsFailed");
  if (/HTTP\s*404/.test(raw)) return failureHintKey("versionMismatch");
  if (/HTTP\s*(401|403)|\bauth\//.test(raw)) return failureHintKey("authFailed");
  return null;
}

/**
 * 把操作异常格式化为可读提示：已知连接/鉴权/版本故障附加对应 `diag.*` 处置建议，
 * 业务错误与未知错误只保留原始错误消息，不编造或误套连接诊断结论。
 */
export function formatDshActionError(
  actionKey: string,
  err: unknown,
  t: (key: string, params?: Record<string, string | number>) => string
): string {
  const raw = describeUnknown(err);
  const hintKey = actionFailureHintKey(err, raw);
  const message = hintKey ? `${t(hintKey)} (${raw})` : raw;
  return t(actionKey, { message });
}
