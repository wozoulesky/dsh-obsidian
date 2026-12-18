import { Editor, getLanguage, Notice, Plugin, requireApiVersion, WorkspaceLeaf } from "obsidian";
import { installNodeShims } from "./transport/nodeShims";
import { awaitSaveBounded, DshSettings } from "./settings";
import { DshClient, TRANSPORT_ERROR_CODES, TransportFailure } from "./transport/client";
import { AUTH_ERROR_CODES, DshAuthError, DshCookieAuth, readDshHomeEnv } from "./transport/auth";
import { DshTlsCaProvider, readExtraCaCertsEnv } from "./transport/tls";
import type { MuxState, RemoteMuxTransport } from "./transport/muxStream";
import { SessionStore } from "./core/store";
import { SessionManager } from "./core/sessionManager";
import { ApprovalCenter, collectBackgroundNotices } from "./core/approvalCenter";
import { GlobalStreams } from "./core/globalStreams";
import { InlineEditService } from "./core/inlineEdit";
import { DshChatView, VIEW_TYPE_DSH_CHAT } from "./ui/chatView";
import { UnsentDraftStore } from "./ui/inputBox";
import { InlineEditModal } from "./ui/inlineEditModal";
import { DshSettingTab } from "./ui/settingsTab";
import { I18n, loadI18n, resolveEffectiveLanguage } from "./i18n";
import { canDiscoverLocalHttpUrl, candidateDshUrls, discoverDshUrls, firstReachableDshUrl, isValidHttpUrl, sameUrl } from "./core/diagnose";
import { createRefindState, onConnected, onDiscoveryResult, onReconnectFailure, resetRefindCooldown, shouldRefind } from "./core/refind";

/** 探测超时：回环上健康 DSH 的 `session/list` 是毫秒级，3s 只用兜住「端口被占用但不应答」的僵死情况。 */
const PROBE_TIMEOUT_MS = 3000;
/** 窗口聚焦触发轻量探测的最小间隔（ms），避免频繁切窗反复探测。 */
const FOCUS_REFIND_THROTTLE_MS = 5000;
/** 窗口聚焦允许触发全段临时端口扫描的最小间隔（ms），避免 DSH 未运行时切窗反复扫端口。 */
const FOCUS_SCAN_THROTTLE_MS = 30_000;

export interface DshRuntime {
  plugin: DshPlugin;
  settings: DshSettings;
  i18n: I18n;
  client: DshClient;
  /** remote.mux 物理层（client.mux）：main.ts 接状态栏与生命周期，会话 follow 由 SessionManager 按需开。 */
  mux: RemoteMuxTransport;
  store: SessionStore;
  manager: SessionManager;
  approvals: ApprovalCenter;
  inlineEdit: InlineEditService;
  unsentDrafts?: UnsentDraftStore;
  muxState: MuxState | null;
  /** 启动期后台端口引导是否仍在进行（供聊天视图在冷启动换端口前抑制误报提示）。 */
  bootstrapping?: boolean;
  onConnectionChange(listener: () => void): () => void;
  retryConnection(): Promise<boolean>;
}

export default class DshPlugin extends Plugin {
  settings = new DshSettings(this);
  runtime!: DshRuntime;
  statusBarEl!: HTMLElement;
  private ribbonEl: HTMLElement | null = null;
  /** 两条全局长流的生命周期（onload 创建，onunload stop）。 */
  private globalStreams: GlobalStreams | null = null;

  /** 换端口自愈的状态机（见 core/refind.ts 与 tryRefindDshUrl）。 */
  private refindState = createRefindState();
  private connectionListeners = new Set<() => void>();
  private notifiedApprovalIds = new Set<string>();
  private notifiedQuestionIds = new Set<string>();
  private lastFocusRefindAt = 0;
  private lastFocusScanAt = 0;
  private disposed = false;
  private disposers: Array<() => void> = [];
  private retryPromise: Promise<boolean> | null = null;
  private languageEpoch = 0;
  /** 按「归一化地址 + 凭据路径」复用的认证实例，避免探测与正式客户端各自登记一台设备。 */
  private authPool = new Map<string, DshCookieAuth>();
  /** 自定义 HTTPS CA 证书加载器与专用 Agent 缓存。 */
  private tlsProvider: DshTlsCaProvider | null = null;
  /** 正在等待在途请求自然结束后回收的旧 CA 提供器。 */
  private retiredTlsProviders = new Set<DshTlsCaProvider>();
  /** 最近一次生效的客户端连接配置签名（用于设置修改后按需热重绑）。 */
  private activeConnectionSignature = "";
  /** 连接配置/入口切换代际（含无效配置与手动修改），用于废止在途诊断与自动发现。 */
  private connectionConfigEpoch = 0;
  /** 最近一次生效的合法服务端入口、凭据路径与 DSH_HOME（用于区分同服重连与跨服切换）。 */
  private lastValidServerUrl = "";
  private lastValidCredentialsPath = "";
  private lastValidDshHome = "";

  getConnectionConfigEpoch(): number {
    return this.connectionConfigEpoch;
  }

  private captureAutoSwitchSnapshot(url: string): {
    url: string;
    epoch: number;
    credentialsPath: string;
    caCertPath: string;
  } {
    return {
      url,
      epoch: this.connectionConfigEpoch,
      credentialsPath: this.settings.values.dshCredentialsPath ?? "",
      caCertPath: this.settings.values.dshCaCertPath ?? "",
    };
  }

