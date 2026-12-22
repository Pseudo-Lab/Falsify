# Hosted Python runtime packaging

systemd + venv packaging for the existing `app/local/hosted_runtime` service and the
evidence/PDF/chart engines it imports, plus the local CLI broker it calls for every model request.

The runtime is an **internal** HTTP API for the Cloudflare Worker gateway (reached through the OCI
Cloudflare Tunnel). Never expose it publicly. It holds no provider key: RED, BLUE and grading calls go
over a Unix socket to `cli_broker` (`falsify-cli-broker.service`), which runs the operator's logged-in
Claude Code, Codex and `agy` CLIs with tools disabled, each call in a fresh HOME on the
`falsify-cli-tmp` tmpfs holding only that provider's OAuth file.

Dependencies are pinned in `requirements-runtime.txt` from `app/local/requirements.txt` and installed
without build tools. See the file header for the import site justifying each package.

## Environment

Required environment variable **names** (values come from `/etc/falsify/runtime.env`, never from the
repository):

| Name | Required | Meaning |
|---|---|---|
| `HOSTED_AI_SERVICE_TOKEN` | yes | Shared gateway→runtime token (`X-Falsify-Service-Token`). Never printed. |
| `HOSTED_AI_STATE_DIR` | yes | Durable state directory (SQLite + content-addressed blobs). Must be a local POSIX volume owned by uid/gid `10001`. |
| `HOSTED_AI_CLI_SOCKET` | yes | Unix socket of `cli_broker` (production `/run/falsify-cli/broker.sock`). The runtime exits 2 with `configuration error: HOSTED_AI_CLI_SOCKET is required` when it is unset. The runtime user must be in the socket group (`falsify-production`). |
| `HOSTED_AI_BIND` | no | Bind address (default `127.0.0.1`). |
| `HOSTED_AI_PORT` | no | Bind port (default `8787`). |
| `HOSTED_AI_MODELS` | no | Comma-separated model allowlist. Production: `claude-fable-5-2,claude-opus-5-6,claude-opus-5-5,claude-opus-5,gpt-6.3-astra,gemini-4-neon`. |
| `HOSTED_AI_DEFAULT_MODEL` | no | Default model (must be in the allowlist). |
| `HOSTED_AI_BLUE_DEFAULT_MODEL` | no | Default for BLUE when a client omits its model. Production uses `gemini-4-neon`; BLUE Gemini accepts `low`, `medium`, `high` and `xhigh` effort. |
| `HOSTED_AI_DEFAULT_EFFORT` | no | Default effort (must be in the effort allowlist). |
| `HOSTED_AI_MAX_UPLOAD_BYTES` | no | Per-upload limit (default 32 MiB). |
| `HOSTED_AI_MAX_CONCURRENCY` | no | Worker threads (default 2). Production Workbench runs 15. |
| `HOSTED_AI_MAX_CALLS` | no | Default/hard job call budget. |
| `HOSTED_AI_JOB_RETENTION_SECONDS` | no | Job/blob retention (default 7 days). |

`python -m hosted_runtime --cli-socket <path>` overrides `HOSTED_AI_CLI_SOCKET`.

## CLI broker

- `systemd/falsify-cli-broker.service`: runs `python -m cli_broker --socket /run/falsify-cli/broker.sock
  --socket-group falsify-production --socket-mode 0660 --max-concurrency 20 --max-timeout-seconds 1200` as the operator account that
  holds the CLI logins. It serves `claude-cli`, `codex-cli` and `agy-cli` from one worker pool with a
  server-side model/effort allowlist; clients cannot supply an executable, argv, cwd, env or settings.
- `systemd/falsify-cli-tmp.mount`: the `/run/falsify-cli-tmp` tmpfs (`FALSIFY_CLI_TMP_ROOT`) for the
  per-call isolated HOME. Install it as `/etc/systemd/system/run-falsify\x2dcli\x2dtmp.mount`.

For a 1,200-second call, set `HOSTED_AI_TIMEOUT_SECONDS=1200` in the runtime environment and
`--max-timeout-seconds 1200` in the broker's `ExecStart`. The shorter timeout wins.
After `sudo systemctl daemon-reload` and restarting both units, check the running processes
(use `falsify-runtime` for the standalone runtime).

```sh
runtime=$(systemctl show -p MainPID --value falsify-production)
broker=$(systemctl show -p MainPID --value falsify-cli-broker)
sudo grep -azx 'HOSTED_AI_TIMEOUT_SECONDS=1200' "/proc/$runtime/environ" | tr '\0' '\n'
ps -ww -p "$broker" -o args= | grep -o -- '--max-timeout-seconds 1200'
```

