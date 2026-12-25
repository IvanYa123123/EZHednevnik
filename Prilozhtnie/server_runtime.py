"""Запуск локального сервера для консольного и desktop-режимов."""
import socket
import threading
import time

HOST = "127.0.0.1"
DEFAULT_PORT = 5000
PORT_ATTEMPTS = 20


def port_is_busy(port, host=HOST, timeout=0.35):
    """Занят ли порт.

    На Windows используем SO_EXCLUSIVEADDRUSE + bind('0.0.0.0', port) (~1 мс
    вместо ~350 мс у connect_ex на закрытом порту): привязка к '0.0.0.0'
    с SO_EXCLUSIVEADDRUSE надёжно ловит слушателей и на 127.0.0.1, и на 0.0.0.0.
    На не-Windows откатываемся на connect_ex().
    """
    target_host = HOST if host in ("0.0.0.0", "", None) else host
    if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
                s.bind(("0.0.0.0", port))
                return False
            except OSError:
                return True
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(timeout)
        return s.connect_ex((target_host, port)) == 0


def create_waitress_server(app, preferred=DEFAULT_PORT, threads=8,
                           host=HOST, attempts=PORT_ATTEMPTS):
    """Создаёт waitress-сервер и сразу занимает порт.
    Возвращает (server, port); при занятости перебирает attempts портов."""
    from waitress.server import create_server

    last_error = None
    for port in range(preferred, preferred + attempts):
        if port_is_busy(port, host):
            continue
        try:
            return create_server(app, host=host, port=port, threads=threads), port
        except OSError as e:
            last_error = e
    raise last_error or OSError("нет свободного порта")


def wait_until_ready(host, port, timeout=10.0, interval=0.1, thread=None):
    """Ждёт, пока сервер начнёт принимать HTTP-запросы."""
    import urllib.request
    import urllib.error

    target_host = HOST if host in ("0.0.0.0", "", None) else host
    url = f"http://{target_host}:{port}/api/health"
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    deadline = time.monotonic() + timeout
    while True:
        if thread is not None and not thread.is_alive():
            return False
        try:
            with opener.open(url, timeout=0.5) as resp:
                if resp.status < 500:
                    return True
        except urllib.error.HTTPError as e:
            if e.code < 500:
                return True
        except Exception:
            pass
        if time.monotonic() >= deadline:
            return False
        time.sleep(interval)


def serve_in_thread(app, preferred=DEFAULT_PORT, threads=8, host=HOST,
                    attempts=PORT_ATTEMPTS):
    """Создаёт сервер и запускает его в фоновом потоке.
    Возвращает (server, port, thread). Готовность проверяет wait_until_ready."""
    server, port = create_waitress_server(
        app, preferred=preferred, threads=threads, host=host, attempts=attempts)
    thread = threading.Thread(target=server.run, name="ezh-waitress", daemon=True)
    thread.start()
    return server, port, thread


def shutdown_server(server):
    """Корректно останавливает waitress-сервер, если он создан."""
    if server is None:
        return
    try:
        server.close()
    except Exception:
        pass