  private canAutoSwitchFrom(snapshot: {
    url: string;
    epoch: number;
    credentialsPath: string;
    caCertPath: string;
  }): boolean {
    if (this.disposed || !this.runtime) return false;
    if (this.connectionConfigEpoch !== snapshot.epoch) return false;
    if ((this.settings.values.dshCredentialsPath ?? "") !== snapshot.credentialsPath) return false;
    if ((this.settings.values.dshCaCertPath ?? "") !== snapshot.caCertPath) return false;
    const currentSettingUrl = this.settings.dshUrl;
    if (!canDiscoverLocalHttpUrl(currentSettingUrl)) return false;
    if (!sameUrl(currentSettingUrl, snapshot.url)) return false;
    if (!sameUrl(this.runtime.client.baseUrlForTest, snapshot.url)) return false;
    return true;
  }

  async onload(): Promise<void> {
    try {
      this.disposed = false;
      installNodeShims();
      await this.settings.load();
      this.statusBarEl = this.addStatusBarItem();

      // UI 语言：支持设置页手动锁定（zh/en）或自动跟随 Obsidian（auto）。
      // `getLanguage()` 自 Obsidian 1.8.7 起提供，老宿主（1.7.2–1.8.6）回退读取 localStorage.language，
      // 均拿不到或异常时回落中文，绝不在老宿主上因缺函数而拖垮 onload。
      const i18n = await this.loadCurrentI18n();

      const store = new SessionStore();
      // 非阻塞启动：先以已配置地址立刻建连并完成视图/命令/设置注册，后台并行探测与发现新端口。
      const configuredUrl = this.settings.dshUrl;
      const validConfiguredUrl = isValidHttpUrl(configuredUrl);
      const tls = validConfiguredUrl ? this.rebuildTlsProvider() : undefined;
      let runtime: DshRuntime;
      let connectEpoch = 0;

      const client = new DshClient({
        baseUrl: configuredUrl,
        ...(validConfiguredUrl
          ? { auth: this.authFor(configuredUrl), tls }
          : { cookieHeader: this.invalidUrlCookieHeader(configuredUrl) }),
        transportOptions: {
          // 每次连接被拒都计数（onState 对同值去重，只会在状态翻转时到一次），并通知 UI 感知 serviceDown 变化。
          onRefused: () => {
            if (this.disposed) return;
            onReconnectFailure(this.refindState);
            if (shouldRefind(this.refindState)) void this.tryRefindDshUrl(runtime.i18n);
            this.notifyConnectionListeners();
          },
          onState: (state) => {
            if (this.disposed) return;
            runtime.muxState = state;
            this.updateStatusBar();
            if (state === "connected") {
              // 连上了：清零换端口自愈的全部状态（下次断线要能重新自愈）
              onConnected(this.refindState);
              // 物理连接就绪：重开两条全局流（首次连接与每次重连统一走这里；
              // $events 重开会拿新 clientId，approvals 由 ready 帧重新绑定），并使旧斜杠命令缓存失效
              this.globalStreams?.startAll();
              runtime.manager.invalidateCommands();
              // 重连后独立同步 foreground currentId 与 background inlineEditSessionId，互不阻塞；若有在途 openSession 先等其收敛再按需补齐内联与前台同步
              const resyncEpoch = this.connectionConfigEpoch;
              const connEpoch = ++connectEpoch;
              let inlineResyncLaunched = false;
              const maybeResyncInline = (): void => {
                if (inlineResyncLaunched) return;
                const inlineId = this.settings.values.inlineEditSessionId;
                if (
                  !inlineId ||
                  inlineId === runtime.manager.currentId ||
                  inlineId === runtime.manager.pendingOpenSessionId ||
                  !runtime.store.getView(inlineId)
                ) {
                  return;
                }
                inlineResyncLaunched = true;
                void runtime.manager.resyncSession(inlineId, { inline: true }).catch((err) => {
                  console.error("[dsh-bridge] 内联会话重连同步失败:", err);
                });
              };

              maybeResyncInline();
              void (async () => {
                const pending = await runtime.manager.waitForPendingOpen();
                if (
                  this.disposed ||
                  this.connectionConfigEpoch !== resyncEpoch ||
                  connectEpoch !== connEpoch ||
                  runtime.muxState !== "connected"
                ) {
                  return;
                }
                maybeResyncInline();
                if (pending.hadPending && pending.succeeded && runtime.manager.hasActiveFollow(runtime.manager.currentId)) {
                  return;
                }
                const currentId = runtime.manager.currentId;
                if (!currentId) return;
                const outcome = await runtime.manager.resyncSession(currentId).catch((err) => {
                  console.error("[dsh-bridge] 重连同步失败:", err);
                  return "failed" as const;
                });
                if (
                  outcome === "not-found" &&
                  !this.disposed &&
                  this.connectionConfigEpoch === resyncEpoch &&
                  connectEpoch === connEpoch &&
                  runtime.muxState === "connected" &&
                  !runtime.manager.currentId
                ) {
                  await runtime.manager.refresh().catch((err) => console.error("[dsh-bridge] 重连后刷新会话列表失败:", err));
                  if (!this.disposed && this.connectionConfigEpoch === resyncEpoch && connectEpoch === connEpoch) {
                    this.notifyConnectionListeners();
                  }
                }
              })();
            }
            this.notifyConnectionListeners();
          },
        },
      });
      const approvals = new ApprovalCenter(client);
      const manager = new SessionManager({
        client,
        store,
        vaultPath: this.vaultPath(),
        settings: this.settings,
        t: (key, params) => runtime.i18n.t(key, params),
        // 服务端重启会丢掉进行中的回合（从未落库），重连对账时半截气泡被摘除——告知一次，避免文字静默消失
        onInterruptedTurnDropped: () => new Notice(runtime.i18n.t("chat.interruptedTurnDropped")),
      });
      this.globalStreams = new GlobalStreams(client, store, approvals, {
        // 全局流消费循环里的**非预期**异常（帧契约变化/解析 bug）必须留下痕迹：
        // 只 console 的话用户看不到，落一份日志到插件目录便于让用户回传。
        onUnexpectedError: (err) => {
          console.error("[dsh-bridge] 全局流消费异常:", err);
          void this.writePluginLog("stream-error.log", err);
        },
      });
      runtime = {
        plugin: this,
        settings: this.settings,
        i18n,
        client,
        mux: client.mux,
        store,
        manager,
        approvals,
        inlineEdit: undefined as unknown as InlineEditService,
        unsentDrafts: new UnsentDraftStore(),
        muxState: null,
        bootstrapping: true,
        onConnectionChange: (listener) => {
          this.connectionListeners.add(listener);
          return () => {
            this.connectionListeners.delete(listener);
          };
        },
        retryConnection: () => this.retryConnection(),
      };
      runtime.inlineEdit = new InlineEditService({ manager, store, settings: this.settings, t: (key, params) => runtime.i18n.t(key, params) });
      this.runtime = runtime;
      this.activeConnectionSignature = validConfiguredUrl
        ? this.connectionSignature(configuredUrl)
        : this.invalidConnectionSignature(configuredUrl);
      this.lastValidServerUrl = validConfiguredUrl ? configuredUrl : "";
      this.lastValidCredentialsPath = validConfiguredUrl ? (this.settings.values.dshCredentialsPath || "") : "";
      this.lastValidDshHome = validConfiguredUrl ? (readDshHomeEnv() ?? "") : "";

      this.syncProtectedSessions();
      this.disposers.push(store.onChange(() => this.syncProtectedSessions()));
      this.disposers.push(
        approvals.onChange(() => {
          if (this.disposed) return;
          const notices = collectBackgroundNotices(
            { approvalIds: this.notifiedApprovalIds, questionIds: this.notifiedQuestionIds },
            approvals.pendingApprovals,
            approvals.pendingQuestions,
            this.hasVisibleChatPanel()
          );
          for (const item of notices) {
            new Notice(runtime.i18n.t(item.key, item.params));
          }
        })
      );

      this.registerView(VIEW_TYPE_DSH_CHAT, (leaf: WorkspaceLeaf) => new DshChatView(leaf, runtime));
      this.ribbonEl = this.addRibbonIcon("bot", runtime.i18n.t("main.openPanel"), () => void this.activateView());
      this.addCommand({ id: "open-panel", name: runtime.i18n.t("main.openPanel"), callback: () => void this.activateView() });
      this.addCommand({
        id: "new-session",
        name: runtime.i18n.t("main.newSession"),
        callback: async () => {
          try {
            await manager.newSession();
            await this.activateView();
            const view = this.app.workspace.getLeavesOfType(VIEW_TYPE_DSH_CHAT)[0]?.view;
            if (view instanceof DshChatView) view.refreshHeader();
          } catch (err) {
            new Notice(runtime.i18n.t("main.newSessionFailed", { message: err instanceof Error ? err.message : String(err) }));
          }
        },
      });
      this.addCommand({
        id: "inline-edit",
        name: runtime.i18n.t("main.inlineEdit"),
        editorCallback: (editor: Editor) => new InlineEditModal(this.app, this.runtime, editor).open(),
      });
      this.addSettingTab(new DshSettingTab(this.app, this));
      this.lastFocusRefindAt = Date.now();
      this.lastFocusScanAt = this.lastFocusRefindAt;
      this.registerDomEvent(window, "focus", () => {
        if (this.disposed || runtime.muxState === "connected") return;
        const now = Date.now();
        if (now - this.lastFocusRefindAt < FOCUS_REFIND_THROTTLE_MS) return;
        this.lastFocusRefindAt = now;
        const allowScan = now - this.lastFocusScanAt >= FOCUS_SCAN_THROTTLE_MS;
        if (allowScan) this.lastFocusScanAt = now;
        // 切窗只做一次独立探测，不重置后台退避档位（避免 onRefused 紧接着再扫一轮）
        void this.tryFocusRefindDshUrl(runtime.i18n, allowScan);
      });

      if (validConfiguredUrl) {
        client.mux.start();
        void this.bootstrapConnection(configuredUrl);
      } else {
        this.refindState.givenUp = true;
        runtime.muxState = "reconnecting";
        runtime.bootstrapping = false;
        client.mux.stop();
        this.updateStatusBar();
      }
    } catch (err) {
      try {
        const dir = this.manifest.dir ?? `.obsidian/plugins/${this.manifest.id}`;
        await this.app.vault.adapter.write(`${dir}/load-error.log`, err instanceof Error ? (err.stack ?? err.message) : String(err));
      } catch {
        // 忽略日志写入失败
      }
      throw err;
    }
  }