## systemd + venv deployment

On a Debian/Ubuntu host with systemd, a persistent boot disk and Python 3.12 (`python3-venv`),
`cloud/runtime/install-venv.sh` installs the runtime:

```bash
# 1. Prerequisites only (no system changes; safe to run as any user):
bash cloud/runtime/install-venv.sh --check

# 2. Install/update from a checkout (creates the user, venv, source tree, state dir and unit):
sudo bash cloud/runtime/install-venv.sh

# 3. Fill HOSTED_AI_SERVICE_TOKEN and HOSTED_AI_CLI_SOCKET in the root-only env file:
sudoedit /etc/falsify/runtime.env

# 4. Start and inspect:
sudo systemctl start falsify-runtime
systemctl status falsify-runtime --no-pager
sudo journalctl -u falsify-runtime -n 50 --no-pager

# 5. Health probe on loopback (export the token from the env file in the calling shell first):
curl -fsS -H "X-Falsify-Service-Token: $HOSTED_AI_SERVICE_TOKEN" \
  -H "X-Falsify-Owner-Id: usr:00000000-0000-4000-8000-000000000000" \
  http://127.0.0.1:8787/internal/v1/health
```

Installed layout (paths are fixed and match the engines' relative-path lookups):

| Path | Contents |
|---|---|
| `/opt/falsify/venv` | Virtualenv built from `requirements-runtime.txt` |
| `/opt/falsify/app/local` | Runtime source (`WorkingDirectory`, `python -m hosted_runtime`) |
| `/opt/falsify/app/dist` | Only the referenced font/chart/plot-tracer assets |
| `/opt/falsify/experiments` | `selfplay_codex.py`, imported by the RED/BLUE engine modules |
| `/var/lib/falsify` | **Durable state**: `state.sqlite3`, `blobs/`, `tmp/` |
| `/etc/falsify/runtime.env` | Service environment, mode `0600`, outside the repository |
| `/etc/systemd/system/falsify-runtime.service` | Unit |

The installer creates a dedicated non-root user/group `falsify-runtime` (uid/gid `10001`), owns the
state directory with it, installs the tree root-owned and not group/other-writable, and enables the
unit without starting it. It never writes a secret: `/etc/falsify/runtime.env` is created with
commented names only, and the service fails closed until the operator fills it.

The unit runs unprivileged with `NoNewPrivileges=true`, `ProtectSystem=strict`,
`ProtectHome=true`, `PrivateTmp=true`, `ReadWritePaths=/var/lib/falsify` and `UMask=0077`, and
`Environment=HOSTED_AI_STATE_DIR=/var/lib/falsify` is authoritative over the env file.
`MemoryDenyWriteExecute` and `SystemCallFilter` are intentionally not enabled: mini-racer's V8 and
the native PDF workers need writable+executable mappings and extra syscalls.

To upgrade, re-run the installer and `sudo systemctl restart falsify-runtime`; the state directory is
not touched.

## Workbench W8 single-SHA release layout

All live W8 components deploy from one clean git commit SHA (`<sha>`) staged into a versioned release directory (`/opt/falsify/releases/<release-id>`):

1. **Stage the release tree** from `<sha>` using `git archive` (no worktree state, no `.env`, no secrets):
   ```bash
   sudo install -d -m 0755 "/opt/falsify/releases/<release-id>"
   git archive "<sha>" | sudo tar -x -C "/opt/falsify/releases/<release-id>"
   sudo chown -R root:root "/opt/falsify/releases/<release-id>"
   sudo chmod -R go-w "/opt/falsify/releases/<release-id>"
   ```
2. **Host services** pointing at `/opt/falsify/releases/<release-id>`:
   - `falsify-cli-broker.service` with `run-falsify\x2dcli\x2dtmp.mount`: templates in `cloud/runtime/systemd/`, `WorkingDirectory=/opt/falsify/releases/<release-id>/app/local`.
   - `falsify-production.service`: orders after `falsify-cli-broker.service`, sets `WorkingDirectory=/opt/falsify/releases/<release-id>/app/local` and `HOSTED_AI_CLI_SOCKET=/run/falsify-cli/broker.sock`.
   - `falsify-w8-pdf-store.service` (user unit): template in `cloud/runtime/systemd/falsify-w8-pdf-store.service`. Sets `WorkingDirectory=/opt/falsify/releases/<release-id>` and runs `/usr/bin/python3 tools/w8/pdf_store.py` behind Caddy `/w8-archive/*` (`127.0.0.1:18241`).
3. **Cloudflare Workers and D1** from the same `<sha>` inside `cloud/api`:
   - D1 migration `0010_w8_paper_titles.sql` on `falsify-harness-records-staging` (`--env staging`) and `falsify-w8-papers` (`--config wrangler.w8-papers.jsonc`) when not yet applied.
   - `falsify-cloud-api` (`wrangler.jsonc`): production hosted AI Worker (Gemini 4 Neon default for BLUE, 15 active jobs per owner).
   - `falsify-cloud-api-staging` (`wrangler.jsonc --env staging`): Confluence/Jira team Worker.
   - `falsify-w8-papers` (`wrangler.w8-papers.jsonc`): public paper search, PDF proxy, and private PDF link Worker.
4. **GitHub Pages**: push `<sha>` to `main` so `.github/workflows/pages.yml` builds and publishes `app/dist`.

Operator-local values stay outside git: `/etc/falsify/*.env`, `~/.local/state/falsify/w8-drive-archive/store.env` (including `W8_PDF_STORE_TOKEN` and `RCLONE_CONFIG_DRIVE_ROOT_FOLDER_ID`), host account names in `falsify-cli-broker.service` and `falsify-cli-tmp.mount`, and Wrangler secrets.

## Durable storage requirement (exact)

The runtime store is **stateful and local**:

- `<state>/state.sqlite3` plus SQLite `-wal` / `-shm` side files (jobs, uploads, artifacts metadata,
  idempotency keys, usage).
- `<state>/blobs/` content-addressed upload and artifact bytes.
- `<state>/tmp/` short-lived native-worker scratch.

SQLite requires a **real local POSIX filesystem** with working advisory locks, atomic rename,
`fsync`, and directory durability. The volume must persist across service restarts and be host-attached:

- **Viable:** a persistent volume attached to the runtime host (block/local SSD mount), owned by
  uid/gid `10001`.
- **Not viable:** the Cloudflare container disk (ephemeral; state is lost on restart), any
  object-store FUSE mount (S3/GCS via s3fs/gcsfuse: unsupported locking/rename/fsync semantics can
  corrupt SQLite), or a tmpfs.
- **Alternative (not implemented here):** redesign `Store` to external durable services — managed
  SQL (Postgres) for metadata with a conditional-write CAS layer, and object storage with checksum
  verification for blobs. That is a runtime code change, not packaging.

Back up the state directory as one unit (database + blobs are mutually referenced by SHA-256).

## Resource notes

- CPU/memory: one Python process plus a short-lived `paper_native_worker.py` child per visual/PDF
  operation (V8, OpenCV, PyMuPDF). `HOSTED_AI_MAX_CONCURRENCY` bounds parallel jobs; the default of
  2 fits ~2 vCPU / 4 GiB RAM with headroom for a 32 MiB upload and raster work. Lower concurrency if
  memory-constrained; chart raster paths are the peak consumers.
- Disk: state grows with uploads (default ≤32 MiB each) and generated artifacts; retention prunes
  jobs by default after 7 days.
- No GPU. Installing needs PyPI wheel access; the runtime itself makes no provider network calls:
  model calls go to the local CLI broker socket.

## Source layout

The deployed tree keeps the repository-relative layout because the source computes paths:

- `app/local` is the `WorkingDirectory` for `python -m hosted_runtime` and `python -m cli_broker`;
  `red_service.py`/`harness_adapter.py` insert `Path(__file__).parents[2]` (repo root) to import
  `experiments/`.
- `experiments/` is imported at module load by `red_service.py`, `cli_backend.py` and `cli_broker.py`.
- `app/dist/font-assets/`, `app/dist/recomposition-vendor/LiberationSans-*.ttf`,
  `app/dist/vendor/standard_fonts/`, `app/dist/chart-shape-core.js`,
  `app/dist/chart-shape-vendor/`, `app/dist/plottracer-vendor/` because
  `paper_visual_edit.py`, `paper_chart_shape_core.py`, `paper_chart.py` and `paper_plottracer.py`
  resolve `Path(__file__).parents[1]/dist`.

## Known limits

- `systemd-analyze verify` was not available where these units were written; they were validated
  structurally. The host must provide systemd, Python 3.12 with `python3-venv`, and the OpenCV
  shared libraries (`libgl1`, `libglib2.0-0`, `libgomp1`, `libsm6`, `libxext6`, `libxrender1`).
