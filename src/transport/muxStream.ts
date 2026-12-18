/**
 * DSH 0.1.2-rc.1 remote.mux 物理连接层（批 3 重写）。
 *
 * 契约事实（对照本机 0.1.2-rc.1 官方源码核实）：
 * - WS 端点 `/api/remote.mux`（URL 由 baseUrl http→ws 转换）；握手带 Cookie header
 *   （DshCookieAuth.cookieHeader() 或注入的 cookieHeader 函数，与 DshClient 一致）。
 * - 帧协议（stream-protocol.js）：
 *   客户端 → 服务端：{type:"open", streamId, endpoint, payload} | {type:"cancel", streamId}
 *   服务端 → 客户端：{type:"item", streamId, value?} | {type:"end", streamId} |
 *                   {type:"error", streamId, error:{code,message,details}}
 * - 一个物理 WS 承载多个逻辑流（streamId 多路复用）。语义要点（stream-client.js）：
 *   - 连接断开 → 所有活跃流 fail（RemoteStreamCarrierError）；逻辑层决定重连/重开（批 4 负责）
 *   - 无效帧（非法 JSON/非法结构/二进制）→ 整个物理连接判定损坏，close(4002) 并 fail 所有流
 *   - 逻辑流终止（迭代器 return / abort）→ 发 {type:"cancel", streamId}（尽力而为）
 * - 复杂度取舍（批 3 YAGNI）：不做官方 RemoteStream 的 generation/自动重开协议——
 *   断线后活跃流以明确错误终止（绝不挂起），物理层指数退避自动重连，重连后上层可再 open
 *   （批 4 用 follow snapshot 的 cursor 续传）。
 */
import WebSocket from "ws";
import type { SecureContext } from "tls";
import type { DshCookieAuth } from "./auth";
import { mintId, type RemoteStreamClientMessage, type RemoteStreamServerMessage } from "./types";
import { clearTimer, setTimer } from "../utils/timers";
import { describeUnknown } from "../utils/describe";

export type MuxState = "connected" | "reconnecting";

/** 物理载体故障（连接断开/坏帧/停用）：可重试的流终止原因，与官方 RemoteStreamCarrierError 对应。 */
export class RemoteStreamCarrierError extends Error {
  constructor(
    message: string,
    readonly code?: string,
    readonly cause?: unknown
  ) {
    super(message);
    this.name = "RemoteStreamCarrierError";
  }
}

function formatCarrierError(fallbackMessage: string, err?: unknown): RemoteStreamCarrierError {
  if (err instanceof RemoteStreamCarrierError) return err;
  if (err instanceof Error) {
    const rawCode = (err as { code?: unknown }).code;
    const code = typeof rawCode === "string" ? rawCode : undefined;
    const baseMsg = err.message || fallbackMessage;
    const msg = code && code.length > 0 && !baseMsg.includes(code) ? `${code}: ${baseMsg}` : baseMsg;
    return new RemoteStreamCarrierError(msg, code, err);
  }
  if (err !== undefined) {
    return new RemoteStreamCarrierError(describeUnknown(err), undefined, err);
  }
  return new RemoteStreamCarrierError(fallbackMessage);
}

/** 服务端 error 帧还原的逻辑流错误：按 code 判别（session/not-found 等），details 原样携带。 */
export class RemoteStreamError extends Error {
  constructor(readonly code: string, message: string, readonly details: Record<string, unknown> = {}) {
    super(message);
    this.name = "RemoteStreamError";
  }
}

export interface RemoteMuxTransportOptions {
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  /** 批 1 的 cookie 认证器（与 DshClient 一致；真机必须注入）。 */
  auth?: DshCookieAuth;
  /** 测试注入：cookieHeader 函数（返回完整 Cookie 头值，不含 Cookie: 前缀）。 */
  cookieHeader?: () => Promise<string>;
  /** 可选自定义 WSS TLS 解析器（注入 `ca` / `secureContext`）。 */
  tls?: (wsUrl: string) => Promise<{ ca?: Array<string | Buffer>; secureContext?: SecureContext }>;
  /** 状态变化（去重后的转换）：main.ts 接状态栏。 */
  onState?: (state: MuxState) => void;
  /**
   * 每次「连接被拒绝」都会回调一次（**不去重**）。
   *
   * `onState` 对同值去重，只适合驱动状态栏；任何需要「失败次数」的逻辑必须用这个回调，
   * 否则只会收到首次通知。典型用途：main.ts 的换端口自愈（连续失败 N 次后重新发现入口）。
   */
  onRefused?: () => void;
  /** WS 握手收到 HTTP 401（例如设备被注销）时回调，供认证层作废缓存并限频轮换 nonce。 */
  onUnauthorized?: (rejectedCookie?: string) => void;
}

