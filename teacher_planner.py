"""
Планировщик расписаний преподавателей СевГУ.

Архитектура:
  • Список преподавателей (~1500 записей) кэшируется в teachers.json.
    TTL — 24 часа. При запросе без force отдаётся кэш, если свежий.
  • ICS-файлы преподавателей сохраняются в teacher_schedules/.
    Каждый файл — локальный бэкап расписания.
  • Ленивая загрузка: ICS качается только при первом обращении
    к конкретному преподавателю.
  • Фоновое обновление: daemon-поток раз в 6 часов проходит по
    уже скачанным ICS и обновляет устаревшие (>6ч).
  • Защита от затирания: если новый ICS пустой или битый —
    отдаётся старый файл из кэша.
"""
import os
import re
import json
import tempfile
import time
import threading
import requests

from teacher_parser import parse_teachers_list, parse_ics_schedule

TEACHERS_LIST_TTL = 24 * 3600       # список преподавателей — раз в сутки
TEACHER_SCHEDULE_TTL = 6 * 3600     # ICS преподавателя — раз в 6 часов
BACKGROUND_REFRESH_INTERVAL = 6 * 3600
BACKGROUND_REFRESH_STARTUP_DELAY = 600   # первый проход через 10 мин после старта
BACKGROUND_REFRESH_BATCH = 30            # максимум ICS за один проход
SLUG_RE = re.compile(r'^[a-z0-9](?:[a-z0-9\-]{0,80}[a-z0-9])?$')


def _safe_print(*args, **kwargs):
    """print() падает в windowed-exe, где sys.stdout is None."""
    try:
        import sys
        if sys.stdout is not None:
            print(*args, **kwargs)
    except Exception:
        pass


