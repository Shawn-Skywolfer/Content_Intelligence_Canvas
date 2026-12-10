import { normalizeNumber } from "./numericInput";
import { t } from "./i18n";

type RuntimeSettings = {
  reasoning_mode: string;
  reasoning_effort: string;
  stream_output: boolean;
  context_window: string;
  max_tokens: string;
  timeout_seconds: string;
  temperature: string;
  test_model: string;
  test_timeout_seconds: string;
  test_max_tokens: string;
  quota_url: string;
  quota_json_path: string;
  quota_unit: string;
};

const reasoningOptions = [
  { value: "default", label: "供应商默认", help: "沿用供应商为该模型设置的思考行为。" },
  { value: "off", label: "关闭思考", help: "请求供应商关闭思考。若接口拒绝该设置，系统会按供应商默认行为重试。" },
  { value: "thinking", label: "开启思考", help: "用于支持 thinking 参数的模型。思考与正文共用输出额度。" },
  { value: "effort", label: "调节思考强度", help: "用于支持 reasoning_effort 参数的模型。较高强度通常需要更多时间和输出额度。" },
];

type Props = {
  settings: RuntimeSettings;
  onChange: (changes: Partial<RuntimeSettings>) => void;
  onTest: () => void;
  onQueryQuota: () => void;
  canTest: boolean;
  canQueryQuota: boolean;
  quotaResult: string;
};

