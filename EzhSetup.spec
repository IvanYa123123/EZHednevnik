# -*- mode: python ; coding: utf-8 -*-
# EzhSetup.spec — одиночный установщик EzhSetup.exe (упаковывает EzhPortable.exe)

a = Analysis(
    ['installer/setup.py'],
    pathex=[],
    binaries=[],
    datas=[
        ('EzhPortable.exe', 'payload'),
        ('VERSION', '.'),
        ('icon.ico', '.'),
    ],
    hiddenimports=['tkinter', 'tkinter.ttk', 'tkinter.filedialog', 'tkinter.messagebox'],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[
        'flask', 'requests', 'urllib3', 'bs4', 'lxml', 'webview', 'pystray',
        'PIL', 'numpy', 'scipy', 'matplotlib', 'pandas', 'pytest', 'unittest',
    ],
    noarchive=False,
)

pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name='EzhSetup',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=False,
    disable_windowed_traceback=False,
    icon='icon.ico',
)