  /**
   * 把异常追加到插件目录下的日志文件（尽力而为，绝不因写日志失败而影响功能）。
   * 用户回传这份文件就能定位「静默失效」类问题，无需开控制台。
   */
  private async writePluginLog(fileName: string, err: unknown): Promise<void> {
    try {
      const dir = this.manifest.dir ?? `.obsidian/plugins/${this.manifest.id}`;
      const path = `${dir}/${fileName}`;
      const text = err instanceof Error ? (err.stack ?? err.message) : String(err);
      let previous = "";
      try {
        previous = await this.app.vault.adapter.read(path);
      } catch {
        // 首次写入：文件还不存在
      }
      const stamped = `[${new Date().toISOString()}] ${text}\n`;
      // 只保留最近 32KB，避免无限增长
      const merged = (previous + stamped).slice(-32 * 1024);
      await this.app.vault.adapter.write(path, merged);
    } catch {
      // 日志是辅助手段：写不进去就算了，不能反过来影响功能
    }
  }

  private connectionSignature(baseUrl: string): string {
    return `${baseUrl}\0${this.settings.values.dshCredentialsPath || ""}\0${this.settings.values.dshCaCertPath || ""}\0${readDshHomeEnv() ?? ""}\0${readExtraCaCertsEnv() ?? ""}`;
  }

