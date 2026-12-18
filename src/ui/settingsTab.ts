import { App, Modal, Notice, PluginSettingTab, Setting, type SettingDefinitionItem } from "obsidian";
import { canDiscoverLocalHttpUrl, isValidHttpUrl, probeDshConnection } from "../core/diagnose";
import { AUTH_ERROR_CODES, DshAuthError } from "../transport/auth";
import { awaitSaveBounded } from "../settings";
import { builtinStrings, resolveLanguageSetting, type I18nParams } from "../i18n";
import type DshPlugin from "../main";

const I18N_EXPORT_PATH = "dsh-bridge.i18n.json";

class ConfirmOverwriteI18nModal extends Modal {
  private confirmed = false;

  constructor(
    app: App,
    private path: string,
    private t: (key: string, params?: I18nParams) => string,
    private onConfirm: () => Promise<void>
  ) {
    super(app);
  }

  onOpen(): void {
    this.confirmed = false;
    this.contentEl.empty();
    this.titleEl.setText(this.t("settings.exportOverwriteTitle"));
    this.contentEl.createEl("p").setText(this.t("settings.exportOverwriteDesc", { path: this.path }));
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText(this.t("settings.exportOverwriteCancel")).onClick(() => this.close()))
      .addButton((b) =>
        b
          .setButtonText(this.t("settings.exportOverwriteConfirm"))
          .setCta()
          .onClick(async () => {
            if (this.confirmed) return;
            this.confirmed = true;
            this.close();
            await this.onConfirm();
          })
      );
  }
}

export class DshSettingTab extends PluginSettingTab {
  private diagnosisSeq = 0;

  constructor(app: App, private plugin: DshPlugin) {
    super(app, plugin);
  }

  private invalidateDiagnosis(): void {
    this.diagnosisSeq += 1;
  }

  /**
   * 诊断按钮的共用实现（声明式与命令式两条渲染路径都调它，避免两处逻辑漂移）。
   * 走一次真实的 `session.list`：同时穿过认证与 RPC 两层，通过即代表核心链路可用；
   * 失败则把 401/404/ECONNREFUSED 归类成可执行结论（见 core/diagnose.ts）。
   */
  private async runDiagnosis(): Promise<void> {
    const seq = ++this.diagnosisSeq;
    const t = (key: string, params?: I18nParams) => this.plugin.runtime.i18n.t(key, params);
    const pluginExt = this.plugin as {
      syncConnectionConfig?: (opts?: { notifyInvalid?: boolean }) => Promise<unknown>;
      getConnectionConfigEpoch?: () => number;
    };
    const syncFn = pluginExt.syncConnectionConfig;
    const hasSync = typeof syncFn === "function";
    if (hasSync) {
      await syncFn.call(this.plugin, { notifyInvalid: false });
      if (seq !== this.diagnosisSeq) return;
    }
    const readSnapshot = () => ({
      url: (this.plugin.settings.values.dshUrl ?? "").trim(),
      creds: this.plugin.settings.values.dshCredentialsPath ?? "",
      ca: this.plugin.settings.values.dshCaCertPath ?? "",
      epoch:
        typeof pluginExt.getConnectionConfigEpoch === "function"
          ? pluginExt.getConnectionConfigEpoch.call(this.plugin)
          : undefined,
    });
    const snapshot = readSnapshot();
    const isStale = (): boolean => {
      if (seq !== this.diagnosisSeq) return true;
      const cur = readSnapshot();
      return (
        cur.url !== snapshot.url ||
        cur.creds !== snapshot.creds ||
        cur.ca !== snapshot.ca ||
        cur.epoch !== snapshot.epoch
      );
    };
    const configuredUrl = snapshot.url;
    const outcome = await probeDshConnection(() => {
      if (hasSync && !isValidHttpUrl(configuredUrl)) {
        return Promise.reject(
          new DshAuthError(
            AUTH_ERROR_CODES.baseUrlInvalid,
            `baseUrl must be an http/https address: ${JSON.stringify(configuredUrl)}`
          )
        );
      }
      return this.plugin.runtime.client.list();
    });
    if (isStale()) return;
    if (outcome.ok) {
      new Notice(t("settings.diagnoseOk"));
      return;
    }
    // 诊断失败先别急着下结论：更常见的是「地址填错了入口」或桌面端重启换了随机端口。
    // 探测命中后立即调用 applyBaseUrl 原地热切换并落盘，无需重启 Obsidian（仅限明文 http:// 回环）。
    const normalizedUrl = configuredUrl.replace(/\/+$/, "");
    const detected = canDiscoverLocalHttpUrl(normalizedUrl)
      ? await this.plugin.findWorkingDshUrl(normalizedUrl, true)
      : null;
    if (isStale()) return;
    if (detected !== null) {
      await this.plugin.applyBaseUrl(detected, this.plugin.runtime.i18n, { notify: false, autoDiscovered: true });
      if (seq !== this.diagnosisSeq) return;
      new Notice(t("settings.dshUrlDetected", { url: detected }));
      return;
    }
    new Notice(
      outcome.hintKey
        ? t("settings.diagnoseFailed", { hint: t(outcome.hintKey), detail: outcome.detail })
        : t("settings.diagnoseUnknown", { detail: outcome.detail })
    );
  }

