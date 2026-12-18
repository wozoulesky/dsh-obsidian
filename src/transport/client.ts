/**
 * DSH 0.1.2-rc.1 客户端（批 2：RPC 层；批 3：openStream 事件流接线）。
 *
 * 契约事实（对照本机 0.1.2-rc.1 官方源码 + 真机实测核实）：
 * - 一元 RPC：POST /api/<namespace>/<method>（斜杠端点）；信封
 *   {type:"client-request", rpcId, method, payload:{args:{...}}}；args 键集合与描述符精确一致，
 *   多余/缺失键被 gateway/arguments-invalid 拒绝。
 * - 认证：请求携带 browser-session 自签 cookie（DshCookieAuth，批 1）。认证失败（DshAuthError）明确传播。
 * - $events/result：waterfall 应答一元 RPC，args {clientId, eventId, outcome}（三态）。
 * - 事件流（批 3）：openStream(endpoint, args, signal?) 走 WS remote.mux 打开流端点
 *   （物理层 RemoteMuxTransport，muxStream.ts），返回帧 AsyncIterable。
 */
import * as http from "http";
import * as https from "https";
import type { SecureContext } from "tls";
import {
  mintId,
  isServerResponse,
  type CancelPayload,
  type CancelResult,
  type ClientRequest,
  type CommandDescriptor,
  type CommandExecution,
  type CommandSubmitAttachment,
  type CreateGoalRequest,
  type CreateGoalResult,
  type EditGoalRequest,
  type GoalRef,
  type GoalView,
  type ModelCatalog,
  type PromptPayload,
  type PromptRequestInput,
  type PromptResult,
  type RemoteEventOutcome,
  type RemoteEventResultArgs,
  type RpcResult,
  type SessionAttachmentRequest,
  type SessionAttachmentValue,
  type SessionCreatePayload,
  type SessionCreateResult,
  type SessionListResult,
  type SessionPage,
  type SessionPageRequest,
  type SessionSelectModelRequest,
  type SessionSelectModelValue,
} from "./types";
import { AUTH_ERROR_CODES, DshAuthError, type DshCookieAuth } from "./auth";
import { RemoteMuxTransport, type RemoteMuxTransportOptions } from "./muxStream";
import { DshTlsCaError, type DshTlsCaProvider, type ResolvedTlsOptions, type TlsResolver } from "./tls";
import { clearTimer, setTimer } from "../utils/timers";

/**
 * 传输层本地错误码（**稳定契约**：UI 按 code 映射 i18n 文案）。
 * `message` 一律英文兜底——底层日志/未映射路径不会泄漏中文给英文用户。
 */
export const TRANSPORT_ERROR_CODES = {
  /** 硬超时（请求发出后无响应）。 */
  timeout: "transport/timeout",
  /** 非 2xx HTTP 状态码（DSH 明确拒绝；多为版本/路由不匹配）。 */
  httpStatus: "transport/http-status",
  /** 连接被对端中断/重置。 */
  connectionFailed: "transport/connection-failed",
  /** 自定义 CA 证书文件不可读或不存在。 */
  caUnreadable: "transport/ca-unreadable",
  /** 自定义 CA 证书文件内容无效或仅为叶子证书。 */
  caInvalid: "transport/ca-invalid",
  /** 其余本地传输异常归一化。 */
  unexpected: "transport/unexpected",
} as const;

export type TransportErrorCode = (typeof TRANSPORT_ERROR_CODES)[keyof typeof TRANSPORT_ERROR_CODES];

export class TransportFailure extends Error {
  constructor(readonly code: TransportErrorCode, message: string, readonly cause?: unknown) {
    super(message);
    this.name = "TransportFailure";
  }
}

export interface PostJsonHeaders {
  [name: string]: string | number | undefined;
}

function formatSocketError(err: Error): string {
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" && code.length > 0 && !err.message.includes(code)
    ? `${code}: ${err.message}`
    : err.message;
}

