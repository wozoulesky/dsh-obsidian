import { filterCommandSuggestions, matchSuggestToken, mergeCommandSuggestions } from "./prompts";
import {
  FALLBACK_IMAGE_LIMITS,
  formatBytes,
  formatImageRejection,
  validateImage,
  validateImageBatch,
  type ImageRejection,
  type ReadyImage,
} from "./imageAttach";
import { pickVaultImage } from "./imagePicker";
import { MentionIndex } from "./mentionIndex";
import { Notice } from "obsidian";
import { clearTimer, setTimer } from "../utils/timers";
import type { EventRef } from "obsidian";
import type { CommandDescriptor, ImageAttachmentLimits } from "../transport/types";
import type { DshRuntime } from "../main";
import type { SessionView } from "../core/eventFold";

/** 联想防抖窗口：窗口内连续输入只保留最后一次查询，避免每次按键都触发 `@` 全库扫描。 */
export const SUGGEST_DEBOUNCE_MS = 120;

export interface StashedDraftBatch {
  text: string;
  images: ReadyImage[];
}

export interface OrderedDraftBatch extends StashedDraftBatch {
  readonly order: number;
}

/**
 * 托管在视图生命周期之外（挂于 `DshRuntime`）的未发送/失败草稿暂存区：
 * 关闭聊天面板再重开、或在途提交在面板关闭后才被阻断/失败，正文与图片均保留，直到用户恢复/忽略或插件卸载。
 */
export class UnsentDraftStore {
  private items: Array<{ order: number; text: string; images: ReadyImage[] }> = [];
  private seq = 0;
  private disposed = false;
  private listeners = new Set<() => void>();

  get batches(): readonly StashedDraftBatch[] {
    return this.items.map(({ text, images }) => ({ text, images }));
  }

  get orderedBatches(): readonly OrderedDraftBatch[] {
    return this.items;
  }

  get isEmpty(): boolean {
    return this.items.length === 0;
  }

  reserveOrder(): number {
    return ++this.seq;
  }

  insert(batch: StashedDraftBatch, order?: number): void {
    if (this.disposed) return;
    const assigned = order ?? this.reserveOrder();
    if (assigned > this.seq) this.seq = assigned;
    const entry = {
      order: assigned,
      text: batch.text,
      images: [...batch.images],
    };
    const idx = this.items.findIndex((it) => it.order > assigned);
    if (idx === -1) {
      this.items.push(entry);
    } else {
      this.items.splice(idx, 0, entry);
    }
    this.notify();
  }

  push(batch: StashedDraftBatch): void {
    this.insert(batch);
  }

  replaceOrdered(next: readonly OrderedDraftBatch[]): void {
    if (this.disposed) return;
    this.items = next
      .map((b) => {
        if (b.order > this.seq) this.seq = b.order;
        return { order: b.order, text: b.text, images: [...b.images] };
      })
      .sort((a, b) => a.order - b.order);
    this.notify();
  }

  replaceAll(next: readonly StashedDraftBatch[]): void {
    if (this.disposed) return;
    this.items = next.map((b) => ({
      order: this.reserveOrder(),
      text: b.text,
      images: [...b.images],
    }));
    this.notify();
  }

  removeImage(batchIndex: number, imageIndex: number): void {
    if (this.disposed) return;
    const batch = this.items[batchIndex];
    if (!batch) return;
    if (imageIndex < 0 || imageIndex >= batch.images.length) return;
    batch.images.splice(imageIndex, 1);
    if (batch.text.length === 0 && batch.images.length === 0) {
      this.items.splice(batchIndex, 1);
    }
    this.notify();
  }

  clear(): void {
    if (this.items.length === 0) return;
    this.items = [];
    this.notify();
  }

  dispose(): void {
    this.disposed = true;
    this.items = [];
    this.listeners.clear();
  }

  onChange(listener: () => void): () => void {
    if (this.disposed) return () => undefined;
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of Array.from(this.listeners)) {
      listener();
    }
  }
}

const FALLBACK_DRAFT_STORES = new WeakMap<object, UnsentDraftStore>();

