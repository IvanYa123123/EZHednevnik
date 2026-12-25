# -*- mode: python ; coding: utf-8 -*-
# Ezh.spec — сборка Ezh.exe

from PyInstaller.utils.hooks import (
    collect_all,
    collect_data_files,
    collect_dynamic_libs,
    collect_submodules,
)

limits_datas, limits_binaries, limits_hidden = collect_all('limits')


def _keep_webview_file(entry):
    src = str(entry[0]).replace('\\', '/').lower()
    dst = str(entry[1]).replace('\\', '/').lower()
    return 'pywebview-android.jar' not in (src + ' ' + dst)


webview_datas = [e for e in collect_data_files('webview') if _keep_webview_file(e)]
webview_binaries = [e for e in collect_dynamic_libs('webview') if _keep_webview_file(e)]
webview_hidden = collect_submodules(
    'webview',
    filter=lambda name: not any(
        p in name for p in ('android', 'cocoa', 'gtk', 'qt', 'mshtml')
    ),
)
pystray_hidden = collect_submodules(
    'pystray',
    filter=lambda name: not any(
        p in name for p in ('_darwin', '_gtk', '_appindicator', '_xorg', '_ayatana')
    ),
)

_EXCLUDES = [
    'numpy', 'scipy', 'matplotlib', 'pandas',
    'pytest', 'unittest', 'pydoc', 'doctest', 'lib2to3',
    'setuptools', 'pkg_resources', 'pip', 'wheel',
    'PyInstaller', 'pefile', 'winotify',
    'webview.platforms.android', 'webview.platforms.cocoa',
    'webview.platforms.gtk', 'webview.platforms.qt',
    'pystray._darwin', 'pystray._gtk', 'pystray._appindicator', 'pystray._xorg',
    'PIL.ImageQt', 'PIL.ImageTk', 'PIL.AvifImagePlugin', 'PIL.WebPImagePlugin',
    'PIL.ImageCms',
    'PIL._avif', 'PIL._webp', 'PIL._imagingcms', 'PIL._imagingft',
    'PIL._imagingmorph', 'PIL._imagingmath',
    'redis', 'pymongo', 'pymemcache', 'bmemcached', 'coredis',
    'motor', 'valkey', 'emcache',
    'lxml.isoschematron', 'lxml.objectify', 'lxml.sax', 'lxml.doctestcompare',
]

a = Analysis(
    ['app.py'],
    pathex=[],
    binaries=limits_binaries + webview_binaries,
    datas=[
        ('Group.txt', '.'),
        ('VERSION', '.'),
        ('icon.ico', '.'),
        ('Ezh.exe.config', '.'),
        ('templates', 'templates'),
        ('static', 'static'),
        ('vendor', 'vendor'),
    ] + limits_datas + webview_datas,
    hiddenimports=[
        'flask_limiter',
        'flask_limiter.util',
        'tkinter',
        'tkinter.ttk',
        'tkinter.messagebox',
        'bs4',
        'bs4.builder._lxml',
        'bs4.builder._htmlparser',
        'soupsieve',
        'lxml',
        'lxml.etree',
        'lxml.html',
        'lxml._elementpath',
        'pythoncom',
        'pywintypes',
        'win32com',
        'win32com.shell',
        'win32com.shell.shell',
        'Prilozhtnie.desktop',
        'Prilozhtnie.shell_integration',
        'Prilozhtnie.server_runtime',
        'Prilozhtnie.autostart',
        'Prilozhtnie.notification_service',
        'Prilozhtnie.updater',
        'webview',
        'webview.platforms.winforms',
        'webview.platforms.edgechromium',
        'pystray',
        'PIL',
        'PIL.Image',
        'PIL.ImageDraw',
        'PIL.ImageFont',
        'PIL.IcoImagePlugin',
        'PIL.PngImagePlugin',
        'PIL.BmpImagePlugin',
        'clr',
        'clr_loader',
        'pythonnet',
    ] + limits_hidden + webview_hidden + pystray_hidden,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=_EXCLUDES,
    noarchive=False,
)


def _keep_data_entry(entry):
    name = str(entry[0]).replace('\\', '/').lower()
    if any(p in name for p in (
        '_tcl_data/tzdata/', '_tcl_data/msgs/',
        '_tk_data/msgs/', '_tk_data/demos/', '_tk_data/images/',
        'pywebview-android.jar',
    )):
        return False
    return True


def _keep_binary_entry(entry):
    name = str(entry[0]).replace('\\', '/').lower()
    if any(p in name for p in (
        'pil/_avif', 'pil/_webp', 'pil/_imagingcms', 'pil/_imagingft',
        'pil/_imagingmorph', 'pil/_imagingmath', 'pil/_imagingtk',
        'libopenblas', 'numpy/', 'lxml/objectify', 'lxml/sax',
    )):
        return False
    return True


a.datas = [e for e in a.datas if _keep_data_entry(e)]
a.binaries = [e for e in a.binaries if _keep_binary_entry(e)]

pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name='Ezh',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    upx_exclude=[],
    runtime_tmpdir=None,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
    icon='icon.ico',
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    upx_exclude=[],
    name='Ezh',
)

import os as _os, shutil as _shutil
_shutil.copy2(_os.path.join(SPECPATH, 'Ezh.exe.config'), _os.path.join(DISTPATH, 'Ezh', 'Ezh.exe.config'))