"""针对平台前缀、探针与持久目录的验收。"""
import base64
import importlib.util
import io
import json
from pathlib import Path
import sys
from types import SimpleNamespace
import zipfile
import pytest
from fastapi.testclient import TestClient
from employee_fixtures import sign_in
from app.cloud_deployment import create_cloud_app
from app.config import Settings
from app.container import get_container


def test_cloud_prefix_health_login_errors_and_persistent_data(tmp_path, monkeypatch):
    monkeypatch.setenv("DATA_DIR", str(tmp_path / "persistent"))
    monkeypatch.setenv("SERVICE_PREFIX", "/ContentIntelligenceCanvas")
    monkeypatch.setenv("CIC_SERVER_MODE", "cloud")
    monkeypatch.setenv("CIC_SERVER_PASSWORD", "test-cloud-password")
    monkeypatch.setenv("CORS_ORIGINS", "https://deployment.example")
    get_container.cache_clear()
    try:
        client = TestClient(create_cloud_app())
        for route in ("/api/health", "/ContentIntelligenceCanvas/api/health", "/legacy/healthz"):
            response = client.get(route)
            assert response.status_code == 200 and response.json() == {"status": "ok"}
        assert not (tmp_path / "persistent/app.db").exists()
        assert not (tmp_path / "persistent/usage_analytics.db").exists()
        assert client.get("/api/projects").status_code == 401
        assert client.get("/ContentIntelligenceCanvas/api/projects").status_code == 401
        client.auth = ("admin", "test-cloud-password")
        assert client.get("/api/projects").status_code == 401
        sign_in(client, "/ContentIntelligenceCanvas")
        assert client.get("/api/projects").status_code == 200
        assert client.get("/ContentIntelligenceCanvas/api/projects").status_code == 200
        policy = client.get("/ContentIntelligenceCanvas/api/system/policy")
        assert policy.status_code == 200 and policy.json()["admin_managed_settings"] is False
        assert client.get("/ContentIntelligenceCanvas/api/admin/settings/system-policy").status_code == 401
        extracted = client.post("/ContentIntelligenceCanvas/api/studio/review/extract-file",
                                params={"filename": "draft.md"}, content=b"# Draft")
        assert extracted.status_code == 200 and extracted.json()["content"] == "# Draft"
        created = client.post("/ContentIntelligenceCanvas/api/projects", json={"name": "云端项目", "idea": "部署测试", "brief": ""})
        assert created.status_code == 200
        project = created.json()
        assert project["created_at"].endswith("Z")
        repo = get_container().workspace
        assert not repo.get_project(project["id"])["created_at"].endswith("Z")
        assert "+00:00" not in repo.get_project(project["id"])["created_at"]
        response = client.get(f"/ContentIntelligenceCanvas/api/projects/{project['id']}/canvas")
        assert response.status_code == 200 and response.json()["nodes"]
        assert client.get("/ContentIntelligenceCanvas/api/missing").json() == {"error": "Not Found"}
        error = client.post("/ContentIntelligenceCanvas/api/projects", json={"idea": ""})
        assert error.status_code == 422 and "error" in error.json()
        cors = client.options("/ContentIntelligenceCanvas/api/projects", headers={"Origin": "https://deployment.example", "Access-Control-Request-Method": "GET"})
        assert cors.status_code == 200
        assert cors.headers["access-control-allow-origin"] == "https://deployment.example"
        get_container.cache_clear()
        restarted = TestClient(create_cloud_app()); restarted.auth = client.auth
        restarted.headers.update(client.headers)
        assert restarted.get("/ContentIntelligenceCanvas/api/projects").json()[0]["id"] == project["id"]
    finally:
        get_container.cache_clear()


def test_cloud_gateway_stripping_and_strict_prefix(tmp_path, monkeypatch):
    monkeypatch.setenv("DATA_DIR", str(tmp_path / "strict"))
    monkeypatch.setenv("SERVICE_PREFIX", "/ContentIntelligenceCanvas")
    monkeypatch.setenv("CIC_SERVER_MODE", "cloud")
    monkeypatch.delenv("CIC_SERVER_PASSWORD", raising=False)
    monkeypatch.setenv("CIC_STRICT_PREFIX", "0")
    get_container.cache_clear()
    try:
        compatible = sign_in(TestClient(create_cloud_app()))
        assert compatible.get("/api/projects").status_code == 200
        assert compatible.get("/ContentIntelligenceCanvas/api/projects").status_code == 200
        assert compatible.head("/ContentIntelligenceCanvas/api/health/").status_code == 200

        monkeypatch.setenv("CIC_STRICT_PREFIX", "1")
        strict = sign_in(TestClient(create_cloud_app()), "/ContentIntelligenceCanvas")
        missing = strict.get("/api/projects")
        assert missing.status_code == 404 and missing.json() == {"error": "请求缺少部署服务前缀"}
        assert strict.get("/ContentIntelligenceCanvas/api/projects").status_code == 200
        for route in ("/api/health", "/ContentIntelligenceCanvas/api/health", "/legacy/healthz/"):
            assert strict.get(route).status_code == 200
    finally:
        get_container.cache_clear()


