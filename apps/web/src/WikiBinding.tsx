import { t } from "./i18n";
import type { Source, WikiBinding } from "./api";

const statuses = { pending: "待解析", parsing: "解析中", ready: "已就绪", failed: "失败" } as const;

export function wikiStatus(source: Source) {
  return t(statuses[source.parse_status ?? "pending"]);
}

export function wikiLabel(source: Source) {
  return t("{0}（{1} · {2} 词条）", source.name, source.enabled ? wikiStatus(source) : t("已停用"), source.article_count ?? 0);
}

export function enabledWikis(sources: Source[]) {
  return sources.filter((source) => source.enabled).sort((a, b) =>
    Number(b.parse_status === "ready") - Number(a.parse_status === "ready"));
}

export function boundWikiIds(binding?: WikiBinding | null) {
  return binding?.source_ids?.length ? binding.source_ids : binding?.default_source_id ? [binding.default_source_id] : [];
}

export function WikiBindingFields({ sources, value, disabled, onChange }: {
  sources: Source[]; value: WikiBinding; disabled?: boolean; onChange: (value: WikiBinding) => void;
}) {
  const enabled = enabledWikis(sources);
  const ids = boundWikiIds(value);
  const missing = ids.filter((id) => !enabled.some((source) => source.id === id));
  function toggle(id: string, checked: boolean) {
    const next = checked ? [...ids, id] : ids.filter((item) => item !== id);
    onChange({
      source_ids: next,
      default_source_id: value.default_source_id && next.includes(value.default_source_id) ? value.default_source_id : next[0] ?? null,
    });
  }
  return <fieldset className="wiki-binding" disabled={disabled}>
    <legend>{t("项目知识库")}</legend>
    <label>{t("默认 Wiki")}
      <select value={value.default_source_id ?? ids[0] ?? ""} onChange={(event) => {
        const id = event.target.value;
        onChange(id ? { default_source_id: id, source_ids: ids.length > 1 ? [...new Set([...ids, id])] : [id] }
          : { default_source_id: null, source_ids: [] });
      }}>
        <option value="">{t("不绑定 Wiki")}</option>
        {enabled.map((source) => <option key={source.id} value={source.id}>{wikiLabel(source)}</option>)}
        {missing.map((id) => <option key={id} value={id} disabled>{sources.find((source) => source.id === id)?.name ?? id} · {t("不可用")}</option>)}
      </select>
    </label>
    <details>
      <summary>{t("关联 Wiki（{0}）", ids.length)}</summary>
      <div className="wiki-binding-options">
        {enabled.map((source) => <label key={source.id}><input type="checkbox" checked={ids.includes(source.id)} onChange={(event) => toggle(source.id, event.target.checked)} />{wikiLabel(source)}</label>)}
        {missing.map((id) => <label key={id}><input type="checkbox" checked onChange={() => toggle(id, false)} />{sources.find((source) => source.id === id)?.name ?? id} · {t("不可用")}</label>)}
        {!enabled.length && !missing.length && <p>{t("尚未添加知识源")}</p>}
      </div>
    </details>
  </fieldset>;
}