  private invalidConnectionSignature(rawUrl: string): string {
    return `invalid\0${this.connectionSignature(rawUrl)}`;
  }

  private invalidUrlCookieHeader(rawUrl: string): () => Promise<string> {
    return () =>
      Promise.reject(
        new DshAuthError(
          AUTH_ERROR_CODES.baseUrlInvalid,
          `baseUrl must be a valid http/https URL without query or hash: ${JSON.stringify(rawUrl)}`
        )
      );
  }

  private retireCurrentTlsProvider(): void {
    const prev = this.tlsProvider;
    this.tlsProvider = null;
    if (!prev) return;
    prev.retire();
    for (const old of this.retiredTlsProviders) {
      if (!old.hasPendingWork) this.retiredTlsProviders.delete(old);
    }
    if (prev.hasPendingWork) {
      this.retiredTlsProviders.add(prev);
    }
  }

  private rebuildTlsProvider(): DshTlsCaProvider {
    this.retireCurrentTlsProvider();
    const provider = new DshTlsCaProvider({
      caCertPath: this.settings.values.dshCaCertPath || undefined,
      extraCaCertsEnv: readExtraCaCertsEnv(),
    });
    this.tlsProvider = provider;
    return provider;
  }

  /** 判断下一连接入口是否与上一合法入口属于同一 DSH 服务端（同 URL 与凭据环境，或自动发现触发的本机根路径动态端口迁移）。 */
  private isSameServerScope(nextUrl: string, opts?: { autoDiscovered?: boolean }): boolean {
    if (!this.lastValidServerUrl) return false;
    const nextCreds = this.settings.values.dshCredentialsPath || "";
    const nextDshHome = readDshHomeEnv() ?? "";
    if (this.lastValidCredentialsPath !== nextCreds || this.lastValidDshHome !== nextDshHome) {
      return false;
    }
    if (sameUrl(this.lastValidServerUrl, nextUrl)) return true;
    return (
      opts?.autoDiscovered === true &&
      canDiscoverLocalHttpUrl(this.lastValidServerUrl) &&
      canDiscoverLocalHttpUrl(nextUrl)
    );
  }

  /** 按同服重连 vs 跨服切换分流清理服务端能力/会话/待决审批状态，并记录最新合法入口。 */
  private syncReboundState(nextUrl: string, opts?: { autoDiscovered?: boolean }): void {
    if (!this.runtime) return;
    if (this.isSameServerScope(nextUrl, opts)) {
      this.runtime.manager.resetCapabilities();
    } else {
      this.runtime.approvals.clear();
      this.runtime.manager.resetForServerSwitch();
      this.syncProtectedSessions();
    }
    this.lastValidServerUrl = nextUrl;
    this.lastValidCredentialsPath = this.settings.values.dshCredentialsPath || "";
    this.lastValidDshHome = readDshHomeEnv() ?? "";
  }

  /**
   * 同步设置页里的连接配置（DSH 地址 / 凭据路径 / CA 证书路径）到运行中客户端。
   * 当地址无效时立刻停用旧连接并阻止回退旧服务；当配置变化且地址合法时执行原地热切换。
   * 磁盘落盘在后台串行队列中收敛，绝不因挂起的慢写盘阻塞内存连接切换或阻止连接变更通知。
   */
  syncConnectionConfig(opts?: { notifyInvalid?: boolean }): Promise<boolean> {
    if (this.disposed || !this.runtime) return Promise.resolve(false);
    const flushInBackground = () => {
      void this.settings.flush().catch((err) => console.error("[dsh-bridge] 设置落盘失败:", err));
    };
    const targetUrl = this.settings.dshUrl;
    if (!isValidHttpUrl(targetUrl)) {
      const invalidSig = this.invalidConnectionSignature(targetUrl);
      if (invalidSig !== this.activeConnectionSignature) {
        this.retireCurrentTlsProvider();
        this.refindState = createRefindState();
        this.refindState.givenUp = true;
        // 必须先 stop() 再 rebindBaseUrl()，避免无效地址触发 mux 自动重连，并立即终止旧连接与活跃流
        this.runtime.mux.stop();
        this.runtime.client.rebindBaseUrl(targetUrl, this.invalidUrlCookieHeader(targetUrl), null);
        this.runtime.approvals.clear();
        this.runtime.manager.resetCapabilities();
        this.runtime.muxState = "reconnecting";
        this.activeConnectionSignature = invalidSig;
        this.connectionConfigEpoch += 1;
        this.updateStatusBar();
        this.notifyConnectionListeners();
      }
      flushInBackground();
      if (opts?.notifyInvalid) {
        new Notice(this.runtime.i18n.t("diag.unreachable"));
      }
      return Promise.resolve(false);
    }
    const nextSig = this.connectionSignature(targetUrl);
    if (nextSig === this.activeConnectionSignature) {
      flushInBackground();
      return Promise.resolve(true);
    }
    const wasStoppedForInvalid = this.activeConnectionSignature.startsWith("invalid\0");
    const tls = this.rebuildTlsProvider();
    this.refindState = createRefindState();
    this.runtime.client.rebindBaseUrl(targetUrl, this.authFor(targetUrl), tls);
    if (wasStoppedForInvalid) this.runtime.mux.start();
    this.activeConnectionSignature = nextSig;
    this.connectionConfigEpoch += 1;
    this.syncReboundState(targetUrl);
    flushInBackground();
    this.notifyConnectionListeners();
    this.runtime.manager
      .refresh()
      .then(() => {
        if (!this.disposed) this.notifyConnectionListeners();
      })
      .catch((err) => console.error("[dsh-bridge] 更新设置后刷新会话列表失败:", err));
    return Promise.resolve(true);
  }

