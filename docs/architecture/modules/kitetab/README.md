# KiteTab (external product)

Repository `kitepon/kitetab`, npm `kitetab`. BellTeam uses only its public CLI (`relay`, `mcp`, `ab`) and environment ports (`KITETAB_STATE_FILE`, `KITETAB_UPSTREAM_URL`, `KITETAB_UPSTREAM_HEADERS`, `KITETAB_IDLE_EXIT_MS`). The server image pins it with `KITETAB_VERSION`; the server-side caller is [runtime/kitetab-launcher.md](../runtime/kitetab-launcher.md), terminals are handled by the terminals module.