  private languageDesc(t: (key: string, params?: I18nParams) => string): string {
    const source = this.plugin.runtime.i18n.overrideSource;
    return source ? t("settings.languageDescWithOverride", { path: source }) : t("settings.languageDesc");
  }

  private exportI18nDesc(t: (key: string, params?: I18nParams) => string): string {
    const source = this.plugin.runtime.i18n.overrideSource;
    return source ? t("settings.exportI18nDescWithOverride", { path: source }) : t("settings.exportI18nDesc");
  }

  private async exportTemplate(): Promise<void> {
    const t = (key: string, params?: I18nParams) => this.plugin.runtime.i18n.t(key, params);
    const adapter = this.plugin.app.vault.adapter;
    let exists = false;
    if (typeof adapter.exists === "function") {
      try {
        exists = await adapter.exists(I18N_EXPORT_PATH);
      } catch (err) {
        new Notice(t("settings.exportI18nFailed", { message: err instanceof Error ? err.message : String(err) }));
        return;
      }
    }
    if (exists) {
      new ConfirmOverwriteI18nModal(this.app, I18N_EXPORT_PATH, t, () => this.writeTemplate(I18N_EXPORT_PATH)).open();
      return;
    }
    await this.writeTemplate(I18N_EXPORT_PATH);
  }

  private async writeTemplate(path: string): Promise<void> {
    const t = (key: string, params?: I18nParams) => this.plugin.runtime.i18n.t(key, params);
    try {
      const table = builtinStrings(this.plugin.runtime.i18n.lang);
      await this.plugin.app.vault.adapter.write(path, JSON.stringify(table, null, 2));
      new Notice(t("settings.exportI18nDone"));
    } catch (err) {
      new Notice(t("settings.exportI18nFailed", { message: err instanceof Error ? err.message : String(err) }));
    }
  }

  private async applyLanguageChange(rawValue: unknown, rerenderLegacy: boolean): Promise<void> {
    const next = resolveLanguageSetting(rawValue);
    if (this.plugin.settings.values.language === next) return;
    this.plugin.settings.values.language = next;
    await awaitSaveBounded(
      this.plugin.settings.save().catch((err) => {
        console.error("[dsh-bridge] 保存语言设置失败:", err);
      })
    );
    if (typeof this.plugin.reloadLanguage === "function") {
      await this.plugin.reloadLanguage();
    }
    if (rerenderLegacy) {
      this.renderLegacy();
    } else if (typeof (this as { update?: () => void }).update === "function") {
      // Obsidian 1.13+ 声明式设置页在 update() 时会跳过当前持焦点的行（防止输入中被重绘丢焦点）；
      // 语言下拉切换时主动失焦，确保本行标题、说明与「跟随 Obsidian / Follow Obsidian」选项一并刷新。
      const active = (this.containerEl as { ownerDocument?: { activeElement?: unknown }; contains?: (n: unknown) => boolean } | undefined)
        ?.ownerDocument?.activeElement as { blur?: () => void } | null | undefined;
      if (active && typeof active.blur === "function" && typeof this.containerEl?.contains === "function" && this.containerEl.contains(active as Node)) {
        active.blur();
      }
      (this as { update: () => void }).update();
    }
  }