  /** 凭据选项：探测用的一次性客户端与正式客户端共用，避免两处漂移（dshCredentialsPath 优先，$DSH_HOME → ~/.dsh）。 */
  private authOptions(baseUrl: string): ConstructorParameters<typeof DshCookieAuth>[0] {
    return {
      baseUrl,
      credentialsPath: this.settings.values.dshCredentialsPath || undefined,
      dshHome: readDshHomeEnv(),
    };
  }

  private authPoolKey(baseUrl: string): string {
    let origin = baseUrl;
    try {
      origin = new URL(baseUrl).origin;
    } catch {
      // 非法地址退化为原串（交由 DshCookieAuth 校验）
    }
    return `${origin}\0${this.settings.values.dshCredentialsPath || ""}\0${readDshHomeEnv() ?? ""}`;
  }

  private rememberAuth(key: string, auth: DshCookieAuth): void {
    if (this.authPool.has(key)) {
      this.authPool.delete(key);
    } else if (this.authPool.size >= 8) {
      const oldest = this.authPool.keys().next().value;
      if (oldest !== undefined) this.authPool.delete(oldest);
    }
    this.authPool.set(key, auth);
  }

  private authFor(baseUrl: string): DshCookieAuth {
    const key = this.authPoolKey(baseUrl);
    const existing = this.authPool.get(key);
    if (existing) return existing;
    const auth = new DshCookieAuth(this.authOptions(baseUrl));
    this.rememberAuth(key, auth);
    return auth;
  }

