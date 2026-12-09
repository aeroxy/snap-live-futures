# Stopped: killed by a system update

Started 2026-12-09 04:49:44 UTC. Killed at 06:47:40 UTC, 1 h 58 min in.

The server's automatic security updates (libc6, dbus) restarted systemd-logind. The restarted logind
dropped the old ssh sessions, and systemd stopped every process started from them, this one included.

systemd sends SIGTERM and then SIGHUP straight after it. Node resets signal handling when it starts,
which undoes nohup, so the SIGHUP killed the runner before its SIGTERM handler could close its trades:

- 67 triggers, 44 closed on paper. The other 23 never closed, and the plan counts only triggers that
  closed.
- 3 of Snap's trades on the demo exchange (FET, CKB and ETH, all short) stayed open. They were closed
  by hand at 08:24 UTC, 67 to 77 minutes after they were due. The fills are in
  `demo-closed-by-hand.jsonl`.

The data here is complete up to the kill. The test was restarted (`../2026-12-09T08-24-47`), then
stopped again to start over as one uninterrupted 24-hour run on a reset demo balance. The final report
scores this run by the same rule, as a side result.
