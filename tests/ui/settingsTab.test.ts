import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_STRINGS, EN_STRINGS, I18n, type LanguageSetting } from "../../src/i18n";
import { mockButtonOnClick, mockDropdownOnChange, mockModals, mockNotices, mockTextOnChange, resetMockSettingHandlers } from "../mocks/obsidian";
import { DshSettingTab } from "../../src/ui/settingsTab";
import type { DshPluginSettings } from "../../src/settings";

function fakePlugin() {
  return {
    settings: {
      values: {
        dshUrl: "http://127.0.0.1:3080",
        mentionMaxChars: 4000,
        inlineEditTimeoutSec: 120,
        historyPageSize: 50,
        inlineEditSessionId: "",
        dshCredentialsPath: "",
        dshCaCertPath: "",
        language: "auto" as LanguageSetting,
      } satisfies DshPluginSettings,
      save: async () => {},
    },
    runtime: { i18n: new I18n() },
  };
}

/** 带调用计数的设置替身：用于断言「逐键走防抖 / 重置走立即落盘」的路由选择。 */
function countingPlugin() {
  const calls = { save: 0, saveDebounced: 0, flush: 0 };
  const plugin = {
    settings: {
      values: { ...fakePlugin().settings.values },
      save: async () => {
        calls.save += 1;
      },
      saveDebounced: () => {
        calls.saveDebounced += 1;
      },
      flush: async () => {
        calls.flush += 1;
      },
    },
    runtime: { i18n: new I18n() },
  };
  return { plugin, calls };
}

describe("DshSettingTab.getSettingDefinitions", () => {
  it("调用 i18n.t 时不因裸提取方法丢失 this 而崩溃（Obsidian 1.13+ 在 addSettingTab 时 eager 调用）", () => {
    const tab = new DshSettingTab(null as never, fakePlugin() as never);
    expect(() => tab.getSettingDefinitions()).not.toThrow();
    const defs = tab.getSettingDefinitions();
    const first = defs[0] as { name?: string };
    const second = defs[1] as { name?: string };
    expect(first.name).toBe("DSH 地址");
    expect(second.name).toBe("@提及文件内容上限（字符）");
  });
});

describe("DshSettingTab.display", () => {
  it("回退命令式 UI 同样不因 i18n.t 的 this 丢失而崩溃", () => {
    const tab = new DshSettingTab(null as never, fakePlugin() as never);
    expect(() => tab.display()).not.toThrow();
  });
});

