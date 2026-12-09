# v0.5.0 idle resource use on Windows

The public v0.5.0 source was started with `npm start` on Windows 11 IoT Enterprise LTSC (build 26200, 32 logical CPUs) and Node.js 24.14.0. It used fresh state, OS-assigned loopback ports, and the default local services, including private ntfy. The gateway returned HTTP 200 from `/health`. After a 12-second settle, we took 13 samples at about two-second intervals over 24.3 seconds, ending 2026-12-09 05:45 UTC. No Agent task ran during the sample.

| Process | Working set, MiB (median and range) | Private bytes, MiB (median and range) | Mean CPU (% of one logical core) |
| --- | ---: | ---: | ---: |
| Execution service + MCP gateway (one Node process) | 76.6 (76.6–76.6) | 75.0 (74.9–75.0) | 0.00% |
| npm (Node launcher) | 74.5 (74.4–74.5) | 73.6 (73.5–73.6) | 0.00% |
| Windows command shells (2) | 11.7 (11.7–11.7) | 7.5 (4.5–7.5) | 0.00% |
| Windows console host | 7.4 (7.4–7.4) | 1.2 (1.1–1.2) | 0.00% |
| Total for the npm start process tree | 170.3 (170.1–170.3) | 157.3 (154.1–157.3) | 0.00% |

Windows `Get-Process` supplied the working set, private bytes, and cumulative CPU time. CPU usage is the change in CPU time divided by elapsed time. The busiest sample interval was 0.00% of one logical core. The total sums the process tree at each sample. Working sets can count shared pages more than once. Private bytes measure private committed memory.

This is one short idle sample. Agents, IDEs, browsers, tunnels, and other services are excluded. Active tasks, file previews, remote traffic, and different launch methods may use different amounts of memory. The older v0.1.1 record of 63.5 MiB described a different release after visiting its UI and status API.
