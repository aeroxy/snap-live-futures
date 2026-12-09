# Stopped: to start over cleanly

Started 08:24:47 UTC as a systemd service, after the first run (`../2026-12-09T04-49-37`) was killed,
to make up its 24 hours. Stopped by hand at 08:33:28 UTC with a plain SIGTERM (`systemctl stop`), so
the test could start over as one uninterrupted 24-hour run on a freshly reset demo balance, with no gap
to explain. The shutdown closed the trades of its 6 triggers early, 9 minutes or less after they opened
instead of 30.

Results seen before the restart: a health check one hour into the first run (14 triggers closed, Snap
had traded 1 of them), and the first run's three hand-closed demo positions.
