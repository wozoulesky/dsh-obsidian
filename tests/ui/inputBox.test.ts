/**
 * DshInputBox 联想防抖 / 提及缓存 / 命令联想 / 图片附件接线测试（TASK-027 + TASK-030）。
 *
 * 测试环境无 DOM，这里用最小假元素替身驱动真实的构造/事件路径——
 * 覆盖点：防抖只触发一次、缓存命中不重复读 vault、vault 变更后失效、dispose 注销；
 * 以及 TASK-030 的三条新路径：命令联想用服务端清单（离线退回兜底）、
 * 图片经 vault 选择后按 imageLimits 准入、发送成功清空 / 失败保留。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { DshInputBox, SUGGEST_DEBOUNCE_MS, UnsentDraftStore } from "../../src/ui/inputBox";
import type { SessionView } from "../../src/core/eventFold";
import type { DshRuntime } from "../../src/main";
import type { CommandDescriptor } from "../../src/transport/types";

/** vault 图片选择器被 mock：本文件验证的是 inputBox 侧的准入/渲染/清空逻辑（选择器本身在真机验收）。 */
const { pickMock } = vi.hoisted(() => ({ pickMock: vi.fn() }));
vi.mock("../../src/ui/imagePicker", () => ({ pickVaultImage: pickMock }));

type Listener = (event: unknown) => void;

/** 最小假元素：只实现 inputBox 实际调用到的 DOM 面。 */
class FakeEl {
  children: FakeEl[] = [];
  listeners = new Map<string, Listener[]>();
  text = "";
  value = "";
  selectionStart = 0;
  selectionEnd = 0;
  classes = new Set<string>();
  private parent: FakeEl | null = null;

  constructor(readonly tag = "div", readonly cls = "") {}

  private append(child: FakeEl): FakeEl {
    child.parent = this;
    this.children.push(child);
    return child;
  }

  createDiv(opts?: { cls?: string; text?: string }): FakeEl {
    const el = this.append(new FakeEl("div", opts?.cls ?? ""));
    if (opts?.text !== undefined) el.text = opts.text;
    return el;
  }

  /** 真实 Obsidian 元素同时提供 createSpan（简写）——替身必须同样建模，否则实现改用简写即假失败。 */
  createSpan(opts?: { cls?: string; text?: string }): FakeEl {
    return this.createEl("span", opts);
  }

  createEl(tag: string, opts?: { cls?: string; text?: string }): FakeEl {
    const el = this.append(new FakeEl(tag, opts?.cls ?? ""));
    if (opts?.text !== undefined) el.text = opts.text;
    if (opts?.cls) el.classes.add(opts.cls);
    return el;
  }

  setText(text: string): void {
    this.text = text;
  }

  addEventListener(name: string, callback: Listener): void {
    const list = this.listeners.get(name) ?? [];
    list.push(callback);
    this.listeners.set(name, list);
  }

  remove(): void {
    // 与真实 DOM 一致：从父节点的 children 里摘掉自己（否则重绘后 wrap.children 会堆积旧弹层）
    if (!this.parent) return;
    const at = this.parent.children.indexOf(this);
    if (at >= 0) this.parent.children.splice(at, 1);
    this.parent = null;
  }

  empty(): void {
    this.children.length = 0;
  }

  addClass(cls: string): void {
    this.classes.add(cls);
  }

  removeClass(cls: string): void {
    this.classes.delete(cls);
  }

  toggleClass(cls: string, value?: boolean): void {
    if (value === false) this.classes.delete(cls);
    else this.classes.add(cls);
  }

  focus(): void {}

  dispatch(name: string, event: unknown = {}): void {
    for (const callback of this.listeners.get(name) ?? []) callback(event);
  }

  /** 输入文本并同步光标到末尾（updateSuggest 依赖 selectionStart）。 */
  type(value: string): void {
    this.value = value;
    this.selectionStart = value.length;
    this.dispatch("input");
  }

  /** 按 Enter（onKeydown 走发送路径）。 */
  pressEnter(): void {
    this.dispatch("keydown", { key: "Enter", shiftKey: false, preventDefault: () => undefined });
  }

  /** 按 Enter，但事件处于 IME 组合输入中（isComposing=true）。 */
  pressEnterWhileComposing(): void {
    this.dispatch("keydown", {
      key: "Enter",
      shiftKey: false,
      isComposing: true,
      preventDefault: () => undefined,
    });
  }

  /** 走 compositionstart/end 的真实顺序（某些平台 keydown 上 isComposing 已回落）。 */
  startComposition(): void {
    this.dispatch("compositionstart");
  }

  endComposition(): void {
    this.dispatch("compositionend");
  }
}

interface SetupOptions {
  files?: string[];
  folders?: string[];
  /** 服务端命令清单；缺省 = null（尚未拉取 → 联想退回内置兜底清单）。 */
  commands?: CommandDescriptor[] | null;
}

/** 只带 vault 与 i18n 的最小 runtime（附件/命令路径都不碰网络）。 */
function fakeRuntime() {
  const vault = {
    getFiles: vi.fn(() => [] as Array<{ path: string }>),
    getAllFolders: vi.fn(() => [] as Array<{ path: string }>),
    on: vi.fn((_name: string, _cb: () => void) => ({})),
    offref: vi.fn(),
  };
  const runtime = {
    plugin: { app: { vault } },
    i18n: { t: (key: string) => key },
    unsentDrafts: new UnsentDraftStore(),
  } as unknown as DshRuntime;
  return { runtime, vault };
}

function setup(opts: SetupOptions = {}) {
  const files = opts.files ?? ["Notes/Alpha.md", "Notes/Beta.md"];
  const folders = opts.folders ?? ["Notes"];
  const vault = {
    getFiles: vi.fn(() => files.map((path) => ({ path }))),
    getAllFolders: vi.fn(() => folders.map((path) => ({ path }))),
    on: vi.fn((_name: string, _cb: () => void) => ({})),
    offref: vi.fn(),
  };
  const runtime = {
    plugin: { app: { vault } },
    i18n: { t: (key: string) => key },
    unsentDrafts: new UnsentDraftStore(),
  } as unknown as DshRuntime;
  const commands = opts.commands === undefined ? null : opts.commands;

  const container = new FakeEl();
  const box = new DshInputBox(
    container as unknown as HTMLElement,
    runtime,
    () => undefined,
    async () => true,
    () => undefined,
    () => commands
  );
  const wrap = container.children[0];
  const textarea = wrap.children[0];
  // 附件条挂在 wrap 之后（不影响联想弹层在 wrap 内的绝对定位）
  const attachBar = container.children[1];
  const chips = attachBar.children[0];
  const attachBtn = attachBar.children[1];
  return { box, wrap, textarea, attachBar, chips, attachBtn, vault, container };
}

/** 取已注册的 vault 事件回调。 */
function registeredCallback(vault: { on: ReturnType<typeof vi.fn> }, name: string): () => void {
  const call = vault.on.mock.calls.find(([eventName]) => eventName === name);
  if (!call) throw new Error(`未注册 vault 事件：${name}`);
  return call[1] as () => void;
}

/** 让 mock 的 Promise 链跑完（真实计时器）。 */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  vi.useRealTimers();
  pickMock.mockReset(); // 选择器 mock 跨用例重置（否则调用次数会串味）
});

describe("联想防抖", () => {
  it("窗口内连续输入只触发一次查询（防抖，非每次按键）", () => {
    vi.useFakeTimers();
    const { textarea, vault } = setup();

    textarea.type("@A");
    textarea.type("@Al");
    textarea.type("@Alp");
    expect(vault.getFiles).not.toHaveBeenCalled(); // 窗口内不查询

    vi.advanceTimersByTime(SUGGEST_DEBOUNCE_MS);
    expect(vault.getFiles).toHaveBeenCalledTimes(1); // 只保留最后一次
  });

  it("多次输入被同一次防抖吞并后按最新文本查询", () => {
    vi.useFakeTimers();
    const { wrap, textarea } = setup({ files: ["Notes/Alpha.md", "Notes/Beta.md"] });

    textarea.type("@Al");
    textarea.type("@Beta"); // 覆盖前一次
    vi.advanceTimersByTime(SUGGEST_DEBOUNCE_MS);

    // 第二个子元素是联想弹层（第一个是 textarea 的父 wrap 内首个 div）
    const suggest = wrap.children[1];
    expect(suggest.children.map((child) => child.text)).toEqual(["@file:Notes/Beta.md"]);
  });

  it("超出窗口的两次输入各触发一次查询", () => {
    vi.useFakeTimers();
    const { textarea, vault } = setup();

    textarea.type("@A");
    vi.advanceTimersByTime(SUGGEST_DEBOUNCE_MS);
    textarea.type("@Be");
    vi.advanceTimersByTime(SUGGEST_DEBOUNCE_MS);
    expect(vault.getFiles).toHaveBeenCalledTimes(1); // 第二次命中缓存
  });
});

describe("提及候选缓存接线", () => {
  it("缓存命中：多次查询只读一次 vault", () => {
    vi.useFakeTimers();
    const { textarea, vault } = setup();

    textarea.type("@A");
    vi.advanceTimersByTime(SUGGEST_DEBOUNCE_MS);
    textarea.type("@Al");
    vi.advanceTimersByTime(SUGGEST_DEBOUNCE_MS);
    textarea.type("@Alpha");
    vi.advanceTimersByTime(SUGGEST_DEBOUNCE_MS);

    expect(vault.getFiles).toHaveBeenCalledTimes(1);
    expect(vault.getAllFolders).toHaveBeenCalledTimes(1);
  });

  it("vault 变更事件后缓存失效，下次查询重建", () => {
    vi.useFakeTimers();
    const { textarea, vault } = setup();

    textarea.type("@A");
    vi.advanceTimersByTime(SUGGEST_DEBOUNCE_MS);
    expect(vault.getFiles).toHaveBeenCalledTimes(1);

    registeredCallback(vault, "create")(); // 模拟新建文件
    textarea.type("@Al");
    vi.advanceTimersByTime(SUGGEST_DEBOUNCE_MS);
    expect(vault.getFiles).toHaveBeenCalledTimes(2);
  });

  it("create/delete/rename/modify 四个事件都已注册", () => {
    const { vault } = setup();
    expect(vault.on.mock.calls.map(([name]) => name)).toEqual(["create", "delete", "rename", "modify"]);
  });

  it("候选带 @file:/@folder: 前缀，渲染进弹层", () => {
    vi.useFakeTimers();
    const { wrap, textarea } = setup({ files: ["Notes/Alpha.md"], folders: ["Notes"] });

    textarea.type("@No");
    vi.advanceTimersByTime(SUGGEST_DEBOUNCE_MS);

    const suggest = wrap.children[1];
    expect(suggest.children.map((child) => child.text)).toEqual(["@file:Notes/Alpha.md", "@folder:Notes"]);
  });

  it("无匹配候选时不渲染弹层", () => {
    vi.useFakeTimers();
    const { wrap, textarea } = setup();
    textarea.type("@zzzz");
    vi.advanceTimersByTime(SUGGEST_DEBOUNCE_MS);
    expect(wrap.children).toHaveLength(1); // 只有 textarea，没有弹层
  });
});

describe("dispose", () => {
  it("取消挂起查询，且不再读 vault", () => {
    vi.useFakeTimers();
    const { box, textarea, vault } = setup();

    textarea.type("@A");
    box.dispose();
    vi.advanceTimersByTime(SUGGEST_DEBOUNCE_MS);
    expect(vault.getFiles).not.toHaveBeenCalled();
  });

  it("注销全部 vault 订阅（避免 view 关闭后仍被回调持有）", () => {
    const { box, vault } = setup();
    box.dispose();
    expect(vault.offref).toHaveBeenCalledTimes(4);
  });

  it("dispose 清空待发图片（不把已读入的 base64 留在内存里）", async () => {
    pickMock.mockResolvedValue({ ok: true, image: { path: "a.png", mediaType: "image/png", data: "AAAA", byteLength: 4 } });
    const { box, attachBtn, chips } = setup();
    attachBtn.dispatch("click");
    await flush();
    expect(chips.children).toHaveLength(1);
    box.dispose();
    expect(chips.children).toHaveLength(0);
  });
});