/**
 * Node http/https POST，返回响应文本；非 2xx 或提前断开抛 TransportFailure；硬超时兜底。
 * headers 用于注入 Cookie（批 1 的 DshCookieAuth.cookieHeader()）；保持向后兼容的默认参数。
 */
export function postJson(
  url: string,
  body: string,
  timeoutMs: number,
  headers?: PostJsonHeaders,
  tlsOptions?: ResolvedTlsOptions,
  signal?: AbortSignal
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    let deadline: ReturnType<typeof setTimeout> | null = null;
    let onAbort: (() => void) | null = null;
    const cleanup = () => {
      if (deadline) {
        clearTimer(deadline); // 任何结束/失败路径都要清掉硬超时定时器与 abort 监听，避免泄漏
        deadline = null;
      }
      if (onAbort && signal) {
        signal.removeEventListener("abort", onAbort);
        onAbort = null;
      }
    };
    const fail = (err: TransportFailure) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    if (signal?.aborted) {
      fail(new TransportFailure(TRANSPORT_ERROR_CODES.connectionFailed, `request aborted for ${url}`));
      return;
    }
    try {
      const u = new URL(url);
      const isHttps = u.protocol === "https:";
      const hostname = u.hostname.startsWith("[") && u.hostname.endsWith("]") ? u.hostname.slice(1, -1) : u.hostname;
      deadline = setTimer(() => fail(new TransportFailure(TRANSPORT_ERROR_CODES.timeout, `timeout after ${timeoutMs}ms`)), timeoutMs);
      const baseOptions: http.RequestOptions = {
        hostname,
        port: u.port ? Number(u.port) : isHttps ? 443 : 80,
        path: u.pathname,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
          ...(headers ?? {}),
        },
      };
      const httpsOptions: https.RequestOptions & { secureContext?: SecureContext } = {
        ...baseOptions,
        // `agent` / `secureContext` 互斥于 `ca`：若把未补齐根证书的 `ca` 一并透传，Node 会覆写 Agent 里的扩展信任库。
        ...(tlsOptions?.agent
          ? { agent: tlsOptions.agent }
          : tlsOptions?.secureContext
            ? { secureContext: tlsOptions.secureContext }
            : tlsOptions?.ca
              ? { ca: tlsOptions.ca }
              : {}),
      };
      const onResponse = (res: http.IncomingMessage) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          if (settled) return;
          settled = true;
          cleanup();
          const text = Buffer.concat(chunks).toString("utf8");
          if (res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 300) {
            resolve(text);
          } else {
            reject(new TransportFailure(TRANSPORT_ERROR_CODES.httpStatus, `HTTP ${String(res.statusCode)} for ${url}`));
          }
        });
        res.on("aborted", () => fail(new TransportFailure(TRANSPORT_ERROR_CODES.connectionFailed, `connection aborted for ${url}`)));
        res.on("close", () => fail(new TransportFailure(TRANSPORT_ERROR_CODES.connectionFailed, `connection closed prematurely for ${url}`)));
        res.on("error", (err) =>
          fail(
            err instanceof TransportFailure
              ? err
              : new TransportFailure(TRANSPORT_ERROR_CODES.connectionFailed, formatSocketError(err), err)
          )
        );
      };
      const req = isHttps ? https.request(httpsOptions, onResponse) : http.request(baseOptions, onResponse);
      req.setTimeout(timeoutMs, () => req.destroy(new TransportFailure(TRANSPORT_ERROR_CODES.timeout, `timeout after ${timeoutMs}ms`)));
      req.on("error", (err) =>
        fail(
          err instanceof TransportFailure
            ? err
            : new TransportFailure(TRANSPORT_ERROR_CODES.connectionFailed, formatSocketError(err), err)
        )
      );
      if (signal) {
        onAbort = () => {
          const abortErr = new TransportFailure(TRANSPORT_ERROR_CODES.connectionFailed, `request aborted for ${url}`);
          req.destroy(abortErr);
          fail(abortErr);
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
      req.write(body);
      req.end();
    } catch (err) {
      // new URL / http.request 对非法地址会同步抛错：转成 TransportFailure 而不是让调用方裸抛
      fail(new TransportFailure(TRANSPORT_ERROR_CODES.unexpected, err instanceof Error ? err.message : String(err), err));
    }
  });
}

