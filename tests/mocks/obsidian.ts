// 测试用 obsidian 最小 stub：vitest 通过 resolve.alias 把 "obsidian" 指向本文件。
// obsidian npm 包仅有类型（main 为空），Node 环境下无法直接解析。
//
// 与真实 API 一致：addText/addButton 会**立即调用**传入的回调（真实 Obsidian 也是这个语义），
// 于是回退式设置面板（display()）在测试里能被真正驱动起来。

/**
 * 供测试驱动回退式设置面板（`display()`）用：addText / addButton 收到的回调按创建顺序记录在此。
 */
export const mockTextOnChange: Array<(value: string) => unknown> = [];
export const mockButtonOnClick: Array<() => unknown> = [];
export const mockDropdownOnChange: Array<(value: string) => unknown> = [];

export function resetMockSettingHandlers(): void {
  mockTextOnChange.length = 0;
  mockButtonOnClick.length = 0;
  mockDropdownOnChange.length = 0;
}

/**
 * 语言与版本门槛（对应真实 API `getLanguage()` / `requireApiVersion()`）。
 * 默认值让测试环境表现得像「中文宿主 + 足够新的版本」——与插件此前的默认行为一致。
 * 需要验证回退路径的用例可临时改写 `mockObsidianLanguage.value` / `mockApiVersion.value`。
 */
export const mockObsidianLanguage = { value: "zh" };
export const mockApiVersion = { value: "1.13.0" };

export function getLanguage(): string {
  return mockObsidianLanguage.value;
}

/** 语义同真实 API：当前版本 >= 期望版本才为 true（按数值段逐段比较）。 */
export function requireApiVersion(version: string): boolean {
  const parse = (v: string): number[] => v.split(".").map((p) => Number.parseInt(p, 10) || 0);
  const want = parse(version);
  const have = parse(mockApiVersion.value);
  for (let i = 0; i < Math.max(want.length, have.length); i++) {
    const w = want[i] ?? 0;
    const h = have[i] ?? 0;
    if (h > w) return true;
    if (h < w) return false;
  }
  return true;
}

type TextStub = {
  setValue(value: string): TextStub;
  onChange(cb: (value: string) => unknown): TextStub;
};

type ButtonStub = {
  setButtonText(text: string): ButtonStub;
  setCta(): ButtonStub;
  onClick(cb: () => unknown): ButtonStub;
};

type DropdownStub = {
  addOption(value: string, display: string): DropdownStub;
  addOptions(options: Record<string, string>): DropdownStub;
  setValue(value: string): DropdownStub;
  onChange(cb: (value: string) => unknown): DropdownStub;
};

export type MockElementOpts =
  | string
  | {
      cls?: string;
      text?: string;
      value?: string;
      attr?: Record<string, string>;
    };

/**
 * 轻量 DOM 节点替身：供 Modal / ItemView 测试使用。
 * 支持树形查询 (`findAll`)、文本收集 (`allText`)、事件派发 (`dispatch`，含 `change` 冒泡) 与类切换。
 */
export class MockElement {
  children: MockElement[] = [];
  listeners = new Map<string, Array<(event?: unknown) => void>>();
  classes = new Set<string>();
  attr: Record<string, string> = {};
  text = "";
  value = "";
  checked = false;
  disabled = false;
  shown = true;
  scrollTop = 0;
  clientHeight = 0;
  scrollHeight = 0;
  private parent: MockElement | null = null;

  constructor(readonly tag = "div", cls = "", text = "") {
    this.addClass(cls);
    this.text = text;
  }

  private applyOpts(opts?: MockElementOpts): void {
    if (typeof opts === "string") {
      this.addClass(opts);
      return;
    }
    if (!opts) return;
    if (opts.cls) this.addClass(opts.cls);
    if (opts.text !== undefined) this.text = opts.text;
    if (opts.value !== undefined) this.value = opts.value;
    if (opts.attr) {
      Object.assign(this.attr, opts.attr);
      if (opts.attr.value !== undefined) this.value = opts.attr.value;
    }
  }

  get options(): MockElement[] {
    return this.findAll("option");
  }

  appendChild(child: MockElement): MockElement {
    if (child.parent) {
      const idx = child.parent.children.indexOf(child);
      if (idx >= 0) child.parent.children.splice(idx, 1);
    }
    child.parent = this;
    this.children.push(child);
    return child;
  }

  createDiv(opts?: MockElementOpts): MockElement {
    return this.createEl("div", opts);
  }

  createSpan(opts?: MockElementOpts): MockElement {
    return this.createEl("span", opts);
  }

  createEl(tag: string, opts?: MockElementOpts): MockElement {
    const el = new MockElement(tag);
    el.applyOpts(opts);
    return this.appendChild(el);
  }

  setText(text: string): void {
    this.text = text;
    this.children.length = 0;
  }

  appendText(text: string): void {
    this.appendChild(new MockElement("#text", "", text));
  }

  empty(): void {
    this.children.length = 0;
    this.text = "";
  }

  remove(): void {
    if (!this.parent) return;
    const at = this.parent.children.indexOf(this);
    if (at >= 0) this.parent.children.splice(at, 1);
    this.parent = null;
  }

  addClass(...classes: string[]): void {
    for (const item of classes) {
      for (const token of item.split(/\s+/u)) {
        if (token) this.classes.add(token);
      }
    }
  }

  removeClass(...classes: string[]): void {
    for (const item of classes) {
      for (const token of item.split(/\s+/u)) {
        if (token) this.classes.delete(token);
      }
    }
  }

  toggleClass(cls: string | string[], value?: boolean): void {
    const list = Array.isArray(cls) ? cls : cls.split(/\s+/u);
    for (const token of list) {
      if (!token) continue;
      if (value === undefined) {
        if (this.classes.has(token)) this.classes.delete(token);
        else this.classes.add(token);
      } else if (value) {
        this.classes.add(token);
      } else {
        this.classes.delete(token);
      }
    }
  }

