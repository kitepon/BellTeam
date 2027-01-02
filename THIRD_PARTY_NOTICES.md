# Licenses of bundled components
BellTeam's own source code is under the MIT License (LICENSE).
The BellTeam server image and self-built servers also include Lattice, which is NOT under the MIT License.

## Lattice (@quolu/lattice)
License: PolyForm Noncommercial License 1.0.0
https://polyformproject.org/licenses/noncommercial/1.0.0
Required Notice: Copyright 2026 quolu (kitepon-rgb) — https://github.com/kitepon/Lattice
Patent pending in Japan: 特願2026-178950 (filed 2026-07-27).
Noncommercial use is free. An active BellTeam subscription also permits business use of the unmodified Lattice bundled with BellTeam, including customer CI execution of BellTeam's `diagrams` PR check (`@quolu/lattice` from npm via `diagrams/action.yml`), only as part of BellTeam:
https://kitepon.dev/en/apps/bellteam/terms/
Any other commercial use requires a separate license: contact@kitepon.dev
The structure sensor inside Lattice (sensor/) is third-party work under the MIT License; see sensor/LICENSE and sensor/NOTICE in the package.

## rclone
The BellTeam server image installs rclone (MIT License, Copyright (C) 2012 by Nick Craig-Wood) to copy old data to the storage the owner chooses — https://github.com/rclone/rclone

## Browser and desktop tools
The BellTeam server image also installs the following. Each package keeps its own license text in its installed folder under the global node_modules.

- KiteTab (`kitetab`): MIT License, Copyright (c) 2026 kitepon.dev — https://github.com/kitepon/kitetab
- agent-browser: Apache License 2.0 — https://github.com/vercel-labs/agent-browser
- Chrome DevTools MCP (`chrome-devtools-mcp`): BSD-3-Clause, Copyright The Chromium Authors — https://github.com/ChromeDevTools/chrome-devtools-mcp
- ws: MIT License, Copyright (c) 2011 Einar Otto Stangvik, 2013 Arnout Kazemier and contributors, 2016 Luigi Pinca and contributors — https://github.com/websockets/ws

agent-desktop (Apache License 2.0, https://github.com/vercel-labs/agent-desktop) is installed on terminals only, not in the server image.