export interface DshCallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  /**
   * 每次实际通过 HTTP 写包前（含 401 刷新凭据后的重试发包前）同步调用；
   * 该钩子与 `postJson()` 内的 `http.request` / `req.write` 之间无任何异步等待，抛错即阻断发包并向上传播。
   */
  beforeDispatch?: () => void;
}

export interface DshClientOptions {
  baseUrl: string;
  timeoutMs?: number;
  /** 批 1 的 cookie 认证器；缺省时不带 Cookie（仅单测/裸探测用，真机必须注入）。 */
  auth?: DshCookieAuth;
  /** 测试注入：cookieHeader 函数（返回完整 Cookie 头值，不含 Cookie: 前缀）。 */
  cookieHeader?: () => Promise<string>;
  /** 可选自定义 HTTPS/WSS TLS 解析器或 CA 提供器。 */
  tls?: TlsResolver | DshTlsCaProvider;
  /** 可选失效断言（如探测客户端感知所属配置代际或 TLS 提供器已变更时中止）。 */
  shouldAbort?: () => boolean;
  /**
   * 测试注入：流物理层（缺省内部构造 RemoteMuxTransport）。
   * 传入时忽略 transport 选项；auth/cookieHeader 若注入则透传给默认物理层。
   */
  streamTransport?: RemoteMuxTransport;
  /** 默认流物理层选项（backoff 参数 / onState 状态回调；批 4 main.ts 接状态栏）。 */
  transportOptions?: RemoteMuxTransportOptions;
}

interface ClientBinding {
  readonly epoch: number;
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly auth?: DshCookieAuth;
  readonly cookieHeader?: () => Promise<string>;
  readonly tls?: TlsResolver | DshTlsCaProvider;
  readonly shouldAbort?: () => boolean;
}

export class DshClient {
  private readonly stream: RemoteMuxTransport | undefined;
  private binding: ClientBinding;
  /** 记住已探测成功的模型目录端点（0.2.3+ 首选 models/catalog，0.1.5–0.2.2 回退 session/modelCatalog）；rebind 时清零。 */
  private modelCatalogEndpoint: "models/catalog" | "session/modelCatalog" | null = null;

  constructor(opts: DshClientOptions) {
    const initialBinding: ClientBinding = {
      epoch: 0,
      baseUrl: opts.baseUrl,
      timeoutMs: opts.timeoutMs ?? 30000,
      auth: opts.auth,
      cookieHeader: opts.cookieHeader,
      tls: opts.tls,
      shouldAbort: opts.shouldAbort,
    };
    this.binding = initialBinding;
    if (!opts.streamTransport) {
      this.stream = new RemoteMuxTransport(opts.baseUrl, {
        auth: opts.auth,
        cookieHeader: opts.cookieHeader,
        tls: (wsUrl) => this.resolveTlsFor(initialBinding, wsUrl),
        onState: opts.transportOptions?.onState,
        onRefused: opts.transportOptions?.onRefused,
        onUnauthorized: (rejectedCookie) => {
          this.binding.auth?.invalidateOnUnauthorized(rejectedCookie);
        },
        backoffBaseMs: opts.transportOptions?.backoffBaseMs,
        backoffMaxMs: opts.transportOptions?.backoffMaxMs,
      });
    } else {
      this.stream = opts.streamTransport;
    }
  }

  /** 流物理层实例（批 4 main.ts 用 start()/stop()/state 接管生命周期）。 */
  get mux(): RemoteMuxTransport {
    return this.stream as RemoteMuxTransport;
  }

  /** 当前入口地址（诊断/测试用；改它请走 rebindBaseUrl）。 */
  get baseUrlForTest(): string {
    return this.binding.baseUrl;
  }