  /** Obsidian 1.13+ 声明式设置定义（可被设置搜索索引）。 */
  getSettingDefinitions(): SettingDefinitionItem[] {
    const s = this.plugin.settings;
    // 注意：必须箭头函数包装，裸提取 i18n.t 会丢失 this 导致 overrides 读取崩溃（真机回归，见 TASK-013/014 handoff）。
    const t = (key: string, params?: I18nParams) => this.plugin.runtime.i18n.t(key, params);
    return [
      {
        name: t("settings.dshUrlName"),
        desc: t("settings.dshUrlDesc"),
        control: {
          type: "text",
          key: "dshUrl",
          defaultValue: s.values.dshUrl,
          placeholder: "http://127.0.0.1:3080",
        },
      },
      {
        name: t("settings.mentionMaxCharsName"),
        desc: t("settings.mentionMaxCharsDesc"),
        control: { type: "number", key: "mentionMaxChars", defaultValue: s.values.mentionMaxChars, min: 1, step: 1 },
      },
      {
        name: t("settings.inlineEditTimeoutName"),
        control: { type: "number", key: "inlineEditTimeoutSec", defaultValue: s.values.inlineEditTimeoutSec, min: 1, step: 1 },
      },
      {
        name: t("settings.historyPageSizeName"),
        desc: t("settings.historyPageSizeDesc"),
        control: { type: "number", key: "historyPageSize", defaultValue: s.values.historyPageSize, min: 1, step: 1 },
      },
      {
        name: t("settings.credentialsPathName"),
        desc: t("settings.credentialsPathDesc"),
        control: { type: "text", key: "dshCredentialsPath", defaultValue: s.values.dshCredentialsPath },
      },
      {
        name: t("settings.caCertPathName"),
        desc: t("settings.caCertPathDesc"),
        control: { type: "text", key: "dshCaCertPath", defaultValue: s.values.dshCaCertPath },
      },
      {
        name: t("settings.resetSessionName"),
        desc: t("settings.resetSessionDesc"),
        // 注意：声明式 action 的语义是「点击行时调用」，不是渲染回调——在其中 createEl 会在
        // 框架多次重渲染时累积重复按钮（真机 bug：导出按钮出现 4 个）。按钮类交互应使用 render。
        render: (setting) => {
          setting.addButton((b) =>
            b.setButtonText(t("settings.resetButton")).onClick(async () => {
              try {
                s.values.inlineEditSessionId = "";
                await s.save(); // 立即落盘：重置必须马上生效，不能进防抖队列
                new Notice(t("settings.resetDone"));
              } catch (err) {
                new Notice(t("settings.resetFailed", { message: err instanceof Error ? err.message : String(err) }));
              }
            })
          );
        },
      },
      {
        name: t("settings.languageName"),
        desc: this.languageDesc(t),
        control: {
          type: "dropdown",
          key: "language",
          defaultValue: s.values.language,
          options: {
            auto: t("settings.languageAuto"),
            zh: "中文",
            en: "English",
          },
        },
      },
      {
        name: t("settings.exportI18nName"),
        desc: this.exportI18nDesc(t),
        render: (setting) => {
          setting.addButton((b) =>
            b.setButtonText(t("settings.exportI18nButton")).onClick(() => this.exportTemplate())
          );
        },
      },
      {
        name: t("settings.diagnoseName"),
        desc: t("settings.diagnoseDesc"),
        render: (setting) => {
          setting.addButton((b) => b.setButtonText(t("settings.diagnoseButton")).onClick(() => this.runDiagnosis()));
        },
      },
    ];
  }

  getControlValue(key: string): unknown {
    return (this.plugin.settings.values as unknown as Record<string, unknown>)[key];
  }

  setControlValue(key: string, value: unknown): void | Promise<void> {
    if (key === "language") {
      return this.applyLanguageChange(value, false);
    }
    const values = this.plugin.settings.values as unknown as Record<string, unknown>;
    if (key === "mentionMaxChars" || key === "inlineEditTimeoutSec" || key === "historyPageSize") {
      const n = typeof value === "number" ? value : Number(value);
      if (!Number.isFinite(n) || n <= 0) return;
      values[key] = Math.floor(n);
    } else {
      values[key] = typeof value === "string" ? value.trim() : value;
    }
    if (key === "dshUrl" || key === "dshCredentialsPath" || key === "dshCaCertPath") {
      this.invalidateDiagnosis();
    }
    // 逐键输入走防抖：每敲一个字符写一次 data.json 是纯浪费（见 DshSettings.saveDebounced）。
    // 重置内联会话等「写完即生效」的路径仍用 save()，见下方按钮与声明式 render。
    this.plugin.settings.saveDebounced();
  }

  /**
   * 面板关闭：先走框架自己的隐藏逻辑，再把挂起的防抖写入落盘——
   * 否则「改完最后一项就直接关设置」会丢掉那次改动（防抖窗口内的写入还没发出去）。
   */
  hide(): void {
    this.invalidateDiagnosis();
    super.hide();
    const syncFn = (
      this.plugin as { syncConnectionConfig?: (opts?: { notifyInvalid?: boolean }) => Promise<unknown> }
    ).syncConnectionConfig;
    if (typeof syncFn === "function") {
      void Promise.resolve(syncFn.call(this.plugin, { notifyInvalid: true })).catch((err) =>
        console.error("[dsh-bridge] 应用连接设置失败:", err)
      );
    } else {
      void this.plugin.settings.flush().catch((err) => console.error("[dsh-bridge] 设置落盘失败:", err));
    }
  }

