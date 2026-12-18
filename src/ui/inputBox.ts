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
  readonly hasTextSlot?: boolean;
}

interface ComposerSegment {
  order: number;
  text: string;
  images: ReadyImage[];
  /** 该分段在编辑区正文中占有一个段落槽位（即使当前正文被删空，只要分隔换行仍在就保留槽位与顺序号）。 */
  hasTextSlot: boolean;
}

/**
 * 托管在视图生命周期之外（挂于 `DshRuntime`）的未发送/失败草稿暂存区：
 * 关闭聊天面板再重开、或在途提交在面板关闭后才被阻断/失败，正文与图片均保留，直到用户恢复/忽略或插件卸载。
 */
export class UnsentDraftStore {
  private items: ComposerSegment[] = [];
  private seq = 0;
  private disposed = false;
  private listeners = new Set<() => void>();

  get batches(): readonly StashedDraftBatch[] {
    return this.items
      .filter((b) => b.text.length > 0 || b.images.length > 0)
      .map(({ text, images }) => ({ text, images }));
  }

  get orderedBatches(): readonly OrderedDraftBatch[] {
    return this.items;
  }

  get isEmpty(): boolean {
    return !this.items.some((b) => b.text.length > 0 || b.images.length > 0);
  }

  reserveOrder(): number {
    return ++this.seq;
  }