  /**
   * 用一次真实 `session.list` 探测某地址是不是可用的 DSH——同时穿过认证与 RPC 两层，
   * 通过即代表核心链路可用（判据与 `probeDshConnection` 一致，只是这里自带客户端）。
   *
   * 一次性客户端是安全的：`RemoteMuxTransport` 的构造函数无副作用（不 `start()` 就不建 socket / 定时器 / 焦点监听）。
   * 探测命中后缓存其 `DshCookieAuth`，供随后的 `applyBaseUrl` 直接复用，避免额外登记设备。
   * 任何异常一律返回 false——探测是尽力而为，不能把插件加载或设置面板拖挂。
   */
  async probeDshUrl(url: string): Promise<boolean> {
    if (this.disposed) return false;
    try {
      const startEpoch = this.connectionConfigEpoch;
      const startCreds = this.settings.values.dshCredentialsPath ?? "";
      const startCa = this.settings.values.dshCaCertPath ?? "";
      const tlsProvider = this.tlsProvider;
      const isProbeStale = (): boolean =>
        this.disposed ||
        this.connectionConfigEpoch !== startEpoch ||
        (this.settings.values.dshCredentialsPath ?? "") !== startCreds ||
        (this.settings.values.dshCaCertPath ?? "") !== startCa ||
        this.tlsProvider !== tlsProvider;
      const key = this.authPoolKey(url);
      const pooled = this.authPool.get(key);
      const auth = pooled ?? new DshCookieAuth(this.authOptions(url));
      const client = new DshClient({
        baseUrl: url,
        auth,
        shouldAbort: isProbeStale,
        tls: async (targetUrl) => {
          if (isProbeStale()) {
            throw new TransportFailure(
              TRANSPORT_ERROR_CODES.connectionFailed,
              "TLS provider superseded during probe"
            );
          }
          if (!tlsProvider) return {};
          const resolved = await tlsProvider.resolveForUrl(targetUrl);
          if (isProbeStale()) {
            throw new TransportFailure(
              TRANSPORT_ERROR_CODES.connectionFailed,
              "TLS provider superseded during probe"
            );
          }
          return resolved;
        },
        timeoutMs: PROBE_TIMEOUT_MS,
      });
      const result = await client.list();
      if (isProbeStale()) return false;
      if (result.ok === true) {
        if (!pooled) this.rememberAuth(key, auth);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  /**
   * 探测可用入口：动态发现（Linux `/proc/net/tcp`、0.2.1 Cookie、0.2.2+ 滑动窗口并发扫临时端口段）+ 静态候选（19387 / 3080），
   * 合并去重后并发探测；配置地址本身不重复进候选。都不通返回 null。
   *
   * @param allowScan 允许滑动窗口扫描兜底（本机实测 ~500ms）。
   * @param configuredOk 配置地址是否已被判定可用。若可用则跳过发现，尊重用户手填地址。
   */
  async findWorkingDshUrl(configuredUrl: string, allowScan = false, configuredOk?: Promise<boolean>): Promise<string | null> {
    if (configuredOk && (await configuredOk)) return null; // 配置地址可用：无需换
    // 与 candidateDshUrls 同一条纪律：本地端口发现只对明文 http:// 回环成立。
    // 用户若刻意配了远端或本机 https:// 入口，绝不能用本机 http:// 随机端口把它顶掉。
    const discoverable = canDiscoverLocalHttpUrl(configuredUrl);
    // Stage 1：L2 零扫描快速发现（/proc/net/tcp 或 0.2.1 Cookie）优先于 L1 静态兜底（19387/3080），
    // 避免同时运行 dsh web（3080）时把桌面版重启自愈劫持到 3080。
    const fastDiscovered = discoverable
      ? (await discoverDshUrls({ scan: false }).catch(() => [] as string[])).filter((url) => !sameUrl(url, configuredUrl))
      : [];
    const stage1Candidates = [...new Set([...fastDiscovered, ...candidateDshUrls(configuredUrl)])];
    const stage1Hit = await firstReachableDshUrl(stage1Candidates, (url) => this.probeDshUrl(url));
    if (stage1Hit !== null || !allowScan || !discoverable) return stage1Hit;

    // Stage 2：Stage 1 全部不可达（如残留陈旧 0.2.1 死 Cookie 端口）且允许扫描时，
    // 跳过 Cookie/proc 直接跑 L3 临时端口扫描，并剔除配置地址与已探测过的 Stage 1 候选。
    const scanned = await discoverDshUrls({ cookieFilePaths: [], procNetTcpPaths: [], scan: true }).catch(
      () => [] as string[]
    );
    const stage2Candidates = [...new Set(scanned)].filter(
      (url) => !sameUrl(url, configuredUrl) && !stage1Candidates.some((seen) => sameUrl(seen, url))
    );
    return firstReachableDshUrl(stage2Candidates, (url) => this.probeDshUrl(url));
  }

  /**
   * 读取 Obsidian 宿主语言：1.8.7+ 走官方 getLanguage()；
   * 更老版本兜底读 localStorage.language——Obsidian 仅在用户主动切换过语言后才写入该键，
   * 键缺失代表宿主流水线默认的英文界面；仅当拿不到 localStorage 或读抛错时回落 undefined（默认中文）。
   */
  private readHostLanguage(): string | undefined {
    if (requireApiVersion("1.8.7")) return getLanguage();
    try {
      const storage = typeof window !== "undefined" ? window.localStorage : undefined;
      if (!storage) return undefined;
      return storage.getItem("language") || "en";
    } catch {
      return undefined;
    }
  }

  private async loadCurrentI18n(): Promise<I18n> {
    const lang = resolveEffectiveLanguage(this.settings.values.language, () => this.readHostLanguage());
    return loadI18n(
      // 优先级：vault 根 dsh-bridge.i18n.json（用户可见可编辑，TASK-015）→ 插件目录 i18n.json（兼容旧路径）
      ["dsh-bridge.i18n.json", `${this.manifest.dir ?? `.obsidian/plugins/${this.manifest.id}`}/i18n.json`],
      (path) => this.app.vault.adapter.read(path),
      lang
    );
  }

  private updateStatusBar(): void {
    if (!this.statusBarEl || !this.runtime) return;
    const { muxState, mux, i18n } = this.runtime;
    if (muxState === null) return;
    // 断线原因要能落到状态栏：ECONNREFUSED = DSH 没在跑（最高频的「为什么连不上」），
    // 此时直接说「未运行」，而不是让用户对着「重连中…」猜。
    this.statusBarEl.setText(
      muxState === "connected"
        ? i18n.t("main.statusConnected")
        : mux.serviceDown
          ? i18n.t("main.statusNotRunning")
          : i18n.t("main.statusReconnecting")
    );
  }

  /** 设置页切换语言后原地重新加载 i18n 并刷新状态栏与所有已打开聊天面板（命令面板名需重载生效）。 */
  async reloadLanguage(): Promise<void> {
    if (this.disposed || !this.runtime) return;
    const epoch = ++this.languageEpoch;
    const nextI18n = await this.loadCurrentI18n();
    if (this.disposed || !this.runtime || epoch !== this.languageEpoch) return;
    this.runtime.i18n = nextI18n;
    this.ribbonEl?.setAttribute?.("aria-label", nextI18n.t("main.openPanel"));
    this.updateStatusBar();
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_DSH_CHAT)) {
      const view = leaf.view as { refreshLanguage?: () => void };
      if (typeof view.refreshLanguage === "function") view.refreshLanguage();
    }
    if (nextI18n.overrideSource !== null) {
      new Notice(nextI18n.t("settings.languageOverrideNotice", { path: nextI18n.overrideSource }));
    }
  }

  /** 启动后后台连接引导：先探已保存地址，不通且为 loopback 时再发起快速发现并原地热切换。 */
  private async bootstrapConnection(configuredUrl: string): Promise<void> {
    const snapshot = this.captureAutoSwitchSnapshot(configuredUrl);
    try {
      const ok = await this.probeDshUrl(configuredUrl);
      if (
        this.disposed ||
        this.connectionConfigEpoch !== snapshot.epoch ||
        (this.settings.values.dshCredentialsPath ?? "") !== snapshot.credentialsPath ||
        (this.settings.values.dshCaCertPath ?? "") !== snapshot.caCertPath ||
        !sameUrl(this.settings.dshUrl, configuredUrl) ||
        !sameUrl(this.runtime.client.baseUrlForTest, configuredUrl)
      ) {
        return;
      }
      if (ok) {
        this.runtime.manager
          .refresh()
          .then(() => {
            if (!this.disposed) this.notifyConnectionListeners();
          })
          .catch((err) => console.error("[dsh-bridge] 会话列表拉取失败:", err));
        return;
      }
      if (!this.canAutoSwitchFrom(snapshot)) return;
      const found = await this.findWorkingDshUrl(configuredUrl, true);
      if (!this.canAutoSwitchFrom(snapshot)) return;
      if (this.runtime.muxState === "connected") return;
      if (found !== null) {
        await this.applyBaseUrl(found, this.runtime.i18n, { notify: true, previous: configuredUrl, autoDiscovered: true });
      }
    } catch (err) {
      console.error("[dsh-bridge] 启动后台探测失败:", err);
    } finally {
      if (this.runtime) this.runtime.bootstrapping = false;
      if (!this.disposed) this.notifyConnectionListeners();
    }
  }

  /** 原地热切换到新 DSH 入口：换绑凭据与传输层、清零服务端能力位、落盘并刷新 UI 与会话列表。 */
  async applyBaseUrl(
    newUrl: string,
    i18n: I18n,
    opts?: { notify?: boolean; previous?: string; autoDiscovered?: boolean }
  ): Promise<void> {
    if (this.disposed || !this.runtime) return;
    const runtime = this.runtime;
    const previous = opts?.previous ?? runtime.client.baseUrlForTest;
    const wasStoppedForInvalid = this.activeConnectionSignature.startsWith("invalid\0");
    const tls = this.tlsProvider ?? this.rebuildTlsProvider();
    runtime.client.rebindBaseUrl(newUrl, this.authFor(newUrl), tls);
    if (wasStoppedForInvalid) runtime.mux.start();
    this.refindState = createRefindState();
    this.settings.values.dshUrl = newUrl;
    this.activeConnectionSignature = this.connectionSignature(this.settings.dshUrl);
    this.connectionConfigEpoch += 1;
    this.syncReboundState(newUrl, { autoDiscovered: opts?.autoDiscovered });
    const saveOutcome = await awaitSaveBounded(this.settings.save());
    if (saveOutcome.status === "failed") {
      console.error("[dsh-bridge] 自动切换地址后保存设置失败:", saveOutcome.error);
    }
    if (this.disposed) return;
    this.notifyConnectionListeners();
    if (opts?.notify) {
      new Notice(i18n.t("settings.dshUrlAutoSwitched", { url: newUrl, previous }));
    }
    runtime.manager
      .refresh()
      .then(() => {
        if (!this.disposed) this.notifyConnectionListeners();
      })
      .catch((err) => console.error("[dsh-bridge] 换端口后刷新会话列表失败:", err));
  }

  /** 手动重连（供聊天区「重新连接」按钮调用）：立刻解除冷却，优先探当前地址，再走快速端口发现。 */
  private async retryConnection(): Promise<boolean> {
    if (this.retryPromise) return this.retryPromise;
    const run = async (): Promise<boolean> => {
      try {
        if (this.disposed || !this.runtime) return false;
        const configOk = await this.syncConnectionConfig({ notifyInvalid: true });
        if (!configOk || this.disposed || !this.runtime) return false;
        const runtime = this.runtime;
        resetRefindCooldown(this.refindState);
        const currentUrl = runtime.client.baseUrlForTest;
        const snapshot = this.captureAutoSwitchSnapshot(currentUrl);
        const checkInterrupted = (): boolean | null => {
          if (runtime.muxState === "connected") return true;
          if (!sameUrl(runtime.client.baseUrlForTest, currentUrl)) {
            return !this.activeConnectionSignature.startsWith("invalid\0") && isValidHttpUrl(this.settings.dshUrl);
          }
          if (
            this.connectionConfigEpoch !== snapshot.epoch ||
            !sameUrl(this.settings.dshUrl, currentUrl) ||
            (this.settings.values.dshCredentialsPath ?? "") !== snapshot.credentialsPath ||
            (this.settings.values.dshCaCertPath ?? "") !== snapshot.caCertPath
          ) {
            return false;
          }
          return null;
        };
        if (await this.probeDshUrl(currentUrl)) {
          if (this.disposed) return false;
          const interrupted = checkInterrupted();
          if (interrupted !== null) return interrupted;
          runtime.mux.start();
          runtime.manager
            .refresh()
            .then(() => {
              if (!this.disposed) this.notifyConnectionListeners();
            })
            .catch((err) => console.error("[dsh-bridge] 重连刷新会话列表失败:", err));
          return true;
        }
        if (this.disposed) return false;
        const interruptedBeforeFind = checkInterrupted();
        if (interruptedBeforeFind !== null) return interruptedBeforeFind;
        if (!this.canAutoSwitchFrom(snapshot)) return false;
        const found = await this.findWorkingDshUrl(currentUrl, true);
        if (this.disposed) return false;
        const interruptedAfterFind = checkInterrupted();
        if (interruptedAfterFind !== null) return interruptedAfterFind;
        if (!this.canAutoSwitchFrom(snapshot)) return false;
        if (found !== null) {
          await this.applyBaseUrl(found, runtime.i18n, { notify: true, previous: currentUrl, autoDiscovered: true });
          return true;
        }
        return false;
      } catch (err) {
        console.error("[dsh-bridge] 手动重连失败:", err);
        return false;
      }
    };
    this.retryPromise = run().finally(() => {
      this.retryPromise = null;
    });
    return this.retryPromise;
  }

  private notifyConnectionListeners(): void {
    for (const listener of this.connectionListeners) {
      try {
        listener();
      } catch (err) {
        console.error("[dsh-bridge] connection 监听器异常:", err);
      }
    }
  }

  private syncProtectedSessions(): void {
    if (!this.runtime) return;
    const ids: string[] = [];
    if (this.runtime.manager.currentId) ids.push(this.runtime.manager.currentId);
    const inlineId = this.settings.values.inlineEditSessionId;
    if (inlineId) ids.push(inlineId);
    this.runtime.store.setProtectedSessionIds(ids);
  }

  private hasVisibleChatPanel(): boolean {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_DSH_CHAT);
    return leaves.some((leaf) => {
      const view = leaf.view as { isPanelVisible?: () => boolean; containerEl?: { isShown?: () => boolean } };
      if (typeof view.isPanelVisible === "function") return view.isPanelVisible();
      if (typeof view.containerEl?.isShown === "function") return view.containerEl.isShown();
      return true;
    });
  }