export function resolveUnsentDraftStore(runtime: DshRuntime | undefined): UnsentDraftStore {
  if (runtime?.unsentDrafts instanceof UnsentDraftStore) {
    return runtime.unsentDrafts;
  }
  if (runtime && typeof runtime === "object") {
    let store = FALLBACK_DRAFT_STORES.get(runtime);
    if (!store) {
      store = new UnsentDraftStore();
      FALLBACK_DRAFT_STORES.set(runtime, store);
    }
    return store;
  }
  return new UnsentDraftStore();
}

/**
 * 多行输入框 + `/` 与 `@` 联想弹层 + 图片附件 + Shift+Tab 计划模式切换。
 *
 * DOM 布局（顺序有约束，勿随意调整）：`wrap`（textarea + 联想弹层）是容器的**第一个**子元素，
 * 附件条（📎 + 已选图片 chip）挂在 wrap **之后**——联想弹层用绝对定位贴着 textarea，
 * 附件条另起一行放在输入框下方。
 */
export class DshInputBox {
  private wrap: HTMLElement;
  private textarea: HTMLTextAreaElement;
  private suggestEl: HTMLElement | null = null;
  private suggestKind: "slash" | "mention" | null = null;
  private suggestItems: string[] = [];
  private suggestIndex = 0;
  /** `@` 提及候选缓存（惰性重建，vault 集合变化时失效）。 */
  private mentionIndex: MentionIndex;
  /** vault 变更订阅句柄：由 dispose() 统一注销，避免 view 关闭后回调仍持引用。 */
  private mentionEventRefs: EventRef[] = [];
  private suggestTimer: ReturnType<typeof setTimeout> | null = null;
  /** 已选待发送图片（发送成功后清空；发送失败保留，便于重试）。 */
  private pendingImages: ReadyImage[] = [];
  private attachBar!: HTMLElement;
  private chipsEl!: HTMLElement;
  private addBtn?: HTMLButtonElement;
  /** 已渲染的 chip 数量：为 0 且无待清理项时完全不碰 DOM（也避免无谓的 empty()）。 */
  private renderedChips = 0;
  private draftStoreRef: UnsentDraftStore | null = null;
  private draftStoreUnsub: (() => void) | null = null;
  private draftBarEl: HTMLElement | null = null;
  /** 编辑区当前草稿对应的原始顺序号：用于关闭写回或失败回退时保持原有前后顺序。 */
  private composerOrder: number | null = null;
  private disposed = false;
  /** IME 组合输入中（compositionstart → true，compositionend → false）：此期间 Enter 归输入法。 */
  private composing = false;

  constructor(
    private container: HTMLElement,
    private runtime: DshRuntime,
    private getView: () => SessionView | undefined,
    private onSend: (text: string, images: ReadyImage[]) => Promise<boolean>,
    private onPlanToggle: (active: boolean) => void,
    /** 服务端命令清单提供者（`null` = 尚未拉取 → 联想退回内置兜底清单）。 */
    private getCommands: () => readonly CommandDescriptor[] | null = () => null
  ) {
    this.wrap = container.createDiv({ cls: "dsh-input-wrap" });
    this.textarea = this.wrap.createEl("textarea", { cls: "dsh-input", attr: { placeholder: this.runtime.i18n.t("input.placeholder") } });
    this.textarea.addEventListener("keydown", (e) => {
      void this.onKeydown(e);
    });
    // IME 组合输入状态跟踪。优先用标准的 compositionstart/end：比逐个判断 keydown
    // 事件上的 isComposing 更可靠（某些平台在 commit 那一拍 isComposing 已回落，
    // 而 compositionend 顺序稳定）。这里只做标记，实际拦截在 onKeydown。
    this.textarea.addEventListener("compositionstart", () => {
      this.composing = true;
    });
    this.textarea.addEventListener("compositionend", () => {
      this.composing = false;
    });
    this.textarea.addEventListener("input", () => {
      this.syncComposerOrderAfterEdit();
      this.scheduleSuggest();
    });
    this.buildAttachBar();

    const vault = this.runtime.plugin.app.vault;
    this.mentionIndex = new MentionIndex(vault);
    const invalidate = (): void => this.mentionIndex.invalidate();
    // 文件集合（路径）变化即失效；逐个注册——各事件回调签名不同，无法传联合类型的事件名。
    // 注意：Vault 没有 "changed" 事件（那是 MetadataCache 的），内容修改对应 "modify"；
    // "modify" 不改路径集合，保留它只是保守兜底。
    this.mentionEventRefs = [
      vault.on("create", invalidate),
      vault.on("delete", invalidate),
      vault.on("rename", invalidate),
      vault.on("modify", invalidate),
    ];
    this.draftStoreUnsub = this.draftStore.onChange(() => {
      if (!this.disposed) this.renderStashedDraft();
    });
    if (this.hasStashedDraft()) {
      this.renderStashedDraft();
    }
  }