export function ProviderRuntimeSettings({
  settings, onChange, onTest, onQueryQuota, canTest, canQueryQuota, quotaResult,
}: Props) {
  const reasoning = reasoningOptions.find(({ value }) => value === settings.reasoning_mode) ?? reasoningOptions[0];

  return (
    <>
      <section className="provider-settings-section" aria-labelledby="provider-behavior-heading">
        <h3 id="provider-behavior-heading">{t("调用行为")}</h3>
        <div className="provider-settings-fields">
          <div className="provider-field">
            <label htmlFor="provider-reasoning-mode">{t("思考模式")}</label>
            <select id="provider-reasoning-mode" aria-describedby="provider-reasoning-help" value={reasoning.value}
              onChange={(event) => onChange({ reasoning_mode: event.target.value })}>
              {reasoningOptions.map(({ value, label }) => <option key={value} value={value}>{t(label)}</option>)}
            </select>
            <p id="provider-reasoning-help" className="provider-field-help">{t(reasoning.help)}</p>
          </div>
          <div className="provider-field provider-response-field">
            <span className="provider-field-label">{t("回答显示")}</span>
            <label className="provider-checkbox">
              <input type="checkbox" checked={settings.stream_output} aria-describedby="provider-stream-help"
                onChange={(event) => onChange({ stream_output: event.target.checked })} />
              <span>{t("实时显示模型输出")}</span>
            </label>
            <p id="provider-stream-help" className="provider-field-help">
              {t("开启后逐段显示正文和供应商返回的推理。关闭后等待完整回答。")}
            </p>
          </div>
          {reasoning.value === "effort" && <div className="provider-field">
            <label htmlFor="provider-reasoning-effort">{t("思考强度")}</label>
            <select id="provider-reasoning-effort" value={settings.reasoning_effort}
              onChange={(event) => onChange({ reasoning_effort: event.target.value })}>
              <option value="low">{t("低")}</option>
              <option value="medium">{t("中")}</option>
              <option value="high">{t("高")}</option>
            </select>
          </div>}
        </div>
      </section>

      <section className="provider-settings-section" aria-labelledby="provider-budget-heading">
        <h3 id="provider-budget-heading">{t("上下文与输出")}</h3>
        <div className="provider-settings-fields">
          <div className="provider-field">
            <label htmlFor="provider-context-window">{t("模型上下文窗口（token）")}</label>
            <input id="provider-context-window" required type="number" min="8192" max="2097152" step="1"
              list="provider-context-window-options" aria-describedby="provider-context-help" value={settings.context_window}
              onChange={(event) => onChange({ context_window: normalizeNumber(event.target.value) })} />
            <datalist id="provider-context-window-options">
              <option value="65536" /><option value="131072" /><option value="262144" /><option value="393216" />
            </datalist>
            <p id="provider-context-help" className="provider-field-help">{t("填写供应商公布的容量。默认 262144（256K），输入和输出共用。")}</p>
          </div>
          <div className="provider-field">
            <label htmlFor="provider-max-output">{t("最大输出 token")}</label>
            <input id="provider-max-output" required type="number" min="1" max="393216" step="1"
              aria-describedby="provider-output-help" value={settings.max_tokens}
              onChange={(event) => onChange({ max_tokens: normalizeNumber(event.target.value) })} />
            <p id="provider-output-help" className="provider-field-help">{t("包含思考和正文。发送请求时会按窗口剩余空间自动下调。")}</p>
          </div>
          <div className="provider-field">
            <label htmlFor="provider-request-timeout">{t("超时秒数")}</label>
            <input id="provider-request-timeout" type="number" min="5" step="1" required aria-describedby="provider-timeout-help"
              value={settings.timeout_seconds} onChange={(event) => onChange({ timeout_seconds: normalizeNumber(event.target.value) })} />
            <p id="provider-timeout-help" className="provider-field-help">{t("正式请求支持任意不小于 5 秒的整数。短文本测试有独立时限。")}</p>
          </div>
          <div className="provider-field">
            <label htmlFor="provider-temperature">{t("温度")}</label>
            <input id="provider-temperature" type="text" inputMode="decimal" required aria-describedby="provider-temperature-help"
              value={settings.temperature} onChange={(event) => onChange({ temperature: normalizeNumber(event.target.value) })} />
            <p id="provider-temperature-help" className="provider-field-help">{t("降低温度让措辞更稳定，提高温度让表达更多样。")}</p>
          </div>
        </div>
      </section>

      <section className="provider-settings-section provider-tools" aria-labelledby="provider-tools-heading">
        <h3 id="provider-tools-heading">{t("连接诊断与额度")}</h3>
        <div className="provider-disclosures">
          <details className="provider-disclosure" onInvalid={(event) => { event.currentTarget.open = true; }}>
            <summary>
              <span><strong>{t("短文本测试")}</strong><span className="provider-disclosure-help">{t("用已保存的配置验证模型是否能返回正文。")}</span></span>
            </summary>
            <div className="provider-disclosure-content">
              <div className="provider-settings-fields">
                <div className="provider-field provider-field-wide">
                  <label htmlFor="provider-test-model">{t("短文本测试模型")}</label>
                  <input id="provider-test-model" value={settings.test_model} placeholder={t("留空使用当前调用模型")}
                    onChange={(event) => onChange({ test_model: event.target.value })} />
                </div>
                <div className="provider-field">
                  <label htmlFor="provider-test-timeout">{t("每条线路测试超时（秒）")}</label>
                  <input id="provider-test-timeout" type="number" min="5" max="30" value={settings.test_timeout_seconds}
                    onChange={(event) => onChange({ test_timeout_seconds: normalizeNumber(event.target.value) })} />
                </div>
                <div className="provider-field">
                  <label htmlFor="provider-test-tokens">{t("测试输出上限（token）")}</label>
                  <input id="provider-test-tokens" type="number" min="64" max="512" value={settings.test_max_tokens}
                    onChange={(event) => onChange({ test_max_tokens: normalizeNumber(event.target.value) })} />
                </div>
              </div>
              <button type="button" className="secondary" disabled={!canTest} onClick={onTest}>{t("短文本实测")}</button>
            </div>
          </details>
          <details className="provider-disclosure">
            <summary>
              <span><strong>{t("供应商额度")}</strong><span className="provider-disclosure-help">{t("供应商提供余额接口时，可在这里配置并查询。")}</span></span>
            </summary>
            <div className="provider-disclosure-content">
              <div className="provider-settings-fields">
                <div className="provider-field provider-field-wide">
                  <label htmlFor="provider-quota-url">{t("额度查询接口（可选）")}</label>
                  <input id="provider-quota-url" inputMode="url" value={settings.quota_url}
                    placeholder={t("供应商提供的余额或套餐接口")} onChange={(event) => onChange({ quota_url: event.target.value })} />
                </div>
                <div className="provider-field">
                  <label htmlFor="provider-quota-path">{t("额度字段路径")}</label>
                  <input id="provider-quota-path" value={settings.quota_json_path} placeholder={t("如 data.balance")}
                    onChange={(event) => onChange({ quota_json_path: event.target.value })} />
                </div>
                <div className="provider-field">
                  <label htmlFor="provider-quota-unit">{t("额度单位")}</label>
                  <input id="provider-quota-unit" value={settings.quota_unit} placeholder={t("元 / token / 次")}
                    onChange={(event) => onChange({ quota_unit: event.target.value })} />
                </div>
              </div>
              <p className="provider-field-help">{t("先保存接口地址和 JSON 字段路径，再查询额度。")}</p>
              <button type="button" className="secondary" disabled={!canQueryQuota} onClick={onQueryQuota}>{t("刷新额度")}</button>
              {quotaResult && <p className="settings-feedback" role="status">{quotaResult}</p>}
            </div>
          </details>
        </div>
      </section>
    </>
  );
}