/** 指数退避延迟（纯函数）：attempt 从 1 起算，cap 封顶。 */
export function backoffDelay(attempt: number, baseMs: number, maxMs: number): number {
  const n = Math.max(attempt - 1, 0);
  return Math.min(maxMs, baseMs * 2 ** n);
}

/** 坏帧触发物理连接关闭的协议码（与官方 stream-client.js 一致）。 */
export const INVALID_FRAME_CLOSE_CODE = 4002;

const WS_OPEN = 1; // WebSocket.OPEN（避免直接依赖 ws 运行时常量）

interface StreamInbox {
  queue: RemoteStreamServerMessage[];
  waiters: Array<{ resolve: (frame: RemoteStreamServerMessage) => void }>;
  /** 载体故障观察者：fail 时立即拒绝（唤醒阻塞在「等待 socket」阶段的流，避免挂起）。 */
  failureWaiters: Array<(error: Error) => void>;
  failure: Error | null;
}

function createInbox(): StreamInbox {
  return { queue: [], waiters: [], failureWaiters: [], failure: null };
}

function inboxPush(inbox: StreamInbox, frame: RemoteStreamServerMessage): void {
  if (inbox.failure) return;
  inbox.queue.push(frame);
  inbox.waiters.shift()?.resolve(frame);
}

function inboxFail(inbox: StreamInbox, error: Error): void {
  if (inbox.failure) return;
  inbox.failure = error;
  inbox.queue = [];
  for (const waiter of inbox.waiters.splice(0)) waiter.resolve(undefined as unknown as RemoteStreamServerMessage);
  for (const reject of inbox.failureWaiters.splice(0)) reject(error);
}

async function inboxNext(inbox: StreamInbox): Promise<RemoteStreamServerMessage> {
  while (inbox.queue.length === 0) {
    if (inbox.failure) throw inbox.failure;
    await new Promise<RemoteStreamServerMessage>((resolve) => inbox.waiters.push({ resolve }));
  }
  return inbox.queue.shift() as RemoteStreamServerMessage;
}

/** 流级故障承诺：inbox.fail 时拒绝（永不 resolve），供与 socket 等待竞速。 */
function inboxFailure(inbox: StreamInbox): Promise<never> {
  return new Promise<never>((_, reject) => {
    if (inbox.failure) reject(inbox.failure);
    else inbox.failureWaiters.push(reject);
  });
}

/** AbortSignal.reason → Error（非 Error reason 归一化，避免上层拿到裸字符串 throw）。 */
function abortError(reason?: unknown): Error {
  return reason instanceof Error ? reason : new Error(reason === undefined ? "stream aborted" : describeUnknown(reason));
}