  /** view 关闭时调用：取消挂起的联想查询、注销 vault 与草稿监听、把编辑区未提交内容写回 UnsentDraftStore 并清理当前 DOM。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.suggestTimer !== null) {
      clearTimer(this.suggestTimer);
      this.suggestTimer = null;
    }
    const vault = this.runtime.plugin.app.vault;
    for (const ref of this.mentionEventRefs) vault.offref(ref);
    this.mentionEventRefs = [];
    this.mentionIndex.invalidate();
    this.draftStoreUnsub?.();
    this.draftStoreUnsub = null;
    const rawComposerText = this.textarea.value;
    const normalizedComposerText = rawComposerText.trim().length > 0 ? rawComposerText : "";
    if (normalizedComposerText.length > 0 || this.pendingImages.length > 0) {
      const order = this.composerOrder ?? this.draftStore.reserveOrder();
      this.draftStore.insert(
        {
          text: normalizedComposerText,
          images: [...this.pendingImages],
        },
        order
      );
    }
    this.composerOrder = null;
    this.textarea.value = "";
    this.pendingImages = [];
    this.renderChips(); // 同步清掉 DOM 中的已选 chip，同时保留外部 draftStore 里的未发草稿以供重开恢复
    this.draftBarEl?.remove();
    this.draftBarEl = null;
    this.closeSuggest();
  }

  private syncComposerOrderAfterEdit(): void {
    if (this.textarea.value.trim().length === 0 && this.pendingImages.length === 0) {
      this.composerOrder = null;
    }
  }

  focus(): void {
    this.textarea.focus();
  }

  private get draftStore(): UnsentDraftStore {
    if (!this.draftStoreRef) {
      this.draftStoreRef = resolveUnsentDraftStore(this.runtime);
    }
    return this.draftStoreRef;
  }

  private currentImageLimits(): ImageAttachmentLimits {
    return this.getView()?.imageLimits ?? FALLBACK_IMAGE_LIMITS;
  }

  private hasStashedDraft(): boolean {
    return !this.draftStore.isEmpty;
  }

  /** 当前暂存的未发送草稿文本（仅暂存图片时为空串，无任何暂存项时为 null）。 */
  get unsentDraft(): string | null {
    const batches = this.draftStore.batches;
    if (batches.length === 0) return null;
    const texts = batches.map((b) => b.text).filter((t) => t.length > 0);
    return texts.length > 0 ? texts.join("\n") : "";
  }

  /** 当前暂存的未发送草稿图片批次。 */
  get unsentImages(): readonly ReadyImage[] {
    return this.draftStore.batches.flatMap((b) => b.images);
  }