class SevSUTeacherPlanner:
    def __init__(self, base_dir: str):
        self.base_dir = base_dir
        self.teachers_json = os.path.join(base_dir, 'teachers.json')
        self.schedules_dir = os.path.join(base_dir, 'teacher_schedules')
        os.makedirs(self.schedules_dir, exist_ok=True)

        self.teachers_url = 'https://schedule.sevsu.ru/teachers'
        self.calendar_url = 'https://schedule.sevsu.ru/calendar/teacher/{slug}'

        self.headers = {
            'User-Agent': (
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) '
                'AppleWebKit/537.36 (KHTML, like Gecko) '
                'Chrome/120.0.0.0 Safari/537.36'
            )
        }
        self._thread_local = threading.local()
        # Разбор 250-400 КБ ICS — дорогая операция. Держим результат
        # в памяти, пока файл не изменился (mtime+size).
        self._ics_mem = {}

        self._lock = threading.RLock()
        self._slug_locks = {}
        self._slug_locks_guard = threading.Lock()
        self._bg_started = False

    def _get_slug_lock(self, slug: str) -> threading.Lock:
        with self._slug_locks_guard:
            lock = self._slug_locks.get(slug)
            if lock is None:
                lock = threading.Lock()
                self._slug_locks[slug] = lock
            return lock

    @staticmethod
    def _atomic_write_text(path: str, content: str):
        directory = os.path.dirname(os.path.abspath(path)) or '.'
        fd, tmp = tempfile.mkstemp(prefix='.tmp-', dir=directory)
        try:
            with os.fdopen(fd, 'w', encoding='utf-8') as f:
                f.write(content)
            os.replace(tmp, path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise

    def _build_session(self) -> requests.Session:
        """Новая сессия для текущего потока.

        requests.Session не потокобезопасна: Flask-запросы и фоновое
        обновление не должны делить одно соединение.
        """
        session = requests.Session()
        session.headers.update(self.headers)

        # Retry-политика как в planner.py
        try:
            from requests.adapters import HTTPAdapter
            from urllib3.util.retry import Retry
            retry = Retry(
                total=3,
                backoff_factor=0.5,
                status_forcelist=(429, 500, 502, 503, 504),
                allowed_methods=frozenset(['GET']),
            )
            adapter = HTTPAdapter(
                max_retries=retry,
                pool_connections=8,
                pool_maxsize=8,
                pool_block=False,
            )
            session.mount('https://', adapter)
            session.mount('http://', adapter)
        except ImportError:
            pass
        return session

    def _session_for_thread(self) -> requests.Session:
        session = getattr(self._thread_local, 'session', None)
        if session is None:
            session = self._build_session()
            self._thread_local.session = session
        return session

    # ==============================================================
    #  СПИСОК ПРЕПОДАВАТЕЛЕЙ
    # ==============================================================

    def get_teachers(self, force: bool = False) -> list:
        """Список преподавателей. Кэш в teachers.json, TTL 24ч."""
        with self._lock:
            cached = self._read_teachers_cache()
            if cached and not force:
                age = time.time() - cached.get('updated_at', 0)
                if age < TEACHERS_LIST_TTL:
                    return cached.get('items', [])

        # Идём в сеть
        items = self._fetch_teachers_from_site()
        if items:
            with self._lock:
                self._write_teachers_cache(items)
            return items

        # Сеть не ответила — отдаём старый кэш
        with self._lock:
            cached = self._read_teachers_cache()
            return cached.get('items', []) if cached else []

    def _fetch_teachers_from_site(self) -> list:
        try:
            r = self._session_for_thread().get(self.teachers_url, timeout=20)
            if r.status_code != 200:
                _safe_print(f'[teachers] HTTP {r.status_code}', flush=True)
                return []
            r.encoding = 'utf-8'
            return parse_teachers_list(r.text)
        except Exception as e:
            _safe_print(f'[teachers] fetch failed: {e}', flush=True)
            return []

    def _read_teachers_cache(self):
        try:
            with open(self.teachers_json, 'r', encoding='utf-8') as f:
                data = json.load(f)
        except (OSError, json.JSONDecodeError):
            return None
        # Без этой проверки файл-список или {"items": null} роняли
        # /api/teachers с AttributeError.
        if not isinstance(data, dict):
            return None
        if not isinstance(data.get('items'), list):
            return None
        updated_at = data.get('updated_at')
        if not isinstance(updated_at, (int, float)):
            data['updated_at'] = 0
        return data

    def _write_teachers_cache(self, items: list):
        try:
            payload = json.dumps(
                {'updated_at': time.time(), 'items': items},
                ensure_ascii=False,
            )
            self._atomic_write_text(self.teachers_json, payload)
        except OSError:
            pass

    # ==============================================================
    #  РАСПИСАНИЕ ПРЕПОДАВАТЕЛЯ
    # ==============================================================

    def get_teacher_schedule(self, slug: str, force: bool = False) -> list:
        """Расписание преподавателя.

        Логика:
          1. Валидация slug.
          2. Если не force — отдаём из кэша, если свежий (<6ч).
          3. Иначе — качаем свежий ICS.
          4. Если свежий валиден — сохраняем, парсим, отдаём.
          5. Если сеть упала или свежий битый — отдаём старый кэш.
        """
        slug = self._validate_slug(slug)
        if not slug:
            return []

        ics_path = os.path.join(self.schedules_dir, f'{slug}.ics')
        meta_path = os.path.join(self.schedules_dir, f'{slug}.meta.json')

        # Не force — проверяем кэш
        if not force:
            cached = self._read_schedule_cache(ics_path, meta_path)
            if cached is not None and cached['age'] < TEACHER_SCHEDULE_TTL:
                return cached['schedule']

        with self._get_slug_lock(slug):
            if not force:
                cached = self._read_schedule_cache(ics_path, meta_path)
                if cached is not None and cached['age'] < TEACHER_SCHEDULE_TTL:
                    return cached['schedule']

            # Качаем свежий
            fresh_ics = self._download_ics(slug)
            if fresh_ics:
                schedule = parse_ics_schedule(fresh_ics)
                if schedule:
                    # Сначала сохраняем файл, потом отдаём — иначе при
                    # перезапуске потеряем свежие данные.
                    self._write_ics(ics_path, fresh_ics)
                    self._write_meta(meta_path)
                    return schedule
                else:
                    _safe_print(f'[teacher_ics] {slug}: ICS пустой после парсинга', flush=True)
                    # Негативное кэширование: обновляем meta, чтобы не долбить сервер до TTL
                    # даже если на диске уже лежит старый .ics.
                    self._write_meta(meta_path)

            # Сеть или парсинг не дали результата — отдаём старый кэш
            cached = self._read_schedule_cache(ics_path, meta_path)
            if cached is not None:
                return cached['schedule']
            return []

    def _download_ics(self, slug: str) -> str:
        url = self.calendar_url.format(slug=slug)
        try:
            r = self._session_for_thread().get(url, timeout=25)
            if r.status_code != 200:
                _safe_print(f'[teacher_ics] {slug} HTTP {r.status_code}', flush=True)
                return ''
            r.encoding = 'utf-8'
            text = r.text
            if 'BEGIN:VCALENDAR' not in text:
                _safe_print(f'[teacher_ics] {slug}: ответ не ICS', flush=True)
                return ''
            return text
        except Exception as e:
            _safe_print(f'[teacher_ics] {slug} error: {e}', flush=True)
            return ''

    def _read_schedule_cache(self, ics_path: str, meta_path: str):
        try:
            st = os.stat(ics_path)
        except OSError:
            # Негативный кэш: если ICS пустой/отсутствует, но meta свежий — не долбим сервер.
            try:
                with open(meta_path, 'r', encoding='utf-8') as f:
                    meta = json.load(f)
                if isinstance(meta, dict):
                    updated_at = float(meta.get('updated_at', 0))
                    age = max(0.0, time.time() - updated_at)
                    if age < TEACHER_SCHEDULE_TTL:
                        return {'schedule': [], 'age': age}
            except (OSError, json.JSONDecodeError, TypeError, ValueError, AttributeError):
                pass
            return None

        mem_key = (st.st_mtime_ns, st.st_size)
        with self._lock:
            cached_schedule = self._ics_mem.get(ics_path)
            if cached_schedule and cached_schedule[0] == mem_key:
                schedule = cached_schedule[1]
            else:
                schedule = None

        if schedule is None:
            try:
                with open(ics_path, 'r', encoding='utf-8') as f:
                    ics = f.read()
            except OSError:
                return None
            schedule = parse_ics_schedule(ics)
            if not schedule:
                return None
            with self._lock:
                if len(self._ics_mem) >= 64:
                    oldest_key = next(iter(self._ics_mem))
                    self._ics_mem.pop(oldest_key, None)
                self._ics_mem[ics_path] = (mem_key, schedule)

        age = 0.0
        try:
            with open(meta_path, 'r', encoding='utf-8') as f:
                meta = json.load(f)
            if not isinstance(meta, dict):
                raise ValueError('meta is not dict')
            updated_at = float(meta.get('updated_at', 0))
            age = max(0.0, time.time() - updated_at)
        except (OSError, json.JSONDecodeError, TypeError, ValueError, AttributeError):
            # Нет/битый meta — считаем возраст по mtime самого ICS,
            # иначе отсутствие meta делало кэш «вечно свежим».
            try:
                age = max(0.0, time.time() - st.st_mtime)
            except OSError:
                age = float('inf')

        return {'schedule': schedule, 'age': age}

    def _write_ics(self, path: str, ics_text: str):
        try:
            self._atomic_write_text(path, ics_text)
        except OSError:
            pass

    def _write_meta(self, path: str):
        try:
            self._atomic_write_text(path, json.dumps({'updated_at': time.time()}))
        except OSError:
            pass

    @staticmethod
    def _validate_slug(slug: str) -> str:
        if not slug:
            return ''
        s = str(slug).strip().lower()
        if not SLUG_RE.match(s):
            return ''
        return s

    # ==============================================================
    #  ФОНОВОЕ ОБНОВЛЕНИЕ
    # ==============================================================

    def start_background_refresh(self, interval_hours: int = 6):
        """Запускает daemon-поток, который раз в N часов обновляет
        устаревшие ICS в teacher_schedules/. Идемпотентен — повторный
        вызов не запускает второй поток."""
        with self._lock:
            if self._bg_started:
                return
            self._bg_started = True

        def _loop():
            # Ждём до первого прохода — не мешаем стартовой загрузке
            time.sleep(BACKGROUND_REFRESH_STARTUP_DELAY)

            while True:
                try:
                    self._refresh_stale_batch()
                except Exception as e:
                    _safe_print(f'[teacher_bg] error: {e}', flush=True)
                time.sleep(interval_hours * 3600)

        t = threading.Thread(target=_loop, daemon=True, name='teacher_bg_refresh')
        t.start()
        _safe_print(f'[teacher_bg] фоновое обновление запущено '
                    f'(каждые {interval_hours}ч)', flush=True)

    def _refresh_stale_batch(self):
        """Обновляет устаревшие ICS. За один проход не более BATCH штук."""
        try:
            files = [f for f in os.listdir(self.schedules_dir) if f.endswith('.ics')]
        except OSError:
            return
        if not files:
            return

        now = time.time()
        stale = []
        for fname in files:
            slug = fname[:-4]
            meta_path = os.path.join(self.schedules_dir, f'{slug}.meta.json')
            try:
                with open(meta_path, 'r', encoding='utf-8') as f:
                    meta = json.load(f)
                if not isinstance(meta, dict):
                    raise ValueError('meta must be dict')
                updated_at = float(meta.get('updated_at') or 0)
                if now - updated_at > TEACHER_SCHEDULE_TTL:
                    stale.append((updated_at, slug))
            except (OSError, json.JSONDecodeError, TypeError, ValueError, AttributeError):
                stale.append((0.0, slug))

        if not stale:
            return

        stale.sort(key=lambda item: item[0])
        stale = [slug for _, slug in stale[:BACKGROUND_REFRESH_BATCH]]
        _safe_print(f'[teacher_bg] обновляю {len(stale)} устаревших ICS', flush=True)

        for slug in stale:
            if not SLUG_RE.match(slug):
                continue
            try:
                self.get_teacher_schedule(slug, force=True)
            except Exception as e:
                _safe_print(f'[teacher_bg] {slug}: {e}', flush=True)
            time.sleep(1.5)   # пауза, чтобы не долбить сервер СевГУ
