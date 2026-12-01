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


def _resolve_bind(args):
    host = os.getenv("HOST") or "0.0.0.0"
    port = int(os.getenv("PORT") or os.getenv("SERVER_PORT") or "8000")
    index = 0
    while index < len(args):
        arg = args[index]
        if arg == "--host" and index + 1 < len(args):
            host = args[index + 1]
            index += 2
            continue
        if arg.startswith("--host="):
            host = arg.split("=", 1)[1] or host
        elif arg == "--port" and index + 1 < len(args):
            try:
                port = int(args[index + 1])
            except ValueError:
                pass
            index += 2
            continue
        elif arg.startswith("--port="):
            try:
                port = int(arg.split("=", 1)[1])
            except ValueError:
                pass
        elif not arg.startswith("-"):
            if arg.isdigit():
                port = int(arg)
            elif ":" in arg:
                address, raw_port = arg.rsplit(":", 1)
                try:
                    port = int(raw_port)
                except ValueError:
                    pass
                else:
                    host = address or host
        index += 1
    return host, port


def runserver(args=None):
    from app.cloud_deployment import create_cloud_app
    from app.repositories.analytics import checkpoint
    settings = load_settings()
    atexit.register(checkpoint, settings)
    stream_handler = logging.StreamHandler()
    try:
        file_handler = RotatingFileHandler(settings.data_dir / "logs" / "server.log", maxBytes=5_000_000, backupCount=3, encoding="utf-8")
    except OSError:
        handlers = [stream_handler]
    else:
        handlers = [file_handler, stream_handler]
    logging.basicConfig(level=logging.WARNING, handlers=handlers)
    host, port = _resolve_bind(args or [])
    # SQLite 与内存任务注册表只允许一个工作进程，K8s 侧同样必须配置单副本。
    uvicorn.run(create_cloud_app(), host=host, port=port, workers=1, proxy_headers=True,
                forwarded_allow_ips="*", access_log=False, log_config=None)


def main():
    args = sys.argv[1:]
    if args[:1] == ["migrate"]:
        settings = load_settings()
        print(f"数据目录就绪：{settings.data_dir}")
    elif args[:1] == ["check"]:
        from app.cloud_deployment import create_cloud_app
        assert callable(create_cloud_app)
        print("ok")
    else:
        runserver(args[1:] if args[:1] == ["runserver"] else args)


if __name__ == "__main__":
    main()