  /** 当前连接绑定代际（每次 rebindBaseUrl 递增，供上层使过期目录与缓存失效）。 */
  get bindingEpoch(): number {
    return this.binding.epoch;
  }

  /**
   * 原地切换到另一个 DSH 入口（DSH 桌面端每次启动换随机端口，换端口是常态）。
   *
   * **必须同时换 auth**：cookie 名是 `dsh-auth-<sha256(authority)>`，authority 含端口，
   * 只换 mux 地址会让新地址收到旧 authority 签的 cookie，服务端一律 401——
   * 现场表现是"端口明明换对了还是连不上"，比不换更难排查。
   * 故这里要求调用方一并给出新 auth（或 cookieHeader）。
   *
   * 保持实例身份不变：`manager`/`approvals`/`globalStreams` 都持有本 client，
   * 换实例等于重挂整条 runtime 依赖。
   */
  rebindBaseUrl(
    baseUrl: string,
    auth?: DshClientOptions["auth"] | (() => Promise<string>),
    tls?: DshClientOptions["tls"] | null
  ): void {
    const prev = this.binding;
    const nextBinding: ClientBinding = {
      epoch: prev.epoch + 1,
      baseUrl,
      timeoutMs: prev.timeoutMs,
      auth: typeof auth === "function" ? undefined : auth !== undefined ? auth : prev.auth,
      cookieHeader: typeof auth === "function" ? auth : auth !== undefined ? undefined : prev.cookieHeader,
      tls: tls === null ? undefined : tls !== undefined ? tls : prev.tls,
      shouldAbort: prev.shouldAbort,
    };
    this.binding = nextBinding;
    // 用绑定到 nextBinding 不可变快照的闭包，确保同一代客户端与 mux 不会在重绑瞬间串用旧代凭据或 TLS。
    this.modelCatalogEndpoint = null;
    const nextCookieHeader =
      nextBinding.cookieHeader || nextBinding.auth
        ? async () => String((await this.authHeaderFor(nextBinding)).cookie ?? "")
        : undefined;
    this.stream?.rebindBaseUrl(baseUrl, nextCookieHeader, (wsUrl) => this.resolveTlsFor(nextBinding, wsUrl));
  }

  private async resolveTlsFor(binding: ClientBinding, url: string): Promise<ResolvedTlsOptions> {
    const tls = binding.tls;
    if (!tls) return {};
    try {
      return typeof tls === "function" ? await tls(url) : await tls.resolveForUrl(url);
    } catch (err) {
      if (err instanceof DshTlsCaError) {
        throw new TransportFailure(err.code, `${err.code}: ${err.message}`, err);
      }
      throw err instanceof TransportFailure
        ? err
        : new TransportFailure(TRANSPORT_ERROR_CODES.unexpected, err instanceof Error ? err.message : String(err), err);
    }
  }

  private async authHeaderFor(binding: ClientBinding): Promise<PostJsonHeaders> {
    if (binding.cookieHeader) return { cookie: await binding.cookieHeader() };
    if (binding.auth) return { cookie: await binding.auth.cookieHeader() };
    return {};
  }

