import { clearTimer, setTimer } from "./utils/timers";
import { resolveLanguageSetting, type LanguageSetting } from "./i18n";

export interface DshPluginSettings {
  dshUrl: string;
  mentionMaxChars: number;
  inlineEditTimeoutSec: number;
  historyPageSize: number;
  inlineEditSessionId: string;
  /**
   * DSH 凭据文件的完整路径覆盖（留空 = 自动：`$DSH_HOME/.credentials.yaml`，取不到则 `~/.dsh/.credentials.yaml`）。
   *
   * 用于 DSH home 非默认且 `$DSH_HOME` 不可达的场景——Obsidian 以 GUI 方式启动时通常拿不到该环境变量，
   * 此时用户在这里手填路径是唯一确定性途径（TASK-034 记录的兼容性缺口）。
   */
  dshCredentialsPath: string;
  /**
   * 可选：自定义 HTTPS CA 根证书文件路径（PEM 格式；留空 = 使用默认信任库，若存在 `$NODE_EXTRA_CA_CERTS` 则自动兜底）。
   *
   * 仅在连接 `https://` / `wss://` 地址时读取，适用于 mkcert、自签或内网私有 CA 签发的服务端证书。
   */
  dshCaCertPath: string;
  /** 界面语言偏好：auto 跟随 Obsidian，zh/en 手动锁定。 */
  language: LanguageSetting;
}

export const DEFAULT_SETTINGS: DshPluginSettings = {
  dshUrl: "http://127.0.0.1:3080",
  mentionMaxChars: 8000,
  inlineEditTimeoutSec: 180,
  // 20 条消息/页：超长会话播种与「加载更早」的 Markdown 渲染量更轻（50 条大消息一次性渲染可能导致渲染进程卡死白屏，观察中）
  historyPageSize: 20,
  inlineEditSessionId: "",
  dshCredentialsPath: "",
  dshCaCertPath: "",
  language: "auto",
};

/** 设置防抖落盘延迟（ms）：输入过程中只改内存值，停顿后写一次盘。 */
export const SETTINGS_SAVE_DEBOUNCE_MS = 300;

/** 设置模型：负责 load/save 与便捷访问器；UI 面板在后续任务实现。 */
export class DshSettings {
  values: DshPluginSettings = { ...DEFAULT_SETTINGS };
  /** 挂起的防抖落盘句柄；null = 无计时器在跑。 */
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * 是否有「内存已改、尚未落盘」的内容。
   * 与计时器分开记：防抖写入失败时计时器已清、内容仍然脏，`flush()` 才有机会重试
   *（否则「改完 → 防抖写失败 → 关面板」会静默丢掉最后一次改动）。
   */
  private dirty = false;
  /** 单调递增的落盘请求代次；防止慢写入在并发/超时之后倒序覆盖新配置。 */
  private requestedSeq = 0;
  /** 最近一次已成功写入 host.saveData 的请求代次。 */
  private persistedSeq = 0;
  /** 串行化 host.saveData 队列，保证同时间最多一个磁盘写入在途。 */
  private writeChain: Promise<void> = Promise.resolve();
  /** 当前正在执行 host.saveData 的活跃写入计数。 */
  private activeWriteCount = 0;

  /** 当前是否有底层 host.saveData 写入正在进行中。 */
  get isPersisting(): boolean {
    return this.activeWriteCount > 0;
  }

  /** 内存态是否存在尚未落盘生效的修改（含防抖挂起、串行队列等待或上次失败待重试）。 */
  get hasUnpersistedChanges(): boolean {
    return this.dirty || this.saveTimer !== null || this.persistedSeq < this.requestedSeq;
  }

  constructor(
    private host: {
      loadData(): Promise<unknown>;
      saveData(data: unknown): Promise<void>;
    }
  ) {}

  async load(): Promise<void> {
    const raw = await this.host.loadData();
    const data =
      typeof raw === "object" && raw !== null && !Array.isArray(raw)
        ? (raw as Partial<DshPluginSettings>)
        : {};
    this.values = {
      ...DEFAULT_SETTINGS,
      ...data,
      dshCredentialsPath: typeof data.dshCredentialsPath === "string" ? data.dshCredentialsPath : DEFAULT_SETTINGS.dshCredentialsPath,
      dshCaCertPath: typeof data.dshCaCertPath === "string" ? data.dshCaCertPath : DEFAULT_SETTINGS.dshCaCertPath,
      language: resolveLanguageSetting(data.language),
    };
  }