  insert(batch: StashedDraftBatch & { hasTextSlot?: boolean }, order?: number): void {
    if (this.disposed) return;
    const assigned = order ?? this.reserveOrder();
    if (assigned > this.seq) this.seq = assigned;
    const entry: ComposerSegment = {
      order: assigned,
      text: batch.text,
      images: [...batch.images],
      hasTextSlot: batch.hasTextSlot ?? batch.text.length > 0,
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
        return {
          order: b.order,
          text: b.text,
          images: [...b.images],
          hasTextSlot: b.hasTextSlot ?? b.text.length > 0,
        };
      })
      .sort((a, b) => a.order - b.order);
    this.pruneIfNoVisibleBatches();
    this.notify();
  }

  replaceAll(next: readonly StashedDraftBatch[]): void {
    if (this.disposed) return;
    this.items = next.map((b) => ({
      order: this.reserveOrder(),
      text: b.text,
      images: [...b.images],
      hasTextSlot: b.text.length > 0,
    }));
    this.pruneIfNoVisibleBatches();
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
    this.pruneIfNoVisibleBatches();
    this.notify();
  }

  private pruneIfNoVisibleBatches(): void {
    if (!this.items.some((b) => b.text.length > 0 || b.images.length > 0)) {
      this.items = [];
    }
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
  /** 编辑区当前各分段对应的顺序号、正文与图片：支持多批次乱序交错分次恢复与关窗写回不丢边界。 */
  private composerSegments: ComposerSegment[] = [];
  private renderedSegmentText = "";
  private preEditSel: { start: number; end: number } | null = null;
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
    const trackSel = (): void => this.recordSelection();
    for (const evt of ["beforeinput", "select", "keyup", "mouseup", "focus"] as const) {
      this.textarea.addEventListener(evt, trackSel);
    }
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
    const rawComposer = this.snapshotComposerSegments();
    for (const seg of rawComposer) {
      const normalizedText = seg.text.trim().length > 0 ? seg.text : "";
      if (seg.hasTextSlot || normalizedText.length > 0 || seg.images.length > 0) {
        this.draftStore.insert(
          {
            text: normalizedText,
            images: [...seg.images],
            hasTextSlot: seg.hasTextSlot,
          },
          seg.order
        );
      }
    }
    this.composerSegments = [];
    this.renderedSegmentText = "";
    this.preEditSel = null;
    this.textarea.value = "";
    this.pendingImages = [];
    this.renderChips(); // 同步清掉 DOM 中的已选 chip，同时保留外部 draftStore 里的未发草稿以供重开恢复
    this.draftBarEl?.remove();
    this.draftBarEl = null;
    this.closeSuggest();
  }

  private recordSelection(): void {
    if (this.composerSegments.length === 0) {
      this.preEditSel = null;
      return;
    }
    if (this.textarea.value !== this.renderedSegmentText) return;
    const s = this.textarea.selectionStart ?? this.renderedSegmentText.length;
    const e = this.textarea.selectionEnd ?? s;
    const maxLen = this.renderedSegmentText.length;
    this.preEditSel = {
      start: Math.max(0, Math.min(s, e, maxLen)),
      end: Math.max(0, Math.min(Math.max(s, e), maxLen)),
    };
  }

  private syncComposerOrderAfterEdit(): void {
    this.reconcileComposerSegments();
  }

  private reconcileComposerSegments(): ComposerSegment[] {
    const rawLiveText = this.textarea.value;
    if (this.composerSegments.length === 0) {
      this.renderedSegmentText = "";
      return [];
    }
    const segments: ComposerSegment[] = this.composerSegments.map((s) => ({
      order: s.order,
      text: s.text,
      images: [...s.images],
      hasTextSlot: s.hasTextSlot,
    }));
    const trackedImages = segments.flatMap((s) => s.images);
    const imagesSynced =
      trackedImages.length === this.pendingImages.length &&
      trackedImages.every((img, i) => img === this.pendingImages[i]);
    if (!imagesSynced) {
      const fallback: ComposerSegment[] = [
        {
          order: segments[0].order,
          text: rawLiveText,
          images: [...this.pendingImages],
          hasTextSlot: rawLiveText.length > 0,
        },
      ].filter((s) => s.hasTextSlot || s.text.length > 0 || s.images.length > 0);
      this.composerSegments = fallback;
      this.renderedSegmentText = rawLiveText;
      return fallback;
    }
    if (rawLiveText === this.renderedSegmentText) {
      const kept = segments.filter((s) => s.hasTextSlot || s.text.length > 0 || s.images.length > 0);
      this.composerSegments = kept;
      return kept;
    }
    if (rawLiveText.length === 0) {
      const firstSlotIdx = segments.findIndex((s) => s.hasTextSlot);
      const keepSlotIdx =
        firstSlotIdx >= 0 ? firstSlotIdx : this.pendingImages.length === 0 ? 0 : -1;
      for (let i = 0; i < segments.length; i++) {
        segments[i].text = "";
        segments[i].hasTextSlot = i === keepSlotIdx;
      }
      const kept = segments.filter((s) => s.hasTextSlot || s.images.length > 0);
      this.composerSegments = kept;
      this.renderedSegmentText = "";
      return kept;
    }
    const slotIndices = segments
      .map((_s, idx) => idx)
      .filter((idx) => segments[idx].hasTextSlot);
    if (slotIndices.length === 0) {
      if (segments.length === 1) {
        segments[0].text = rawLiveText;
        segments[0].hasTextSlot = true;
      } else {
        segments.push({
          order: this.draftStore.reserveOrder(),
          text: rawLiveText,
          images: [],
          hasTextSlot: true,
        });
      }
      const kept = segments.filter((s) => s.hasTextSlot || s.text.length > 0 || s.images.length > 0);
      this.composerSegments = kept;
      this.renderedSegmentText = rawLiveText;
      return kept;
    }
    if (slotIndices.length === 1) {
      segments[slotIndices[0]].text = rawLiveText;
      segments[slotIndices[0]].hasTextSlot = true;
      const kept = segments.filter((s) => s.hasTextSlot || s.text.length > 0 || s.images.length > 0);
      this.composerSegments = kept;
      this.renderedSegmentText = rawLiveText;
      return kept;
    }

    const oldText = this.renderedSegmentText;
    const newText = rawLiveText;
    const segStarts: number[] = [];
    const sepPositions: number[] = [];
    let offset = 0;
    for (let j = 0; j < slotIndices.length; j++) {
      segStarts.push(offset);
      offset += segments[slotIndices[j]].text.length;
      if (j < slotIndices.length - 1) {
        sepPositions.push(offset);
        offset += 1;
      }
    }

    const delta = newText.length - oldText.length;
    const rawCursor = this.textarea.selectionStart ?? newText.length;
    const cursor = Math.max(0, Math.min(rawCursor, newText.length));
    const sel = this.preEditSel;
    this.preEditSel = null;

    let pre = 0;
    let oldChangeEnd = oldText.length;
    let anchored = false;

    if (sel !== null) {
      const tailLen = newText.length - cursor;
      const candidateOldEnd = oldText.length - tailLen;
      if (
        cursor >= sel.start &&
        tailLen >= 0 &&
        candidateOldEnd >= sel.end &&
        candidateOldEnd <= oldText.length &&
        oldText.slice(0, sel.start) === newText.slice(0, sel.start) &&
        oldText.slice(candidateOldEnd) === newText.slice(cursor)
      ) {
        pre = sel.start;
        oldChangeEnd = candidateOldEnd;
        anchored = true;
      } else if (
        sel.start === sel.end &&
        delta < 0 &&
        cursor < sel.start &&
        cursor - delta === sel.end &&
        oldText.slice(0, cursor) === newText.slice(0, cursor) &&
        oldText.slice(sel.end) === newText.slice(cursor)
      ) {
        pre = cursor;
        oldChangeEnd = sel.end;
        anchored = true;
      }
    }

    if (!anchored && cursor < newText.length) {
      const tailLen = newText.length - cursor;
      if (
        tailLen <= oldText.length &&
        oldText.slice(oldText.length - tailLen) === newText.slice(cursor)
      ) {
        oldChangeEnd = oldText.length - tailLen;
        const maxAnchoredPre = Math.min(oldChangeEnd, cursor);
        while (pre < maxAnchoredPre && oldText.charCodeAt(pre) === newText.charCodeAt(pre)) {
          pre++;
        }
        anchored = true;
      }
    }

    if (!anchored) {
      const maxPre = Math.min(oldText.length, newText.length);
      while (pre < maxPre && oldText.charCodeAt(pre) === newText.charCodeAt(pre)) {
        pre++;
      }
      let suf = 0;
      const maxSuf = Math.min(oldText.length - pre, newText.length - pre);
      while (
        suf < maxSuf &&
        oldText.charCodeAt(oldText.length - 1 - suf) === newText.charCodeAt(newText.length - 1 - suf)
      ) {
        suf++;
      }
      oldChangeEnd = oldText.length - suf;
    }

    const candidateSplits: Array<{ afterPos: number; newSepPos: number }> = [];
    for (let j = 0; j < sepPositions.length; j++) {
      const oldSep = sepPositions[j];
      const shiftedSep = oldSep + delta;
      if (anchored) {
        if (oldSep < pre) {
          candidateSplits.push({ afterPos: j, newSepPos: oldSep });
        } else if (oldSep >= oldChangeEnd) {
          candidateSplits.push({ afterPos: j, newSepPos: shiftedSep });
        }
        continue;
      }
      const matchesPrefix = oldSep < pre;
      const matchesSuffix =
        oldSep >= oldChangeEnd ||
        (shiftedSep >= 0 &&
          shiftedSep < newText.length &&
          oldText.slice(oldSep) === newText.slice(shiftedSep));
      if (matchesPrefix && matchesSuffix && shiftedSep !== oldSep) {
        candidateSplits.push({
          afterPos: j,
          newSepPos: cursor <= shiftedSep ? shiftedSep : oldSep,
        });
      } else if (matchesPrefix) {
        candidateSplits.push({ afterPos: j, newSepPos: oldSep });
      } else if (matchesSuffix) {
        candidateSplits.push({ afterPos: j, newSepPos: shiftedSep });
      }
    }

    const assignSpan = (u: number, v: number, spanText: string): void => {
      for (let k = u; k <= v; k++) {
        segments[slotIndices[k]].text = "";
        segments[slotIndices[k]].hasTextSlot = false;
      }
      if (u === v) {
        segments[slotIndices[u]].text = spanText;
        segments[slotIndices[u]].hasTextSlot = true;
        return;
      }
      const allSingleLine = slotIndices
        .slice(u, v + 1)
        .every(
          (idx) =>
            this.composerSegments[idx].text.length > 0 &&
            !this.composerSegments[idx].text.includes("\n")
        );
      if (allSingleLine) {
        const parts = spanText.split("\n");
        if (parts.length === v - u + 1 && parts.every((p) => p.length > 0)) {
          for (let k = 0; k < parts.length; k++) {
            segments[slotIndices[u + k]].text = parts[k];
            segments[slotIndices[u + k]].hasTextSlot = true;
          }
          return;
        }
      }
      if (pre <= segStarts[u] && oldChangeEnd === segStarts[v]) {
        segments[slotIndices[v]].text = spanText;
        segments[slotIndices[v]].hasTextSlot = true;
      } else {
        segments[slotIndices[u]].text = spanText;
        segments[slotIndices[u]].hasTextSlot = true;
      }
    };

    let chunkStart = 0;
    let groupStart = 0;
    for (const split of candidateSplits) {
      if (split.newSepPos >= chunkStart && split.newSepPos <= newText.length) {
        assignSpan(groupStart, split.afterPos, newText.slice(chunkStart, split.newSepPos));
        chunkStart = split.newSepPos + 1;
        groupStart = split.afterPos + 1;
      }
    }
    assignSpan(groupStart, slotIndices.length - 1, newText.slice(chunkStart));

    const kept = segments.filter((s) => s.hasTextSlot || s.text.length > 0 || s.images.length > 0);
    this.composerSegments = kept;
    this.renderedSegmentText = kept
      .filter((s) => s.hasTextSlot)
      .map((s) => s.text)
      .join("\n");
    return kept;
  }

  private snapshotComposerSegments(): ComposerSegment[] {
    const rawLiveText = this.textarea.value;
    const liveText = rawLiveText.trim().length > 0 ? rawLiveText : "";
    if (liveText.length === 0 && this.pendingImages.length === 0) {
      return [];
    }
    if (this.composerSegments.length === 0) {
      return [
        {
          order: this.draftStore.reserveOrder(),
          text: liveText,
          images: [...this.pendingImages],
          hasTextSlot: liveText.length > 0,
        },
      ];
    }
    const reconciled = this.reconcileComposerSegments();
    if (!reconciled.some((s) => s.text.trim().length > 0 || s.images.length > 0)) {
      return [];
    }
    return reconciled
      .filter((s) => s.hasTextSlot || s.text.trim().length > 0 || s.images.length > 0)
      .map((s) => ({
        order: s.order,
        text: s.text.trim().length > 0 ? s.text : "",
        images: [...s.images],
        hasTextSlot: s.hasTextSlot,
      }));
  }

  private setComposerSegments(
    segments: readonly { order: number; text: string; images: readonly ReadyImage[]; hasTextSlot?: boolean }[]
  ): void {
    const normalized: ComposerSegment[] = segments
      .map((s) => ({
        order: s.order,
        text: s.text,
        images: [...s.images],
        hasTextSlot: s.hasTextSlot ?? s.text.length > 0,
      }))
      .filter((s) => s.hasTextSlot || s.text.length > 0 || s.images.length > 0);
    const mergedText = normalized
      .filter((s) => s.hasTextSlot)
      .map((s) => s.text)
      .join("\n");
    const mergedImages = normalized.flatMap((s) => s.images);
    this.composerSegments = normalized;
    this.renderedSegmentText = mergedText;
    this.preEditSel = null;
    if (this.textarea.value !== mergedText) {
      this.textarea.value = mergedText;
      this.textarea.selectionStart = mergedText.length;
      this.textarea.setSelectionRange?.(mergedText.length, mergedText.length);
    } else if (mergedText.length > 0) {
      this.textarea.selectionStart = mergedText.length;
      this.textarea.setSelectionRange?.(mergedText.length, mergedText.length);
    }
    if (mergedImages.length > 0 || this.pendingImages.length > 0) {
      this.pendingImages = mergedImages;
      this.renderChips();
    }
  }

  private removePendingImageAt(flatIndex: number): void {
    if (flatIndex < 0 || flatIndex >= this.pendingImages.length) return;
    const segments =
      this.composerSegments.length > 0
        ? this.reconcileComposerSegments()
        : this.snapshotComposerSegments().map((s) => ({ ...s, hasTextSlot: s.text.length > 0 }));
    this.pendingImages.splice(flatIndex, 1);
    let cursor = 0;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (flatIndex < cursor + seg.images.length) {
        seg.images.splice(flatIndex - cursor, 1);
        if (
          seg.text.length === 0 &&
          seg.images.length === 0 &&
          (!seg.hasTextSlot || (this.textarea.value.length === 0 && segments.length > 1))
        ) {
          segments.splice(i, 1);
        }
        break;
      }
      cursor += seg.images.length;
    }
    this.composerSegments = segments;
    this.renderedSegmentText = segments
      .filter((s) => s.hasTextSlot)
      .map((s) => s.text)
      .join("\n");
    this.renderChips();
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
    const restoredBatches: ComposerSegment[] = [];
    const remainingBatches: ComposerSegment[] = [];
    let blockedRejection: ImageRejection | null = null;
    let overLimitRestoredWarning: ImageRejection | null = null;

    for (const batch of currentBatches) {
      const slotFlag = batch.hasTextSlot ?? batch.text.length > 0;
      if (blockedRejection !== null) {
        remainingBatches.push({
          order: batch.order,
          text: batch.text,
          images: [...batch.images],
          hasTextSlot: slotFlag,
        });
        continue;
      }
      const rejection =
        batch.images.length > 0
          ? validateImageBatch(workingImages, batch.images, limits)
          : null;
      if (rejection !== null) {
        if (workingImages.length > 0) {
          blockedRejection = rejection;
          remainingBatches.push({
            order: batch.order,
            text: batch.text,
            images: [...batch.images],
            hasTextSlot: slotFlag,
          });
          continue;
        }
        overLimitRestoredWarning = rejection;
        restoredBatches.push({
          order: batch.order,
          text: batch.text,
          images: [...batch.images],
          hasTextSlot: slotFlag,
        });
        workingImages = [...batch.images];
        blockedRejection = rejection;
        continue;
      }
      restoredBatches.push({
        order: batch.order,
        text: batch.text,
        images: [...batch.images],
        hasTextSlot: slotFlag,
      });
      if (batch.images.length > 0) {
        workingImages = [...workingImages, ...batch.images];
      }
    }

    if (restoredBatches.length > 0) {
      const rawCurrentText = this.textarea.value;
      let currentSegments: ComposerSegment[] = [];
      if (this.composerSegments.length > 0) {
        if (rawCurrentText.length > 0 || this.pendingImages.length > 0) {
          currentSegments = this.reconcileComposerSegments().map((s) => ({
            order: s.order,
            text: s.text,
            images: [...s.images],
            hasTextSlot: s.hasTextSlot,
          }));
        }
      } else if (rawCurrentText.trim().length > 0 || this.pendingImages.length > 0) {
        const normalizedText = rawCurrentText.trim().length > 0 ? rawCurrentText : "";
        currentSegments = [
          {
            order: this.draftStore.reserveOrder(),
            text: normalizedText,
            images: [...this.pendingImages],
            hasTextSlot: normalizedText.length > 0,
          },
        ];
      }
      const incomingSegments: ComposerSegment[] = restoredBatches.map((b) => ({
        order: b.order,
        text: b.text,
        images: [...b.images],
        hasTextSlot: b.hasTextSlot,
      }));
      const combinedSegments = [...incomingSegments, ...currentSegments].sort(
        (a, b) => a.order - b.order
      );
      this.setComposerSegments(combinedSegments);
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
    const synced: ComposerSegment[] =
      this.composerSegments.length > 0
        ? this.reconcileComposerSegments()
        : this.snapshotComposerSegments().map((s) => ({
            ...s,
            hasTextSlot: s.text.length > 0,
          }));
    this.pendingImages.push(result.image);
    if (synced.length === 0) {
      this.composerSegments = [
        { order: this.draftStore.reserveOrder(), text: "", images: [result.image], hasTextSlot: false },
      ];
      this.renderedSegmentText = "";
    } else {
      synced[synced.length - 1].images.push(result.image);
      this.composerSegments = synced;
      this.renderedSegmentText = synced
        .filter((s) => s.hasTextSlot)
        .map((s) => s.text)
        .join("\n");
    }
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
        this.removePendingImageAt(index);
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
    this.recordSelection();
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
      // 提交瞬间独立认领本批文本与图片（保留完整分段与序号快照），避免重叠发送重复带图或失败后塌缩顺序
      const currentSegments = this.snapshotComposerSegments();
      const submissionSegments: ComposerSegment[] =
        currentSegments.length > 0
          ? currentSegments.map((s) => ({
              order: s.order,
              text: s.text,
              images: [...s.images],
              hasTextSlot: s.hasTextSlot,
            }))
          : [
              {
                order: this.draftStore.reserveOrder(),
                text: rawText,
                images: [...sentImages],
                hasTextSlot: rawText.length > 0,
              },
            ];
      this.composerSegments = [];
      this.renderedSegmentText = "";
      this.preEditSel = null;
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
        this.recoverFailedSubmission(sentImages, submissionSegments);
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
    this.syncComposerOrderAfterEdit();
    this.closeSuggest();
    this.textarea.focus();
  }

  private recoverFailedSubmission(
    sentImages: ReadyImage[],
    submissionSegments: readonly { order: number; text: string; images: readonly ReadyImage[]; hasTextSlot?: boolean }[]
  ): void {
    const stashSegments = (): void => {
      for (const seg of submissionSegments) {
        const normalizedText = seg.text.trim().length > 0 ? seg.text : "";
        const slotFlag = seg.hasTextSlot ?? normalizedText.length > 0;
        if (slotFlag || normalizedText.length > 0 || seg.images.length > 0) {
          this.draftStore.insert(
            {
              text: normalizedText,
              images: [...seg.images],
              hasTextSlot: slotFlag,
            },
            seg.order
          );
        }
      }
    };
    if (this.disposed) {
      stashSegments();
      return;
    }
    const inputOccupied = this.textarea.value.length > 0 || this.pendingImages.length > 0;
    const limits = this.currentImageLimits();
    const directRejection =
      !inputOccupied && sentImages.length > 0
        ? validateImageBatch([], sentImages, limits)
        : null;

    if (!inputOccupied && directRejection === null) {
      this.setComposerSegments(submissionSegments);
      return;
    }

    stashSegments();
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
    this.draftStore.orderedBatches.forEach((batch, batchIndex) => {
      if (batch.text.length === 0 && batch.images.length === 0) return;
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