  vaultPath(): string {
    return (this.app.vault.adapter as unknown as { getBasePath(): string }).getBasePath();
  }

  /**
   * 连接持续失败时重新发现 DSH 入口并**热切换**（不重载插件）。
   * 触发时机与并发保护都收敛在 `core/refind.ts` 的状态机里。
   */
  private async tryRefindDshUrl(i18n: I18n): Promise<void> {
    const state = this.refindState;
    if (this.disposed || state.refinding || state.givenUp) return;
    const runtime = this.runtime;
    if (!runtime) return;
    state.refinding = true;
    try {
      const currentUrl = runtime.client.baseUrlForTest;
      const snapshot = this.captureAutoSwitchSnapshot(currentUrl);
      // 只对明文 http:// 回环做本机端口发现：远端或手动 https:// 入口绝不能被本机端口顶掉。
      if (!canDiscoverLocalHttpUrl(currentUrl)) {
        state.givenUp = true; // 非明文回环地址不适用本机端口发现，本轮不再尝试
        return;
      }
      if (!this.canAutoSwitchFrom(snapshot)) return;
      const reachable = await this.findWorkingDshUrl(currentUrl, true);
      if (runtime.muxState === "connected" || !this.canAutoSwitchFrom(snapshot)) {
        return;
      }
      // 没找到（DSH 可能还在启动）→ 累计 misses，满阈值进入渐进退避冷却。
      if (!onDiscoveryResult(state, reachable !== null) || reachable === null) return;
      await this.applyBaseUrl(reachable, i18n, { notify: true, previous: currentUrl, autoDiscovered: true });
    } catch (err) {
      console.error("[dsh-bridge] 重新发现 DSH 入口失败:", err);
    } finally {
      state.refinding = false;
    }
  }