  /**
   * 按提交批次恢复暂存的未发送草稿：
   * - 若当前待发区已有其它图片且与暂存批次合计超限，整批保留在暂存区并提示，绝不把旧文字混配到新图片上；
   * - 若当前待发区没有任何图片（无混配风险），即使暂存批次本身因会话限制收紧而超限，也整批取回编辑区（附超限提示）
   *   供用户直接编辑正文或逐张移除图片，杜绝草稿被锁死；实际发送前仍严格校验当前会话 imageLimits。
   */
  restoreUnsentDraft(): void {
    const currentBatches = this.draftStore.orderedBatches;
    if (currentBatches.length === 0) return;
    const limits = this.currentImageLimits();
    let workingImages = [...this.pendingImages];
    const restoredBatches: Array<{ order: number; text: string; images: ReadyImage[] }> = [];
    const remainingBatches: Array<{ order: number; text: string; images: ReadyImage[] }> = [];
    let blockedRejection: ImageRejection | null = null;
    let overLimitRestoredWarning: ImageRejection | null = null;

    for (const batch of currentBatches) {
      if (blockedRejection !== null) {
        remainingBatches.push({ order: batch.order, text: batch.text, images: [...batch.images] });
        continue;
      }
      const rejection =
        batch.images.length > 0
          ? validateImageBatch(workingImages, batch.images, limits)
          : null;
      if (rejection !== null) {
        if (workingImages.length > 0) {
          blockedRejection = rejection;
          remainingBatches.push({ order: batch.order, text: batch.text, images: [...batch.images] });
          continue;
        }
        overLimitRestoredWarning = rejection;
        restoredBatches.push({ order: batch.order, text: batch.text, images: [...batch.images] });
        workingImages = [...batch.images];
        blockedRejection = rejection;
        continue;
      }
      restoredBatches.push({ order: batch.order, text: batch.text, images: [...batch.images] });
      if (batch.images.length > 0) {
        workingImages = [...workingImages, ...batch.images];
      }
    }

    if (restoredBatches.length > 0) {
      const rawCurrentText = this.textarea.value;
      const normalizedCurrentText = rawCurrentText.trim().length > 0 ? rawCurrentText : "";
      const currentImages = [...this.pendingImages];
      const hasComposerContent = normalizedCurrentText.length > 0 || currentImages.length > 0;
      const combinedSegments: Array<{ order: number; text: string; images: ReadyImage[] }> = [
        ...restoredBatches,
      ];
      if (hasComposerContent) {
        const currentOrder = this.composerOrder ?? this.draftStore.reserveOrder();
        combinedSegments.push({
          order: currentOrder,
          text: normalizedCurrentText,
          images: currentImages,
        });
      }
      combinedSegments.sort((a, b) => a.order - b.order);

      const mergedTexts = combinedSegments.map((s) => s.text).filter((t) => t.length > 0);
      if (mergedTexts.length > 0) {
        const merged = mergedTexts.join("\n");
        this.textarea.value = merged;
        this.textarea.selectionStart = merged.length;
        this.textarea.setSelectionRange?.(merged.length, merged.length);
      }
      const mergedImages = combinedSegments.flatMap((s) => s.images);
      if (mergedImages.length > 0 || this.pendingImages.length > 0) {
        this.pendingImages = mergedImages;
        this.renderChips();
      }
      this.composerOrder = combinedSegments[0].order;
    }

    this.draftStore.replaceOrdered(remainingBatches);
    const noticeRejection = overLimitRestoredWarning ?? blockedRejection;
    if (noticeRejection !== null) {
      new Notice(formatImageRejection(noticeRejection, limits, (k, p) => this.runtime.i18n.t(k, p)));
    }
    this.textarea.focus();
  }

  /** 命令清单/目录加载完成后刷新联想（弹层开着时立刻用新数据重绘）。 */
  refreshSuggest(): void {
    this.updateSuggest();
  }

  /** 语言切换后原地刷新输入框占位符、图片按钮与联想弹层文案。 */
  refreshLanguage(): void {
    this.textarea.placeholder = this.runtime.i18n.t("input.placeholder");
    this.addBtn?.setText(this.runtime.i18n.t("input.attachImage"));
    if (this.hasStashedDraft()) this.renderStashedDraft();
    this.refreshSuggest();
  }

  /* ---- 图片附件（TASK-030 项 3）---- */

  /** 附件条：已选图片 chip + 📎 按钮（建在 wrap 之后，不影响联想弹层的绝对定位）。 */
  private buildAttachBar(): void {
    this.attachBar = this.container.createDiv({ cls: "dsh-attach-bar" });
    this.chipsEl = this.attachBar.createDiv({ cls: "dsh-attach-chips" });
    const addBtn = this.attachBar.createEl("button", { cls: "dsh-attach-add", text: this.runtime.i18n.t("input.attachImage"), attr: { type: "button" } });
    addBtn.addEventListener("click", () => void this.attachImage());
    this.addBtn = addBtn;
  }