  hasClass(cls: string): boolean {
    return this.classes.has(cls);
  }

  isShown(): boolean {
    return this.shown;
  }

  addEventListener(name: string, cb: (event?: unknown) => void): void {
    const list = this.listeners.get(name) ?? [];
    list.push(cb);
    this.listeners.set(name, list);
  }

  dispatch(name: string, event: unknown = {}): void {
    for (const cb of this.listeners.get(name) ?? []) cb(event);
    if (name === "change" && this.parent) {
      this.parent.dispatch(name, event);
    }
  }

  focus(): void {}

  setSelectionRange(_start: number, _end: number): void {}

  findAll(tag: string): MockElement[] {
    const target = tag.toLowerCase();
    const out: MockElement[] = [];
    for (const child of this.children) {
      if (child.tag.toLowerCase() === target) out.push(child);
      out.push(...child.findAll(tag));
    }
    return out;
  }

  findByClass(cls: string): MockElement[] {
    const out: MockElement[] = [];
    for (const child of this.children) {
      if (child.hasClass(cls)) out.push(child);
      out.push(...child.findByClass(cls));
    }
    return out;
  }

  allText(): string {
    const parts: string[] = [];
    if (this.text) parts.push(this.text);
    for (const child of this.children) {
      const sub = child.allText();
      if (sub) parts.push(sub);
    }
    return parts.join(" ");
  }
}

export class PluginSettingTab {
  containerEl = new MockElement("div");
  constructor(public app: unknown, public plugin: unknown) {}
  /** 与真实 SettingTab 一致：hide() 由框架实现（测试里只记调用次数）。 */
  hide(): void {
    this.hidden += 1;
  }
  hidden = 0;
}

export class WorkspaceLeaf {}

export class ItemView {
  contentEl = new MockElement("div");
  containerEl = new MockElement("div");
  app: unknown;
  constructor(public leaf: unknown) {
    this.app = (leaf as { app?: unknown } | null | undefined)?.app ?? {};
  }
  onOpen(): Promise<void> | void {}
  onClose(): Promise<void> | void {}
}

export const MarkdownRenderer = {
  render: async (
    _app: unknown,
    markdown: string,
    el: { setText?: (text: string) => void },
    _sourcePath: string,
    _component: unknown
  ): Promise<void> => {
    el.setText?.(markdown);
  },
};

/** 通知 stub：吞掉真实 DOM，但记录文案——「诊断连接」等交互的正确性靠文案断言。 */
export const mockNotices: string[] = [];
export class Notice {
  constructor(message?: string, _timeout?: number) {
    if (typeof message === "string") mockNotices.push(message);
  }
}

/**
 * 文件/目录替身：`ui/imagePicker.ts` 用 `TFile` 作 FuzzySuggestModal 的泛型参数，
 * 并在 `instanceof` 之外的路径上只读 `path`。真实 API 由 Obsidian 提供，这里是类型占位。
 */
export class TFile {
  path = "";
  name = "";
  extension = "";
}

export class TFolder {
  path = "";
}

/**
 * 记录创建过的 Modal 实例（按创建顺序）。
 * 供测试驱动**真实时序**——例如 `FuzzySuggestModal` 选中后会自动关闭模态框，
 * 需要先调 `onChooseItem` 再调 `onClose` 才能复现（见 tests/ui/imagePicker.test.ts 与 TASK-044）。
 */
export const mockModals: Modal[] = [];

/** Modal stub：提供 titleEl/contentEl 节点并记录 open/close 生命周期。 */
export class Modal {
  titleEl = new MockElement("div");
  contentEl = new MockElement("div");
  constructor(public app: unknown) {
    mockModals.push(this);
  }
  open(): void {
    this.opened += 1;
    this.onOpen();
  }
  close(): void {
    this.closed += 1;
    this.onClose();
  }
  onOpen(): void {}
  onClose(): void {}
  opened = 0;
  closed = 0;
}

/**
 * FuzzySuggestModal stub：提供子类会覆盖的那几个钩子与 setPlaceholder。
 * 不驱动 UI——选择流程由 `ui/imagePicker.ts` 的调用方在真机上验证。
 */
export class FuzzySuggestModal<T> extends Modal {
  private placeholder = "";
  setPlaceholder(text: string): void {
    this.placeholder = text;
  }
  getPlaceholder(): string {
    return this.placeholder;
  }
  getItems(): T[] {
    return [];
  }
  getItemText(_item: T): string {
    return "";
  }
  onChooseItem(_item: T): void {}
}

export class Setting {
  constructor(_el: unknown) {}
  setName(_n: string) {
    return this;
  }
  setDesc(_d: string) {
    return this;
  }
  addText(cb?: (text: TextStub) => unknown): this {
    const t: TextStub = {
      setValue: () => t,
      onChange: (handler) => {
        mockTextOnChange.push(handler);
        return t;
      },
    };
    cb?.(t);
    return this;
  }
  addButton(cb?: (button: ButtonStub) => unknown): this {
    const b: ButtonStub = {
      setButtonText: () => b,
      setCta: () => b,
      onClick: (handler) => {
        mockButtonOnClick.push(handler);
        return b;
      },
    };
    cb?.(b);
    return this;
  }
  addDropdown(cb?: (dropdown: DropdownStub) => unknown): this {
    const d: DropdownStub = {
      addOption: () => d,
      addOptions: () => d,
      setValue: () => d,
      onChange: (handler) => {
        mockDropdownOnChange.push(handler);
        return d;
      },
    };
    cb?.(d);
    return this;
  }
}