  private buildRpcUrlFor(baseUrl: string, method: string): string {
    let u: URL;
    try {
      u = new URL(baseUrl);
    } catch (err) {
      throw new DshAuthError(
        AUTH_ERROR_CODES.baseUrlInvalid,
        `baseUrl is not a parseable URL: ${JSON.stringify(baseUrl)}`,
        err
      );
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      throw new DshAuthError(
        AUTH_ERROR_CODES.baseUrlSchemeInvalid,
        `baseUrl must be an http/https address: ${JSON.stringify(baseUrl)}`
      );
    }
    if (u.username !== "" || u.password !== "" || u.search !== "" || u.hash !== "" || /[?#]/u.test(baseUrl)) {
      throw new DshAuthError(
        AUTH_ERROR_CODES.baseUrlInvalid,
        `baseUrl must not include credentials, query string, or hash fragment: ${JSON.stringify(baseUrl)}`
      );
    }
    const basePath = u.pathname.replace(/\/+$/u, "");
    u.pathname = `${basePath}/api/${method}`;
    return u.toString();
  }

  /** 通用一元调用：铸造 rpcId → POST /api/<method>（payload 已包 {args:{...}}）→ 校验回显 → 返回 result。 */
  private isBindingSuperseded(binding: ClientBinding): boolean {
    return this.binding.epoch !== binding.epoch || binding.shouldAbort?.() === true;
  }

  async call<T>(
    method: string,
    args: Record<string, unknown>,
    overrides?: DshCallOptions & { forceRpcId?: string }
  ): Promise<RpcResult<T>> {
    const binding = this.binding;
    const isSuperseded = (): boolean => this.isBindingSuperseded(binding);
    const throwSuperseded = (msg: string): never => {
      throw new TransportFailure(TRANSPORT_ERROR_CODES.connectionFailed, msg);
    };
    const rpcId = overrides?.forceRpcId ?? mintId();
    const request: ClientRequest = { type: "client-request", rpcId, method, payload: { args } };
    const totalTimeoutMs = overrides?.timeoutMs ?? binding.timeoutMs;
    const callDeadline = Date.now() + totalTimeoutMs;
    const externalSignal = overrides?.signal;
    if (externalSignal?.aborted) {
      throw new TransportFailure(TRANSPORT_ERROR_CODES.connectionFailed, "DSH request aborted before start");
    }
    const callController = new AbortController();
    let timedOut = false;
    let callTimer: ReturnType<typeof setTimer> | undefined;
    let onCallAbort: (() => void) | undefined;
    const onExternalAbort = () => {
      callController.abort();
    };
    externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
    const makeTimeoutError = () =>
      new TransportFailure(TRANSPORT_ERROR_CODES.timeout, `timeout after ${totalTimeoutMs}ms`);
    const abortRace = new Promise<never>((_resolve, reject) => {
      onCallAbort = () => {
        reject(
          timedOut
            ? makeTimeoutError()
            : new TransportFailure(TRANSPORT_ERROR_CODES.connectionFailed, "DSH request aborted")
        );
      };
      if (callController.signal.aborted) {
        onCallAbort();
        return;
      }
      callController.signal.addEventListener("abort", onCallAbort, { once: true });
      callTimer = setTimer(() => {
        timedOut = true;
        callController.abort();
      }, Math.max(0, totalTimeoutMs));
    });
    void abortRace.catch(() => undefined);
    const raceAbort = <R>(p: Promise<R>): Promise<R> => Promise.race([p, abortRace]);
    const assertNotAborted = () => {
      if (!callController.signal.aborted) return;
      throw timedOut
        ? makeTimeoutError()
        : new TransportFailure(TRANSPORT_ERROR_CODES.connectionFailed, "DSH request aborted");
    };
    const resolveHeaders = async (): Promise<PostJsonHeaders> => {
      try {
        return await this.authHeaderFor(binding);
      } catch (err) {
        // 认证失败（DshAuthError）明确传播，不静默吞：上层据此提示「DSH 凭据不可读」
        throw err instanceof DshAuthError
          ? err
          : new DshAuthError(AUTH_ERROR_CODES.unexpected, err instanceof Error ? err.message : String(err), err);
      }
    };
    let text: string;
    try {
      if (isSuperseded()) throwSuperseded("DSH connection rebound before request was sent");
      const url = this.buildRpcUrlFor(binding.baseUrl, method);
      let headers = await raceAbort(resolveHeaders());
      assertNotAborted();
      if (isSuperseded()) throwSuperseded("DSH connection rebound before request was sent");
      const body = JSON.stringify(request);
      const tlsOptions = await raceAbort(this.resolveTlsFor(binding, url));
      assertNotAborted();
      if (isSuperseded()) throwSuperseded("DSH connection rebound before request was sent");
      const sendPost = async (hdrs: PostJsonHeaders, tlsOpts: ResolvedTlsOptions): Promise<string> => {
        const rem = callDeadline - Date.now();
        if (rem <= 0 || timedOut) throw makeTimeoutError();
        assertNotAborted();
        if (isSuperseded()) throwSuperseded("DSH connection rebound before request was sent");
        overrides?.beforeDispatch?.();
        try {
          return await raceAbort(postJson(url, body, rem, hdrs, tlsOpts, callController.signal));
        } catch (postErr) {
          if (timedOut) throw makeTimeoutError();
          throw postErr;
        }
      };
      try {
        text = await sendPost(headers, tlsOptions);
      } catch (err) {
        if (!callController.signal.aborted && !isSuperseded() && binding.auth && isUnauthorizedFailure(err)) {
          const rejected = typeof headers.cookie === "string" ? headers.cookie : undefined;
          const outcome = binding.auth.invalidateOnUnauthorized(rejected);
          if (outcome === "rotated" || outcome === "already-rotated") {
            if (outcome === "rotated" && !isSuperseded()) {
              this.stream?.reconnectAfterAuthRotation();
            }
            headers = await raceAbort(resolveHeaders());
            assertNotAborted();
            if (isSuperseded()) throwSuperseded("DSH connection rebound before retry was sent");
            const retryTlsOptions = await raceAbort(this.resolveTlsFor(binding, url));
            assertNotAborted();
            if (isSuperseded()) throwSuperseded("DSH connection rebound before retry was sent");
            text = await sendPost(headers, retryTlsOptions);
          } else {
            throw err;
          }
        } else {
          throw err;
        }
      }
    } finally {
      if (callTimer !== undefined) clearTimer(callTimer);
      if (onCallAbort) callController.signal.removeEventListener("abort", onCallAbort);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
    let full: unknown;
    try {
      full = JSON.parse(text);
    } catch {
      return {
        ok: false,
        error: { code: "transport/malformed-response", message: "DSH returned an unparseable response" },
      };
    }
    if (!isServerResponse(full)) {
      return { ok: false, error: { code: "transport/invalid-envelope", message: "DSH response envelope is malformed" } };
    }
    if (full.rpcId !== rpcId) {
      return {
        ok: false,
        error: { code: "transport/rpc-id-mismatch", message: `rpcId mismatch: sent ${rpcId}, received ${full.rpcId}` },
      };
    }
    const result = full.result as RpcResult<T>;
    if (result.ok === false) {
      const err = (result as { error?: { code?: unknown; message?: unknown } }).error;
      if (!err || typeof err.message !== "string" || typeof err.code !== "string") {
        // 畸形错误结果（线上契约漂移）归一化，避免上层直接访问 error.message 崩溃
        return { ok: false, error: { code: "transport/invalid-error-shape", message: "DSH returned an invalid error result" } };
      }
    }
    return result;
  }

  /**
   * 打开一个远程流端点（session/follow、session/control、$events 等），返回帧 AsyncIterable。
   * 批 3 实现：remote.mux 物理层（WS 握手 + open/cancel/item/end/error 帧协议）。
   * - session/follow：args {request:{address, maxMessages?}} → SessionFollowFrame 帧
   * - session/control：args {} → SessionControlFrame 帧
   * - $events：args {} → RemoteEventDownlinkFrame 帧（首帧 {type:"ready"} 的 clientId 必须留存用于 answerEvent）
   * 参数透传语义：除 $events（恒空 args）外一律包 {request: args} 与线上描述符一致；
   * signal abort 会发 cancel 帧并终止迭代。
   */
  openStream<T = unknown>(endpoint: string, args: Record<string, unknown> = {}, signal?: AbortSignal): Promise<AsyncIterable<T>> {
    return Promise.resolve(this.mux.open<T>(endpoint, args, signal));
  }

  /**
   * waterfall 应答（$events/result 一元 RPC）：clientId 来自 $events 流 ready 帧，eventId 来自 waterfall 帧。
   * 成功值官方为 undefined（dispatchRpc 返回 {ok:true, value:void 0}），批 4 只关心 ok 与否。
   */
  answerEvent(clientId: string, eventId: string, outcome: RemoteEventOutcome): Promise<RpcResult<undefined>> {
    // RemoteEventResultArgs 无索引签名：需要转 Record<string, unknown>（接口化的契约类型不隐式兼容）
    const args: RemoteEventResultArgs = { clientId, eventId, outcome };
    return this.call<undefined>("$events/result", args as unknown as Record<string, unknown>);
  }

  list(): Promise<RpcResult<SessionListResult>> {
    return this.call<SessionListResult>("session/list", { _request: {} });
  }

  create(
    payload: SessionCreatePayload,
    opts?: DshCallOptions
  ): Promise<RpcResult<SessionCreateResult>> {
    return this.call<SessionCreateResult>("session/create", { request: payload }, opts);
  }

  /** prompt：客户端自铸 requestId（UUID），必填；缺省时 mintId 补上。 */
  prompt(
    payload: PromptRequestInput,
    opts?: DshCallOptions
  ): Promise<RpcResult<PromptResult>> {
    const request: PromptPayload = { ...payload, requestId: payload.requestId ?? mintId() };
    return this.call<PromptResult>("session/prompt", { request }, opts);
  }

  /** 分页历史（新契约）：address 为 {kind:"session", sessionId}，throughSeq 必填（-1 = 到尾）。 */
  page(payload: SessionPageRequest): Promise<RpcResult<SessionPage>> {
    return this.call<SessionPage>("session/page", { request: payload });
  }

  cancel(payload: CancelPayload): Promise<RpcResult<CancelResult>> {
    return this.call<CancelResult>("session/cancel", { request: payload });
  }

  /* ---- TASK-030 新增端点 ---- */

  /**
   * 模型目录（TASK-030 项 1，兼顾 DSH 0.2.3+/0.3.0 与 ≤0.2.2 端点迁移）。
   * 0.2.3+ 首选 `models/catalog`，0.1.5–0.2.2 不存在时回退至 `session/modelCatalog`；
   * 两者描述符均**没有参数**，args 必须是 `{}`。
   */
  async modelCatalog(): Promise<RpcResult<ModelCatalog>> {
    const binding = this.binding;
    const isSuperseded = (): boolean => this.isBindingSuperseded(binding);
    if (this.modelCatalogEndpoint !== null) {
      const res = await this.call<ModelCatalog>(this.modelCatalogEndpoint, {});
      if (isSuperseded()) {
        throw new TransportFailure(
          TRANSPORT_ERROR_CODES.connectionFailed,
          "DSH connection rebound during modelCatalog request"
        );
      }
      return res;
    }
    const primary = "models/catalog" as const;
    const fallback = "session/modelCatalog" as const;
    try {
      const res = await this.call<ModelCatalog>(primary, {});
      if (isSuperseded()) {
        throw new TransportFailure(
          TRANSPORT_ERROR_CODES.connectionFailed,
          "DSH connection rebound during modelCatalog probe"
        );
      }
      if (res.ok) {
        this.modelCatalogEndpoint = primary;
        return res;
      }
      if (!isMissingEndpointResult(res)) return res;
    } catch (err) {
      if (!isMissingEndpointFailure(err)) throw err;
    }
    if (isSuperseded()) {
      throw new TransportFailure(
        TRANSPORT_ERROR_CODES.connectionFailed,
        "DSH connection rebound during modelCatalog probe"
      );
    }
    const res = await this.call<ModelCatalog>(fallback, {});
    if (isSuperseded()) {
      throw new TransportFailure(
        TRANSPORT_ERROR_CODES.connectionFailed,
        "DSH connection rebound during modelCatalog probe"
      );
    }
    if (res.ok) this.modelCatalogEndpoint = fallback;
    return res;
  }

  /** 切换会话模型/推理档位：args `{request:{sessionId,provider,model,reasoningEffort?}}`。 */
  selectModel(payload: SessionSelectModelRequest): Promise<RpcResult<SessionSelectModelValue>> {
    return this.call<SessionSelectModelValue>("session/selectModel", { request: payload });
  }

  /** 读取本会话已引用的图片（durable attachment）：args `{request:{sessionId,attachment}}`。 */
  attachment(payload: SessionAttachmentRequest): Promise<RpcResult<SessionAttachmentValue>> {
    return this.call<SessionAttachmentValue>("session/attachment", { request: payload });
  }

  /**
   * 命令清单（TASK-030 项 2）。
   * **参数平铺**：args `{agentId}`（agentId 即 sessionId）——不是 `{request:{...}}`。
   */
  listCommands(agentId: string): Promise<RpcResult<CommandDescriptor[]>> {
    return this.call<CommandDescriptor[]>("commands/list", { agentId });
  }

  /**
   * 执行一条斜杠命令（不经模型）。
   * **参数平铺**：args `{agentId,line,submittedAttachments}`，三者皆必填（缺一即 arguments-invalid）。
   * 返回 `undefined` 表示词法不成立或命令名未注册（host 不写 session 日志）——调用方应回退为普通 prompt。
   */
  executeCommand(
    agentId: string,
    line: string,
    submittedAttachments: CommandSubmitAttachment[],
    opts?: DshCallOptions
  ): Promise<RpcResult<CommandExecution | undefined>> {
    return this.call<CommandExecution | undefined>("commands/execute", { agentId, line, submittedAttachments }, opts);
  }

  /* ---- goals/*（TASK-030 项 4）：参数全部平铺，首参恒为 agentId ---- */

  /** 读当前目标（含进程内 activation）；无目标时 value 为 undefined。 */
  goalGet(agentId: string): Promise<RpcResult<GoalView | undefined>> {
    return this.call<GoalView | undefined>("goals/get", { agentId });
  }

  /** 新建目标：args `{agentId, request:{objective,maxGoalRounds?}}`。 */
  goalCreate(agentId: string, request: CreateGoalRequest): Promise<RpcResult<CreateGoalResult>> {
    return this.call<CreateGoalResult>("goals/create", { agentId, request });
  }

  /** 修改目标：args `{agentId, ref, request}`（ref 为 CAS 身份 {id,revision}）。 */
  goalEdit(agentId: string, ref: GoalRef, request: EditGoalRequest): Promise<RpcResult<GoalView>> {
    return this.call<GoalView>("goals/edit", { agentId, ref, request });
  }

  goalPause(agentId: string, ref: GoalRef): Promise<RpcResult<GoalView>> {
    return this.call<GoalView>("goals/pause", { agentId, ref });
  }

  goalResume(agentId: string, ref: GoalRef): Promise<RpcResult<GoalView>> {
    return this.call<GoalView>("goals/resume", { agentId, ref });
  }

  goalComplete(agentId: string, ref: GoalRef): Promise<RpcResult<GoalView>> {
    return this.call<GoalView>("goals/complete", { agentId, ref });
  }

  /** 清除目标：返回被清除的 ref（投影随后变为 null）。 */
  goalClear(agentId: string, ref: GoalRef): Promise<RpcResult<GoalRef>> {
    return this.call<GoalRef>("goals/clear", { agentId, ref });
  }
}

function isUnauthorizedFailure(err: unknown): boolean {
  return (
    err instanceof TransportFailure &&
    err.code === TRANSPORT_ERROR_CODES.httpStatus &&
    /\bHTTP\s+401\b/.test(err.message)
  );
}

function isMissingEndpointFailure(err: unknown): boolean {
  return err instanceof TransportFailure && err.code === TRANSPORT_ERROR_CODES.httpStatus && /HTTP\s*404\b/.test(err.message);
}

function isMissingEndpointResult(res: RpcResult<unknown>): boolean {
  return !res.ok && (res.error.code === "gateway/method-unavailable" || res.error.code === "gateway/invocation-unavailable");
}
