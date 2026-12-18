/**
 * HTTPS / WSS 自定义 CA 根证书加载、校验与 Agent 缓存（适配 Issue #7）。
 *
 * 运行约束与 `auth.ts` 一致：
 * - Obsidian 渲染进程无 `process` 全局（nodeIntegration=false），本文件绝不出现裸 `process` 引用；
 *   Node 内置模块一律经 `require(...)` 延迟加载，环境变量通过 `window.process?.env` 读取。
 * - 严格只读、零 `child_process`。
 * - **仅当目标 URL 为 `https:` / `wss:` 时才读取磁盘**；普通 `http:` / `ws:` 绝不碰文件系统。
 * - 自定义 CA 通过无参 `tls.createSecureContext()` + `context.addCACert()` **增量追加**到运行时完整默认信任库
 *   （内置根 + 系统根 + 启动期 `$NODE_EXTRA_CA_CERTS`，兼容尚无 `tls.getCACertificates` 的旧版 Node/Electron），
 *   仅在底层 `addCACert` 不可用时才回退到 `tls.getCACertificates("default") ?? tls.rootCertificates` 证书数组，
 *   尽量避免替换默认信任库；同时复用按文件 `mtimeMs` 缓存的专用 `https.Agent`，并在重载或停用时等待在途请求结束后再回收旧 Agent。
 */

import type { Agent as HttpsAgent } from "https";
import type { SecureContext } from "tls";
import { describeUnknown } from "../utils/describe";
import { clearTimer, setTimer } from "../utils/timers";

declare function require(module: string): unknown;

export const TLS_CA_ERROR_CODES = {
  /** 自定义 CA 证书文件不存在、非普通文件或不可读。 */
  unreadable: "transport/ca-unreadable",
  /** 自定义 CA 证书文件内容不是合法 PEM 证书、误填了私钥，或仅包含叶子证书。 */
  invalid: "transport/ca-invalid",
} as const;

export type TlsCaErrorCode = (typeof TLS_CA_ERROR_CODES)[keyof typeof TLS_CA_ERROR_CODES];

export class DshTlsCaError extends Error {
  constructor(
    readonly code: TlsCaErrorCode,
    message: string,
    readonly cause?: unknown
  ) {
    super(message);
    this.name = "DshTlsCaError";
  }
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

interface SocketLike {
  destroy(): void;
  once(event: "close", listener: () => void): unknown;
}

interface AgentInternalLike {
  sockets?: Record<string, SocketLike[] | undefined>;
  freeSockets?: Record<string, SocketLike[] | undefined>;
  requests?: Record<string, unknown[] | undefined>;
}

interface HttpsLike {
  Agent: new (options: { ca?: Array<string | Buffer>; secureContext?: SecureContext; keepAlive?: boolean }) => HttpsAgent;
}

interface NativeSecureContextHandle {
  addCACert?: (cert: string | Buffer) => void;
}

interface NativeSecureContext {
  context?: NativeSecureContextHandle;
}

interface TlsLike {
  createSecureContext?: (options?: { ca?: ReadonlyArray<string | Buffer> }) => NativeSecureContext;
  getCACertificates?: (type?: "default" | "system" | "bundled" | "extra") => readonly string[];
  rootCertificates?: readonly string[];
}

interface X509CertificateLike {
  readonly ca: boolean;
  checkIssued(otherCert: X509CertificateLike): boolean;
}

interface CryptoLike {
  X509Certificate?: new (buffer: string | Buffer) => X509CertificateLike;
}

function loadFs(): FsLike {
  return require("fs") as FsLike;
}

function loadOs(): OsLike {
  return require("os") as OsLike;
}

function loadHttps(): HttpsLike {
  return require("https") as HttpsLike;
}

function loadTls(): TlsLike {
  return require("tls") as TlsLike;
}

function loadCrypto(): CryptoLike {
  return require("crypto") as CryptoLike;
}

function loadDefaultRootCertificates(): readonly string[] {
  try {
    const tls = loadTls();
    if (typeof tls.getCACertificates === "function") {
      const certs = tls.getCACertificates("default");
      if (Array.isArray(certs) && certs.length > 0) {
        return certs.filter((c): c is string => typeof c === "string");
      }
    }
    return tls.rootCertificates ?? [];
  } catch {
    return [];
  }
}

function createAdditiveSecureContext(extraCerts: readonly string[]): SecureContext | undefined {
  try {
    const tls = loadTls();
    if (typeof tls.createSecureContext !== "function") return undefined;
    // 无参 createSecureContext() 会由 OpenSSL 加载完整运行时默认信任库
    // （bundled + 系统根 + 启动期 NODE_EXTRA_CA_CERTS），在 Node 18/20 / Electron 32
    // （尚无 tls.getCACertificates）上也能零损失地增量追加自定义 CA。
    const sc = tls.createSecureContext();
    const ctx = sc.context;
    if (typeof ctx?.addCACert !== "function") return undefined;
    for (const cert of extraCerts) {
      ctx.addCACert(cert);
    }
    return sc as SecureContext;
  } catch {
    return undefined;
  }
}

function mergeUniqueCertificates(...groups: ReadonlyArray<readonly string[]>): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    for (const raw of group) {
      const key = raw.replace(/\r\n/gu, "\n").trim();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      result.push(raw);
    }
  }
  return result;
}

