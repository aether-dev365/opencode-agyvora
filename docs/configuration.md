# Configuration reference

Add these keys inside the plugin entry's `options` object in OpenCode V2. All durations are integer
milliseconds. Omit a key to keep its default. Invalid values stop registration or the affected operation
before starting an AGY process. Keep `taskIdleMs` less than or equal to `taskTimeoutMs`.

| Key | Default | Minimum | Maximum | Purpose |
| --- | ---: | ---: | ---: | --- |
| `sessionIdleMs` | 1800000 | 1000 | 7200000 | Retire an idle primary session. |
| `childIdleMs` | 15000 | 1000 | 300000 | Retire an idle child. Completed children may retire earlier. |
| `warmIdleMs` | 60000 | 1000 | 300000 | Retire an unused prewarmed session. |
| `modelCacheMs` | 900000 | 1000 | 3600000 | Reuse model discovery results. |
| `usageCacheMs` | 60000 | 1000 | 300000 | Reuse quota queries for a connection. |
| `queryTimeoutMs` | 15000 | 1000 | 120000 | Bound one model or usage CLI query. |
| `requestTimeoutMs` | 60000 | 1000 | 300000 | Bound an ACP control request, usage prompt or individual project storage wait. |
| `taskIdleMs` | 1800000 | 1000 | 7200000 | Stop an ACP prompt with no fresh progress. |
| `taskTimeoutMs` | 7200000 | 1000 | 7200000 | Stop an ACP prompt even with ongoing progress. |
| `formTimeoutMs` | 900000 | 1000 | 900000 | Bound the wait for a user decision. |
| `cancelTimeoutMs` | 3000 | 500 | 10000 | Disconnect after an unacknowledged cancellation. |

Other plugin settings are in the [README](../README.md). Changes to process settings take effect on a
new connection. Host tools also have independent deadlines. Short limits can interrupt long operations.
Safety limits on message frames, attachments, file access and consent are fixed. The executable path,
Node helper override and executable digest belong to the service environment only.