/* ---- TASK-030 项 2：命令联想用服务端清单（离线退回内置兜底） ---- */

describe("命令联想（TASK-030）", () => {
  const serverCommands: CommandDescriptor[] = [
    { name: "compact", description: "Compact older conversation history" },
    { name: "goal", description: "set or view the goal", input: { hint: "[<objective>]", attachments: true } },
  ];

  it("在线清单：渲染 服务端命令 + 前端 /clear（描述用服务端原文）", () => {
    vi.useFakeTimers();
    const { wrap, textarea } = setup({ commands: serverCommands });
    textarea.type("/");
    vi.advanceTimersByTime(SUGGEST_DEBOUNCE_MS);
    const suggest = wrap.children[1];
    expect(suggest.children.map((c) => c.text)).toEqual([
      "/clear — command.clear.desc",
      "/compact — Compact older conversation history",
      "/goal — set or view the goal",
    ]);
  });

  it("清单未拉取（null）：退回内置兜底清单 + i18n 描述", () => {
    vi.useFakeTimers();
    const { wrap, textarea } = setup({ commands: null });
    textarea.type("/com");
    vi.advanceTimersByTime(SUGGEST_DEBOUNCE_MS);
    expect(wrap.children[1].children.map((c) => c.text)).toEqual(["/compact — command.compact.desc"]);
  });

  it("按查询过滤（大小写不敏感、只匹配命令名）", () => {
    vi.useFakeTimers();
    const { wrap, textarea } = setup({ commands: serverCommands });
    textarea.type("/GO");
    vi.advanceTimersByTime(SUGGEST_DEBOUNCE_MS);
    expect(wrap.children[1].children.map((c) => c.text)).toEqual(["/goal — set or view the goal"]);
  });

  it("refreshSuggest：清单在弹层打开后到达 → 立即用真实清单重绘", () => {
    vi.useFakeTimers();
    const commands: { value: CommandDescriptor[] | null } = { value: null };
    const { runtime } = fakeRuntime();
    const container = new FakeEl();
    const box = new DshInputBox(
      container as unknown as HTMLElement,
      runtime,
      () => undefined,
      async () => true,
      () => undefined,
      () => commands.value
    );
    const wrap = container.children[0];
    const textarea = wrap.children[0];

    textarea.type("/");
    vi.advanceTimersByTime(SUGGEST_DEBOUNCE_MS);
    expect(wrap.children[1].children.map((c) => c.text)).toContain("/compact — command.compact.desc");

    commands.value = serverCommands;
    box.refreshSuggest();
    expect(wrap.children[1].children.map((c) => c.text)).toContain("/compact — Compact older conversation history");
    expect(wrap.children).toHaveLength(2); // 旧弹层已摘除，没有堆积
  });
});

/* ---- TASK-030 项 3：图片附件（选择 → 准入 → chip → 随发送提交/清空） ---- */