/** 严格校验服务端帧（镜像官方 parseRemoteStreamServerMessage 的 exact-keys 校验；非法即抛）。 */
export function parseRemoteStreamServerMessage(text: string): RemoteStreamServerMessage {
  let decoded: unknown;
  try {
    decoded = JSON.parse(text);
  } catch (cause) {
    throw new Error(`Remote stream message is not JSON: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) {
    throw new Error("Remote stream message must be an object");
  }
  const value = decoded as Record<string, unknown>;
  const keys = Reflect.ownKeys(value).map(String);
  const exact = (...expected: string[]) =>
    keys.length === expected.length && expected.every((k) => Object.prototype.hasOwnProperty.call(value, k));
  const validId = (v: unknown): v is string => typeof v === "string" && v.length > 0;
  const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  if (value.type === "item" && (exact("type", "streamId") || exact("type", "streamId", "value")) && validId(value.streamId)) {
    return value as unknown as RemoteStreamServerMessage;
  }
  if (value.type === "end" && exact("type", "streamId") && validId(value.streamId)) {
    return value as unknown as RemoteStreamServerMessage;
  }
  if (
    value.type === "error" &&
    exact("type", "streamId", "error") &&
    validId(value.streamId) &&
    isRecord(value.error) &&
    Reflect.ownKeys(value.error).length === 3 &&
    Object.prototype.hasOwnProperty.call(value.error, "code") &&
    Object.prototype.hasOwnProperty.call(value.error, "message") &&
    Object.prototype.hasOwnProperty.call(value.error, "details") &&
    typeof value.error.code === "string" &&
    typeof value.error.message === "string" &&
    isRecord(value.error.details)
  ) {
    return value as unknown as RemoteStreamServerMessage;
  }
  throw new Error("invalid Remote stream server message");
}

/**
 * remote.mux 物理连接：一个 WS 多路复用多个逻辑流。
 *
 * - `open(endpoint, args, signal?)` → AsyncIterable<T>（一个逻辑流；item.value 逐帧产出）
 * - 断线/坏帧/stop 时活跃流以 RemoteStreamCarrierError 终止（不挂起），物理层自动退避重连
 * - 重连后上层可再 open（批 4 用 cursor 续传）
 */
export class RemoteMuxTransport {
  private socket: WebSocket | null = null;
  private stopped = false;
  private attempt = 0;
  private lastState: MuxState | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingConnect: Promise<WebSocket> | null = null;
  /** 与 pendingConnect 配对的唯一标识；finish() 用它判断自己是否是当前在途连接（避免 TDZ）。 */
  private pendingToken: object | null = null;
  /** 所有在途连接尝试的中止钩子：rebind/stop 时立刻拒绝等待者并终止未完成握手的 socket。 */
  private readonly inFlightAborters = new Set<(err: RemoteStreamCarrierError) => void>();
  private generation = 0;
  private readonly streams = new Map<string, StreamInbox>();
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  /** 凭据来源。可变：换端口时 authority 变了，必须换新的 cookie 生产者（见 rebindBaseUrl）。 */
  private cookie: (() => Promise<string>) | undefined;
  private tls: ((wsUrl: string) => Promise<{ ca?: Array<string | Buffer>; secureContext?: SecureContext }>) | undefined;
  private readonly onState: ((state: MuxState) => void) | undefined;
  private readonly onRefused: (() => void) | undefined;
  private readonly onUnauthorized: ((rejectedCookie?: string) => void) | undefined;
  private focusCleanup: (() => void) | null = null;
  /** 最近一次连接失败是否为 ECONNREFUSED（服务未启动）：决定退避策略。 */
  private lastRefused = false;
  /** 自上次成功连接以来是否出现过 ECONNREFUSED：供状态栏给出「DSH 未运行」的可执行提示（诊断用，不参与退避）。 */
  private refusedSinceOpen = false;

  constructor(
    private baseUrl: string,
    options: RemoteMuxTransportOptions = {}
  ) {
    this.backoffBaseMs = options.backoffBaseMs ?? 500;
    // 封顶 8s（旧 30s 使 DSH 重启期间 attempt 推到高位后恢复等待最长 30~32 秒，真机验收 #5「33 秒未恢复」根因）：
    // 本地 DSH 启动约 10~30 秒，期间会失败数次推高 attempt；8s 封顶保证服务就绪后最坏 8 秒内恢复。
    this.backoffMaxMs = options.backoffMaxMs ?? 8000;
    this.onState = options.onState;
    this.onRefused = options.onRefused;
    const auth = options.auth;
    this.onUnauthorized = options.onUnauthorized ?? (auth ? (rejected) => auth.invalidateOnUnauthorized(rejected) : undefined);
    this.tls = options.tls;
    if (options.cookieHeader) this.cookie = options.cookieHeader;
    else if (auth) this.cookie = () => auth.cookieHeader();
  }

  /** 当前状态（最近一次去重后的转换）。 */
  get state(): MuxState | null {
    return this.lastState;
  }

  /**
   * 自上次连接成功以来是否出现过「连接被拒绝」。
   * `lastRefused` 在每次调度重连时被清空（它是退避策略的输入），故 UI 不能直接读它——这里保留一个粘性标记，
   * 让状态栏能把「重连中…」升级为「DSH 未运行（连接被拒绝）」，用户才知道该去启动 DSH。
   */
  get serviceDown(): boolean {
    return this.refusedSinceOpen;
  }

  /**
   * 原地切换到另一个入口（DSH 桌面端每次启动换随机端口，这是常态）。
   *
   * 为什么不重建 transport 实例：`manager`/`approvals`/`globalStreams` 全都持有本实例，
   * 换实例等于把整条 runtime 依赖重挂一遍。这里只换地址，对象身份保持不变。
   *
   * 必须同时做的三件事（少一件都会出问题）：
   * 1. `generation++` + 关旧 socket —— 否则旧地址在途的帧会串进新连接
   *    （`receive()` 靠 `this.socket !== socket` 守卫，换地址后旧 socket 就"合法"了）。
   * 2. 复位 `attempt`/`lastRefused` —— 否则新地址首连会沿用旧地址推高的退避档位。
   * 3. 复位 `refusedSinceOpen` —— 否则状态栏会一直显示「DSH 未运行」，
   *    而用户明明刚把 DSH 起在另一个端口上。
   *
   * 不置 `stopped`：换地址后若此前处于活动状态（start() 过且未 stop()），
   * 这里直接续上连接——调用方不该被要求"记得再调一次 start()"，
   * 漏调就会静默停在 reconnecting，正是本函数要消灭的那类故障。
   */
  rebindBaseUrl(
    baseUrl: string,
    cookieHeader?: () => Promise<string>,
    tls?: ((wsUrl: string) => Promise<{ ca?: Array<string | Buffer>; secureContext?: SecureContext }>) | null
  ): void {
    const wasActive = !this.stopped;
    this.baseUrl = baseUrl;
    // 凭据来源必须一起换：cookie 名 = `dsh-auth-<sha256(authority)>`，authority 含端口，
    // 只换地址会继续用旧 authority 签的 cookie → 新地址 401（现场表现是"端口换对了还是连不上"）。
    // 注意不能依赖构造期 `() => auth.cookieHeader()` 那个闭包：它捕获的是**旧 auth 对象**，
    // 换端口后旧 auth 的 authority 已经错了。
    if (cookieHeader) this.cookie = cookieHeader;
    if (tls !== undefined) this.tls = tls ?? undefined;
    this.generation++; // 在途连接与帧全部失效
    const socket = this.socket;
    this.socket = null;
    this.pendingConnect = null;
    this.pendingToken = null;
    this.attempt = 0;
    this.lastRefused = false;
    this.refusedSinceOpen = false;
    if (this.reconnectTimer) {
      clearTimer(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const supersededErr = new RemoteStreamCarrierError("api gateway: Remote stream connection attempt superseded");
    for (const abortAttempt of Array.from(this.inFlightAborters)) abortAttempt(supersededErr);
    this.inFlightAborters.clear();
    // 立即终止所有旧连接上的活跃流，避免 open()/streamIter() 永久挂起
    this.failAll(new RemoteStreamCarrierError("api gateway: Remote stream transport rebound"));
    try {
      socket?.close(1000, "rebind");
    } catch {
      // 关旧连接是尽力而为：失败也不该阻断换地址
    }
    if (wasActive) {
      this.emitState("reconnecting");
      this.start();
    }
  }

  /** 物理 WS 地址：baseUrl http(s)→ws(s) + /api/remote.mux。 */
  muxUrl(): string {
    let u: URL;
    try {
      u = new URL(this.baseUrl);
    } catch (err) {
      throw new RemoteStreamCarrierError(
        `auth/base-url-invalid: baseUrl is not a parseable URL: ${JSON.stringify(this.baseUrl)}`,
        "auth/base-url-invalid",
        err
      );
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      throw new RemoteStreamCarrierError(
        `auth/base-url-scheme-invalid: baseUrl must be an http/https address: ${JSON.stringify(this.baseUrl)}`,
        "auth/base-url-scheme-invalid"
      );
    }
    if (u.username !== "" || u.password !== "" || u.search !== "" || u.hash !== "" || /[?#]/u.test(this.baseUrl)) {
      throw new RemoteStreamCarrierError(
        `auth/base-url-invalid: baseUrl must not include credentials, query string, or hash fragment: ${JSON.stringify(this.baseUrl)}`,
        "auth/base-url-invalid"
      );
    }
    u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
    const basePath = u.pathname.replace(/\/+$/u, "");
    u.pathname = `${basePath}/api/remote.mux`;
    return u.toString();
  }

  /**
   * 认证因 401 轮换 nonce 后，若当前仍有活跃连接则主动关闭重连，
   * 确保 WS 与后续 RPC 使用同一新登录（同一 Peer），避免 `$events/result` 报 interactions-forbidden。
   */
  reconnectAfterAuthRotation(): void {
    if (this.stopped || this.socket?.readyState !== WS_OPEN) return;
    try {
      this.socket.close(1000, "auth-rotated");
    } catch {
      // 尽力而为：旧 socket 异常关闭后由 close 路径重连
    }
  }

  /** 开始物理连接保持（空闲也保持连接，与官方「keeps it connected while idle」一致）。 */
  start(): void {
    if (this.stopped) this.stopped = false;
    if (!this.focusCleanup) this.installFocusReconnect(); // 渲染进程挂失焦重连兜底（Node 测试环境 window 为测试注入的别名）
    if (this.socket?.readyState === WS_OPEN || this.pendingConnect) return;
    // 必须走 waitForSocket()：它会把这次尝试登记进 pendingConnect。
    // 若直接 connect()，紧随其后的 open() → waitForSocket() 会看到 pendingConnect 为空，
    // 于是再发一次连接 → 双连 → 服务端帧回到另一条 socket，被 receive() 的
    // `this.socket !== socket` 守卫静默丢弃（表现为流永远收不到数据）。
    void this.waitForSocket().catch(() => {
      /* 失败已由 close 路径调度退避重试 */
    });
  }

  /** 停止：fail 所有活跃流、关闭 socket、清除重连定时器（停用后不再重连）。 */
  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimer(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.focusCleanup?.();
    this.focusCleanup = null;
    this.generation++; // 在途 socket 与连接尝试全部失效
    const socket = this.socket;
    this.socket = null;
    this.pendingConnect = null;
    this.pendingToken = null;
    this.lastState = null;
    const stopErr = new RemoteStreamCarrierError("api gateway: Remote stream transport stopped");
    for (const abortAttempt of Array.from(this.inFlightAborters)) abortAttempt(stopErr);
    this.inFlightAborters.clear();
    this.failAll(stopErr);
    try {
      socket?.close(1000, "disposed");
    } catch {
      // 关旧连接是尽力而为
    }
  }

  /**
   * 打开一个逻辑流。args 为该端点的线上 args（session/* 为 {request:{...}}；session/control 与 $events 恒为空对象 {}），
   * 物理层原样包装为 payload {args}。返回 AsyncIterable<T>（item.value 逐帧产出；end 结束；error 抛 RemoteStreamError；
   * 断线/坏帧/abort/stop 抛 RemoteStreamCarrierError 或 abort reason）。
   */
  open<T = unknown>(endpoint: string, args: Record<string, unknown> = {}, signal?: AbortSignal): AsyncIterable<T> {
    if (this.stopped) throw new RemoteStreamCarrierError("api gateway: Remote stream transport disposed");
    if (signal?.aborted) throw abortError(signal.reason);
    return this.streamIter<T>(endpoint, { args }, signal);
  }

  private async *streamIter<T>(endpoint: string, payload: unknown, signal?: AbortSignal): AsyncIterable<T> {
    const streamId = mintId();
    const inbox = createInbox();
    this.streams.set(streamId, inbox);
    if (!this.socket || this.socket.readyState !== WS_OPEN) this.start();
    let opened = false;
    let sentCancel = false;
    let openedSocket: WebSocket | null = null;
    const sendCancel = () => {
      if (sentCancel || !opened) return;
      sentCancel = true;
      if (openedSocket && this.socket === openedSocket && openedSocket.readyState === WS_OPEN) {
        try {
          openedSocket.send(JSON.stringify({ type: "cancel", streamId } satisfies RemoteStreamClientMessage));
        } catch {
          /* 尽力而为：取消帧失败由物理层关闭兜底 */
        }
      }
    };
    const onAbort = () => inboxFail(inbox, abortError(signal?.reason));
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      // inboxFailure 是竞速落败方：race 结束后其拒绝由 no-op handler 承接（防 unhandledRejection 噪音）。
      const failPromise = inboxFailure(inbox);
      failPromise.catch(() => {});
      const socketPromise = this.waitForSocket();
      socketPromise.catch(() => {}); // 竞速落败方（如 abort 先到而连接稍后失败）
      const socket = await Promise.race([
        socketPromise,
        failPromise,
        ...(signal?.aborted ? [Promise.reject(abortError(signal.reason))] : []),
      ]);
      if (signal?.aborted) throw abortError(signal.reason);
      if (socket.readyState !== WS_OPEN) throw new RemoteStreamCarrierError("api gateway: Remote stream socket closed before opening");
      openedSocket = socket;
      socket.send(
        JSON.stringify({ type: "open", streamId, endpoint, payload } satisfies RemoteStreamClientMessage)
      );
      opened = true;
      while (true) {
        const frame = await Promise.race([inboxNext(inbox), ...(signal ? [abortPromise(signal)] : [])]);
        if (signal?.aborted) throw abortError(signal.reason);
        if (frame.type === "item") {
          yield frame.value as T;
          continue;
        }
        if (frame.type === "error") {
          throw new RemoteStreamError(frame.error.code, frame.error.message, frame.error.details ?? {});
        }
        return; // end：逻辑流正常终止
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      this.streams.delete(streamId);
      sendCancel();
    }
  }

  private waitForSocket(): Promise<WebSocket> {
    if (this.socket?.readyState === WS_OPEN) return Promise.resolve(this.socket);
    if (this.stopped) return Promise.reject(new RemoteStreamCarrierError("api gateway: Remote stream transport disposed"));
    if (!this.pendingConnect) {
      const token = {};
      this.pendingToken = token;
      this.pendingConnect = this.connect(token);
    }
    return this.pendingConnect;
  }

  /** 建立一次物理连接（带 Cookie 握手头）；失败由 close 路径调度退避重试。 */
  private connect(attemptToken: object = {}): Promise<WebSocket> {
    const gen = ++this.generation;
    this.emitState("reconnecting");
    const promise = new Promise<WebSocket>((resolve, reject) => {
      let settled = false;
      let inFlightSocket: WebSocket | null = null;
      const abortAttempt = (err: RemoteStreamCarrierError) => {
        finish(() => reject(err));
        if (inFlightSocket && inFlightSocket.readyState !== WS_OPEN) {
          try {
            inFlightSocket.terminate();
          } catch {
            // 尽力终止被取代的握手 socket
          }
        }
      };
      this.inFlightAborters.add(abortAttempt);
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        this.inFlightAborters.delete(abortAttempt);
        // 不能写成 `this.pendingConnect === promise`：`finish` 可能在下面这行 `const promise`
        // 初始化完成之前就被同步调用（例如 `new WebSocket()` 同步抛错），此时访问 `promise`
        // 会抛 TDZ 的 ReferenceError，把真正的原因（URL 非法等）掩盖掉。
        // 改用本次尝试独有的 token 比较，无 TDZ 风险。
        if (this.pendingToken === attemptToken) {
          this.pendingConnect = null;
          this.pendingToken = null;
        }
        fn();
      };
      /** 无 socket 的失败路径：拒绝在途等待者并调度退避重试（凭据稍后可能出现，DshCookieAuth 失败后自动重读）。 */
      const failWithoutSocket = (err: Error) => {
        finish(() => reject(err));
        if (gen === this.generation && !this.stopped) {
          this.scheduleReconnect();
        }
      };
      void (async () => {
        let headers: { cookie?: string } | undefined;
        let sentCookie: string | undefined;
        if (this.cookie) {
          try {
            sentCookie = await this.cookie();
            headers = { cookie: sentCookie };
          } catch (err) {
            failWithoutSocket(err instanceof Error ? err : new Error(String(err)));
            return;
          }
        }
        if (gen !== this.generation || this.stopped) {
          finish(() => reject(new RemoteStreamCarrierError("api gateway: Remote stream connection attempt superseded")));
          return;
        }
        let url: string;
        try {
          url = this.muxUrl();
        } catch (err) {
          failWithoutSocket(formatCarrierError("WebSocket URL invalid", err));
          return;
        }
        let tlsOpts: { ca?: Array<string | Buffer>; secureContext?: SecureContext } | undefined;
        if (this.tls) {
          try {
            tlsOpts = await this.tls(url);
          } catch (err) {
            failWithoutSocket(formatCarrierError("api gateway: Remote stream TLS setup failed", err));
            return;
          }
          if (gen !== this.generation || this.stopped) {
            finish(() => reject(new RemoteStreamCarrierError("api gateway: Remote stream connection attempt superseded")));
            return;
          }
        }
        let socket: WebSocket;
        let socketError: unknown;
        try {
          const wsOptions: WebSocket.ClientOptions & { secureContext?: SecureContext } = {
            handshakeTimeout: 5000,
            headers: headers ?? {},
            ...(tlsOpts?.secureContext
              ? { secureContext: tlsOpts.secureContext }
              : tlsOpts?.ca
                ? { ca: tlsOpts.ca }
                : {}),
          };
          socket = new WebSocket(url, wsOptions);
          inFlightSocket = socket;
        } catch (err) {
          failWithoutSocket(
            formatCarrierError(`WebSocket construction failed: ${err instanceof Error ? err.message : String(err)}`, err)
          );
          return;
        }
        socket.on("open", () => {
          if (gen !== this.generation || this.stopped) {
            // 被更新的连接尝试取代：拒绝等待者（绝不悬挂）并关闭多余 socket
            finish(() => reject(new RemoteStreamCarrierError("api gateway: Remote stream connection attempt superseded")));
            socket.close(1000, "superseded");
            return;
          }
          finish(() => {
            this.socket = socket;
            this.attempt = 0;
            this.refusedSinceOpen = false;
            this.emitState("connected");
            resolve(socket);
          });
        });
        socket.on("message", (data, isBinary) => this.receive(socket, data, isBinary));
        socket.on("close", () => {
          if (gen !== this.generation) {
            finish(() => reject(new RemoteStreamCarrierError("api gateway: Remote stream connection attempt superseded")));
            return;
          }
          const closeErr = formatCarrierError(
            "api gateway: Remote stream WebSocket closed before opening",
            socketError
          );
          finish(() => reject(closeErr));
          this.onLost(socket, socketError);
        });
        socket.on("error", (err) => {
          socketError = err;
          if (gen !== this.generation || this.stopped) return;
          /* WS 握手被服务端 401 拒绝（ws 报 Unexpected server response: 401）：作废缓存以便下次重连换签 */
          if (err instanceof Error && /\b401\b/.test(err.message)) {
            this.onUnauthorized?.(sentCookie);
          }
          /* close 事件随后触发；记录 ECONNREFUSED 供 close 路径选择退避策略（服务未启动时固定短间隔轮询） */
          if (err && typeof err === "object" && (err as { code?: string }).code === "ECONNREFUSED") {
            this.lastRefused = true;
            const firstRefusalSinceOpen = !this.refusedSinceOpen;
            this.refusedSinceOpen = true;
            // 状态值没变（仍是 reconnecting），但状态栏取词所依据的原因变了：必须绕过去重再通知一次。
            // 否则「DSH 未运行（连接被拒绝）」永远显示不出来——真机复现：杀入口 35 秒后状态栏仍停在
            // 「重连中…」，而用户需要的是「未运行」这条可执行结论。
            if (firstRefusalSinceOpen) this.notifyState();
            // 但**每次**被拒都必须让消费方知道：`emitState` 对同值去重，所以
            // onState("reconnecting") 只会在状态翻转时到达一次。如果只在首次拒绝时通知，
            // 依赖「连续失败次数」的上层逻辑（main.ts 的换端口自愈）永远只收到 1 次，
            // 阈值 3 就永远达不到 —— 真机表现：杀掉旧端口后状态栏正确显示「未运行」，
            // 但插件不会去发现新端口，用户仍须重载 Obsidian。
            this.onRefused?.();
          }
        });
      })();
    });
    return promise;
  }

  /** 收到一帧：严格校验后按 streamId 分发；坏帧判定物理连接损坏 → close(4002) + fail 所有流。 */
  private receive(socket: WebSocket, data: unknown, isBinary: boolean): void {
    if (this.socket !== socket) return;
    let frame: RemoteStreamServerMessage;
    try {
      if (isBinary) throw new Error("Remote stream WebSocket requires text messages");
      frame = parseRemoteStreamServerMessage(Buffer.isBuffer(data) ? data.toString("utf8") : String(data));
    } catch (err) {
      const failure = new RemoteStreamCarrierError(
        `api gateway: invalid Remote stream frame: ${err instanceof Error ? err.message : String(err)}`
      );
      this.socket = null;
      this.failAll(failure);
      socket.close(INVALID_FRAME_CLOSE_CODE, "invalid Remote stream frame");
      return;
    }
    const inbox = this.streams.get(frame.streamId);
    if (inbox) inboxPush(inbox, frame);
    // 未知 streamId 静默丢弃（官方语义：streams.get(streamId)?.push）
  }

  /** 物理连接丢失：fail 所有活跃流 + 状态切 reconnecting + 退避重连。 */
  private onLost(socket: WebSocket, cause?: unknown): void {
    if (this.socket === socket) this.socket = null;
    this.failAll(formatCarrierError("api gateway: Remote stream WebSocket closed", cause));
    this.emitState("reconnecting");
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer !== null) return;
    this.attempt += 1;
    // 服务未启动（ECONNREFUSED）：固定 2s 轮询（DSH 启动通常 10~30 秒，2s 间隔保证就绪后最坏 2 秒发现）；
    // 其它失败（握手失败/坏帧/凭据）才指数退避。
    const delay = this.lastRefused ? 2000 : backoffDelay(this.attempt, this.backoffBaseMs, this.backoffMaxMs);
    this.lastRefused = false;
    this.reconnectTimer = setTimer(() => {
      this.reconnectTimer = null;
      if (!this.stopped && !this.socket) {
        void this.connect().catch(() => {
          /* close 路径已调度下一次重试 */
        });
      }
    }, delay);
  }

  /**
   * 窗口失焦时 Electron/Chromium 会节流 setTimeout（background timer throttling），
   * 退避定时器可能被拖慢到远超预期（真机复测 #5：封顶 8s 仍 +11.6s 未恢复）。
   * 挂 window focus 监听：窗口重新激活/聚焦时立即尝试重连，绕开被节流的定时器。
   * 无 addEventListener 的环境（Node 测试）静默跳过——测试由 scheduleReconnect 退避覆盖。
   */
  private installFocusReconnect(): void {
    const win = window as unknown as { addEventListener?: (t: string, h: () => void) => void; removeEventListener?: (t: string, h: () => void) => void };
    if (!win.addEventListener) return;
    const handler = () => {
      if (this.stopped || this.socket) return;
      if (this.reconnectTimer !== null) {
        clearTimer(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      void this.connect().catch(() => {
        /* 失败继续走 close 路径退避 */
      });
    };
    win.addEventListener("focus", handler);
    // visibilitychange 兜底（某些 Electron 版本 focus 不触发时，切回可见也重连）
    // 用 typeof 探测（避免 global 对象；Node 测试环境无 document → 跳过 visibility 路径，focus 已覆盖）
    const doc: { visibilityState?: string; addEventListener?: (t: string, h: () => void) => void; removeEventListener?: (t: string, h: () => void) => void } | undefined = typeof document === "undefined" ? undefined : document;
    if (doc?.addEventListener) {
      const visHandler = () => {
        if (doc.visibilityState === "visible") handler();
      };
      doc.addEventListener("visibilitychange", visHandler);
      this.focusCleanup = () => {
        win.removeEventListener?.("focus", handler);
        doc.removeEventListener?.("visibilitychange", visHandler);
      };
    } else {
      this.focusCleanup = () => {
        win.removeEventListener?.("focus", handler);
      };
    }
  }

  private failAll(error: Error): void {
    for (const inbox of this.streams.values()) inboxFail(inbox, error);
  }

  private emitState(state: MuxState): void {
    if (this.lastState !== state) {
      this.lastState = state;
      this.onState?.(state);
    }
  }

  /**
   * 强制再通知一次「当前状态」。
   *
   * 用途：**状态值没变、但派生 UI 的依据变了**。目前唯一的场景是 `refusedSinceOpen` 由 false 翻到 true——
   * 状态仍是 `reconnecting`，可状态栏要靠 `serviceDown` 才能在「重连中…」和「DSH 未运行（连接被拒绝）」
   * 之间取词。走 `emitState` 会被去重吞掉，状态栏就永远停在含糊的那句上。
   * `onState` 的消费方按「状态字符串」判断（只有 `connected` 分支有副作用），重复收到同一个值是安全的。
   */
  private notifyState(): void {
    this.onState?.(this.lastState ?? "reconnecting");
  }
}

/** signal.aborted 时立即拒绝的承诺（避免逐轮轮询 abort 状态）。 */
function abortPromise(signal: AbortSignal): Promise<never> {
  return new Promise<never>((_, reject) => {
    if (signal.aborted) reject(abortError(signal.reason));
    else signal.addEventListener("abort", () => reject(abortError(signal.reason)), { once: true });
  });
}