  /**
   * 窗口切回触发的单次自愈探测：
   * - 命中新端口 → 原地热切；
   * - 未命中 → 保持后台渐进退避档位与冷却状态不变，避免一次切窗连带触发多次全段端口扫描。
   */
  private async tryFocusRefindDshUrl(i18n: I18n, allowScan: boolean): Promise<void> {
    const state = this.refindState;
    if (this.disposed || state.refinding) return;
    const runtime = this.runtime;
    if (!runtime || this.runtime.muxState === "connected") return;
    state.refinding = true;
    try {
      const currentUrl = runtime.client.baseUrlForTest;
      const snapshot = this.captureAutoSwitchSnapshot(currentUrl);
      if (!this.canAutoSwitchFrom(snapshot)) return;
      const reachable = await this.findWorkingDshUrl(currentUrl, allowScan);
      if (runtime.muxState === "connected" || !this.canAutoSwitchFrom(snapshot)) {
        return;
      }
      if (reachable !== null) {
        await this.applyBaseUrl(reachable, i18n, { notify: true, previous: currentUrl, autoDiscovered: true });
      }
    } catch (err) {
      console.error("[dsh-bridge] 窗口聚焦重新发现 DSH 入口失败:", err);
    } finally {
      state.refinding = false;
    }
  }

  async activateView(): Promise<void> {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE_DSH_CHAT)[0];
    if (!leaf) {
      const right = workspace.getRightLeaf(false);
      if (!right) {
        new Notice(this.runtime.i18n.t("main.openPanelFailed"));
        return;
      }
      await right.setViewState({ type: VIEW_TYPE_DSH_CHAT, active: true });
      leaf = right;
    }
    await workspace.revealLeaf(leaf);
    if (leaf.view instanceof DshChatView) {
      leaf.view.maybeShowNextApproval();
    }
  }

  onunload(): void {
    this.disposed = true;
    this.ribbonEl = null;
    for (const dispose of this.disposers) dispose();
    this.disposers = [];
    this.connectionListeners.clear();
    this.notifiedApprovalIds.clear();
    this.notifiedQuestionIds.clear();
    this.authPool.clear();
    this.tlsProvider?.dispose();
    this.tlsProvider = null;
    for (const old of this.retiredTlsProviders) {
      old.dispose();
    }
    this.retiredTlsProviders.clear();
    this.globalStreams?.stop();
    this.runtime?.mux?.stop();
    this.runtime?.unsentDrafts?.dispose();
    // 设置面板的逐键写入是防抖的（见 DshSettings.saveDebounced）：卸载时若仍有挂起写入，
    // 必须立刻发起落盘，否则用户最后改的那次设置会随插件一起丢掉。
    // 注意：saveData 是异步的，Obsidian 不会等它完成——这里只能把写请求尽早发出（<300ms 的窗口）。
    void this.settings.flush().catch((err) => console.error("[dsh-bridge] 卸载时设置落盘失败:", err));
  }
}
