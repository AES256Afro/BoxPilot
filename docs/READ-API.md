# Read API

A small read-only API for scripts, dashboards and Prometheus (M64). It answers to a read-only API token and nothing else: a session cookie does not open it, and the token opens no other route. Code: `server/read-api.mjs` (routes), `server/api-tokens.mjs` (tokens).

## Tokens

The owner makes and revokes tokens under **Settings → Credentials → API tokens**. Making one asks for the owner password. The token is shown once; the server keeps only its SHA-256 digest, so a copy of the database or a backup holds no usable key. Up to 20 tokens, each with a name so you can tell later which one to revoke.

Send it on every request:

```
Authorization: Bearer bp_...
```

A missing, malformed, unknown or revoked token gets `401` with `WWW-Authenticate: Bearer`. Each source address gets 180 tries a minute before any token is compared, and each token reads up to 60 times a minute; over either limit the answer is `429` with `Retry-After: 60`. Every answer is `Cache-Control: no-store`.

A token reads what a viewer may read, cut down further: no account names, no jobs, no schedules, no addresses, no image tags, no settings.

## Routes

All `GET`. A figure the server could not read is `null`, never `0`. When the inventory cannot be read at all, the answer is `503`.

### `GET /api/v1/read/status`

```json
{
  "version": "1.255.0",
  "uptimeSeconds": 86400,
  "load1": 0.42,
  "memory": { "totalBytes": 16000000000, "usedBytes": 4000000000 },
  "alerts": { "storage.root.full": 1, "docker.restarting": 2 },
  "attention": true
}
```

`alerts` counts the health conditions live after the last health round, by kind. It is `null` (and so is `attention`) until the first round since BoxPilot started, so a script can tell "not looked yet" from "all clear".

### `GET /api/v1/read/apps`

```json
{ "containers": [{ "name": "jellyfin", "app": "jellyfin", "state": "running", "health": "healthy" }] }
```

`app` is the catalog app the container belongs to, or `null`. `health` is `healthy`, `unhealthy`, `starting` or `none`.

### `GET /api/v1/read/storage`

```json
{
  "filesystems": [{ "target": "/", "totalBytes": 100000000000, "usedBytes": 40000000000, "availableBytes": 60000000000, "readOnly": false }],
  "disks": [{ "device": "/dev/sda", "health": "healthy", "temperatureCelsius": 35, "selfTest": "passed" }]
}
```

`selfTest` is the latest SMART self-test's result (`passed`, `failed` or `interrupted`), or `null` when none has run.

### `GET /metrics`

Prometheus text format 0.0.4. Every metric is a gauge; a family with no figures is left out.

| Metric | Labels | Meaning |
| --- | --- | --- |
| `boxpilot_info` | `version` | Always 1 |
| `boxpilot_uptime_seconds` | | Seconds since the server started |
| `boxpilot_load1` | | One-minute load average |
| `boxpilot_memory_total_bytes` | | Memory in the server |
| `boxpilot_memory_used_bytes` | | Memory in use |
| `boxpilot_filesystem_size_bytes` | `mountpoint` | Size of each mounted filesystem |
| `boxpilot_filesystem_used_bytes` | `mountpoint` | Space used |
| `boxpilot_filesystem_available_bytes` | `mountpoint` | Space free |
| `boxpilot_disk_healthy` | `device`, `health` | 1 when SMART health reads healthy |
| `boxpilot_disk_temperature_celsius` | `device` | Disk temperature |
| `boxpilot_disk_selftest_failed` | `device` | 1 when the latest self-test failed |
| `boxpilot_container_running` | `container`, `app` | 1 for a running container |
| `boxpilot_container_unhealthy` | `container`, `app` | 1 when its health check fails |
| `boxpilot_health_alerts_active` | `kind` | Health conditions live now, by kind |

The figures come from the same inventory read the pages use, cached for ten seconds, so scraping more often than that returns the same numbers.

## Prometheus

Keep the token in a file Prometheus can read, not in the config itself:

```yaml
scrape_configs:
  - job_name: boxpilot
    scrape_interval: 30s
    scheme: https
    authorization:
      type: Bearer
      credentials_file: /etc/prometheus/boxpilot.token
    static_configs:
      - targets: ["boxpilot.example.ts.net"]
```

A quick check from a shell:

```bash
curl -sS -H "Authorization: Bearer $(cat ~/.config/boxpilot.token)" https://boxpilot.example.ts.net/api/v1/read/status
```