/**
 * 尽力读取 `$NODE_EXTRA_CA_CERTS`：
 * - 当同时配置 `dshCaCertPath` 时，与默认信任库及显式 CA 证书合并叠加；
 * - 当 `dshCaCertPath` 留空时，直接作为环境变量兜底 CA。
 * 渲染进程无裸 `process` 全局，因此通过 `window.process?.env` 读取并在异常时返回 `undefined`。
 */
export function readExtraCaCertsEnv(): string | undefined {
  try {
    if (typeof window === "undefined") return undefined;
    const g = window as unknown as Record<string, unknown>;
    const proc = g.process as { env?: Record<string, string | undefined> } | undefined;
    const value = proc?.env?.NODE_EXTRA_CA_CERTS;
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 规范化用户填入的 CA 路径：去除首尾空白、剥离成对引号（兼容 Windows "复制文件地址"），
 * 并按需展开开头的 `~` / `~/` / `~\`。
 */
export function normalizeCaCertPath(rawPath: string, homedir?: () => string): string {
  let p = rawPath.trim();
  if (p.length >= 2 && ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'")))) {
    p = p.slice(1, -1).trim();
  }
  if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) {
    try {
      const home = (homedir ?? loadOs().homedir)();
      if (typeof home === "string" && home.length > 0) {
        const normalizedHome = home.replace(/[\\/]+$/u, "");
        p = p === "~" ? normalizedHome : `${normalizedHome}${p.slice(1)}`;
      }
    } catch {
      // 获取主目录失败时保留原串，交给后续 fs 读取产生明确的不可读错误
    }
  }
  return p;
}

const PEM_CERT_REGEX = /-----BEGIN (?:TRUSTED )?CERTIFICATE-----[\s\S]*?-----END (?:TRUSTED )?CERTIFICATE-----/gu;
const PEM_PRIVATE_KEY_REGEX = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/u;

/** 从 PEM 文本中提取所有证书块。 */
export function extractPemCertificates(pemText: string): string[] {
  return pemText.match(PEM_CERT_REGEX) ?? [];
}

/**
 * 校验自定义 CA PEM 文件内容，并返回提取出的证书块数组：
 * - 拒绝私钥、无证书文本或畸形 X.509；
 * - 拒绝仅包含非自签叶子证书的文件（例如误把 mkcert 的 `cert.pem` 当作 `rootCA.pem` 填入）；
 * - 允许根 CA（`ca === true`）、中间 CA、fullchain（叶子 + CA）以及单张自签证书。
 */
export function validateCaPem(pemText: string, displayPath: string): string[] {
  const blocks = extractPemCertificates(pemText);
  if (blocks.length === 0) {
    if (PEM_PRIVATE_KEY_REGEX.test(pemText)) {
      throw new DshTlsCaError(
        TLS_CA_ERROR_CODES.invalid,
        `Custom CA file ${displayPath} contains a private key instead of a PEM certificate`
      );
    }
    throw new DshTlsCaError(
      TLS_CA_ERROR_CODES.invalid,
      `Custom CA file ${displayPath} does not contain any PEM certificate`
    );
  }

  const X509Ctor = loadCrypto().X509Certificate;
  if (typeof X509Ctor === "function") {
    const certs: X509CertificateLike[] = [];
    for (const block of blocks) {
      try {
        certs.push(new X509Ctor(block));
      } catch (err) {
        throw new DshTlsCaError(
          TLS_CA_ERROR_CODES.invalid,
          `Custom CA file ${displayPath} contains a malformed X.509 certificate: ${describeUnknown(err)}`,
          err
        );
      }
    }
    const hasTrustAnchor = certs.some((cert) => cert.ca === true || cert.checkIssued(cert));
    if (!hasTrustAnchor) {
      throw new DshTlsCaError(
        TLS_CA_ERROR_CODES.invalid,
        `Custom CA file ${displayPath} contains only a leaf certificate without its issuing CA (for mkcert, use rootCA.pem from "mkcert -CAROOT" or a fullchain PEM)`
      );
    }
  }
  return blocks;
}

export interface ResolvedTlsOptions {
  ca?: string[];
  secureContext?: SecureContext;
  agent?: HttpsAgent;
}

export type TlsResolver = (url: string) => Promise<ResolvedTlsOptions>;

export interface DshTlsCaProviderOptions {
  /** 设置项显式指定的 CA 文件路径（最高优先级）。 */
  caCertPath?: string;
  /** 设置留空时的环境变量兜底（`$NODE_EXTRA_CA_CERTS`）。 */
  extraCaCertsEnv?: string;
  homedir?: () => string;
  readFile?: (path: string) => Promise<string>;
  readMtime?: (path: string) => Promise<number>;
  rootCertificates?: readonly string[];
  onWarn?: (message: string) => void;
}

interface CachedCaEntry {
  source: "explicit" | "env";
  path: string;
  mtimeMs: number;
  extraEnvPath: string | null;
  extraEnvMtimeMs: number | null;
  ca: string[];
  secureContext?: SecureContext;
  agent: HttpsAgent;
}

function defaultReadMtime(path: string): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const fs = loadFs();
    fs.stat(path, (err, stats) => {
      if (err || stats === undefined) {
        reject(
          new DshTlsCaError(
            TLS_CA_ERROR_CODES.unreadable,
            `Cannot stat custom CA certificate file ${path}: ${describeUnknown(err)}`,
            err
          )
        );
      } else if (!stats.isFile()) {
        reject(
          new DshTlsCaError(
            TLS_CA_ERROR_CODES.unreadable,
            `Custom CA certificate path ${path} is not a regular file`
          )
        );
      } else {
        resolve(stats.mtimeMs);
      }
    });
  });
}

function defaultReadFile(path: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const fs = loadFs();
    fs.readFile(path, "utf8", (err, data) => {
      if (err) {
        reject(
          new DshTlsCaError(
            TLS_CA_ERROR_CODES.unreadable,
            `Cannot read custom CA certificate file ${path}: ${describeUnknown(err)}`,
            err
          )
        );
      } else {
        resolve(data ?? "");
      }
    });
  });
}

function isTlsUrl(url: string): boolean {
  try {
    const protocol = new URL(url).protocol;
    return protocol === "https:" || protocol === "wss:";
  } catch {
    return false;
  }
}

/**
 * 按需加载、校验并缓存自定义 HTTPS CA 根证书与专用 `https.Agent`。
 */
export class DshTlsCaProvider {
  private readonly readFile: (path: string) => Promise<string>;
  private readonly readMtime: (path: string) => Promise<number>;
  private readonly warn: (message: string) => void;
  private cached: CachedCaEntry | null = null;
  private inFlight: Promise<ResolvedTlsOptions> | null = null;
  private retired = false;
  private disposed = false;
  private warnedEnvErrors = new Set<string>();
  private readonly retiredAgents = new Set<HttpsAgent>();
  private readonly watchedSockets = new WeakSet<object>();
  private readonly drainTimers = new Set<ReturnType<typeof setTimeout>>();

  constructor(private readonly opts: DshTlsCaProviderOptions = {}) {
    this.readFile = opts.readFile ?? defaultReadFile;
    this.readMtime = opts.readMtime ?? (opts.readFile ? () => Promise.resolve(0) : defaultReadMtime);
    this.warn = opts.onWarn ?? ((msg) => console.warn(msg));
  }

  /** 当前尚未排空、等待 socket 自然关闭的已退役 Agent 数量。 */
  get pendingRetiredAgentCount(): number {
    return this.retiredAgents.size;
  }

  /** 是否仍有在途异步加载、活跃缓存、待排空 Agent 或排空定时器（未完全静止前需保留以便 unload 时 dispose）。 */
  get hasPendingWork(): boolean {
    return (
      !this.disposed &&
      (this.inFlight !== null || this.cached !== null || this.retiredAgents.size > 0 || this.drainTimers.size > 0)
    );
  }

  async resolveForUrl(url: string): Promise<ResolvedTlsOptions> {
    if (this.disposed || this.retired || !isTlsUrl(url)) return {};
    const explicitRaw = (this.opts.caCertPath ?? "").trim();
    const envRaw = (this.opts.extraCaCertsEnv ?? "").trim();
    const source: "explicit" | "env" | null = explicitRaw.length > 0 ? "explicit" : envRaw.length > 0 ? "env" : null;
    if (source === null) return {};

    const path = normalizeCaCertPath(source === "explicit" ? explicitRaw : envRaw, this.opts.homedir);
    const normalizedEnvPath =
      source === "explicit" && envRaw.length > 0 ? normalizeCaCertPath(envRaw, this.opts.homedir) : null;
    const secondaryEnvPath = normalizedEnvPath !== null && normalizedEnvPath !== path ? normalizedEnvPath : null;
    if (this.inFlight) return this.inFlight;

    const run = this.loadOrReuse(source, path, secondaryEnvPath).finally(() => {
      if (this.inFlight === run) this.inFlight = null;
    });
    this.inFlight = run;
    return run;
  }

  private normalizeUnreadable(path: string, err: unknown): DshTlsCaError {
    return err instanceof DshTlsCaError
      ? err
      : new DshTlsCaError(
          TLS_CA_ERROR_CODES.unreadable,
          `Cannot load custom CA certificate file ${path}: ${describeUnknown(err)}`,
          err
        );
  }

  private warnEnvOnce(path: string, err: unknown): void {
    const normalized = this.normalizeUnreadable(path, err);
    const warnKey = `${path}\0${normalized.message}`;
    if (!this.warnedEnvErrors.has(warnKey)) {
      this.warnedEnvErrors.add(warnKey);
      this.warn(`[dsh-bridge] Ignoring unusable NODE_EXTRA_CA_CERTS: ${normalized.message}`);
    }
  }

  private async loadOrReuse(
    source: "explicit" | "env",
    path: string,
    secondaryEnvPath: string | null
  ): Promise<ResolvedTlsOptions> {
    try {
      const mtimeMs = await this.readMtime(path);
      let extraEnvMtimeMs: number | null = null;
      if (secondaryEnvPath !== null) {
        try {
          extraEnvMtimeMs = await this.readMtime(secondaryEnvPath);
        } catch (err) {
          this.warnEnvOnce(secondaryEnvPath, err);
          extraEnvMtimeMs = null;
        }
      }
      if (this.disposed) return {};
      if (
        !this.retired &&
        this.cached !== null &&
        this.cached.source === source &&
        this.cached.path === path &&
        this.cached.mtimeMs === mtimeMs &&
        this.cached.extraEnvPath === secondaryEnvPath &&
        this.cached.extraEnvMtimeMs === extraEnvMtimeMs
      ) {
        return {
          ca: this.cached.ca,
          ...(this.cached.secureContext ? { secureContext: this.cached.secureContext } : {}),
          agent: this.cached.agent,
        };
      }

      const pemText = await this.readFile(path);
      if (this.disposed) return {};
      const customBlocks = validateCaPem(pemText, path);

      let envBlocks: string[] = [];
      if (secondaryEnvPath !== null && extraEnvMtimeMs !== null) {
        try {
          const envPem = await this.readFile(secondaryEnvPath);
          if (this.disposed) return {};
          envBlocks = validateCaPem(envPem, secondaryEnvPath);
        } catch (err) {
          this.warnEnvOnce(secondaryEnvPath, err);
          extraEnvMtimeMs = null;
          envBlocks = [];
        }
      }

      const extraCerts = mergeUniqueCertificates(envBlocks, customBlocks);
      const roots = this.opts.rootCertificates ?? loadDefaultRootCertificates();
      const ca = mergeUniqueCertificates(roots, extraCerts);
      const secureContext = this.opts.rootCertificates === undefined ? createAdditiveSecureContext(extraCerts) : undefined;
      const AgentCtor = loadHttps().Agent;
      const agent = new AgentCtor(secureContext ? { secureContext, keepAlive: false } : { ca, keepAlive: false });
      if (this.disposed) {
        try {
          agent.destroy();
        } catch {
          // 尽力销毁
        }
        return {};
      }

      const resolved: ResolvedTlsOptions = {
        ca,
        ...(secureContext ? { secureContext } : {}),
        agent,
      };
      this.retireCache();
      if (this.retired) {
        this.retiredAgents.add(agent);
        const timer = setTimer(() => {
          this.drainTimers.delete(timer);
          if (!this.disposed) this.retireAgent(agent);
        }, 0);
        this.drainTimers.add(timer);
        return resolved;
      }
      this.cached = {
        source,
        path,
        mtimeMs,
        extraEnvPath: secondaryEnvPath,
        extraEnvMtimeMs,
        ca,
        secureContext,
        agent,
      };
      return resolved;
    } catch (err) {
      this.retireCache();
      const normalized = this.normalizeUnreadable(path, err);
      if (source === "explicit") throw normalized;
      this.warnEnvOnce(path, normalized);
      return {};
    }
  }

  private retireAgent(agent: HttpsAgent): void {
    const internal = agent as unknown as AgentInternalLike;
    for (const list of Object.values(internal.freeSockets ?? {})) {
      if (!Array.isArray(list)) continue;
      for (const socket of list) {
        try {
          socket?.destroy();
        } catch {
          // 尽力销毁空闲 socket
        }
      }
    }
    const activeSockets = Object.values(internal.sockets ?? {})
      .flat()
      .filter((s): s is SocketLike => Boolean(s));
    const pendingRequests = Object.values(internal.requests ?? {})
      .flat()
      .filter(Boolean);
    if (activeSockets.length === 0 && pendingRequests.length === 0) {
      this.retiredAgents.delete(agent);
      try {
        agent.destroy();
      } catch {
        // 尽力销毁已排空 Agent
      }
      return;
    }

    this.retiredAgents.add(agent);
    const onSettled = () => {
      queueMicrotask(() => {
        if (!this.disposed) this.retireAgent(agent);
      });
    };
    for (const socket of activeSockets) {
      if (this.watchedSockets.has(socket)) continue;
      this.watchedSockets.add(socket);
      try {
        socket.once("close", onSettled);
      } catch {
        // 忽略非标准 socket
      }
    }
  }

  private retireCache(): void {
    if (!this.cached) return;
    const prev = this.cached;
    this.cached = null;
    this.retireAgent(prev.agent);
  }

  /**
   * 退役当前提供器：不强杀仍在传输中的 HTTPS socket，等其自然结束后再释放旧 Agent。
   */
  retire(): void {
    this.retired = true;
    this.retireCache();
  }

  /** 卸载兜底强制清理：销毁当前与所有仍在等待排空的旧 Agent。 */
  dispose(): void {
    this.disposed = true;
    this.retired = true;
    for (const timer of this.drainTimers) clearTimer(timer);
    this.drainTimers.clear();
    if (this.cached) {
      try {
        this.cached.agent.destroy();
      } catch {
        // 尽力销毁
      }
      this.cached = null;
    }
    for (const agent of this.retiredAgents) {
      try {
        agent.destroy();
      } catch {
        // 尽力销毁
      }
    }
    this.retiredAgents.clear();
  }
}