  /** 1.13 以下版本回退到命令式 UI（声明式定义非空时框架不再调用本方法）。 */
  display(): void {
    this.renderLegacy();
  }

  private renderLegacy(): void {
    const { containerEl } = this;
    containerEl.empty();
    const s = this.plugin.settings;
    const t = (key: string, params?: I18nParams) => this.plugin.runtime.i18n.t(key, params);

    new Setting(containerEl).setName(t("settings.dshUrlName")).setDesc(t("settings.dshUrlDesc")).addText((text) =>
      text.setValue(s.values.dshUrl).onChange(async (v) => {
        s.values.dshUrl = v.trim();
        this.invalidateDiagnosis();
        s.saveDebounced();
      })
    );

    new Setting(containerEl).setName(t("settings.mentionMaxCharsName")).setDesc(t("settings.mentionMaxCharsDesc")).addText((text) =>
      text.setValue(String(s.values.mentionMaxChars)).onChange(async (v) => {
        const n = Number(v);
        if (Number.isFinite(n) && n > 0) {
          s.values.mentionMaxChars = Math.floor(n);
          s.saveDebounced();
        }
      })
    );

    new Setting(containerEl).setName(t("settings.inlineEditTimeoutName")).addText((text) =>
      text.setValue(String(s.values.inlineEditTimeoutSec)).onChange(async (v) => {
        const n = Number(v);
        if (Number.isFinite(n) && n > 0) {
          s.values.inlineEditTimeoutSec = Math.floor(n);
          s.saveDebounced();
        }
      })
    );

    new Setting(containerEl).setName(t("settings.historyPageSizeName")).setDesc(t("settings.historyPageSizeDesc")).addText((text) =>
      text.setValue(String(s.values.historyPageSize)).onChange(async (v) => {
        const n = Number(v);
        if (Number.isFinite(n) && n > 0) {
          s.values.historyPageSize = Math.floor(n);
          s.saveDebounced();
        }
      })
    );

    new Setting(containerEl).setName(t("settings.credentialsPathName")).setDesc(t("settings.credentialsPathDesc")).addText((text) =>
      text.setValue(s.values.dshCredentialsPath).onChange(async (v) => {
        s.values.dshCredentialsPath = v.trim();
        this.invalidateDiagnosis();
        s.saveDebounced();
      })
    );

    new Setting(containerEl).setName(t("settings.caCertPathName")).setDesc(t("settings.caCertPathDesc")).addText((text) =>
      text.setValue(s.values.dshCaCertPath).onChange(async (v) => {
        s.values.dshCaCertPath = v.trim();
        this.invalidateDiagnosis();
        s.saveDebounced();
      })
    );

    new Setting(containerEl).setName(t("settings.resetSessionName")).setDesc(t("settings.resetSessionDesc")).addButton((b) =>
      b.setButtonText(t("settings.resetButton")).onClick(async () => {
        try {
          s.values.inlineEditSessionId = "";
          await s.save(); // 立即落盘：重置必须马上生效，不能进防抖队列
          new Notice(t("settings.resetDone"));
        } catch (err) {
          new Notice(t("settings.resetFailed", { message: err instanceof Error ? err.message : String(err) }));
        }
      })
    );

    new Setting(containerEl)
      .setName(t("settings.languageName"))
      .setDesc(this.languageDesc(t))
      .addDropdown((dropdown) =>
        dropdown
          .addOptions({
            auto: t("settings.languageAuto"),
            zh: "中文",
            en: "English",
          })
          .setValue(s.values.language)
          .onChange(async (v) => {
            await this.applyLanguageChange(v, true);
          })
      );

    new Setting(containerEl).setName(t("settings.exportI18nName")).setDesc(this.exportI18nDesc(t)).addButton((b) =>
      b.setButtonText(t("settings.exportI18nButton")).onClick(() => this.exportTemplate())
    );
    new Setting(containerEl).setName(t("settings.diagnoseName")).setDesc(t("settings.diagnoseDesc")).addButton((b) =>
      b.setButtonText(t("settings.diagnoseButton")).onClick(() => this.runDiagnosis())
    );
  }
}