describe("诊断连接按钮", () => {
  /** 诊断按钮需要一个能调 session.list 的 client；其余设置项沿用默认替身。 */
  function pluginWithList(list: () => Promise<unknown>, detected: string | null = null) {
    const plugin = {
      settings: {
        values: { ...fakePlugin().settings.values },
        save: async () => {},
        saveDebounced: () => {},
        flush: async () => {},
      },
      runtime: { i18n: new I18n(), client: { list } },
      // 端口探测替身：默认「没探到别的入口」，各用例按需覆盖
      findWorkingDshUrl: async () => detected,
      applyBaseUrl: async (url: string) => {
        plugin.settings.values.dshUrl = url;
        await plugin.settings.save();
      },
    };
    return plugin;
  }

  const DIAGNOSE_BUTTON_INDEX = 2; // display() 顺序：重置内联会话 / 导出 i18n / 诊断连接

  it("连接被拒绝 → 给出「DSH 似乎没有运行」的可执行结论，而不是原始错误码", async () => {
    resetMockSettingHandlers();
    mockNotices.length = 0;
    const tab = new DshSettingTab(
      null as never,
      pluginWithList(async () => {
        throw new Error("connect ECONNREFUSED 127.0.0.1:3080");
      }) as never
    );
    tab.display();
    await mockButtonOnClick[DIAGNOSE_BUTTON_INDEX]();

    expect(mockNotices.at(-1)).toContain("本机 DSH 似乎没有在运行");
    expect(mockNotices.at(-1)).toContain("ECONNREFUSED"); // 技术细节仍保留，便于求助
  });

  it("HTTP 404 → 指向版本兼容结论（这是竞品 README 里最高频的用户困惑）", async () => {
    resetMockSettingHandlers();
    mockNotices.length = 0;
    const tab = new DshSettingTab(
      null as never,
      pluginWithList(async () => ({ ok: false, error: { code: "gateway/not-found", message: "HTTP 404 for /api/session/list" } })) as never
    );
    tab.display();
    await mockButtonOnClick[DIAGNOSE_BUTTON_INDEX]();

    expect(mockNotices.at(-1)).toContain("版本过旧");
  });

  it("诊断失败但探测到另一个入口 → 落盘并提示已自动切换并生效，而不是报「未运行」", async () => {
    resetMockSettingHandlers();
    mockNotices.length = 0;
    const plugin = pluginWithList(async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:3080");
    }, "http://127.0.0.1:19387");
    const tab = new DshSettingTab(null as never, plugin as never);
    tab.display();
    await mockButtonOnClick[DIAGNOSE_BUTTON_INDEX]();

    expect(plugin.settings.values.dshUrl).toBe("http://127.0.0.1:19387");
    expect(mockNotices.at(-1)).toContain("检测到 DSH 在 http://127.0.0.1:19387");
    expect(mockNotices.at(-1)).toContain("已自动切换并生效");
  });

  it("诊断发现新端口后立即调用 applyBaseUrl 热切换并提示无需重启", async () => {
    mockNotices.length = 0;
    resetMockSettingHandlers();
    const applied: Array<{ url: string; notify?: boolean; autoDiscovered?: boolean }> = [];
    const plugin = {
      settings: {
        values: {
          dshUrl: "http://127.0.0.1:19387",
          mentionMaxChars: 10000,
          inlineEditTimeoutSec: 60,
          historyPageSize: 20,
          inlineEditSessionId: "",
          dshCredentialsPath: "",
        },
        save: vi.fn(async () => {}),
      },
      runtime: {
        i18n: new I18n(),
        client: { list: vi.fn(async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:19387"); }) },
      },
      findWorkingDshUrl: vi.fn(async () => "http://127.0.0.1:53123"),
      applyBaseUrl: vi.fn(async (url: string, _i18n: I18n, opts?: { notify?: boolean; autoDiscovered?: boolean }) => {
        applied.push({ url, notify: opts?.notify, autoDiscovered: opts?.autoDiscovered });
      }),
    };
    const tab = new DshSettingTab({} as never, plugin as never);
    tab.display();
    const diagnoseClick = mockButtonOnClick.at(-1);
    expect(diagnoseClick).toBeDefined();
    await diagnoseClick?.();
    expect(applied).toEqual([{ url: "http://127.0.0.1:53123", notify: false, autoDiscovered: true }]);
    expect(mockNotices.at(-1)).toContain("53123");
    expect(mockNotices.at(-1)).not.toContain("重启");
  });

  it("探测成功 → 明确说连接正常", async () => {
    resetMockSettingHandlers();
    mockNotices.length = 0;
    const tab = new DshSettingTab(null as never, pluginWithList(async () => ({ ok: true, value: { items: [] } })) as never);
    tab.display();
    await mockButtonOnClick[DIAGNOSE_BUTTON_INDEX]();

    expect(mockNotices.at(-1)).toContain("连接正常");
  });

  it("无法归类时保留原始错误并说明未归类，不编造结论", async () => {
    resetMockSettingHandlers();
    mockNotices.length = 0;
    const tab = new DshSettingTab(
      null as never,
      pluginWithList(async () => {
        throw new Error("something unexpected");
      }) as never
    );
    tab.display();
    await mockButtonOnClick[DIAGNOSE_BUTTON_INDEX]();

    expect(mockNotices.at(-1)).toContain("未能归类");
    expect(mockNotices.at(-1)).toContain("something unexpected");
  });

  it("声明式定义里也带诊断项与 HTTPS CA 证书项（1.13+ 路径不会漏掉该功能）", () => {
    const tab = new DshSettingTab(null as never, fakePlugin() as never);
    const names = tab.getSettingDefinitions().map((d) => (d as { name?: string }).name);
    expect(names).toContain("诊断连接");
    expect(names).toContain("HTTPS CA 根证书文件路径（留空默认）");
  });

  it("点击诊断前先调用 syncConnectionConfig 热同步设置，并在地址非 http/https 时直接给出不可达诊断", async () => {
    resetMockSettingHandlers();
    mockNotices.length = 0;
    const events: string[] = [];
    const plugin = {
      settings: {
        values: { ...fakePlugin().settings.values, dshUrl: "https://100.64.0.10:3080", dshCaCertPath: "/tmp/rootCA.pem" },
        save: async () => {},
        saveDebounced: () => {},
        flush: async () => {},
      },
      syncConnectionConfig: vi.fn(async () => {
        events.push("sync");
      }),
      findWorkingDshUrl: vi.fn(async () => null),
      applyBaseUrl: vi.fn(async () => {}),
      runtime: {
        i18n: new I18n(),
        client: {
          list: vi.fn(async () => {
            events.push("list");
            return { ok: true, value: { items: [] } };
          }),
        },
      },
    };
    const tab = new DshSettingTab(null as never, plugin as never);
    tab.display();
    await mockButtonOnClick[DIAGNOSE_BUTTON_INDEX]();

    expect(events).toEqual(["sync", "list"]);
    expect(mockNotices.at(-1)).toContain("连接正常");

    // 非法 URL（例如漏写 https://）不测旧客户端，直接诊断为不可达
    mockNotices.length = 0;
    plugin.settings.values.dshUrl = "100.64.0.10:3080";
    await mockButtonOnClick[DIAGNOSE_BUTTON_INDEX]();
    expect(plugin.syncConnectionConfig).toHaveBeenCalledWith({ notifyInvalid: false });
    expect(plugin.runtime.client.list).toHaveBeenCalledTimes(1);
    expect(mockNotices.at(-1)).toContain("DSH 地址解析不了");
  });

  it("手动配置 https:// 回环且 TLS 失败时，诊断不调用本地发现降级到 http://", async () => {
    resetMockSettingHandlers();
    mockNotices.length = 0;
    const plugin = pluginWithList(
      async () => {
        throw Object.assign(new Error("unable to verify the first certificate"), {
          code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
        });
      },
      "http://127.0.0.1:3080"
    );
    const findSpy = vi.fn(async () => "http://127.0.0.1:3080");
    plugin.findWorkingDshUrl = findSpy;
    plugin.settings.values.dshUrl = "https://127.0.0.1:59999";

    const tab = new DshSettingTab(null as never, plugin as never);
    tab.display();
    await mockButtonOnClick[DIAGNOSE_BUTTON_INDEX]();

    expect(findSpy).not.toHaveBeenCalled();
    expect(plugin.settings.values.dshUrl).toBe("https://127.0.0.1:59999");
    expect(mockNotices.at(-1)).toContain("HTTPS 证书校验失败");
  });

  it("runDiagnosis 探测期间用户修改 dshUrl 或关闭设置面板时，丢弃过期发现结果（不覆盖新设置）", async () => {
    resetMockSettingHandlers();
    mockNotices.length = 0;

    let resolveDiscovery!: (url: string | null) => void;
    let discoveryEntered!: () => void;
    const discoveryEnteredPromise = new Promise<void>((r) => (discoveryEntered = r));
    const applySpy = vi.fn(async (url: string) => {
      plugin.settings.values.dshUrl = url;
    });
    const plugin = {
      ...pluginWithList(async () => {
        throw new Error("connect ECONNREFUSED 127.0.0.1:3080");
      }),
      findWorkingDshUrl: vi.fn(
        () =>
          new Promise<string | null>((resolve) => {
            discoveryEntered();
            resolveDiscovery = resolve;
          })
      ),
      applyBaseUrl: applySpy,
    };

    const tab = new DshSettingTab(null as never, plugin as never);
    tab.display();
    const diagPromise = mockButtonOnClick[DIAGNOSE_BUTTON_INDEX]();
    await discoveryEnteredPromise;

    // 场景 A：用户在发现完成前把地址改成了 HTTPS
    tab.setControlValue("dshUrl", "https://127.0.0.1:8443");
    resolveDiscovery("http://127.0.0.1:56516");
    await diagPromise;

    expect(applySpy).not.toHaveBeenCalled();
    expect(plugin.settings.values.dshUrl).toBe("https://127.0.0.1:8443");
    expect(mockNotices).toHaveLength(0);

    // 场景 B：发现完成前关闭设置面板（hide）同样废弃过期结果
    resetMockSettingHandlers();
    mockNotices.length = 0;
    plugin.settings.values.dshUrl = "http://127.0.0.1:3080";
    const discoveryEntered2Promise = new Promise<void>((r) => (discoveryEntered = r));
    const tab2 = new DshSettingTab(null as never, plugin as never);
    tab2.display();
    const diagPromise2 = mockButtonOnClick[DIAGNOSE_BUTTON_INDEX]();
    await discoveryEntered2Promise;

    tab2.hide();
    resolveDiscovery("http://127.0.0.1:57777");
    await diagPromise2;

    expect(applySpy).not.toHaveBeenCalled();
    expect(plugin.settings.values.dshUrl).toBe("http://127.0.0.1:3080");
    expect(mockNotices).toHaveLength(0);

    // 场景 C：探测期间仅修改 dshCredentialsPath 或 dshCaCertPath（dshUrl 未变）同样废弃过期结果
    for (const field of ["dshCredentialsPath", "dshCaCertPath"] as const) {
      resetMockSettingHandlers();
      mockNotices.length = 0;
      plugin.settings.values.dshUrl = "http://127.0.0.1:3080";
      const enteredC = new Promise<void>((r) => (discoveryEntered = r));
      const tabC = new DshSettingTab(null as never, plugin as never);
      tabC.display();
      const diagPromiseC = mockButtonOnClick[DIAGNOSE_BUTTON_INDEX]();
      await enteredC;

      tabC.setControlValue(field, `/tmp/new-${field}`);
      resolveDiscovery("http://127.0.0.1:58888");
      await diagPromiseC;

      expect(applySpy).not.toHaveBeenCalled();
      expect(plugin.settings.values[field]).toBe(`/tmp/new-${field}`);
      expect(mockNotices).toHaveLength(0);
    }
  });
});

describe("设置写入路径（TASK-028 项 1）", () => {
  beforeEach(() => resetMockSettingHandlers());

  it("声明式 setControlValue：逐键只改内存值 + 走防抖，不逐键立即落盘", () => {
    const { plugin, calls } = countingPlugin();
    const tab = new DshSettingTab(null as never, plugin as never);

    tab.setControlValue("dshUrl", "  http://127.0.0.1:3099  ");
    tab.setControlValue("dshUrl", "http://127.0.0.1:3100");
    tab.setControlValue("mentionMaxChars", 1234.7);
    tab.setControlValue("historyPageSize", 30);

    expect(calls.saveDebounced).toBe(4);
    expect(calls.save).toBe(0); // 一次都没有立即写盘
    expect(plugin.settings.values.dshUrl).toBe("http://127.0.0.1:3100"); // trim 语义不变
    expect(plugin.settings.values.mentionMaxChars).toBe(1234); // 取整语义不变
    expect(plugin.settings.values.historyPageSize).toBe(30);
  });

  it("非法数值被拒绝时既不落盘也不置脏", () => {
    const { plugin, calls } = countingPlugin();
    const tab = new DshSettingTab(null as never, plugin as never);
    tab.setControlValue("mentionMaxChars", 0);
    tab.setControlValue("historyPageSize", "abc");
    expect(calls.saveDebounced).toBe(0);
    expect(calls.save).toBe(0);
    expect(plugin.settings.values.mentionMaxChars).toBe(4000);
  });

  it("1.13 以下回退路径 display()：逐键 onChange 同样走防抖", () => {
    const { plugin, calls } = countingPlugin();
    const tab = new DshSettingTab(null as never, plugin as never);
    tab.display();

    expect(mockTextOnChange).toHaveLength(6); // 6 个文本输入（dshUrl / 提及上限 / 内联超时 / 历史页大小 / 凭据路径 / CA 证书路径）
    for (const onChange of mockTextOnChange) {
      void onChange("1234");
      void onChange("1235");
    }
    expect(calls.saveDebounced).toBe(12);
    expect(calls.save).toBe(0);
  });

  it("重置内联会话按钮：立即落盘（不能被防抖吞掉）", async () => {
    const { plugin, calls } = countingPlugin();
    const tab = new DshSettingTab(null as never, plugin as never);
    tab.display();

    // display() 里第二个按钮是「重置内联会话」（第一个是导出 i18n 模板之外的重置，见实现顺序）
    const reset = mockButtonOnClick[0];
    expect(reset).toBeTypeOf("function");
    await reset();

    expect(calls.save).toBe(1);
    expect(calls.saveDebounced).toBe(0);
    expect(plugin.settings.values.inlineEditSessionId).toBe("");
  });

  it("hide()：关闭面板时把挂起的防抖写入落盘，且不吞掉框架自身的隐藏逻辑；有 syncConnectionConfig 时热同步配置", () => {
    const { plugin, calls } = countingPlugin();
    const tab = new DshSettingTab(null as never, plugin as never);
    tab.setControlValue("dshUrl", "http://127.0.0.1:3200");
    tab.hide();
    expect(calls.flush).toBe(1);
    expect((tab as unknown as { hidden: number }).hidden).toBe(1); // super.hide() 仍被执行

    const syncSpy = vi.fn(async () => true);
    const syncingPlugin = Object.assign(countingPlugin().plugin, { syncConnectionConfig: syncSpy });
    const tab2 = new DshSettingTab(null as never, syncingPlugin as never);
    tab2.hide();
    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect(syncSpy).toHaveBeenCalledWith({ notifyInvalid: true });
  });
});

describe("语言切换下拉与按当前语言导出 i18n 模板", () => {
  beforeEach(() => {
    resetMockSettingHandlers();
    mockModals.length = 0;
    mockNotices.length = 0;
  });

  it("声明式与回退式设置页切换语言时立即落盘并触发 reloadLanguage", async () => {
    const { plugin, calls } = countingPlugin();
    const reloadSpy = vi.fn(async () => {
      plugin.runtime.i18n = new I18n({}, plugin.settings.values.language === "en" ? "en" : "zh");
    });
    const extended = Object.assign(plugin, { reloadLanguage: reloadSpy });
    const tab = new DshSettingTab(null as never, extended as never);
    const callOrder: string[] = [];
    const activeEl = { blur: vi.fn(() => callOrder.push("blur")) };
    tab.containerEl = {
      ownerDocument: { activeElement: activeEl },
      contains: (node: unknown) => node === activeEl,
      empty: () => {},
    } as never;
    const updateSpy = vi.fn(() => callOrder.push("update"));
    (tab as unknown as { update: () => void }).update = updateSpy;

    // 声明式 setControlValue("language", "en")：update 前先 blur 持焦点控件，避免 Obsidian 跳过当前行重绘
    await tab.setControlValue("language", "en");
    expect(plugin.settings.values.language).toBe("en");
    expect(calls.save).toBe(1);
    expect(reloadSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual(["blur", "update"]);

    // 回退式 display() 下拉回调切回中文
    delete (tab as unknown as { update?: () => void }).update;
    tab.display();
    expect(mockDropdownOnChange).toHaveLength(1);
    await mockDropdownOnChange[0]("zh");
    expect(plugin.settings.values.language).toBe("zh");
    expect(calls.save).toBe(2);
    expect(reloadSpy).toHaveBeenCalledTimes(2);
  });

  it("导出 i18n 模板按当前生效语言导出（英文模式导出 EN_STRINGS，中文模式导出 DEFAULT_STRINGS）", async () => {
    const written: Array<{ path: string; content: string }> = [];
    const plugin = {
      ...fakePlugin(),
      app: {
        vault: {
          adapter: {
            write: vi.fn(async (path: string, content: string) => {
              written.push({ path, content });
            }),
          },
        },
      },
    };
    const tab = new DshSettingTab(null as never, plugin as never);

    // 英文模式导出
    plugin.runtime.i18n = new I18n({}, "en");
    tab.display();
    await mockButtonOnClick[1](); // [0]=重置, [1]=导出, [2]=诊断
    expect(written[0]?.path).toBe("dsh-bridge.i18n.json");
    expect(JSON.parse(written[0]?.content ?? "{}")).toEqual(EN_STRINGS);

    // 中文模式导出
    resetMockSettingHandlers();
    plugin.runtime.i18n = new I18n({}, "zh");
    tab.display();
    await mockButtonOnClick[1]();
    expect(JSON.parse(written[1]?.content ?? "{}")).toEqual(DEFAULT_STRINGS);
  });

  it("vault 根目录已存在 dsh-bridge.i18n.json 时先弹确认弹窗：取消不覆写，确认后按当前语言覆盖", async () => {
    const written: Array<{ path: string; content: string }> = [];
    const plugin = {
      ...fakePlugin(),
      app: {
        vault: {
          adapter: {
            exists: vi.fn(async (path: string) => path === "dsh-bridge.i18n.json"),
            write: vi.fn(async (path: string, content: string) => {
              written.push({ path, content });
            }),
          },
        },
      },
    };
    plugin.runtime.i18n = new I18n({}, "en");
    const tab = new DshSettingTab(null as never, plugin as never);
    tab.display();

    // 点击「导出」：文件已存在 → 不直接写盘，而是弹出确认弹窗
    await mockButtonOnClick[1]();
    expect(written).toHaveLength(0);
    expect(mockModals).toHaveLength(1);
    const modal1 = mockModals[0];
    expect((modal1.contentEl as unknown as { allText(): string }).allText()).toContain("dsh-bridge.i18n.json");

    // 点击弹窗里的「取消」（倒数第 2 个按钮）→ 关闭且不写盘
    await mockButtonOnClick.at(-2)?.();
    expect(modal1.closed).toBe(1);
    expect(written).toHaveLength(0);

    // 再次点击「导出」并点击「覆盖」（最后一个按钮）→ 写入英文模板并弹完成提示
    await mockButtonOnClick[1]();
    expect(mockModals).toHaveLength(2);
    await mockButtonOnClick.at(-1)?.();
    expect(mockModals[1].closed).toBe(1);
    expect(written).toHaveLength(1);
    expect(written[0]?.path).toBe("dsh-bridge.i18n.json");
    expect(JSON.parse(written[0]?.content ?? "{}")).toEqual(EN_STRINGS);
    expect(mockNotices.at(-1)).toBe(EN_STRINGS["settings.exportI18nDone"]);
  });

  it("存在外部覆盖文件时，设置页语言与导出描述明确提示覆盖文件路径", () => {
    const plugin = fakePlugin();
    plugin.runtime.i18n = new I18n({ "chat.new": "Custom" }, "en", "dsh-bridge.i18n.json");
    const tab = new DshSettingTab(null as never, plugin as never);
    const defs = tab.getSettingDefinitions() as Array<{ name?: string; desc?: string }>;
    const langDef = defs.find((d) => d.name === "Interface language");
    const exportDef = defs.find((d) => d.name === "Export i18n translation template");
    expect(langDef?.desc).toContain("dsh-bridge.i18n.json");
    expect(exportDef?.desc).toContain("dsh-bridge.i18n.json");
  });
});