describe("图片附件（TASK-030）", () => {
  /** 用给定的 imageLimits 投影建一个输入框（只驱动附件路径）。 */
  function attachSetup(
    limits: SessionView["imageLimits"],
    onSend: (text: string, images: unknown[]) => Promise<boolean> = async () => true
  ) {
    const { runtime } = fakeRuntime();
    const container = new FakeEl();
    const view = { imageLimits: limits } as unknown as SessionView;
    const box = new DshInputBox(container as unknown as HTMLElement, runtime, () => view, onSend, () => undefined);
    return {
      box,
      container,
      runtime,
      view,
      textarea: container.children[0].children[0],
      chips: container.children[1].children[0],
      attachBtn: container.children[1].children[1],
    };
  }

  it("选中 vault 图片 → 渲染 chip（含路径与体积）", async () => {
    pickMock.mockResolvedValue({ ok: true, image: { path: "notes/a.png", mediaType: "image/png", data: "AAAA", byteLength: 1536 } });
    const { attachBtn, chips } = setup();
    attachBtn.dispatch("click");
    await flush();
    expect(pickMock).toHaveBeenCalledTimes(1);
    expect(chips.children).toHaveLength(1);
    expect(chips.children[0].children[0].text).toBe("notes/a.png (1.5 KB)");
    expect(chips.children[0].children[1].text).toBe("✕");
  });

  it("取消选择（cancelled）→ 静默，不加 chip", async () => {
    pickMock.mockResolvedValue({ ok: false, reason: "cancelled" });
    const { attachBtn, chips } = setup();
    attachBtn.dispatch("click");
    await flush();
    expect(chips.children).toHaveLength(0);
  });

  it("读取失败（readFailed）→ 不加 chip（提示走 Notice）", async () => {
    pickMock.mockResolvedValue({ ok: false, reason: "readFailed" });
    const { attachBtn, chips } = setup();
    attachBtn.dispatch("click");
    await flush();
    expect(chips.children).toHaveLength(0);
  });

  it("chip 的 ✕ 移除该图（索引正确，不会误删别的）", async () => {
    pickMock
      .mockResolvedValueOnce({ ok: true, image: { path: "a.png", mediaType: "image/png", data: "A", byteLength: 1 } })
      .mockResolvedValueOnce({ ok: true, image: { path: "b.png", mediaType: "image/png", data: "B", byteLength: 1 } });
    const { attachBtn, chips } = setup();
    attachBtn.dispatch("click");
    await flush();
    attachBtn.dispatch("click");
    await flush();
    expect(chips.children).toHaveLength(2);
    chips.children[0].children[1].dispatch("click"); // 移除第一张
    expect(chips.children).toHaveLength(1);
    expect(chips.children[0].children[0].text).toContain("b.png");
  });

  it("Enter 发送：图片随文本一起交给 onSend；成功后清空 chip", async () => {
    pickMock.mockResolvedValue({ ok: true, image: { path: "a.png", mediaType: "image/png", data: "AAAA", byteLength: 4 } });
    const sent: Array<{ text: string; images: unknown[] }> = [];
    const { container, textarea, chips, attachBtn } = attachSetup(undefined, async (text, images) => {
      sent.push({ text, images });
      return true;
    });
    expect(container.children).toHaveLength(2); // wrap + 附件条
    attachBtn.dispatch("click");
    await flush();

    textarea.type("看这张图");
    textarea.pressEnter();
    await flush();

    expect(sent).toHaveLength(1);
    expect(sent[0].text).toBe("看这张图");
    expect(sent[0].images).toHaveLength(1);
    expect(chips.children).toHaveLength(0); // 发送成功 → chip 清空
  });

  it("发送失败：保留 chip 并回填正文（用户不必重新选图与重写）", async () => {
    pickMock.mockResolvedValue({ ok: true, image: { path: "a.png", mediaType: "image/png", data: "AAAA", byteLength: 4 } });
    const { textarea, chips, attachBtn } = attachSetup(undefined, async () => false);
    attachBtn.dispatch("click");
    await flush();

    textarea.type("看这张图");
    textarea.pressEnter();
    await flush();
    expect(chips.children).toHaveLength(1);
    expect(textarea.value).toBe("看这张图");
  });

  it("发送失败但用户已在发送期间键入新内容：不覆盖新内容，同时暂存旧草稿并支持恢复或忽略", async () => {
    let resolveSend!: (ok: boolean) => void;
    const { box, container, textarea } = attachSetup(
      undefined,
      () =>
        new Promise<boolean>((resolve) => {
          resolveSend = resolve;
        })
    );

    textarea.type("旧内容");
    textarea.pressEnter();
    expect(textarea.value).toBe("");

    // 发送尚未返回前，用户开始输入新内容
    textarea.type("新内容");
    resolveSend(false);
    await flush();

    expect(textarea.value).toBe("新内容");
    expect(box.unsentDraft).toBe("旧内容");
    expect(container.children).toHaveLength(3); // wrap + attachBar + unsentDraftBar
    const draftBar = container.children[2];
    expect(draftBar.children[1].cls).toBe("dsh-unsent-draft-restore");
    expect(draftBar.children[2].text).toBe("✕");

    // 点击恢复：将旧草稿合并到当前新输入前并移除恢复条
    draftBar.children[1].dispatch("click");
    expect(textarea.value).toBe("旧内容\n新内容");
    expect(box.unsentDraft).toBeNull();
    expect(container.children).toHaveLength(2);

    // 再次验证点击 ✕ 可主动丢弃暂存草稿
    textarea.type("第一条失败");
    textarea.pressEnter();
    textarea.type("第二条新草稿");
    resolveSend(false);
    await flush();
    expect(box.unsentDraft).toBe("第一条失败");
    expect(container.children).toHaveLength(3);
    container.children[2].children[2].dispatch("click");
    expect(box.unsentDraft).toBeNull();
    expect(textarea.value).toBe("第二条新草稿");
    expect(container.children).toHaveLength(2);
  });

  it("在途发送期间新附图片，先发批次成功后不得误清后续新选图片", async () => {
    let resolveSend!: (ok: boolean) => void;
    const sent: Array<{ text: string; images: unknown[] }> = [];
    const { textarea, chips, attachBtn } = attachSetup(undefined, (text, images) => {
      sent.push({ text, images });
      return new Promise<boolean>((resolve) => {
        resolveSend = resolve;
      });
    });

    pickMock.mockResolvedValueOnce({ ok: true, image: { path: "a.png", mediaType: "image/png", data: "AAAA", byteLength: 4 } });
    attachBtn.dispatch("click");
    await flush();
    textarea.type("第一批");
    textarea.pressEnter();
    expect(chips.children).toHaveLength(0); // 提交瞬间即独立认领并清空当前待发区

    // 在途发送尚未返回前，用户又附加了 b.png
    pickMock.mockResolvedValueOnce({ ok: true, image: { path: "b.png", mediaType: "image/png", data: "BBBB", byteLength: 4 } });
    attachBtn.dispatch("click");
    await flush();
    expect(chips.children).toHaveLength(1);

    resolveSend(true);
    await flush();
    expect(sent[0].images).toEqual([expect.objectContaining({ path: "a.png" })]);
    expect(chips.children).toHaveLength(1);
    expect(chips.children[0].children[0].text).toContain("b.png");
  });

  it("重叠发送矩阵：各在途批次独占图片、失败批次按空闲/占用状态完整恢复文字与附件", async () => {
    // 1. 第一条带图 a.png 在途时发第二条无图 msg2：msg2 不得重复携带 a.png；第一条成功第二条失败后只恢复 msg2
    {
      const resolvers: Array<(ok: boolean) => void> = [];
      const sent: Array<{ text: string; images: unknown[] }> = [];
      const { textarea, chips, attachBtn } = attachSetup(undefined, (text, images) => {
        sent.push({ text, images });
        return new Promise<boolean>((resolve) => {
          resolvers.push(resolve);
        });
      });

      pickMock.mockResolvedValueOnce({ ok: true, image: { path: "a.png", mediaType: "image/png", data: "A", byteLength: 1 } });
      attachBtn.dispatch("click");
      await flush();
      textarea.type("msg1");
      textarea.pressEnter();

      textarea.type("msg2");
      textarea.pressEnter();

      expect(sent[0]).toEqual({ text: "msg1", images: [expect.objectContaining({ path: "a.png" })] });
      expect(sent[1]).toEqual({ text: "msg2", images: [] });

      resolvers[0](true);
      resolvers[1](false);
      await flush();
      expect(textarea.value).toBe("msg2");
      expect(chips.children).toHaveLength(0);
    }

    // 2. msg1(a.png) 与 msg2(b.png) 并发，msg1 成功而 msg2 失败：仅恢复 msg2 与 b.png
    {
      const resolvers: Array<(ok: boolean) => void> = [];
      const sent: Array<{ text: string; images: unknown[] }> = [];
      const { textarea, chips, attachBtn } = attachSetup(undefined, (text, images) => {
        sent.push({ text, images });
        return new Promise<boolean>((resolve) => {
          resolvers.push(resolve);
        });
      });

      pickMock.mockResolvedValueOnce({ ok: true, image: { path: "a.png", mediaType: "image/png", data: "A", byteLength: 1 } });
      attachBtn.dispatch("click");
      await flush();
      textarea.type("msg1");
      textarea.pressEnter();

      pickMock.mockResolvedValueOnce({ ok: true, image: { path: "b.png", mediaType: "image/png", data: "B", byteLength: 1 } });
      attachBtn.dispatch("click");
      await flush();
      textarea.type("msg2");
      textarea.pressEnter();

      expect(sent[0].images).toEqual([expect.objectContaining({ path: "a.png" })]);
      expect(sent[1].images).toEqual([expect.objectContaining({ path: "b.png" })]);

      resolvers[0](true);
      resolvers[1](false);
      await flush();
      expect(textarea.value).toBe("msg2");
      expect(chips.children).toHaveLength(1);
      expect(chips.children[0].children[0].text).toContain("b.png");
    }

    // 3. msg1(a.png) 在途期间用户键入新草稿，msg1 失败后 a.png 不串味并随恢复条一并还原
    {
      let resolveSend!: (ok: boolean) => void;
      const { box, container, textarea, chips, attachBtn } = attachSetup(
        undefined,
        () => new Promise<boolean>((resolve) => (resolveSend = resolve))
      );

      pickMock.mockResolvedValueOnce({ ok: true, image: { path: "a.png", mediaType: "image/png", data: "A", byteLength: 1 } });
      attachBtn.dispatch("click");
      await flush();
      textarea.type("msg1");
      textarea.pressEnter();

      textarea.type("草稿2");
      resolveSend(false);
      await flush();

      expect(textarea.value).toBe("草稿2");
      expect(chips.children).toHaveLength(0);
      expect(box.unsentDraft).toBe("msg1");
      expect(box.unsentImages).toEqual([expect.objectContaining({ path: "a.png" })]);

      container.children[2].children[1].dispatch("click");
      expect(textarea.value).toBe("msg1\n草稿2");
      expect(chips.children).toHaveLength(1);
      expect(chips.children[0].children[0].text).toContain("a.png");
      expect(box.unsentDraft).toBeNull();
      expect(box.unsentImages).toHaveLength(0);
    }

    // 4. 纯图片发送失败时用户已输入新文字：图片进暂存条，恢复时保留新文字并还原图片 chip
    {
      let resolveSend!: (ok: boolean) => void;
      const { box, container, textarea, chips, attachBtn } = attachSetup(
        undefined,
        () => new Promise<boolean>((resolve) => (resolveSend = resolve))
      );

      pickMock.mockResolvedValueOnce({ ok: true, image: { path: "only.png", mediaType: "image/png", data: "O", byteLength: 1 } });
      attachBtn.dispatch("click");
      await flush();
      textarea.pressEnter();

      textarea.type("新文字");
      resolveSend(false);
      await flush();

      expect(textarea.value).toBe("新文字");
      expect(box.unsentDraft).toBe("");
      expect(box.unsentImages).toEqual([expect.objectContaining({ path: "only.png" })]);

      container.children[2].children[1].dispatch("click");
      expect(textarea.value).toBe("新文字");
      expect(chips.children).toHaveLength(1);
      expect(chips.children[0].children[0].text).toContain("only.png");
    }
  });

  it("恢复草稿原子性与 imageLimits 校验：不拆包混配文字图片，也不在空闲回填或重发时绕过限制", async () => {
    const strictOneLimit: NonNullable<SessionView["imageLimits"]> = {
      maxImageBytes: 1024,
      maxImagesPerMessage: 1,
      maxMessageImageBytes: 4096,
      maxImagePixels: 1000,
      maxImageDimension: 1000,
      mediaTypes: ["image/png"],
    };

    // 1. maxImagesPerMessage=1：带 a.png 的“描述 A”失败时用户已选 b.png -> 点击恢复不得拆出文字“描述 A”配 b.png；删掉 b.png 后才整批还原
    {
      let resolveSend!: (ok: boolean) => void;
      const { box, container, textarea, chips, attachBtn } = attachSetup(
        strictOneLimit,
        () => new Promise<boolean>((resolve) => (resolveSend = resolve))
      );

      pickMock.mockResolvedValueOnce({ ok: true, image: { path: "a.png", mediaType: "image/png", data: "A", byteLength: 10 } });
      attachBtn.dispatch("click");
      await flush();
      textarea.type("描述 A");
      textarea.pressEnter();

      pickMock.mockResolvedValueOnce({ ok: true, image: { path: "b.png", mediaType: "image/png", data: "B", byteLength: 10 } });
      attachBtn.dispatch("click");
      await flush();
      expect(chips.children).toHaveLength(1);

      resolveSend(false);
      await flush();

      expect(textarea.value).toBe("");
      expect(chips.children).toHaveLength(1);
      expect(chips.children[0].children[0].text).toContain("b.png");
      expect(box.unsentDraft).toBe("描述 A");
      expect(box.unsentImages).toEqual([expect.objectContaining({ path: "a.png" })]);

      // 点击恢复：b.png 占用唯一名额 → 整批保留，绝不能把“描述 A”塞进 textarea 却把 a.png 留在暂存区
      container.children[2].children[1].dispatch("click");
      expect(textarea.value).toBe("");
      expect(chips.children).toHaveLength(1);
      expect(chips.children[0].children[0].text).toContain("b.png");
      expect(box.unsentDraft).toBe("描述 A");
      expect(box.unsentImages).toEqual([expect.objectContaining({ path: "a.png" })]);

      // 用户主动移除 b.png 后再点恢复 → “描述 A” 与 a.png 作为整体恢复
      chips.children[0].children[1].dispatch("click");
      expect(chips.children).toHaveLength(0);
      container.children[2].children[1].dispatch("click");
      expect(textarea.value).toBe("描述 A");
      expect(chips.children).toHaveLength(1);
      expect(chips.children[0].children[0].text).toContain("a.png");
      expect(box.unsentDraft).toBeNull();
      expect(box.unsentImages).toHaveLength(0);
    }

    // 2. 空闲输入框遇到在途会话降级（maxImagesPerMessage 从 2 降为 1）：
    //    不得直接静默回填超限图片，先整批暂存（展示完整正文与可逐张移除的图片 chip）；
    //    当当前附件栏为空时，允许整批取回编辑区删图调整（同时继续在发送前强校验，未删图前拦截发送）
    {
      let resolveSend!: (ok: boolean) => void;
      const sentInSubcase2: Array<{ text: string; images: unknown[] }> = [];
      const twoLimit: NonNullable<SessionView["imageLimits"]> = { ...strictOneLimit, maxImagesPerMessage: 2 };
      const { box, container, view, textarea, chips, attachBtn } = attachSetup(twoLimit, (text, images) => {
        sentInSubcase2.push({ text, images });
        if (sentInSubcase2.length === 1) {
          return new Promise<boolean>((resolve) => (resolveSend = resolve));
        }
        return Promise.resolve(true);
      });

      pickMock
        .mockResolvedValueOnce({ ok: true, image: { path: "a.png", mediaType: "image/png", data: "A", byteLength: 10 } })
        .mockResolvedValueOnce({ ok: true, image: { path: "b.png", mediaType: "image/png", data: "B", byteLength: 10 } });
      attachBtn.dispatch("click");
      await flush();
      attachBtn.dispatch("click");
      await flush();
      expect(chips.children).toHaveLength(2);

      textarea.type("双图消息");
      textarea.pressEnter();

      // 发送在途切到只有 1 张上限的会话
      view.imageLimits = strictOneLimit;
      resolveSend(false);
      await flush();

      expect(textarea.value).toBe("");
      expect(chips.children).toHaveLength(0);
      expect(box.unsentDraft).toBe("双图消息");
      expect(box.unsentImages).toHaveLength(2);
      expect(container.children).toHaveLength(3);
      // 暂存条直接展示完整正文与可移除的图片 chip
      const draftItem = container.children[2].children[3].children[0];
      expect(draftItem.children[0].text).toBe("双图消息");
      expect(draftItem.children[1].children).toHaveLength(2);

      // 仍为 1 张上限且当前附件栏为空时点恢复：完整取回编辑区（不锁死），但直接按 Enter 发送仍被限制拦截
      container.children[2].children[1].dispatch("click");
      expect(textarea.value).toBe("双图消息");
      expect(chips.children).toHaveLength(2);
      expect(box.unsentDraft).toBeNull();
      expect(container.children).toHaveLength(2);

      textarea.pressEnter();
      await flush();
      expect(sentInSubcase2).toHaveLength(1); // 超限拦截：未再次调用 onSend

      // 在编辑区删掉一张图后即可正常发送剩余照片与正文
      chips.children[1].children[1].dispatch("click");
      expect(chips.children).toHaveLength(1);
      textarea.pressEnter();
      await flush();
      expect(sentInSubcase2).toHaveLength(2);
      expect(sentInSubcase2[1]).toEqual({ text: "双图消息", images: [expect.objectContaining({ path: "a.png" })] });
    }

    // 2b. 当前待发区已被新附件 [b.png] 占用时，也可直接在暂存条内删掉超限附件，再点击恢复取回剩余正文
    {
      let resolveSend!: (ok: boolean) => void;
      const { box, container, textarea, chips, attachBtn } = attachSetup(
        strictOneLimit,
        () => new Promise<boolean>((resolve) => (resolveSend = resolve))
      );

      pickMock.mockResolvedValueOnce({ ok: true, image: { path: "a.png", mediaType: "image/png", data: "A", byteLength: 10 } });
      attachBtn.dispatch("click");
      await flush();
      textarea.type("待调整旧图");
      textarea.pressEnter();

      pickMock.mockResolvedValueOnce({ ok: true, image: { path: "b.png", mediaType: "image/png", data: "B", byteLength: 10 } });
      attachBtn.dispatch("click");
      await flush();
      resolveSend(false);
      await flush();

      // 直接在暂存条内移除 a.png 后再恢复 → 只合入正文“待调整旧图”并保留当前选中的 b.png
      const stashedItem = container.children[2].children[3].children[0];
      const removeStashedImageBtn = stashedItem.children[1].children[0].children[1];
      removeStashedImageBtn.dispatch("click");
      expect(box.unsentImages).toHaveLength(0);
      expect(box.unsentDraft).toBe("待调整旧图");

      container.children[2].children[1].dispatch("click");
      expect(textarea.value).toBe("待调整旧图");
      expect(chips.children).toHaveLength(1);
      expect(chips.children[0].children[0].text).toContain("b.png");
      expect(box.unsentDraft).toBeNull();
    }

    // 3. 发送前会话限制变严：按 Enter 提交时也应先校验当前 imageLimits 并阻止发给服务端
    {
      const twoLimit: NonNullable<SessionView["imageLimits"]> = { ...strictOneLimit, maxImagesPerMessage: 2 };
      const sent: unknown[] = [];
      const { view, textarea, chips, attachBtn } = attachSetup(twoLimit, async (text, images) => {
        sent.push({ text, images });
        return true;
      });

      pickMock
        .mockResolvedValueOnce({ ok: true, image: { path: "a.png", mediaType: "image/png", data: "A", byteLength: 10 } })
        .mockResolvedValueOnce({ ok: true, image: { path: "b.png", mediaType: "image/png", data: "B", byteLength: 10 } });
      attachBtn.dispatch("click");
      await flush();
      attachBtn.dispatch("click");
      await flush();

      view.imageLimits = strictOneLimit;
      textarea.type("提交前降级");
      textarea.pressEnter();
      await flush();

      expect(sent).toHaveLength(0);
      expect(textarea.value).toBe("提交前降级");
      expect(chips.children).toHaveLength(2);
    }
  });

  it("关闭输入框/视图后重开：已暂存批次、在途失败提交、恢复后未发及直接回填草稿均不丢失", async () => {
    // A. 已暂存的草稿与编辑区尚未发送的新草稿在 dispose() 后均按时间顺序保留，重开新 DshInputBox 时自动出现并可恢复
    {
      let resolveSend!: (ok: boolean) => void;
      const { box, container, runtime, textarea, attachBtn } = attachSetup(
        undefined,
        () => new Promise<boolean>((resolve) => (resolveSend = resolve))
      );
      const longText = "跨关闭保留完整正文—".repeat(8);
      pickMock.mockResolvedValueOnce({ ok: true, image: { path: "persist.png", mediaType: "image/png", data: "P", byteLength: 5 } });
      attachBtn.dispatch("click");
      await flush();
      textarea.type(longText);
      textarea.pressEnter();

      textarea.type("新草稿");
      resolveSend(false);
      await flush();
      expect(box.unsentDraft).toBe(longText);

      box.dispose();
      expect(container.children).toHaveLength(2); // 旧 DOM 已摘掉暂存条
      expect(runtime.unsentDrafts?.batches).toHaveLength(2);

      const container2 = new FakeEl();
      const box2 = new DshInputBox(container2 as unknown as HTMLElement, runtime, () => undefined, async () => true, () => undefined);
      expect(container2.children).toHaveLength(3);
      expect(container2.children[2].children[3].children).toHaveLength(2);
      expect(container2.children[2].children[3].children[0].children[0].text).toBe(longText);
      expect(container2.children[2].children[3].children[1].children[0].text).toBe("新草稿");
      container2.children[2].children[1].dispatch("click");
      expect(container2.children[0].children[0].value).toBe(`${longText}\n新草稿`);
      expect(container2.children[1].children[0].children).toHaveLength(1);
      expect(container2.children[1].children[0].children[0].children[0].text).toContain("persist.png");
      expect(box2.unsentDraft).toBeNull();
    }

    // B. 提交尚在途且编辑区又输入了未发新草稿时调用 dispose()，随后在途请求最终失败 → 较早的在途批次排在较晚的编辑区草稿之前
    {
      let resolveSend!: (ok: boolean) => void;
      const { box, runtime, textarea, attachBtn } = attachSetup(
        undefined,
        () => new Promise<boolean>((resolve) => (resolveSend = resolve))
      );
      pickMock.mockResolvedValueOnce({ ok: true, image: { path: "inflight.png", mediaType: "image/png", data: "I", byteLength: 5 } });
      attachBtn.dispatch("click");
      await flush();
      textarea.type("关窗后失败消息");
      textarea.pressEnter();

      textarea.type("关窗前新草稿");
      box.dispose();

      const container2 = new FakeEl();
      const box2 = new DshInputBox(container2 as unknown as HTMLElement, runtime, () => undefined, async () => true, () => undefined);
      expect(container2.children).toHaveLength(3);
      expect(box2.unsentDraft).toBe("关窗前新草稿");

      resolveSend(false);
      await flush();

      expect(box2.unsentDraft).toBe("关窗后失败消息\n关窗前新草稿");
      expect(box2.unsentImages).toEqual([expect.objectContaining({ path: "inflight.png" })]);
      expect(container2.children).toHaveLength(3);
      container2.children[2].children[1].dispatch("click");
      expect(container2.children[0].children[0].value).toBe("关窗后失败消息\n关窗前新草稿");
      expect(container2.children[1].children[0].children[0].children[0].text).toContain("inflight.png");
    }

    // C. 恢复草稿到编辑区后尚未发送即关闭面板再重开：已恢复批次保持原前序（仍在剩余批次之前），文本与图片均不丢失
    {
      let resolveSend1!: (ok: boolean) => void;
      let resolveSend2!: (ok: boolean) => void;
      let call = 0;
      const limitOne: SessionView["imageLimits"] = {
        maxImagesPerMessage: 1,
        maxImageBytes: 1024,
        maxMessageImageBytes: 4096,
        maxImagePixels: 1000,
        maxImageDimension: 1000,
        mediaTypes: ["image/png"],
      };
      const { box, container, runtime, textarea, attachBtn } = attachSetup(limitOne, () =>
        new Promise<boolean>((resolve) => {
          const idx = call++;
          if (idx === 0) resolveSend1 = resolve;
          else resolveSend2 = resolve;
        })
      );

      pickMock
        .mockResolvedValueOnce({ ok: true, image: { path: "b1.png", mediaType: "image/png", data: "B1", byteLength: 5 } })
        .mockResolvedValueOnce({ ok: true, image: { path: "b2.png", mediaType: "image/png", data: "B2", byteLength: 5 } });
      attachBtn.dispatch("click");
      await flush();
      textarea.type("第一批恢复后关窗");
      textarea.pressEnter();

      attachBtn.dispatch("click");
      await flush();
      textarea.type("第二批仍暂存");
      textarea.pressEnter();

      textarea.type("占位阻断");
      resolveSend1(false);
      resolveSend2(false);
      await flush();
      expect(runtime.unsentDrafts?.batches).toHaveLength(2);

      // 清空编辑区后点恢复：每批 1 图且上限 1 图 → 第一批回编辑区，第二批留在暂存区
      textarea.type("");
      container.children[2].children[1].dispatch("click");
      expect(textarea.value).toBe("第一批恢复后关窗");
      expect(runtime.unsentDrafts?.batches).toHaveLength(1);
      expect(runtime.unsentDrafts?.batches[0].text).toBe("第二批仍暂存");

      // 用户修改后尚未重发就关闭面板
      textarea.type("第一批修改后未发");
      box.dispose();

      expect(runtime.unsentDrafts?.batches).toEqual([
        { text: "第一批修改后未发", images: [expect.objectContaining({ path: "b1.png" })] },
        { text: "第二批仍暂存", images: [expect.objectContaining({ path: "b2.png" })] },
      ]);

      const container2 = new FakeEl();
      const box2 = new DshInputBox(
        container2 as unknown as HTMLElement,
        runtime,
        () => ({ imageLimits: limitOne } as unknown as SessionView),
        async () => true,
        () => undefined
      );
      container2.children[2].children[1].dispatch("click");
      expect(container2.children[0].children[0].value).toBe("第一批修改后未发");
      expect(container2.children[1].children[0].children[0].children[0].text).toContain("b1.png");
      expect(box2.unsentDraft).toBe("第二批仍暂存");
    }

    // D. 发送失败后直接回填到空编辑区（此前 unsentDrafts 为空），尚未重发即关闭再重开 → 正文与图片仍可恢复
    {
      const { box, runtime, textarea, attachBtn, chips } = attachSetup(undefined, async () => false);
      pickMock.mockResolvedValueOnce({ ok: true, image: { path: "direct.png", mediaType: "image/png", data: "D", byteLength: 6 } });
      attachBtn.dispatch("click");
      await flush();
      textarea.type("直接回填后关窗");
      textarea.pressEnter();
      await flush();

      expect(textarea.value).toBe("直接回填后关窗");
      expect(chips.children).toHaveLength(1);
      expect(box.unsentDraft).toBeNull();

      box.dispose();
      expect(chips.children).toHaveLength(0);
      expect(runtime.unsentDrafts?.batches).toEqual([
        { text: "直接回填后关窗", images: [expect.objectContaining({ path: "direct.png" })] },
      ]);

      const container2 = new FakeEl();
      const box2 = new DshInputBox(container2 as unknown as HTMLElement, runtime, () => undefined, async () => true, () => undefined);
      expect(box2.unsentDraft).toBe("直接回填后关窗");
      container2.children[2].children[1].dispatch("click");
      expect(container2.children[0].children[0].value).toBe("直接回填后关窗");
      expect(container2.children[1].children[0].children[0].children[0].text).toContain("direct.png");
    }

    // E. 插件卸载调用 UnsentDraftStore.dispose() 后，已关窗与晚到失败的在途提交均不再写入或残留 base64
    {
      let resolveSend!: (ok: boolean) => void;
      const { box, runtime, textarea, attachBtn } = attachSetup(
        undefined,
        () => new Promise<boolean>((resolve) => (resolveSend = resolve))
      );
      pickMock.mockResolvedValueOnce({ ok: true, image: { path: "unload.png", mediaType: "image/png", data: "SECRET_B64", byteLength: 7 } });
      attachBtn.dispatch("click");
      await flush();
      textarea.type("卸载前在途消息");
      textarea.pressEnter();

      runtime.unsentDrafts?.dispose();
      box.dispose();
      resolveSend(false);
      await flush();

      expect(runtime.unsentDrafts?.batches).toEqual([]);
    }

    // F. 并发在途提交先后失败（A 先回填编辑区、B 后进暂存区，以及 B 先回填编辑区、A 后进暂存区）：
    //    恢复后正文与图片均保持 A→B 顺序，关窗重开亦不倒序
    {
      let resolveA!: (ok: boolean) => void;
      let resolveB!: (ok: boolean) => void;
      let call = 0;
      const { box, container, runtime, textarea, attachBtn, chips } = attachSetup(undefined, () =>
        new Promise<boolean>((resolve) => {
          const idx = call++;
          if (idx === 0) resolveA = resolve;
          else resolveB = resolve;
        })
      );

      pickMock
        .mockResolvedValueOnce({ ok: true, image: { path: "a.png", mediaType: "image/png", data: "A", byteLength: 5 } })
        .mockResolvedValueOnce({ ok: true, image: { path: "b.png", mediaType: "image/png", data: "B", byteLength: 5 } });
      attachBtn.dispatch("click");
      await flush();
      textarea.type("消息A");
      textarea.pressEnter();

      attachBtn.dispatch("click");
      await flush();
      textarea.type("消息B");
      textarea.pressEnter();

      // A 先失败回填进空编辑区，B 后失败进入暂存区
      resolveA(false);
      resolveB(false);
      await flush();

      expect(textarea.value).toBe("消息A");
      expect(box.unsentDraft).toBe("消息B");
      container.children[2].children[1].dispatch("click");
      expect(textarea.value).toBe("消息A\n消息B");
      expect(chips.children.map((c) => c.children[0].text)).toEqual([
        expect.stringContaining("a.png"),
        expect.stringContaining("b.png"),
      ]);
      expect(box.unsentDraft).toBeNull();

      // 关闭面板再重开并恢复，仍保持 A→B 顺序
      box.dispose();
      const container2 = new FakeEl();
      const box2 = new DshInputBox(container2 as unknown as HTMLElement, runtime, () => undefined, async () => true, () => undefined);
      container2.children[2].children[1].dispatch("click");
      expect(container2.children[0].children[0].value).toBe("消息A\n消息B");
      expect(container2.children[1].children[0].children.map((c) => c.children[0].text)).toEqual([
        expect.stringContaining("a.png"),
        expect.stringContaining("b.png"),
      ]);
      expect(box2.unsentDraft).toBeNull();
    }

    {
      let resolveA!: (ok: boolean) => void;
      let resolveB!: (ok: boolean) => void;
      let call = 0;
      const { box, container, textarea, attachBtn, chips } = attachSetup(undefined, () =>
        new Promise<boolean>((resolve) => {
          const idx = call++;
          if (idx === 0) resolveA = resolve;
          else resolveB = resolve;
        })
      );

      pickMock
        .mockResolvedValueOnce({ ok: true, image: { path: "a.png", mediaType: "image/png", data: "A", byteLength: 5 } })
        .mockResolvedValueOnce({ ok: true, image: { path: "b.png", mediaType: "image/png", data: "B", byteLength: 5 } });
      attachBtn.dispatch("click");
      await flush();
      textarea.type("消息A");
      textarea.pressEnter();

      attachBtn.dispatch("click");
      await flush();
      textarea.type("消息B");
      textarea.pressEnter();

      // B 先失败回填进空编辑区，A 后失败进入暂存区
      resolveB(false);
      resolveA(false);
      await flush();

      expect(textarea.value).toBe("消息B");
      expect(box.unsentDraft).toBe("消息A");
      container.children[2].children[1].dispatch("click");
      expect(textarea.value).toBe("消息A\n消息B");
      expect(chips.children.map((c) => c.children[0].text)).toEqual([
        expect.stringContaining("a.png"),
        expect.stringContaining("b.png"),
      ]);
    }

    // G. 三批次交错失败与分次恢复（A 先回填编辑区 → C 失败并恢复为 A\nC → 在途 B 失败后再恢复 / 或先关窗后 B 失败再重开恢复）：
    //    正文与图片始终保持 A→B→C 顺序（同时验证对恢复后局部段落改写不破坏段边界）
    {
      let resolveA!: (ok: boolean) => void;
      let resolveB!: (ok: boolean) => void;
      let resolveC!: (ok: boolean) => void;
      let call = 0;
      const { box, container, runtime, textarea, attachBtn, chips } = attachSetup(undefined, () =>
        new Promise<boolean>((resolve) => {
          const idx = call++;
          if (idx === 0) resolveA = resolve;
          else if (idx === 1) resolveB = resolve;
          else resolveC = resolve;
        })
      );

      pickMock
        .mockResolvedValueOnce({ ok: true, image: { path: "a.png", mediaType: "image/png", data: "A", byteLength: 5 } })
        .mockResolvedValueOnce({ ok: true, image: { path: "b.png", mediaType: "image/png", data: "B", byteLength: 5 } })
        .mockResolvedValueOnce({ ok: true, image: { path: "c.png", mediaType: "image/png", data: "C", byteLength: 5 } });

      attachBtn.dispatch("click");
      await flush();
      textarea.type("消息A");
      textarea.pressEnter();

      attachBtn.dispatch("click");
      await flush();
      textarea.type("消息B");
      textarea.pressEnter();

      attachBtn.dispatch("click");
      await flush();
      textarea.type("消息C");
      textarea.pressEnter();

      // 1) A 先失败回填编辑区，C 第二个失败入暂存区（B 仍在途）
      resolveA(false);
      resolveC(false);
      await flush();

      expect(textarea.value).toBe("消息A");
      expect(box.unsentDraft).toBe("消息C");

      // 先恢复 C：编辑区变成 A\nC
      container.children[2].children[1].dispatch("click");
      expect(textarea.value).toBe("消息A\n消息C");
      expect(chips.children.map((c) => c.children[0].text)).toEqual([
        expect.stringContaining("a.png"),
        expect.stringContaining("c.png"),
      ]);

      // 2) B 随后失败进入暂存区，再次点击恢复 → 必须穿插到 A 与 C 之间得到 A\nB\nC（图片 a, b, c）
      resolveB(false);
      await flush();
      expect(box.unsentDraft).toBe("消息B");
      container.children[2].children[1].dispatch("click");
      expect(textarea.value).toBe("消息A\n消息B\n消息C");
      expect(chips.children.map((c) => c.children[0].text)).toEqual([
        expect.stringContaining("a.png"),
        expect.stringContaining("b.png"),
        expect.stringContaining("c.png"),
      ]);
      expect(box.unsentDraft).toBeNull();

      // 关闭后再重开并恢复，依然保持 A→B→C 完整顺序
      box.dispose();
      const container2 = new FakeEl();
      new DshInputBox(container2 as unknown as HTMLElement, runtime, () => undefined, async () => true, () => undefined);
      container2.children[2].children[1].dispatch("click");
      expect(container2.children[0].children[0].value).toBe("消息A\n消息B\n消息C");
      expect(container2.children[1].children[0].children.map((c) => c.children[0].text)).toEqual([
        expect.stringContaining("a.png"),
        expect.stringContaining("b.png"),
        expect.stringContaining("c.png"),
      ]);
    }

    {
      let resolveA!: (ok: boolean) => void;
      let resolveB!: (ok: boolean) => void;
      let resolveC!: (ok: boolean) => void;
      let call = 0;
      const { box, container, runtime, textarea, attachBtn } = attachSetup(undefined, () =>
        new Promise<boolean>((resolve) => {
          const idx = call++;
          if (idx === 0) resolveA = resolve;
          else if (idx === 1) resolveB = resolve;
          else resolveC = resolve;
        })
      );

      pickMock
        .mockResolvedValueOnce({ ok: true, image: { path: "a.png", mediaType: "image/png", data: "A", byteLength: 5 } })
        .mockResolvedValueOnce({ ok: true, image: { path: "b.png", mediaType: "image/png", data: "B", byteLength: 5 } })
        .mockResolvedValueOnce({ ok: true, image: { path: "c.png", mediaType: "image/png", data: "C", byteLength: 5 } });

      attachBtn.dispatch("click");
      await flush();
      textarea.type("消息A");
      textarea.pressEnter();

      attachBtn.dispatch("click");
      await flush();
      textarea.type("消息B");
      textarea.pressEnter();

      attachBtn.dispatch("click");
      await flush();
      textarea.type("消息C");
      textarea.pressEnter();

      resolveA(false);
      resolveC(false);
      await flush();

      // 恢复 A+C 后用户改写 C，随后趁 B 仍在途就关闭面板，关闭后 B 才失败
      container.children[2].children[1].dispatch("click");
      textarea.type("消息A\n消息C(已改)");
      box.dispose();
      resolveB(false);
      await flush();

      const container2 = new FakeEl();
      new DshInputBox(container2 as unknown as HTMLElement, runtime, () => undefined, async () => true, () => undefined);
      container2.children[2].children[1].dispatch("click");
      expect(container2.children[0].children[0].value).toBe("消息A\n消息B\n消息C(已改)");
      expect(container2.children[1].children[0].children.map((c) => c.children[0].text)).toEqual([
        expect.stringContaining("a.png"),
        expect.stringContaining("b.png"),
        expect.stringContaining("c.png"),
      ]);
    }

    // H. 恢复 A+C 后先后分别修改 A→A! 与 C→C!，随后 B 失败并恢复 / 关窗重开：分段边界不丢失，保持 A!→B→C!
    {
      let resolveA!: (ok: boolean) => void;
      let resolveB!: (ok: boolean) => void;
      let resolveC!: (ok: boolean) => void;
      let call = 0;
      const { box, container, runtime, textarea, attachBtn, chips } = attachSetup(undefined, () =>
        new Promise<boolean>((resolve) => {
          const idx = call++;
          if (idx === 0) resolveA = resolve;
          else if (idx === 1) resolveB = resolve;
          else resolveC = resolve;
        })
      );

      pickMock
        .mockResolvedValueOnce({ ok: true, image: { path: "a.png", mediaType: "image/png", data: "A", byteLength: 5 } })
        .mockResolvedValueOnce({ ok: true, image: { path: "b.png", mediaType: "image/png", data: "B", byteLength: 5 } })
        .mockResolvedValueOnce({ ok: true, image: { path: "c.png", mediaType: "image/png", data: "C", byteLength: 5 } });

      attachBtn.dispatch("click");
      await flush();
      textarea.type("消息A");
      textarea.pressEnter();

      attachBtn.dispatch("click");
      await flush();
      textarea.type("消息B");
      textarea.pressEnter();

      attachBtn.dispatch("click");
      await flush();
      textarea.type("消息C");
      textarea.pressEnter();

      resolveA(false);
      resolveC(false);
      await flush();

      // 恢复 A+C 后先后分别改写两段文本（两端均已相对最初快照发生变化）
      container.children[2].children[1].dispatch("click");
      textarea.type("消息A!\n消息C");
      textarea.type("消息A!\n消息C!");

      // 随后 B 失败并恢复：B 仍必须准确插入到 A! 与 C! 之间
      resolveB(false);
      await flush();
      container.children[2].children[1].dispatch("click");
      expect(textarea.value).toBe("消息A!\n消息B\n消息C!");
      expect(chips.children.map((c) => c.children[0].text)).toEqual([
        expect.stringContaining("a.png"),
        expect.stringContaining("b.png"),
        expect.stringContaining("c.png"),
      ]);

      // 关窗重开再恢复，仍保持 A!→B→C!
      box.dispose();
      const container2 = new FakeEl();
      new DshInputBox(container2 as unknown as HTMLElement, runtime, () => undefined, async () => true, () => undefined);
      container2.children[2].children[1].dispatch("click");
      expect(container2.children[0].children[0].value).toBe("消息A!\n消息B\n消息C!");
      expect(container2.children[1].children[0].children.map((c) => c.children[0].text)).toEqual([
        expect.stringContaining("a.png"),
        expect.stringContaining("b.png"),
        expect.stringContaining("c.png"),
      ]);
    }

    // I. 合并草稿 A+C 重发失败（含空闲回填与占用/关窗暂存两条路径），随后仍在途的 B 失败并恢复：保持 A→B→C 顺序
    {
      // I1. 空闲回填路径：A+C 重发失败直接回填编辑区后，B 再失败并恢复 → A→B→C
      let resolveA!: (ok: boolean) => void;
      let resolveB!: (ok: boolean) => void;
      let resolveC!: (ok: boolean) => void;
      let resolveResend!: (ok: boolean) => void;
      let call = 0;
      const { box, container, runtime, textarea, attachBtn, chips } = attachSetup(undefined, () =>
        new Promise<boolean>((resolve) => {
          const idx = call++;
          if (idx === 0) resolveA = resolve;
          else if (idx === 1) resolveB = resolve;
          else if (idx === 2) resolveC = resolve;
          else resolveResend = resolve;
        })
      );

      pickMock
        .mockResolvedValueOnce({ ok: true, image: { path: "a.png", mediaType: "image/png", data: "A", byteLength: 5 } })
        .mockResolvedValueOnce({ ok: true, image: { path: "b.png", mediaType: "image/png", data: "B", byteLength: 5 } })
        .mockResolvedValueOnce({ ok: true, image: { path: "c.png", mediaType: "image/png", data: "C", byteLength: 5 } });

      attachBtn.dispatch("click");
      await flush();
      textarea.type("消息A");
      textarea.pressEnter();

      attachBtn.dispatch("click");
      await flush();
      textarea.type("消息B");
      textarea.pressEnter();

      attachBtn.dispatch("click");
      await flush();
      textarea.type("消息C");
      textarea.pressEnter();

      resolveA(false);
      resolveC(false);
      await flush();

      // 恢复 A+C 并直接重发（此时 B 仍在途）
      container.children[2].children[1].dispatch("click");
      expect(textarea.value).toBe("消息A\n消息C");
      textarea.pressEnter();

      // 重发失败回填编辑区，接着 B 也失败并恢复
      resolveResend(false);
      await flush();
      expect(textarea.value).toBe("消息A\n消息C");

      resolveB(false);
      await flush();
      container.children[2].children[1].dispatch("click");
      expect(textarea.value).toBe("消息A\n消息B\n消息C");
      expect(chips.children.map((c) => c.children[0].text)).toEqual([
        expect.stringContaining("a.png"),
        expect.stringContaining("b.png"),
        expect.stringContaining("c.png"),
      ]);
      expect(box.unsentDraft).toBeNull();
      box.dispose();
      runtime.unsentDrafts?.dispose();
    }

    {
      // I2. 占用/关窗暂存路径：A+C 重发在途期间用户关窗（或在编辑区输入 D），重发与 B 先后失败 → 恢复保持 A→B→C(→D)
      let resolveA!: (ok: boolean) => void;
      let resolveB!: (ok: boolean) => void;
      let resolveC!: (ok: boolean) => void;
      let resolveResend!: (ok: boolean) => void;
      let call = 0;
      const { box, container, runtime, textarea, attachBtn } = attachSetup(undefined, () =>
        new Promise<boolean>((resolve) => {
          const idx = call++;
          if (idx === 0) resolveA = resolve;
          else if (idx === 1) resolveB = resolve;
          else if (idx === 2) resolveC = resolve;
          else resolveResend = resolve;
        })
      );

      pickMock
        .mockResolvedValueOnce({ ok: true, image: { path: "a.png", mediaType: "image/png", data: "A", byteLength: 5 } })
        .mockResolvedValueOnce({ ok: true, image: { path: "b.png", mediaType: "image/png", data: "B", byteLength: 5 } })
        .mockResolvedValueOnce({ ok: true, image: { path: "c.png", mediaType: "image/png", data: "C", byteLength: 5 } });

      attachBtn.dispatch("click");
      await flush();
      textarea.type("消息A");
      textarea.pressEnter();

      attachBtn.dispatch("click");
      await flush();
      textarea.type("消息B");
      textarea.pressEnter();

      attachBtn.dispatch("click");
      await flush();
      textarea.type("消息C");
      textarea.pressEnter();

      resolveA(false);
      resolveC(false);
      await flush();

      container.children[2].children[1].dispatch("click");
      textarea.pressEnter();

      // A+C 重发在途且 B 也在途：用户输入新草稿 D 后关窗，重发与 B 随后分别失败
      textarea.type("新草稿D");
      box.dispose();
      resolveResend(false);
      resolveB(false);
      await flush();

      const container2 = new FakeEl();
      new DshInputBox(container2 as unknown as HTMLElement, runtime, () => undefined, async () => true, () => undefined);
      container2.children[2].children[1].dispatch("click");
      expect(container2.children[0].children[0].value).toBe("消息A\n消息B\n消息C\n新草稿D");
      expect(container2.children[1].children[0].children.map((c) => c.children[0].text)).toEqual([
        expect.stringContaining("a.png"),
        expect.stringContaining("b.png"),
        expect.stringContaining("c.png"),
      ]);
    }

    // J. 多行且含重复文本的分段分别编辑（A='A\nA'、C='A'，以及对称四行 A='A\nA'、C='A\nA' 按选区/光标删除前段或后段）：
    //    分段边界不塌缩，B 失败恢复后严格保持 A→B→C
    {
      // J1. Codex 复现场景（带 beforeinput 选区与不带 beforeinput 仅靠编辑后光标两种情况，以及 type() 无中间选区兜底）：
      //     A="A\nA" → "A"，C="A" → "A!"，B="B" 随后失败恢复 → "A\nB\nA!"
      for (const mode of ["withSelection", "postCursorOnly", "typeOverwrite"] as const) {
        let resolveA!: (ok: boolean) => void;
        let resolveB!: (ok: boolean) => void;
        let resolveC!: (ok: boolean) => void;
        let call = 0;
        const { box, container, runtime, textarea, attachBtn, chips } = attachSetup(undefined, () =>
          new Promise<boolean>((resolve) => {
            const idx = call++;
            if (idx === 0) resolveA = resolve;
            else if (idx === 1) resolveB = resolve;
            else resolveC = resolve;
          })
        );

        pickMock
          .mockResolvedValueOnce({ ok: true, image: { path: "a.png", mediaType: "image/png", data: "A", byteLength: 5 } })
          .mockResolvedValueOnce({ ok: true, image: { path: "b.png", mediaType: "image/png", data: "B", byteLength: 5 } })
          .mockResolvedValueOnce({ ok: true, image: { path: "c.png", mediaType: "image/png", data: "C", byteLength: 5 } });

        attachBtn.dispatch("click");
        await flush();
        textarea.type("A\nA");
        textarea.pressEnter();

        attachBtn.dispatch("click");
        await flush();
        textarea.type("B");
        textarea.pressEnter();

        attachBtn.dispatch("click");
        await flush();
        textarea.type("A");
        textarea.pressEnter();

        resolveA(false);
        resolveC(false);
        await flush();

        container.children[2].children[1].dispatch("click");
        expect(textarea.value).toBe("A\nA\nA");

        if (mode === "withSelection") {
          textarea.selectionStart = 1;
          textarea.selectionEnd = 3;
          textarea.dispatch("beforeinput");
          textarea.value = "A\nA";
          textarea.selectionStart = 1;
          textarea.selectionEnd = 1;
          textarea.dispatch("input");
        } else if (mode === "postCursorOnly") {
          textarea.value = "A\nA";
          textarea.selectionStart = 1;
          textarea.selectionEnd = 1;
          textarea.dispatch("input");
        } else {
          textarea.type("A\nA");
        }
        textarea.type("A\nA!");

        resolveB(false);
        await flush();
        container.children[2].children[1].dispatch("click");
        expect(textarea.value).toBe("A\nB\nA!");
        expect(chips.children.map((c) => c.children[0].text)).toEqual([
          expect.stringContaining("a.png"),
          expect.stringContaining("b.png"),
          expect.stringContaining("c.png"),
        ]);

        box.dispose();
        const container2 = new FakeEl();
        new DshInputBox(container2 as unknown as HTMLElement, runtime, () => undefined, async () => true, () => undefined);
        container2.children[2].children[1].dispatch("click");
        expect(container2.children[0].children[0].value).toBe("A\nB\nA!");
        runtime.unsentDrafts?.dispose();
      }
    }

    {
      // J2. 完全对称四行（A="A\nA"、C="A\nA"）：选区删除前段与选区删除后段均可精确区分所属分段
      for (const editTarget of ["editFirst", "editSecond"] as const) {
        let resolveA!: (ok: boolean) => void;
        let resolveB!: (ok: boolean) => void;
        let resolveC!: (ok: boolean) => void;
        let call = 0;
        const { box, container, runtime, textarea, attachBtn } = attachSetup(undefined, () =>
          new Promise<boolean>((resolve) => {
            const idx = call++;
            if (idx === 0) resolveA = resolve;
            else if (idx === 1) resolveB = resolve;
            else resolveC = resolve;
          })
        );

        pickMock
          .mockResolvedValueOnce({ ok: true, image: { path: "a.png", mediaType: "image/png", data: "A", byteLength: 5 } })
          .mockResolvedValueOnce({ ok: true, image: { path: "b.png", mediaType: "image/png", data: "B", byteLength: 5 } })
          .mockResolvedValueOnce({ ok: true, image: { path: "c.png", mediaType: "image/png", data: "C", byteLength: 5 } });

        attachBtn.dispatch("click");
        await flush();
        textarea.type("A\nA");
        textarea.pressEnter();

        attachBtn.dispatch("click");
        await flush();
        textarea.type("B");
        textarea.pressEnter();

        attachBtn.dispatch("click");
        await flush();
        textarea.type("A\nA");
        textarea.pressEnter();

        resolveA(false);
        resolveC(false);
        await flush();

        container.children[2].children[1].dispatch("click");
        expect(textarea.value).toBe("A\nA\nA\nA");

        if (editTarget === "editFirst") {
          // 删除 A 的第 2 行 "\nA"，并在 A 末尾追加 "!"
          textarea.selectionStart = 1;
          textarea.selectionEnd = 3;
          textarea.dispatch("beforeinput");
          textarea.value = "A\nA\nA";
          textarea.selectionStart = 1;
          textarea.selectionEnd = 1;
          textarea.dispatch("input");

          textarea.dispatch("beforeinput");
          textarea.value = "A!\nA\nA";
          textarea.selectionStart = 2;
          textarea.selectionEnd = 2;
          textarea.dispatch("input");
        } else {
          // 删除 C 的第 2 行 "\nA"，并在 C 末尾追加 "!"
          textarea.selectionStart = 5;
          textarea.selectionEnd = 7;
          textarea.dispatch("beforeinput");
          textarea.value = "A\nA\nA";
          textarea.selectionStart = 5;
          textarea.selectionEnd = 5;
          textarea.dispatch("input");

          textarea.dispatch("beforeinput");
          textarea.value = "A\nA\nA!";
          textarea.selectionStart = 6;
          textarea.selectionEnd = 6;
          textarea.dispatch("input");
        }

        resolveB(false);
        await flush();
        container.children[2].children[1].dispatch("click");
        expect(textarea.value).toBe(editTarget === "editFirst" ? "A!\nB\nA\nA" : "A\nA\nB\nA!");
        box.dispose();
        runtime.unsentDrafts?.dispose();
      }
    }

    // K. 删空已恢复分段的全部正文后重新输入，再恢复中间批次 B（删空首段、删空尾段、两段全删、及单段回填删空重输）：
    //    原分段顺序始终不丢失（“新A → B → C”）
    {
      // K1. 删空首段 A 的正文并原位重输（含无图与带图两轮，覆盖 beforeinput 选区与直接覆写两种驱动）
      for (const withImages of [false, true]) {
        for (const useSelection of [true, false]) {
          let resolveA!: (ok: boolean) => void;
          let resolveB!: (ok: boolean) => void;
          let resolveC!: (ok: boolean) => void;
          let call = 0;
          const { box, container, runtime, textarea, attachBtn, chips } = attachSetup(undefined, () =>
            new Promise<boolean>((resolve) => {
              const idx = call++;
              if (idx === 0) resolveA = resolve;
              else if (idx === 1) resolveB = resolve;
              else resolveC = resolve;
            })
          );

          if (withImages) {
            pickMock
              .mockResolvedValueOnce({ ok: true, image: { path: "a.png", mediaType: "image/png", data: "A", byteLength: 5 } })
              .mockResolvedValueOnce({ ok: true, image: { path: "b.png", mediaType: "image/png", data: "B", byteLength: 5 } })
              .mockResolvedValueOnce({ ok: true, image: { path: "c.png", mediaType: "image/png", data: "C", byteLength: 5 } });
          }

          if (withImages) {
            attachBtn.dispatch("click");
            await flush();
          }
          textarea.type("消息A");
          textarea.pressEnter();

          if (withImages) {
            attachBtn.dispatch("click");
            await flush();
          }
          textarea.type("消息B");
          textarea.pressEnter();

          if (withImages) {
            attachBtn.dispatch("click");
            await flush();
          }
          textarea.type("消息C");
          textarea.pressEnter();

          resolveA(false);
          resolveC(false);
          await flush();

          container.children[2].children[1].dispatch("click");
          expect(textarea.value).toBe("消息A\n消息C");

          if (useSelection) {
            textarea.selectionStart = 0;
            textarea.selectionEnd = 3;
            textarea.dispatch("beforeinput");
            textarea.value = "\n消息C";
            textarea.selectionStart = 0;
            textarea.selectionEnd = 0;
            textarea.dispatch("input");

            textarea.dispatch("beforeinput");
            textarea.value = "新A\n消息C";
            textarea.selectionStart = 2;
            textarea.selectionEnd = 2;
            textarea.dispatch("input");
          } else {
            textarea.type("\n消息C");
            textarea.type("新A\n消息C");
          }

          resolveB(false);
          await flush();
          container.children[2].children[1].dispatch("click");
          expect(textarea.value).toBe("新A\n消息B\n消息C");
          if (withImages) {
            expect(chips.children.map((c) => c.children[0].text)).toEqual([
              expect.stringContaining("a.png"),
              expect.stringContaining("b.png"),
              expect.stringContaining("c.png"),
            ]);
          }
          box.dispose();
          runtime.unsentDrafts?.dispose();
        }
      }

      // K2. 删空尾段 C 正文（"消息A\n" → "消息A\n新C"），以及两段全删只留分隔换行（"\n" → "新A\n新C"）
      for (const clearBoth of [false, true]) {
        let resolveA!: (ok: boolean) => void;
        let resolveB!: (ok: boolean) => void;
        let resolveC!: (ok: boolean) => void;
        let call = 0;
        const { box, container, runtime, textarea } = attachSetup(undefined, () =>
          new Promise<boolean>((resolve) => {
            const idx = call++;
            if (idx === 0) resolveA = resolve;
            else if (idx === 1) resolveB = resolve;
            else resolveC = resolve;
          })
        );

        textarea.type("消息A");
        textarea.pressEnter();
        textarea.type("消息B");
        textarea.pressEnter();
        textarea.type("消息C");
        textarea.pressEnter();

        resolveA(false);
        resolveC(false);
        await flush();
        container.children[2].children[1].dispatch("click");

        if (clearBoth) {
          textarea.selectionStart = 0;
          textarea.selectionEnd = 3;
          textarea.dispatch("beforeinput");
          textarea.value = "\n消息C";
          textarea.selectionStart = 0;
          textarea.selectionEnd = 0;
          textarea.dispatch("input");

          textarea.selectionStart = 1;
          textarea.selectionEnd = 4;
          textarea.dispatch("beforeinput");
          textarea.value = "\n";
          textarea.selectionStart = 1;
          textarea.selectionEnd = 1;
          textarea.dispatch("input");

          textarea.selectionStart = 0;
          textarea.selectionEnd = 0;
          textarea.dispatch("beforeinput");
          textarea.value = "新A\n";
          textarea.selectionStart = 2;
          textarea.selectionEnd = 2;
          textarea.dispatch("input");

          textarea.selectionStart = 3;
          textarea.selectionEnd = 3;
          textarea.dispatch("beforeinput");
          textarea.value = "新A\n新C";
          textarea.selectionStart = 5;
          textarea.selectionEnd = 5;
          textarea.dispatch("input");
        } else {
          textarea.selectionStart = 4;
          textarea.selectionEnd = 7;
          textarea.dispatch("beforeinput");
          textarea.value = "消息A\n";
          textarea.selectionStart = 4;
          textarea.selectionEnd = 4;
          textarea.dispatch("input");

          textarea.dispatch("beforeinput");
          textarea.value = "消息A\n新C";
          textarea.selectionStart = 6;
          textarea.selectionEnd = 6;
          textarea.dispatch("input");
        }

        resolveB(false);
        await flush();
        container.children[2].children[1].dispatch("click");
        expect(textarea.value).toBe(clearBoth ? "新A\n消息B\n新C" : "消息A\n消息B\n新C");
        box.dispose();
        runtime.unsentDrafts?.dispose();
      }

      // K3. 单段 A 失败回填后被整段删空再原位重输 "新A"，随后 B、C 失败恢复 → "新A\n消息B\n消息C"
      {
        let resolveA!: (ok: boolean) => void;
        let resolveB!: (ok: boolean) => void;
        let resolveC!: (ok: boolean) => void;
        let call = 0;
        const { box, container, runtime, textarea } = attachSetup(undefined, () =>
          new Promise<boolean>((resolve) => {
            const idx = call++;
            if (idx === 0) resolveA = resolve;
            else if (idx === 1) resolveB = resolve;
            else resolveC = resolve;
          })
        );

        textarea.type("消息A");
        textarea.pressEnter();
        textarea.type("消息B");
        textarea.pressEnter();
        textarea.type("消息C");
        textarea.pressEnter();

        resolveA(false);
        await flush();
        expect(textarea.value).toBe("消息A");

        textarea.type("");
        textarea.type("新A");

        resolveB(false);
        resolveC(false);
        await flush();
        container.children[2].children[1].dispatch("click");
        expect(textarea.value).toBe("新A\n消息B\n消息C");
        box.dispose();
        runtime.unsentDrafts?.dispose();
      }

      // K4. A、C 均删空正文仅保留分隔换行 "\n" 时先恢复 B，随后再分别于原首尾槽位回填 "新A"、"新C" → 保持 新A→B→新C
      {
        let resolveA!: (ok: boolean) => void;
        let resolveB!: (ok: boolean) => void;
        let resolveC!: (ok: boolean) => void;
        let call = 0;
        const { box, container, runtime, textarea } = attachSetup(undefined, () =>
          new Promise<boolean>((resolve) => {
            const idx = call++;
            if (idx === 0) resolveA = resolve;
            else if (idx === 1) resolveB = resolve;
            else resolveC = resolve;
          })
        );

        textarea.type("消息A");
        textarea.pressEnter();
        textarea.type("消息B");
        textarea.pressEnter();
        textarea.type("消息C");
        textarea.pressEnter();

        resolveA(false);
        resolveC(false);
        await flush();
        container.children[2].children[1].dispatch("click");

        textarea.selectionStart = 0;
        textarea.selectionEnd = 3;
        textarea.dispatch("beforeinput");
        textarea.value = "\n消息C";
        textarea.selectionStart = 0;
        textarea.selectionEnd = 0;
        textarea.dispatch("input");

        textarea.selectionStart = 1;
        textarea.selectionEnd = 4;
        textarea.dispatch("beforeinput");
        textarea.value = "\n";
        textarea.selectionStart = 1;
        textarea.selectionEnd = 1;
        textarea.dispatch("input");

        // B 在两段均空（仅保留 "\n" 边界）时失败并先点恢复
        resolveB(false);
        await flush();
        container.children[2].children[1].dispatch("click");
        expect(textarea.value).toBe("\n消息B\n");

        // 用户于 B 之前的首个空槽位输入 "新A"，于 B 之后的末个空槽位输入 "新C"
        textarea.selectionStart = 0;
        textarea.selectionEnd = 0;
        textarea.dispatch("beforeinput");
        textarea.value = "新A\n消息B\n";
        textarea.selectionStart = 2;
        textarea.selectionEnd = 2;
        textarea.dispatch("input");

        textarea.selectionStart = 7;
        textarea.selectionEnd = 7;
        textarea.dispatch("beforeinput");
        textarea.value = "新A\n消息B\n新C";
        textarea.selectionStart = 9;
        textarea.selectionEnd = 9;
        textarea.dispatch("input");

        box.dispose();
        expect(runtime.unsentDrafts?.batches).toEqual([
          { text: "新A", images: [] },
          { text: "消息B", images: [] },
          { text: "新C", images: [] },
        ]);
        runtime.unsentDrafts?.dispose();
      }

      // K5. 混合文字+图片与纯图片多批次恢复：删空有字批次正文后重输，文字绝不串配到相邻纯图批次，且顺序保持 A→B→C
      for (const textOwner of ["first", "second"] as const) {
        let resolveA!: (ok: boolean) => void;
        let resolveB!: (ok: boolean) => void;
        let resolveC!: (ok: boolean) => void;
        let call = 0;
        const { box, container, runtime, textarea, attachBtn, chips } = attachSetup(undefined, () =>
          new Promise<boolean>((resolve) => {
            const idx = call++;
            if (idx === 0) resolveA = resolve;
            else if (idx === 1) resolveB = resolve;
            else resolveC = resolve;
          })
        );

        pickMock
          .mockResolvedValueOnce({ ok: true, image: { path: "a.png", mediaType: "image/png", data: "A", byteLength: 5 } })
          .mockResolvedValueOnce({ ok: true, image: { path: "b.png", mediaType: "image/png", data: "B", byteLength: 5 } })
          .mockResolvedValueOnce({ ok: true, image: { path: "c.png", mediaType: "image/png", data: "C", byteLength: 5 } });

        attachBtn.dispatch("click");
        await flush();
        if (textOwner === "first") textarea.type("旧A");
        textarea.pressEnter();

        attachBtn.dispatch("click");
        await flush();
        textarea.type("消息B");
        textarea.pressEnter();

        attachBtn.dispatch("click");
        await flush();
        if (textOwner === "second") textarea.type("旧C");
        textarea.pressEnter();

        resolveA(false);
        resolveC(false);
        await flush();

        container.children[2].children[1].dispatch("click");
        expect(textarea.value).toBe(textOwner === "first" ? "旧A" : "旧C");
        expect(chips.children.map((c) => c.children[0].text)).toEqual([
          expect.stringContaining("a.png"),
          expect.stringContaining("c.png"),
        ]);

        // 删空原文后重输，并恢复 B
        textarea.type("");
        textarea.type(textOwner === "first" ? "新A" : "新C");
        resolveB(false);
        await flush();
        container.children[2].children[1].dispatch("click");

        expect(textarea.value).toBe(textOwner === "first" ? "新A\n消息B" : "消息B\n新C");
        expect(chips.children.map((c) => c.children[0].text)).toEqual([
          expect.stringContaining("a.png"),
          expect.stringContaining("b.png"),
          expect.stringContaining("c.png"),
        ]);

        box.dispose();
        expect(runtime.unsentDrafts?.batches).toEqual(
          textOwner === "first"
            ? [
                { text: "新A", images: [expect.objectContaining({ path: "a.png" })] },
                { text: "消息B", images: [expect.objectContaining({ path: "b.png" })] },
                { text: "", images: [expect.objectContaining({ path: "c.png" })] },
              ]
            : [
                { text: "", images: [expect.objectContaining({ path: "a.png" })] },
                { text: "消息B", images: [expect.objectContaining({ path: "b.png" })] },
                { text: "新C", images: [expect.objectContaining({ path: "c.png" })] },
              ]
        );
        runtime.unsentDrafts?.dispose();
      }

      // K6. 图文批次删空正文后，在重输前先恢复中间批次 B，再于原槽位重输：原图文归属与 A→B→C 顺序均不丢失，且纯图批次恢复不凭空多出空行
      for (const textOwner of ["first", "third"] as const) {
        let resolveA!: (ok: boolean) => void;
        let resolveB!: (ok: boolean) => void;
        let resolveC!: (ok: boolean) => void;
        let call = 0;
        const { box, container, runtime, textarea, attachBtn, chips } = attachSetup(undefined, () =>
          new Promise<boolean>((resolve) => {
            const idx = call++;
            if (idx === 0) resolveA = resolve;
            else if (idx === 1) resolveB = resolve;
            else resolveC = resolve;
          })
        );

        pickMock
          .mockResolvedValueOnce({ ok: true, image: { path: "a.png", mediaType: "image/png", data: "A", byteLength: 5 } })
          .mockResolvedValueOnce({ ok: true, image: { path: "b.png", mediaType: "image/png", data: "B", byteLength: 5 } })
          .mockResolvedValueOnce({ ok: true, image: { path: "c.png", mediaType: "image/png", data: "C", byteLength: 5 } });

        attachBtn.dispatch("click");
        await flush();
        if (textOwner === "first") textarea.type("旧A");
        textarea.pressEnter();

        attachBtn.dispatch("click");
        await flush();
        textarea.type("消息B");
        textarea.pressEnter();

        attachBtn.dispatch("click");
        await flush();
        if (textOwner === "third") textarea.type("旧C");
        textarea.pressEnter();

        resolveA(false);
        resolveC(false);
        await flush();
        container.children[2].children[1].dispatch("click");
        expect(textarea.value).toBe(textOwner === "first" ? "旧A" : "旧C");

        // 删空正文，在重输之前就先恢复在途失败的 B
        textarea.type("");
        resolveB(false);
        await flush();
        container.children[2].children[1].dispatch("click");
        expect(textarea.value).toBe(textOwner === "first" ? "\n消息B" : "消息B\n");

        if (textOwner === "first") {
          textarea.selectionStart = 0;
          textarea.selectionEnd = 0;
          textarea.dispatch("beforeinput");
          textarea.value = "新A\n消息B";
          textarea.selectionStart = 2;
          textarea.selectionEnd = 2;
          textarea.dispatch("input");
        } else {
          textarea.selectionStart = 4;
          textarea.selectionEnd = 4;
          textarea.dispatch("beforeinput");
          textarea.value = "消息B\n新C";
          textarea.selectionStart = 6;
          textarea.selectionEnd = 6;
          textarea.dispatch("input");
        }

        expect(chips.children.map((c) => c.children[0].text)).toEqual([
          expect.stringContaining("a.png"),
          expect.stringContaining("b.png"),
          expect.stringContaining("c.png"),
        ]);

        box.dispose();
        expect(runtime.unsentDrafts?.batches).toEqual(
          textOwner === "first"
            ? [
                { text: "新A", images: [expect.objectContaining({ path: "a.png" })] },
                { text: "消息B", images: [expect.objectContaining({ path: "b.png" })] },
                { text: "", images: [expect.objectContaining({ path: "c.png" })] },
              ]
            : [
                { text: "", images: [expect.objectContaining({ path: "a.png" })] },
                { text: "消息B", images: [expect.objectContaining({ path: "b.png" })] },
                { text: "新C", images: [expect.objectContaining({ path: "c.png" })] },
              ]
        );
        runtime.unsentDrafts?.dispose();
      }

      // 原本全为纯图批次 A/C 时，恢复文字批次 B 不得凭空生成前导/尾随空行
      {
        let resolveA!: (ok: boolean) => void;
        let resolveB!: (ok: boolean) => void;
        let resolveC!: (ok: boolean) => void;
        let call = 0;
        const { box, container, runtime, textarea, attachBtn } = attachSetup(undefined, () =>
          new Promise<boolean>((resolve) => {
            const idx = call++;
            if (idx === 0) resolveA = resolve;
            else if (idx === 1) resolveB = resolve;
            else resolveC = resolve;
          })
        );

        pickMock
          .mockResolvedValueOnce({ ok: true, image: { path: "a.png", mediaType: "image/png", data: "A", byteLength: 5 } })
          .mockResolvedValueOnce({ ok: true, image: { path: "c.png", mediaType: "image/png", data: "C", byteLength: 5 } });

        attachBtn.dispatch("click");
        await flush();
        textarea.pressEnter();

        textarea.type("消息B");
        textarea.pressEnter();

        attachBtn.dispatch("click");
        await flush();
        textarea.pressEnter();

        resolveA(false);
        resolveC(false);
        await flush();
        container.children[2].children[1].dispatch("click");
        expect(textarea.value).toBe("");

        resolveB(false);
        await flush();
        container.children[2].children[1].dispatch("click");
        expect(textarea.value).toBe("消息B");
        box.dispose();
        runtime.unsentDrafts?.dispose();
      }

      // K7. 删空正文后先关闭聊天面板 → 在途 B 失败 → 重开面板并恢复草稿 → 原位重输：
      //     hasTextSlot 跨关窗持久保留，原图文归属与顺序均不丢失，且真纯图批次跨关窗恢复不生成多余空行
      for (const mode of ["firstImgText", "thirdImgText", "firstTextOnly"] as const) {
        let resolveA!: (ok: boolean) => void;
        let resolveB!: (ok: boolean) => void;
        let resolveC!: (ok: boolean) => void;
        let call = 0;
        const { box, container, runtime, textarea, attachBtn } = attachSetup(undefined, () =>
          new Promise<boolean>((resolve) => {
            const idx = call++;
            if (idx === 0) resolveA = resolve;
            else if (idx === 1) resolveB = resolve;
            else resolveC = resolve;
          })
        );

        pickMock
          .mockResolvedValueOnce({ ok: true, image: { path: "a.png", mediaType: "image/png", data: "A", byteLength: 5 } })
          .mockResolvedValueOnce({ ok: true, image: { path: "b.png", mediaType: "image/png", data: "B", byteLength: 5 } })
          .mockResolvedValueOnce({ ok: true, image: { path: "c.png", mediaType: "image/png", data: "C", byteLength: 5 } });

        if (mode === "firstTextOnly") {
          textarea.type("旧A");
          textarea.pressEnter();

          textarea.type("消息B");
          textarea.pressEnter();

          pickMock.mockReset();
          pickMock.mockResolvedValueOnce({ ok: true, image: { path: "c.png", mediaType: "image/png", data: "C", byteLength: 5 } });
          attachBtn.dispatch("click");
          await flush();
          textarea.pressEnter();
        } else {
          attachBtn.dispatch("click");
          await flush();
          if (mode === "firstImgText") textarea.type("旧A");
          textarea.pressEnter();

          attachBtn.dispatch("click");
          await flush();
          textarea.type("消息B");
          textarea.pressEnter();

          attachBtn.dispatch("click");
          await flush();
          if (mode === "thirdImgText") textarea.type("旧C");
          textarea.pressEnter();
        }

        resolveA(false);
        resolveC(false);
        await flush();

        container.children[2].children[1].dispatch("click");
        expect(textarea.value).toBe(mode === "thirdImgText" ? "旧C" : "旧A");

        // 删空原文后不立刻重输，直接关闭聊天面板，随后 B 才失败
        textarea.type("");
        box.dispose();
        resolveB(false);
        await flush();

        // 重开新聊天面板并恢复全部暂存草稿
        const container2 = new FakeEl();
        const box2 = new DshInputBox(container2 as unknown as HTMLElement, runtime, () => undefined, async () => true, () => undefined);
        container2.children[2].children[1].dispatch("click");
        const textarea2 = container2.children[0].children[0];
        expect(textarea2.value).toBe(mode === "thirdImgText" ? "消息B\n" : "\n消息B");

        if (mode === "thirdImgText") {
          textarea2.selectionStart = 4;
          textarea2.selectionEnd = 4;
          textarea2.dispatch("beforeinput");
          textarea2.value = "消息B\n新C";
          textarea2.selectionStart = 6;
          textarea2.selectionEnd = 6;
          textarea2.dispatch("input");
        } else {
          textarea2.selectionStart = 0;
          textarea2.selectionEnd = 0;
          textarea2.dispatch("beforeinput");
          textarea2.value = "新A\n消息B";
          textarea2.selectionStart = 2;
          textarea2.selectionEnd = 2;
          textarea2.dispatch("input");
        }

        box2.dispose();
        expect(runtime.unsentDrafts?.batches).toEqual(
          mode === "thirdImgText"
            ? [
                { text: "", images: [expect.objectContaining({ path: "a.png" })] },
                { text: "消息B", images: [expect.objectContaining({ path: "b.png" })] },
                { text: "新C", images: [expect.objectContaining({ path: "c.png" })] },
              ]
            : mode === "firstImgText"
              ? [
                  { text: "新A", images: [expect.objectContaining({ path: "a.png" })] },
                  { text: "消息B", images: [expect.objectContaining({ path: "b.png" })] },
                  { text: "", images: [expect.objectContaining({ path: "c.png" })] },
                ]
              : [
                  { text: "新A", images: [] },
                  { text: "消息B", images: [] },
                  { text: "", images: [expect.objectContaining({ path: "c.png" })] },
                ]
        );
        runtime.unsentDrafts?.dispose();
      }

      // 真纯图批次 A/C 恢复后关窗、B 失败后重开恢复：依然无多余前导/尾随空行
      {
        let resolveA!: (ok: boolean) => void;
        let resolveB!: (ok: boolean) => void;
        let resolveC!: (ok: boolean) => void;
        let call = 0;
        const { box, container, runtime, textarea, attachBtn } = attachSetup(undefined, () =>
          new Promise<boolean>((resolve) => {
            const idx = call++;
            if (idx === 0) resolveA = resolve;
            else if (idx === 1) resolveB = resolve;
            else resolveC = resolve;
          })
        );

        pickMock
          .mockResolvedValueOnce({ ok: true, image: { path: "a.png", mediaType: "image/png", data: "A", byteLength: 5 } })
          .mockResolvedValueOnce({ ok: true, image: { path: "c.png", mediaType: "image/png", data: "C", byteLength: 5 } });

        attachBtn.dispatch("click");
        await flush();
        textarea.pressEnter();

        textarea.type("消息B");
        textarea.pressEnter();

        attachBtn.dispatch("click");
        await flush();
        textarea.pressEnter();

        resolveA(false);
        resolveC(false);
        await flush();
        container.children[2].children[1].dispatch("click");

        box.dispose();
        resolveB(false);
        await flush();

        const container2 = new FakeEl();
        const box2 = new DshInputBox(container2 as unknown as HTMLElement, runtime, () => undefined, async () => true, () => undefined);
        container2.children[2].children[1].dispatch("click");
        expect(container2.children[0].children[0].value).toBe("消息B");
        box2.dispose();
        runtime.unsentDrafts?.dispose();
      }
    }
  });

  it("只有图片没有文本也能发送（正文为空串，由 content 组装层决定不发空文本块）", async () => {
    pickMock.mockResolvedValue({ ok: true, image: { path: "a.png", mediaType: "image/png", data: "AAAA", byteLength: 4 } });
    const sent: Array<{ text: string; images: unknown[] }> = [];
    const { textarea, attachBtn } = attachSetup(undefined, async (text, images) => {
      sent.push({ text, images });
      return true;
    });
    attachBtn.dispatch("click");
    await flush();
    textarea.pressEnter();
    await flush();
    expect(sent).toEqual([{ text: "", images: [expect.objectContaining({ path: "a.png" })] }]);
  });

  it("无文本且无图片时 Enter 不发送", async () => {
    const sent: unknown[] = [];
    const { textarea } = attachSetup(undefined, async (text, images) => {
      sent.push({ text, images });
      return true;
    });
    textarea.pressEnter();
    await flush();
    expect(sent).toHaveLength(0);
  });

  /**
   * 回归：中文/日文输入法用户按 Enter 是「确认候选词」，不是「发送」。
   * 缺 `isComposing` 守卫时，插件会把**未上屏的拼音/假名**当成正文发出去，
   * 而且 textarea 已被清空——用户既发了错内容，又丢了正在打的字。
   * 正确行为：组合输入中的 Enter 必须放行给输入法（不 preventDefault、不发送、不清空）。
   */
  it("IME 组合输入中按 Enter 不发送，也不清空输入框", async () => {
    const sent: Array<{ text: string; images: unknown[] }> = [];
    const { textarea } = attachSetup(undefined, async (text, images) => {
      sent.push({ text, images });
      return true;
    });

    textarea.type("ni hao"); // 尚未上屏的拼音
    textarea.pressEnterWhileComposing();
    await flush();

    expect(sent).toHaveLength(0); // 不得发送
    expect(textarea.value).toBe("ni hao"); // 不得清空：用户还在选词
  });

  it("compositionstart/end 跟踪：组合期间的 Enter 被拦、结束后 Enter 正常发送", async () => {
    const sent: Array<{ text: string; images: unknown[] }> = [];
    const { textarea } = attachSetup(undefined, async (text, images) => {
      sent.push({ text, images });
      return true;
    });

    textarea.type("nihao");
    textarea.startComposition();
    // keydown 上不带 isComposing（模拟 commit 那一拍属性已回落），仅靠 composition 标记拦
    textarea.pressEnter();
    await flush();
    expect(sent).toHaveLength(0);

    textarea.endComposition();
    textarea.type("你好"); // 上屏后
    textarea.pressEnter();
    await flush();
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toBe("你好");
  });

  it("超过张数上限 → 不加 chip（上限来自会话 imageLimits 投影）", async () => {
    pickMock.mockResolvedValue({ ok: true, image: { path: "a.png", mediaType: "image/png", data: "AAAA", byteLength: 4 } });
    const { chips, attachBtn } = attachSetup({
      maxImageBytes: 100,
      maxImagesPerMessage: 1,
      maxMessageImageBytes: 100,
      maxImagePixels: 1,
      maxImageDimension: 1,
      mediaTypes: ["image/png"],
    });
    attachBtn.dispatch("click");
    await flush();
    attachBtn.dispatch("click");
    await flush();
    expect(chips.children).toHaveLength(1); // 第二张被 tooMany 拒绝
  });

  it("单张超上限 → 不加 chip", async () => {
    pickMock.mockResolvedValue({ ok: true, image: { path: "big.png", mediaType: "image/png", data: "AAAA", byteLength: 5000 } });
    const { chips, attachBtn } = attachSetup({
      maxImageBytes: 1024,
      maxImagesPerMessage: 5,
      maxMessageImageBytes: 100000,
      maxImagePixels: 1,
      maxImageDimension: 1,
      mediaTypes: ["image/png"],
    });
    attachBtn.dispatch("click");
    await flush();
    expect(chips.children).toHaveLength(0);
  });
});
