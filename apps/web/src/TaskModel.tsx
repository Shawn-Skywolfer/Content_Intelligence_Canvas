import { useEffect, useState } from "react";
import { api, type AvailableModel, type ModelHealth, type WaitState } from "./api";
import { t } from "./i18n";

const symbols = { healthy: "●", degraded: "◐", cooldown: "○" };
const healthLabels = { healthy: "正常", degraded: "响应不稳", cooldown: "冷却中" };

export function modelHealthLabel(status: ModelHealth["health_status"]) {
  return `${symbols[status]} ${t(healthLabels[status])}`;
}

export function useTaskModels(revision?: string | number) {
  const [models, setModels] = useState<AvailableModel[]>([]);
  useEffect(() => {
    let active = true;
    api.availableModels?.().then((items) => { if (active) setModels(items); }).catch(() => {});
    return () => { active = false; };
  }, [revision]);
  return models;
}

export function TaskModelPicker({ value, onChange, models, label = "本次使用模型", disabled, exclude }: {
  value: string; onChange: (value: string) => void; models: AvailableModel[];
  label?: string; disabled?: boolean; exclude?: string;
}) {
  const selected = models.find((model) => model.id === value);
  return <label className="task-model-picker">{t(label)}
    <select value={value} onChange={(event) => onChange(event.target.value)} disabled={disabled}>
      <option value="">{t(exclude ? "选择其他模型" : "使用默认模型")}</option>
      {models.filter((model) => model.id !== exclude).map((model) => <option key={model.id} value={model.id}>
        {symbols[model.health_status]} {model.display_name} · {t(healthLabels[model.health_status])}
        {model.is_default ? ` · ${t("默认")}` : ""}{model.is_external ? ` · ${t("外部")}` : ""}
      </option>)}
    </select>
    {selected?.description && <small>{selected.description}</small>}
  </label>;
}

export function ResumeWithModel({ models, current, pending, onResume }: {
  models: AvailableModel[]; current?: string; pending?: boolean; onResume: (providerId: string) => void;
}) {
  const [providerId, setProviderId] = useState("");
  return <div className="resume-model">
    <TaskModelPicker value={providerId} onChange={setProviderId} models={models} exclude={current ?? "unknown"}
      label="续跑使用的模型" disabled={pending} />
    <button className="secondary" type="button" disabled={pending || !providerId || providerId === current}
      onClick={() => onResume(providerId)}>{t("换用该模型并继承上下文继续")}</button>
  </div>;
}

export function ModelWait({ seconds, canPause = false }: { seconds?: number; canPause?: boolean }) {
  if (!seconds || seconds < 45) return null;
  return <p className="model-wait" role="status">{t("模型正在深度思考或处理长资料，已等待 {0} 秒。", seconds)}
    {canPause && t("如持续等待，可暂停并换用其他模型继续。")}</p>;
}

export function ContinueWaitActions({ job, onContinue }: {
  job: WaitState & { provider?: { name?: string; model_name?: string } };
  onContinue: (seconds: number) => Promise<void>;
}) {
  const [pending, setPending] = useState(false);
  async function extend(seconds: number) {
    setPending(true);
    try { await onContinue(seconds); }
    finally { setPending(false); }
  }
  return <div className="wait-actions">
    <p role="status">{t("等待 {0} 响应已达 {1} 秒，连接仍在接收结果。", job.provider?.name ?? job.provider?.model_name ?? t("模型"), job.wait_seconds ?? 0)}</p>
    <button className="secondary" disabled={pending} onClick={() => void extend(300)}>{t("继续等待（+300 秒）")}</button>
    <button className="secondary" disabled={pending} onClick={() => void extend(0)}>{t("不限超时继续等")}</button>
  </div>;
}
