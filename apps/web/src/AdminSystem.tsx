import { useEffect, useMemo, useState } from "react";
import { ApiError, settingsApi, type SystemPolicy } from "./api";
import SettingsView from "./SettingsView";
import { t, uiMessage } from "./i18n";

export default function AdminSystem({ token, revision, onExpired }: { token: string; revision: number; onExpired: () => void }) {
  const client = useMemo(() => settingsApi(token), [token]);
  const [policy, setPolicy] = useState<SystemPolicy>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  function fail(error: unknown) {
    if (error instanceof ApiError && error.status === 401) onExpired();
    else setMessage(error instanceof Error ? uiMessage(error.message) : t("请求失败"));
  }

  useEffect(() => {
    let current = true;
    client.systemPolicy().then((values) => { if (current) setPolicy(values); })
      .catch((error) => { if (current) fail(error); });
    return () => { current = false; };
  }, [client, revision]);

  async function update(changes: Partial<SystemPolicy>) {
    if (!policy) return;
    setBusy(true);
    setMessage("");
    try {
      const next = { ...policy, ...changes };
      setPolicy(await client.saveSystemPolicy({
        admin_managed_settings: next.admin_managed_settings, auto_failover: next.auto_failover,
      }));
      setMessage(t("系统策略已保存"));
    } catch (error) { fail(error); }
    finally { setBusy(false); }
  }

  return <>
    <section className="card admin-card admin-system-policy">
      <h2>{t("系统托管策略")}</h2>
      {policy && <>
        <label className="check"><input type="checkbox" checked={policy.admin_managed_settings} disabled={busy}
          onChange={(event) => void update({ admin_managed_settings: event.target.checked })} />{t("开启全托管模式（前台隐藏技术设置）")}</label>
        <label className="check"><input type="checkbox" checked={policy.auto_failover} disabled={busy}
          onChange={(event) => void update({ auto_failover: event.target.checked })} />{t("开启不可用模型自动热切换")}</label>
      </>}
      {message && <p role="status">{message}</p>}
    </section>
    <SettingsView key={revision} adminToken={token} setStatus={setMessage} />
  </>;
}