  /** 选中 vault 内图片：vault API 读字节 → 按 imageLimits 校验 → 入待发队列。 */
  private async attachImage(): Promise<void> {
    const result = await pickVaultImage(this.runtime.plugin.app, this.runtime.i18n.t("input.imagePlaceholder"));
    if (!result.ok) {
      if (result.reason === "readFailed") new Notice(this.runtime.i18n.t("input.imageReadFailed"));
      else if (result.reason === "unsupported") new Notice(this.runtime.i18n.t("input.imageUnsupportedType", { types: FALLBACK_IMAGE_LIMITS.mediaTypes.join(", ") }));
      return; // 取消：静默
    }
    // 上限以会话投影为准；投影尚未到达时用保守默认值（见 imageAttach.FALLBACK_IMAGE_LIMITS）
    const limits = this.currentImageLimits();
    const rejection = validateImage(this.pendingImages, result.image, limits);
    if (rejection !== null) {
      new Notice(formatImageRejection(rejection, limits, (k, p) => this.runtime.i18n.t(k, p)));
      return;
    }
    this.pendingImages.push(result.image);
    this.renderChips();
  }

  /** 重绘 chip（数量未变且无残留时不碰 DOM）。 */
  private renderChips(): void {
    if (this.pendingImages.length === 0 && this.renderedChips === 0) return;
    this.chipsEl.empty();
    this.pendingImages.forEach((image, index) => {
      // 用 Obsidian 简写 createSpan（社区审核 prefer-create-el：字面量 "span"/"div" 不应传给 createEl）
      const chip = this.chipsEl.createSpan({ cls: "dsh-attach-chip" });
      chip.createSpan({ text: `${image.path} (${formatBytes(image.byteLength)})` });
      const remove = chip.createEl("button", { cls: "dsh-attach-remove", text: "✕", attr: { type: "button" } });
      remove.addEventListener("click", () => {
        this.pendingImages.splice(index, 1);
        this.syncComposerOrderAfterEdit();
        this.renderChips();
      });
    });
    this.renderedChips = this.pendingImages.length;
  }

