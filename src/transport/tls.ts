/**
 * HTTPS / WSS 自定义 CA 根证书加载、校验与 Agent 缓存（适配 Issue #7）。
 *
 * 运行约束与 `auth.ts` 一致：
 * - Obsidian 渲染进程无 `process` 全局（nodeIntegration=false），本文件绝不出现裸 `process` 引用；
 *   Node 内置模块一律经 `require(...)` 延迟加载，环境变量通过 `window.process?.env` 读取。
 * - 严格只读、零 `child_process`。
 * - **仅当目标 URL 为 `https:` / `wss:` 时才读取磁盘**；普通 `http:` / `ws:` 绝不碰文件系统。
 * - 自定义 CA 会**追加**到 Node 默认根证书列表（`tls.rootCertificates`）之后，而不是替换默认信任库，
 *   防止后续连接公共可信 HTTPS 服务时误伤默认 CA；同时复用按文件 `mtimeMs` 缓存的专用 `https.Agent`。
 */

import type { Agent as HttpsAgent } from "https";
import { describeUnknown } from "../utils/describe";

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

interface HttpsLike {
  Agent: new (options: { ca?: Array<string | Buffer> }) => HttpsAgent;
}

interface TlsLike {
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
    return loadTls().rootCertificates ?? [];
  } catch {
    return [];
  }
}

/**
 * 尽力读取 `$NODE_EXTRA_CA_CERTS`（仅当设置项 `dshCaCertPath` 留空时作为兜底）。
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
  ca: string[];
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
  private disposed = false;
  private warnedEnvErrors = new Set<string>();

  constructor(private readonly opts: DshTlsCaProviderOptions = {}) {
    this.readFile = opts.readFile ?? defaultReadFile;
    this.readMtime = opts.readMtime ?? (opts.readFile ? () => Promise.resolve(0) : defaultReadMtime);
    this.warn = opts.onWarn ?? ((msg) => console.warn(msg));
  }

  async resolveForUrl(url: string): Promise<ResolvedTlsOptions> {
    if (this.disposed || !isTlsUrl(url)) return {};
    const explicitRaw = (this.opts.caCertPath ?? "").trim();
    const envRaw = (this.opts.extraCaCertsEnv ?? "").trim();
    const source: "explicit" | "env" | null = explicitRaw.length > 0 ? "explicit" : envRaw.length > 0 ? "env" : null;
    if (source === null) return {};

    const path = normalizeCaCertPath(source === "explicit" ? explicitRaw : envRaw, this.opts.homedir);
    if (this.inFlight) return this.inFlight;

    const run = this.loadOrReuse(source, path).finally(() => {
      if (this.inFlight === run) this.inFlight = null;
    });
    this.inFlight = run;
    return run;
  }

  private async loadOrReuse(source: "explicit" | "env", path: string): Promise<ResolvedTlsOptions> {
    try {
      const mtimeMs = await this.readMtime(path);
      if (this.disposed) return {};
      if (
        this.cached !== null &&
        this.cached.source === source &&
        this.cached.path === path &&
        this.cached.mtimeMs === mtimeMs
      ) {
        return { ca: this.cached.ca, agent: this.cached.agent };
      }
      const pemText = await this.readFile(path);
      if (this.disposed) return {};
      const customBlocks = validateCaPem(pemText, path);
      const roots = this.opts.rootCertificates ?? loadDefaultRootCertificates();
      const ca = [...roots, ...customBlocks];
      const AgentCtor = loadHttps().Agent;
      const agent = new AgentCtor({ ca });

      this.clearCache();
      this.cached = { source, path, mtimeMs, ca, agent };
      return { ca, agent };
    } catch (err) {
      this.clearCache();
      const normalized =
        err instanceof DshTlsCaError
          ? err
          : new DshTlsCaError(
              TLS_CA_ERROR_CODES.unreadable,
              `Cannot load custom CA certificate file ${path}: ${describeUnknown(err)}`,
              err
            );
      if (source === "explicit") throw normalized;
      const warnKey = `${path}\0${normalized.message}`;
      if (!this.warnedEnvErrors.has(warnKey)) {
        this.warnedEnvErrors.add(warnKey);
        this.warn(`[dsh-bridge] Ignoring unusable NODE_EXTRA_CA_CERTS: ${normalized.message}`);
      }
      return {};
    }
  }

  private clearCache(): void {
    if (!this.cached) return;
    try {
      this.cached.agent.destroy();
    } catch {
      // 尽力销毁旧 Agent 连接池
    }
    this.cached = null;
  }

  dispose(): void {
    this.disposed = true;
    this.clearCache();
  }
}
