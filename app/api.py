# -*- coding: utf-8 -*-
"""工作台界面能调用的方法。界面用 POST /api/<方法名>（参数是 JSON 数组）调用。"""
import base64
import json
import logging
import os
import threading
import webbrowser
from urllib.parse import urlparse

from . import APP_NAME, APP_VERSION, excel_io, paths, photos, remarks
from .browser import NeedLogin
from .evi import EviNeedLogin
from .ops import NATIVE_FUNCS

log = logging.getLogger('workbench')

ENGINE_LOAD_JS = '(job) => window.__d365BatchBridge.loadJob(job)'
CONTROL_JS = '''(id) => {
  const root = document.getElementById('d365-pdi-rust-batch');
  const el = root && (root.shadowRoot || root).getElementById(id);
  if (!el) return false;
  el.click();
  return true;
}'''


class Api:
    def __init__(self, app):
        self._app = app
        self._login_lock = threading.Lock()

    # ---- 基本信息 ----
    def app_info(self):
        a = self._app
        return {
            'name': APP_NAME, 'version': APP_VERSION,
            'engineVersion': a.engine.version, 'engineOrigin': a.engine.origin,
            'd365Url': a.settings['d365_url'], 'showWorker': bool(a.settings.get('show_worker')),
            'dataDir': paths.data_dir(),
        }

    def schema(self):
        return {'columns': excel_io.column_defs(), 'funcs': excel_io.func_defs()}

    # ---- D365 ----
    def d365_status(self):
        return self._app.browser.status()

    def d365_login(self, switch=False, windows_account=False):
        if switch and self._app.ops.running():
            raise RuntimeError('有任务正在执行，先在“执行进度”里点暂停，再切换账号')
        if not self._login_lock.acquire(blocking=False):
            raise RuntimeError('登录窗口已经开着了')
        try:
            self._app.browser.login(switch=bool(switch) and not windows_account, windows_account=bool(windows_account))
            return self._app.browser.status()
        finally:
            self._login_lock.release()

    def photo_text(self, items):
        """读照片上的字（排查用）：items 是 base64 图片列表。"""
        from . import ocr
        return ocr.read_texts_b64(items)

    def d365_logout(self):
        if self._app.ops.running():
            raise RuntimeError('有任务正在执行，先在“执行进度”里点暂停，再退出')
        self._app.browser.logout()
        return self._app.browser.status()

    def d365_request(self, path, method='GET', body=None, headers=None):
        return self._app.browser.fetch(path, method, body, headers)

    def open_record(self, entity, record_id):
        """在你平时用的浏览器里打开这张单（那边你本来就登录着 D365）。"""
        u = urlparse(self._app.settings['d365_url'])
        url = '%s://%s/main.aspx?pagetype=entityrecord&etn=%s&id=%s' % (u.scheme, u.netloc, entity, record_id)
        webbrowser.open(url)
        return url

    # ---- 后台执行 ----
    # 交机无照片、Shipment 转移：工作台内置的操作逻辑直接调 D365 接口（app/ops）；
    # 其他还要读照片文件夹的功能暂时仍由执行引擎（油猴脚本）做。
    def engine_load_job(self, job, dry_run=False):
        job = dict(job or {})
        if job.get('func') in NATIVE_FUNCS:
            if self._app.browser.has_worker() and self._engine_running():
                raise RuntimeError('执行引擎还有任务在跑，等它做完再开始')
            return self._app.ops.start(job, dry_run=bool(dry_run))
        if self._app.ops.running():
            raise RuntimeError('工作台内置任务还在跑，等它做完再开始')
        job['autoStart'] = True
        result = self._app.browser.engine_eval(ENGINE_LOAD_JS, job, timeout=180)
        log.info('送入任务：%s → %s', job.get('title'), result)
        return result

    def _engine_running(self):
        try:
            st = self._app.browser.engine_state().get('state')
            return bool(st and st.get('status') == 'running')
        except Exception:  # noqa: BLE001
            return False

    def _native_active(self):
        snap = self._app.ops.snapshot()
        if not snap:
            return None
        # 执行引擎正在跑别的任务时显示引擎的；否则显示内置任务
        if snap['status'] != 'running' and self._app.browser.has_worker() and self._engine_running():
            return None
        return snap

    def engine_state(self):
        snap = self._native_active()
        if snap:
            return {'state': snap, 'log': snap.pop('log'), 'dialogs': [], 'events': [], 'workerRunning': True, 'native': True}
        return self._app.browser.engine_state()

    def engine_screenshot(self):
        return self._app.browser.screenshot()

    def engine_control(self, action):
        if self._native_active() or action == 'clear':
            return self._app.ops.control(action)
        ids = {'pause': 'pause', 'resume': 'reauthorize', 'skip': 'skip'}
        if action not in ids:
            raise ValueError('不支持的操作：%s' % action)
        return self._app.browser.engine_eval(CONTROL_JS, ids[action], timeout=60)

    def engine_wake(self):
        """打开后台执行页面（有没做完的任务时引擎会自动继续）。"""
        return self._app.browser.ensure_worker()

    def set_show_worker(self, show):
        self._app.settings['show_worker'] = bool(show)
        paths.save_settings(self._app.settings)
        self._app.browser.relaunch()
        return bool(show)

    # ---- EVI（机器实时位置）----
    def evi_status(self):
        return self._app.evi.status()

    def evi_login(self):
        if self._app.ops.running():
            raise RuntimeError('后台还有任务在跑，等跑完再登录 EVI（登录要用到同一个浏览器）')
        if not self._login_lock.acquire(blocking=False):
            raise RuntimeError('登录窗口已经开着了')
        try:
            return self._app.evi.login()
        finally:
            self._login_lock.release()

    def evi_logout(self):
        self._app.evi.logout()
        return True

    def evi_locate(self, serial):
        return self._app.evi.locate(serial)

    # ---- 设置 ----
    EDITABLE = ('photo_root', 'default_location', 'ec_defaults')

    def settings_get(self):
        st = self._app.settings
        return {k: st.get(k) for k in self.EDITABLE}

    def settings_set(self, values):
        values = dict(values or {})
        st = self._app.settings
        for k in self.EDITABLE:
            if k not in values:
                continue
            v = values[k]
            if k == 'photo_root':
                v = str(v or '').strip().strip('"')
            elif isinstance(v, dict):
                v = {str(a): str(b if b is not None else '').strip() for a, b in v.items()}
            st[k] = v
        paths.save_settings(st)
        return self.settings_get()

    def photo_scan(self, root=None):
        """扫描照片总文件夹：每台机的机型、吨位、工时和有哪几张照片。"""
        root = self._app.settings.get('photo_root', '') if root is None else root
        found = photos.scan(root)
        return {'root': root, 'count': len(found), 'machines': {
            k: {'dir': v['dir'], 'model': v['model'], 'tonnage': v['tonnage'], 'hours': v['hours'],
                'formatOk': v['formatOk'], 'files': sorted(v['files'])} for k, v in found.items()}}

    def pick_folder(self, initial=''):
        """弹出 Windows 的“选择文件夹”窗口。"""
        import tkinter
        from tkinter import filedialog
        root = tkinter.Tk()
        root.withdraw()
        root.attributes('-topmost', True)
        try:
            path = filedialog.askdirectory(parent=root, initialdir=initial or self._app.settings.get('photo_root') or None,
                                           title='选择照片总文件夹')
        finally:
            root.destroy()
        return os.path.normpath(path) if path else ''

    # ---- 完成情况 / 备注（你自己记的）----
    def remarks_get(self):
        return remarks.get_all()

    def remark_set(self, key, record):
        return remarks.set_one(key, record)

    # ---- 自动更新 ----
    def update_status(self):
        return self._app.updater.snapshot()

    def update_check(self):
        return self._app.updater.check_and_download()

    def update_apply(self):
        from .main import task_running
        if task_running(self._app):
            raise RuntimeError('后台还有任务在跑，等跑完再更新')
        self._app.updater.apply()
        self._app.exit_requested = True
        return True

    # ---- Excel ----
    def parse_excel(self, name, data_b64):
        data = base64.b64decode(data_b64)
        return excel_io.read_table_bytes(name, data)

    def ping(self):
        return True


def call(api, method, args):
    if method.startswith('_') or not hasattr(api, method):
        raise AttributeError('没有这个功能：%s' % method)
    fn = getattr(api, method)
    try:
        return {'ok': True, 'value': fn(*(args or []))}
    except NeedLogin as e:
        return {'ok': False, 'error': str(e), 'needLogin': True}
    except EviNeedLogin as e:
        return {'ok': False, 'error': str(e), 'needEviLogin': True}
    except Exception as e:  # noqa: BLE001 - 原样告诉界面
        log.exception('调用 %s 出错', method)
        return {'ok': False, 'error': str(e) or e.__class__.__name__}


def to_json(value):
    return json.dumps(value, ensure_ascii=False).encode('utf-8')