  private async onKeydown(e: KeyboardEvent): Promise<void> {
    // IME（中文/日文输入法）组合输入中：Enter 是「确认候选词」，绝不能被当成发送/接受联想。
    // 缺这道守卫的后果是真实事故级的——用户按 Enter 上屏时会发送**未上屏的拼音**，
    // 且 textarea 已被清空，用户既发错内容又丢了正在打的字。
    // `isComposing` 是标准属性；同时用 compositionstart/end 跟踪的组合态兜底
    // （部分平台在 commit 那一拍 isComposing 已回落，而 compositionend 顺序更稳定）。
    if (this.composing || e.isComposing) return;
    if (this.suggestEl) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        this.suggestIndex = (this.suggestIndex + 1) % this.suggestItems.length;
        this.renderSuggest();
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        this.suggestIndex = (this.suggestIndex - 1 + this.suggestItems.length) % this.suggestItems.length;
        this.renderSuggest();
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        this.acceptSuggest();
        return;
      }
      if (e.key === "Tab" && !e.shiftKey) {
        e.preventDefault();
        this.acceptSuggest();
        return;
      }
      if (e.key === "Escape") {
        this.closeSuggest();
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      const rawText = this.textarea.value;
      const text = rawText.trim();
      const sentImages = [...this.pendingImages];
      if (text.length === 0 && sentImages.length === 0) return;
      if (sentImages.length > 0) {
        const limits = this.currentImageLimits();
        const rejection = validateImageBatch([], sentImages, limits);
        if (rejection !== null) {
          new Notice(formatImageRejection(rejection, limits, (k, p) => this.runtime.i18n.t(k, p)));
          return;
        }
      }
      // 提交瞬间独立认领本批文本与图片，避免重叠发送重复带图或彼此误清附件
      const submissionOrder = this.composerOrder ?? this.draftStore.reserveOrder();
      this.composerOrder = null;
      this.textarea.value = "";
      if (sentImages.length > 0) {
        this.pendingImages = [];
        this.renderChips();
      }
      this.closeSuggest();
      let ok = false;
      try {
        ok = await this.onSend(text, sentImages);
      } catch (err) {
        console.error("[dsh-bridge] 发送回调异常:", err);
        ok = false;
      }
      if (!ok) {
        this.recoverFailedSubmission(rawText, sentImages, submissionOrder);
      }
      return;
    }
    if (e.key === "Tab" && e.shiftKey) {
      e.preventDefault();
      await this.togglePlan();
    }
  }

  private async togglePlan(): Promise<void> {
    const view = this.getView();
    if (!view) return;
    const target = !view.plan.active;
    view.plan.pending = true; // 本地乐观标记；服务端 rc.6 不推送 plan 状态帧，不能依赖投影回执
    const ok = await this.onSend(target ? "/plan" : "/plan off", []);
    if (ok) {
      view.plan.active = target;
      view.plan.pending = false;
      if (this.getView() === view) {
        this.onPlanToggle(target); // 仅仍在当前会话时刷新该会话界面，避免跨会话串台
      }
    } else {
      view.plan.pending = false; // 失败回滚（onSend 内已提示）
    }
  }

  /** 防抖入口：窗口内重复输入只重置定时器，回调时读取最新文本（只保留最后一次查询）。 */
  private scheduleSuggest(): void {
    if (this.suggestTimer !== null) clearTimer(this.suggestTimer);
    this.suggestTimer = setTimer(() => {
      this.suggestTimer = null;
      this.updateSuggest();
    }, SUGGEST_DEBOUNCE_MS);
  }

  private updateSuggest(): void {
    const value = this.textarea.value;
    const cursor = this.textarea.selectionStart ?? value.length;
    const before = value.slice(0, cursor);
    const token = matchSuggestToken(before);
    if (!token) {
      this.closeSuggest();
      return;
    }
    const i18n = this.runtime.i18n;
    const items = token.kind === "slash"
      ? filterCommandSuggestions(mergeCommandSuggestions(this.getCommands(), (key, params) => i18n.t(key, params)), token.query).map(
          (c) => `${c.name} — ${c.description}`
        )
      : this.mentionIndex.candidates(token.query);
    if (items.length === 0) {
      this.closeSuggest();
      return;
    }
    this.suggestKind = token.kind;
    this.suggestItems = items;
    this.suggestIndex = 0;
    this.renderSuggest();
  }

  private renderSuggest(): void {
    this.closeSuggest();
    this.suggestEl = this.wrap.createDiv({ cls: "dsh-suggest" });
    this.suggestItems.forEach((item, i) => {
      const el = this.suggestEl!.createDiv({ cls: "dsh-suggest-item" + (i === this.suggestIndex ? " dsh-active" : "") });
      el.setText(item);
      el.addEventListener("click", () => {
        this.suggestIndex = i;
        this.acceptSuggest();
      });
    });
  }

  private acceptSuggest(): void {
    if (!this.suggestEl) return;
    const item = this.suggestItems[this.suggestIndex];
    if (item === undefined) return;
    const value = this.textarea.value;
    const cursor = this.textarea.selectionStart ?? value.length;
    const before = value.slice(0, cursor);
    const startMatch = before.match(/(@(?:file|folder):[^\s@]*|@[^\s@/]*|\/[^\s@/]*)$/);
    const start = startMatch ? before.length - startMatch[0].length : Math.max(before.lastIndexOf("@"), before.lastIndexOf("/"));
    const insert = this.suggestKind === "mention" ? item : item.split(" — ")[0];
    this.textarea.value = before.slice(0, start) + insert + value.slice(cursor);
    this.closeSuggest();
    this.textarea.focus();
  }

  private recoverFailedSubmission(rawText: string, sentImages: ReadyImage[], submissionOrder: number): void {
    const normalizedText = rawText.trim().length > 0 ? rawText : "";
    if (this.disposed) {
      if (normalizedText.length > 0 || sentImages.length > 0) {
        this.draftStore.insert(
          {
            text: normalizedText,
            images: [...sentImages],
          },
          submissionOrder
        );
      }
      return;
    }
    const inputOccupied = this.textarea.value.length > 0 || this.pendingImages.length > 0;
    const limits = this.currentImageLimits();
    const directRejection =
      !inputOccupied && sentImages.length > 0
        ? validateImageBatch([], sentImages, limits)
        : null;

    if (!inputOccupied && directRejection === null) {
      if (rawText.length > 0) {
        this.textarea.value = rawText;
        this.textarea.selectionStart = rawText.length;
        this.textarea.setSelectionRange?.(rawText.length, rawText.length);
      }
      if (sentImages.length > 0) {
        this.pendingImages = [...sentImages];
        this.renderChips();
      }
      if (rawText.length > 0 || sentImages.length > 0) {
        this.composerOrder = submissionOrder;
      }
      return;
    }

    if (normalizedText.length > 0 || sentImages.length > 0) {
      this.draftStore.insert(
        {
          text: normalizedText,
          images: [...sentImages],
        },
        submissionOrder
      );
    }
  }

  private renderStashedDraft(): void {
    this.draftBarEl?.remove();
    this.draftBarEl = null;
    if (this.disposed || !this.hasStashedDraft()) return;
    const batches = this.draftStore.batches;
    const rawCombined = batches
      .map((b) => b.text)
      .filter((t) => t.length > 0)
      .join(" ");
    const compact = rawCombined.replace(/\s+/gu, " ").trim();
    const textPart = compact.length > 48 ? `${compact.slice(0, 48)}…` : compact;
    const imageCount = batches.reduce((sum, b) => sum + b.images.length, 0);
    const imgPart =
      imageCount > 0 ? this.runtime.i18n.t("chat.imageCount", { count: imageCount }) : "";
    const preview = textPart && imgPart ? `${textPart} (${imgPart})` : textPart || imgPart;
    const bar = this.container.createDiv({ cls: "dsh-unsent-draft-bar" });
    bar.createSpan({
      cls: "dsh-unsent-draft-text",
      text: this.runtime.i18n.t("input.unsentDraft", { preview }),
    });
    const restoreBtn = bar.createEl("button", {
      cls: "dsh-unsent-draft-restore",
      text: this.runtime.i18n.t("input.restoreDraft"),
      attr: { type: "button" },
    });
    restoreBtn.addEventListener("click", () => {
      this.restoreUnsentDraft();
    });
    const dismissBtn = bar.createEl("button", {
      cls: "dsh-unsent-draft-dismiss",
      text: "✕",
      attr: { type: "button" },
    });
    dismissBtn.addEventListener("click", () => {
      this.draftStore.clear();
    });
    const detailsEl = bar.createDiv({ cls: "dsh-unsent-draft-details" });
    batches.forEach((batch, batchIndex) => {
      const itemEl = detailsEl.createDiv({ cls: "dsh-unsent-draft-item" });
      if (batch.text.length > 0) {
        itemEl.createDiv({ cls: "dsh-unsent-draft-fulltext", text: batch.text });
      }
      if (batch.images.length > 0) {
        const chipsWrap = itemEl.createDiv({ cls: "dsh-unsent-draft-chips" });
        batch.images.forEach((image, imageIndex) => {
          const chip = chipsWrap.createSpan({ cls: "dsh-attach-chip dsh-unsent-draft-chip" });
          chip.createSpan({ text: `${image.path} (${formatBytes(image.byteLength)})` });
          const removeBtn = chip.createEl("button", {
            cls: "dsh-attach-remove dsh-unsent-draft-image-remove",
            text: "✕",
            attr: { type: "button" },
          });
          removeBtn.addEventListener("click", () => {
            this.draftStore.removeImage(batchIndex, imageIndex);
          });
        });
      }
    });
    this.draftBarEl = bar;
  }

  private closeSuggest(): void {
    this.suggestEl?.remove();
    this.suggestEl = null;
    this.suggestKind = null;
    // 注意：不能清空 suggestItems/suggestIndex —— renderSuggest 渲染时依赖它们；
    // 旧实现先 closeSuggest 再 forEach 导致列表永远为空（弹窗从不出项）。
    // 列表由 updateSuggest 在每次输入时整体替换。
  }
}
