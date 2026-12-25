Эта папка больше не используется.

Локальные bootstrap.min.css, bootstrap.bundle.min.js и chart.umd.min.js
перенесены в папку vendor в корне проекта и отдаются Flask-маршрутом /vendor/<file>
(см. app.py). В PyInstaller-сборку папка vendor включается через Ezh.spec.