  /**
   * 将当前设置落盘排队到串行写入链：
   * - 前序慢写入尚未完成时，后续写入严格等待其结束后再读取最新 `this.values` 快照写入，绝不倒序覆盖；
   * - 若多个写入同时排队，只需保证在各自 `targetSeq` 之前最后一次最新快照成功写入即可（合并冗余磁盘写）。
   */
  private enqueueWrite(): Promise<void> {
    const targetSeq = ++this.requestedSeq;
    this.dirty = true;
    const run = async (): Promise<void> => {
      if (this.persistedSeq >= targetSeq && !this.dirty) {
        return;
      }
      const snapshotSeq = this.requestedSeq;
      const snapshot: DshPluginSettings = { ...this.values };
      this.dirty = false;
      this.activeWriteCount += 1;
      try {
        await this.host.saveData(snapshot);
        if (snapshotSeq > this.persistedSeq) {
          this.persistedSeq = snapshotSeq;
        }
        if (this.requestedSeq > snapshotSeq) {
          this.dirty = true;
        }
      } catch (err) {
        if (this.persistedSeq < this.requestedSeq) {
          this.dirty = true;
        }
        throw err;
      } finally {
        this.activeWriteCount -= 1;
      }
    };
    const next = this.writeChain.then(run, run);
    this.writeChain = next.catch(() => undefined);
    return next;
  }

  /**
   * 立即落盘，并取消任何挂起的防抖写入（挂起写入的内容与本次相同，重复写没必要）。
   *
   * 语义要求「写完即生效」的调用点必须走这里，不能走 `saveDebounced()`：
   * - `/clear`（`chatView.handleClear`）与内联编辑新建会话（`inlineEdit.ensureSession`）
   *   直接改写 `values.inlineEditSessionId`，若被防抖吞掉，紧接着的重建会拿到过期会话 id；
   * - 设置面板的「重置内联会话」按钮同理。
   */
  async save(): Promise<void> {
    this.cancelPendingSave();
    await this.enqueueWrite();
  }

  /**
   * 防抖落盘：连续调用只在**最后一次**调用后 ms 毫秒落盘一次（设置面板逐键输入用，
   * 避免每敲一个字符就写一次 data.json）。
   *
   * 落盘失败只记日志：防抖写入没有调用方能接住异常（`void` 路径），抛出会变成
   * unhandled rejection；内容保留脏标记，卸载/关面板的 `flush()` 会再试一次。
   */
  saveDebounced(ms: number = SETTINGS_SAVE_DEBOUNCE_MS): void {
    this.cancelPendingSave();
    this.dirty = true;
    this.saveTimer = setTimer(() => {
      this.saveTimer = null;
      this.writeNow();
    }, ms);
  }

  /** 有未落盘内容则立刻落盘，否则等待在途写入收敛后复核（插件卸载 / 设置面板关闭时调用）。 */
  async flush(): Promise<void> {
    if (!this.dirty && this.saveTimer === null) {
      await this.writeChain;
      if (!this.dirty && this.saveTimer === null) return;
    }
    this.cancelPendingSave();
    await this.enqueueWrite();
  }

  /** 触发一次落盘（防抖计时器到点）。此刻起新的改动会重新置脏。 */
  private writeNow(): void {
    void this.enqueueWrite().catch((err) => {
      console.error("[dsh-bridge] 设置保存失败:", err);
    });
  }

  private cancelPendingSave(): void {
    if (this.saveTimer === null) return;
    clearTimer(this.saveTimer);
    this.saveTimer = null;
  }

  /** 去掉尾部斜杠的 DSH 地址。 */
  get dshUrl(): string {
    return this.values.dshUrl.replace(/\/+$/, "");
  }
}

export type BoundedSaveOutcome =
  | { status: "saved" }
  | { status: "pending" }
  | { status: "failed"; error: unknown };

/**
 * 等待一次设置落盘最多 `maxWaitMs` 毫秒（异常封装在返回值中，不产生未捕获拒绝）：
 * - 落盘在窗口内成功 → `{ status: "saved" }`；
 * - 落盘在窗口内明确抛错 → `{ status: "failed", error }`（调用方可据此提示失败并回滚）；
 * - 前序 `host.saveData` 长期挂起超时 → `{ status: "pending" }`（放行内存主流程，后台 `writeChain` 继续串行写最新快照）。
 */
export async function awaitSaveBounded(
  savePromise: Promise<unknown>,
  maxWaitMs = 100
): Promise<BoundedSaveOutcome> {
  let settledOutcome: BoundedSaveOutcome | null = null;
  const tracked = savePromise.then(
    (): BoundedSaveOutcome => {
      settledOutcome = { status: "saved" };
      return settledOutcome;
    },
    (error: unknown): BoundedSaveOutcome => {
      settledOutcome = { status: "failed", error };
      return settledOutcome;
    }
  );
  if (maxWaitMs <= 0) {
    await Promise.resolve();
    return settledOutcome ?? { status: "pending" };
  }
  return new Promise<BoundedSaveOutcome>((resolve) => {
    let done = false;
    const finish = (outcome: BoundedSaveOutcome) => {
      if (done) return;
      done = true;
      clearTimer(timer);
      resolve(outcome);
    };
    const timer = setTimer(() => finish(settledOutcome ?? { status: "pending" }), maxWaitMs);
    void tracked.then(finish);
  });
}
