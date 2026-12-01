"""平台 Python 源码包入口，不在发布包中携带镜像构建文件。"""
import atexit
import logging
from logging.handlers import RotatingFileHandler
import os
import sys
import uvicorn


def load_settings():
    os.environ["CIC_SERVER_MODE"] = "cloud"
    if not any(os.getenv(name) for name in ("SERVICE_PREFIX", "API_BASE", "SERVER_SERVICE_NAME")):
        os.environ.setdefault("SERVICE_PREFIX", "/ContentIntelligenceCanvas")
    from app.config import Settings
    settings = Settings.from_env()
    settings.ensure_dirs()
    return settings


def runserver(address: str | None = None):
    from app.cloud_deployment import create_cloud_app
    from app.repositories.analytics import checkpoint
    settings = load_settings()
    atexit.register(checkpoint, settings)
    handler = RotatingFileHandler(settings.data_dir / "logs" / "server.log", maxBytes=5_000_000, backupCount=3, encoding="utf-8")
    logging.basicConfig(level=logging.WARNING, handlers=[handler, logging.StreamHandler()])
    host, port = os.getenv("HOST", "0.0.0.0"), int(os.getenv("PORT", "8000"))
    if address:
        host, raw_port = address.rsplit(":", 1)
        port = int(raw_port)
    # SQLite 与内存任务注册表只允许一个工作进程，K8s 侧同样必须配置单副本。
    uvicorn.run(create_cloud_app(), host=host, port=port, workers=1, proxy_headers=True,
                forwarded_allow_ips="*", access_log=False, log_config=None)


def main():
    command = sys.argv[1] if len(sys.argv) > 1 else "runserver"
    if command == "runserver":
        runserver(sys.argv[2] if len(sys.argv) > 2 else None)
    elif command == "migrate":
        settings = load_settings()
        print(f"数据目录就绪：{settings.data_dir}")
    elif command == "check":
        from app.cloud_deployment import create_cloud_app
        assert callable(create_cloud_app)
        print("ok")
    else:
        raise SystemExit(f"未知命令：{command}")


if __name__ == "__main__":
    main()