def test_cloud_default_origins_and_version(tmp_path, monkeypatch):
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    monkeypatch.delenv("CORS_ORIGINS", raising=False)
    monkeypatch.delenv("CIC_WEB_ORIGIN", raising=False)
    origins = Settings.from_env().web_origins
    assert "https://digitalpower.beta.huawei.com" in origins
    assert "https://chn.threecloud.mirror.huawei.com" in origins
    app = create_cloud_app()
    assert app.version == "0.3.34-cloud"


def test_package_structure_is_immutable_and_excludes_runtime_data(tmp_path):
    root = Path(__file__).resolve().parents[3]
    spec = importlib.util.spec_from_file_location("cloud_build", root / "scripts/build_cloud_release.py")
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    fake = tmp_path / "source"
    web = fake / "apps/web/dist"; web.mkdir(parents=True)
    (web / "index.html").write_text('<script src="./assets/main.js"></script>', encoding="utf-8")
    (web / "main.js").write_text('const prefix="/ContentIntelligenceCanvas"', encoding="utf-8")
    app = fake / "apps/api/app"; app.mkdir(parents=True)
    (app / "main.py").write_text("# 中文\n", encoding="utf-8")
    (app / "private.db").write_bytes(b"secret")
    cloud = fake / "packaging/cloud"; cloud.mkdir(parents=True)
    for name in ("manage.py", "requirements.txt", "requirements.lock.txt", "DEPLOYMENT.md"):
        (cloud / name).write_text("example", encoding="utf-8")
    package = module.build(fake, tmp_path / "output", "ContentIntelligenceCanvas", "20261027010101")
    with zipfile.ZipFile(package) as outer:
        assert set(outer.namelist()) == {"front.zip", "backend.zip", "DEPLOYMENT.md", "build-manifest.json"}
        with zipfile.ZipFile(io.BytesIO(outer.read("backend.zip"))) as backend:
            assert {"manage.py", "requirement.txt", "requirements.txt", "requirements.lock.txt"} <= set(backend.namelist())
            assert not any("\\" in name or name.endswith(".db") or "Dockerfile" in name for name in backend.namelist())
            assert backend.read("requirement.txt") == backend.read("requirements.txt")
    with pytest.raises(FileExistsError):
        module.build(fake, tmp_path / "output", "ContentIntelligenceCanvas", "20261027010101")


def test_cloud_manage_commands_and_bind_resolution(tmp_path, monkeypatch, capsys):
    root = Path(__file__).resolve().parents[3]
    spec = importlib.util.spec_from_file_location("cloud_manage", root / "packaging/cloud/manage.py")
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    monkeypatch.setattr(module, "load_settings", lambda: SimpleNamespace(data_dir=tmp_path))
    for command in ("check", "migrate"):
        monkeypatch.setattr(sys, "argv", ["manage.py", command])
        module.main()
    assert capsys.readouterr().out.splitlines() == ["ok", f"数据目录就绪：{tmp_path}"]

    calls = []
    monkeypatch.setattr(module, "runserver", calls.append)
    for args in (
        [],
        ["runserver"],
        ["runserver", "0.0.0.0:8000"],
        ["runserver", "--noreload", "127.0.0.1:9002"],
        ["--host", "127.0.0.1", "--port", "9001"],
        ["9003"],
        ["--unknown", "value"],
    ):
        monkeypatch.setattr(sys, "argv", ["manage.py", *args])
        module.main()
    assert calls == [
        [],
        [],
        ["0.0.0.0:8000"],
        ["--noreload", "127.0.0.1:9002"],
        ["--host", "127.0.0.1", "--port", "9001"],
        ["9003"],
        ["--unknown", "value"],
    ]

    monkeypatch.delenv("HOST", raising=False)
    monkeypatch.delenv("PORT", raising=False)
    monkeypatch.delenv("SERVER_PORT", raising=False)
    assert module._resolve_bind([]) == ("0.0.0.0", 8000)
    assert module._resolve_bind(["--noreload", "127.0.0.1:9002"]) == ("127.0.0.1", 9002)
    assert module._resolve_bind(["--host", "127.0.0.1", "--port", "9001"]) == ("127.0.0.1", 9001)
    assert module._resolve_bind(["9003"]) == ("0.0.0.0", 9003)
    monkeypatch.setenv("HOST", "")
    monkeypatch.setenv("PORT", "")
    assert module._resolve_bind([]) == ("0.0.0.0", 8000)


def test_cloud_prefix_allows_alphanumeric_underscore_and_hyphen(monkeypatch):
    monkeypatch.setenv("SERVICE_PREFIX", "/Content_Intelligence-Canvas01/")
    monkeypatch.delenv("API_BASE", raising=False)
    monkeypatch.delenv("SERVER_SERVICE_NAME", raising=False)
    assert Settings.from_env().service_prefix == "/Content_Intelligence-Canvas01"


@pytest.mark.parametrize("value", ["https://example.invalid/service", "invalid prefix"])
def test_cloud_invalid_prefix_environment_falls_back_with_warning(monkeypatch, caplog, value):
    monkeypatch.setenv("SERVICE_PREFIX", value)
    monkeypatch.delenv("API_BASE", raising=False)
    monkeypatch.delenv("SERVER_SERVICE_NAME", raising=False)
    assert Settings.from_env().service_prefix == ""
    assert "忽略非法服务前缀" in caplog.text
