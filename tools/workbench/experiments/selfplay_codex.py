"""Bounded prompt-only Codex transport; read-only is not filesystem read isolation.

No retries or provider fallback. Only final JSON and token usage are returned;
raw event streams and authentication diagnostics are never persisted.
"""
import json
import os
from pathlib import Path
import queue
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time

MODEL = "gpt-6.1-sol"
EFFORTS = ("low", "medium", "high")
EXTENDED_EFFORTS = ("low", "medium", "high", "xhigh", "max")
MODEL_PATTERN = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}", re.ASCII)
DISABLED_FEATURES = ("shell_tool", "unified_exec", "apps", "plugins", "multi_agent", "browser_use", "browser_use_external",
                     "computer_use", "code_mode", "code_mode_only", "code_mode_prewarm",
                     "code_mode_host", "view_image", "hooks", "image_generation", "sleep_tool",
                     "skill_mcp_dependency_install",
                     "skill_search", "memories", "tool_suggest")
MAX_OUTPUT_BYTES = 262144
ISOLATED_OUTPUT_BYTES = 8 * 1024 * 1024
ISOLATED_SCHEMA_BYTES = 65536
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
TOOL_ITEM_TYPES = frozenset({"command_execution", "file_change", "mcp_tool_call",
                             "web_search", "dynamic_tool_call", "tool_call",
                             "computer_use", "browser_use", "image_generation"})
PASSIVE_ITEM_TYPES = frozenset({"agent_message", "reasoning", "plan"})
CODE_MODE_DISABLED_ADVISORY = (
    "Code Mode is unavailable because code-mode host is disabled. Code mode will fail closed; "
    "enable `features.code_mode_host` and install `codex-code-mode-host`."
)


def classify_error_item(item):
    """Map diagnostics to fixed labels; no diagnostic text is returned."""
    message = item.get("message", "")
    if type(message) is not str:
        return "unknown"
    text = message[:8192].lower()
    if text.startswith("under-development features enabled:"):
        return "configuration"
    if text.startswith("code mode is unavailable because code-mode host is disabled."):
        return "code_mode_unavailable"
    patterns = (
        ("skills", ("skill", "skill.md")),
        ("schema", ("json schema", "output schema", "output_schema", "invalid schema", "schema validation")),
        ("configuration", ("configuration", "config.toml", "unknown feature", "unrecognized feature", "under-development features", "unsupported feature")),
        ("sandbox", ("sandbox", "permission denied", "access is denied")),
        ("authentication", ("authentication", "unauthorized", "not logged in", "401")),
        ("quota", ("usage limit", "rate limit", "quota", "429")),
        ("model_access", ("model is not supported", "model not found", "does not exist", "model access")),
        ("context_limit", ("context window", "context length", "too many tokens")),
        ("connection", ("connection", "stream disconnected", "network", "retrying", "reconnecting")),
        ("startup", ("failed to initialize", "failed to start", "startup")),
    )
    for category, phrases in patterns:
        if any(phrase in text for phrase in phrases):
            return category
    return "unknown"


def macos_runtime_path():
    """Retain absolute PATH entries and add standard GUI-launch locations on macOS."""
    entries = os.environ.get("PATH", "").split(os.pathsep)
    entries += [str(Path.home() / ".local" / "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
    return os.pathsep.join(dict.fromkeys(entry for entry in entries if entry and Path(entry).is_absolute()))


def discover_codex():
    """Prefer the npm package's native binary over Windows shell launchers."""
    path_arg = {"path": macos_runtime_path()} if sys.platform == "darwin" else {}
    launcher = shutil.which("codex", **path_arg) or shutil.which("codex.cmd", **path_arg)
    if not launcher:
        raise FileNotFoundError("codex_unavailable")
    path = Path(launcher)
    if path.suffix.lower() in (".exe", ""):
        return [str(path)]
    package = path.parent / "node_modules" / "@openai" / "codex"
    binaries = list(package.glob("node_modules/@openai/codex-*/vendor/*/bin/codex.exe"))
    if binaries:
        return [str(binaries[0])]
    node = shutil.which("node", **path_arg)
    script = package / "bin" / "codex.js"
    if node and script.is_file():
        return [node, str(script)]
    raise FileNotFoundError("native_codex_unavailable")


def clean_environment():
    env = {key: value for key, value in os.environ.items()
            if not ("API_KEY" in key.upper() or key.upper() in
                    {"OPENAI_BASE_URL", "OPENAI_ORG_ID", "OPENAI_PROJECT_ID",
                     "CODEX_THREAD_ID", "CODEX_SESSION_ID", "CODEX_PERMISSION_PROFILE",
                     "CODEX_CI"})}
    if sys.platform == "darwin": env["PATH"] = macos_runtime_path()
    return env


def host_skill_folders():
    """Discover folder metadata only; never read skill instructions or auth files."""
    home = Path.home()
    codex_home = Path(os.environ.get("CODEX_HOME", str(home / ".codex")))
    roots = {codex_home / "skills", home / ".agents" / "skills"}
    folders = set()
    for root in roots:
        for pattern in ("*/SKILL.md", ".system/*/SKILL.md"):
            for path in root.glob(pattern):
                if len(folders) >= 256:
                    raise ValueError("skill_folder_limit")
                folders.add(str(path.parent.absolute()))
    return sorted(folders)


def disabled_skills_override(folders):
    # JSON string quoting is also valid TOML basic-string quoting; this is an
    # argument array element, never interpolated into a shell command.
    value = "skills.config=[" + ",".join(
        # CLI 0.160.0 empirically matches the SKILL.md file path, despite the
        # config-reference folder wording. App-server skills/config/write also
        # documents file paths. No skill contents are read here.
        "{path=" + json.dumps(str(Path(folder) / "SKILL.md")) + ",enabled=false}"
        for folder in folders) + "]"
    if len(value) > 24000:
        raise ValueError("skill_folder_limit")
    return value


def strict_json_object(pairs):
    value = {}
    for key, item in pairs:
        if key in value:
            raise ValueError("duplicate_json_key")
        value[key] = item
    return value


def _kill_tree(process):
    if process.poll() is not None:
        return
    if os.name == "nt":
        subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       timeout=10, check=False, creationflags=subprocess.CREATE_NO_WINDOW)
    else:
        import signal
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    try:
        process.kill()
    except ProcessLookupError:
        pass
    process.wait(timeout=10)


def bounded_transport(command, *, cwd, env, stdin, timeout_seconds, max_output_bytes, cancelled=None):
    """Drain both pipes with bounded queue/chunks and kill the process tree on limit."""
    process = subprocess.Popen(command, cwd=cwd, env=env, stdin=subprocess.PIPE,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               shell=False,
                               **({"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt"
                                  else {"start_new_session": True}))
    chunks = queue.Queue(maxsize=8)
    stop = threading.Event()

    def read(pipe, name):
        try:
            while not stop.is_set():
                block = pipe.read(4096)
                if not block:
                    break
                while not stop.is_set():
                    try:
                        chunks.put((name, block), timeout=.05)
                        break
                    except queue.Full:
                        pass
        finally:
            while not stop.is_set():
                try:
                    chunks.put((name, None), timeout=.05)
                    break
                except queue.Full:
                    pass

    def write():
        try:
            process.stdin.write(stdin.encode("utf-8"))
            process.stdin.close()
        except (BrokenPipeError, OSError):
            pass

    threads = [threading.Thread(target=read, args=(process.stdout, "stdout"), daemon=True),
               threading.Thread(target=read, args=(process.stderr, "stderr"), daemon=True),
               threading.Thread(target=write, daemon=True)]
    for thread in threads:
        thread.start()
    deadline = time.monotonic() + timeout_seconds
    output = bytearray()
    total, closed = 0, 0
    try:
        while closed < 2:
            if cancelled and cancelled():
                raise ValueError("cancelled")
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("timeout")
            try:
                name, block = chunks.get(timeout=min(.1, remaining))
            except queue.Empty:
                continue
            if block is None:
                closed += 1
                continue
            total += len(block)
            if total > max_output_bytes:
                raise ValueError("output_limit")
            if name == "stdout" or command[-2:] == ["login", "status"]:
                output.extend(block)
        process.wait(timeout=max(.001, deadline-time.monotonic()))
        return {"returncode": process.returncode, "stdout": output.decode("utf-8", errors="strict")}
    finally:
        stop.set()
        _kill_tree(process)
        for pipe in (process.stdin, process.stdout, process.stderr):
            if pipe and not pipe.closed:
                pipe.close()
        for thread in threads:
            thread.join(timeout=.2)


def validate_backend_limits(max_calls, timeout_seconds, max_prompt_chars, extended):
    """Legacy bounds, or the wider broker bounds for isolated/extended backends."""
    calls_cap, timeout_cap, prompt_cap = (512, 3600, 2000000) if extended else (100, 600, 100000)
    if type(max_calls) is not int or not 1 <= max_calls <= calls_cap:
        raise ValueError("invalid_call_budget")
    if not 0 < timeout_seconds <= timeout_cap or not 1 <= max_prompt_chars <= prompt_cap:
        raise ValueError("invalid_limits")


def validate_png_images(images, max_count):
    if type(images) is not list or not 1 <= len(images) <= max_count:
        raise ValueError("visual_images_invalid")
    for raw in images:
        if type(raw) is not bytes or not raw.startswith(PNG_MAGIC):
            raise ValueError("visual_images_invalid")


def _local_dir():
    local = str(Path(__file__).resolve().parents[1] / "app" / "local")
    if local not in sys.path:
        sys.path.insert(0, local)


def _cli_hygiene():
    _local_dir()
    import cli_hygiene
    return cli_hygiene


def _openai_schema_helpers():
    _local_dir()
    from schema_wire import wire_schema, _drop_optional_nulls
    return wire_schema, _drop_optional_nulls


_CODEX_FIXED_ERRORS = frozenset({
    "prompt_limit", "schema_limit", "output_limit", "chatgpt_login_required",
    "turn_failed", "incomplete_response", "response_not_object", "duplicate_json_key",
    "nonfinite_response", "cancelled", "visual_images_invalid"})


def _record_codex_error(state, result, value, allow_advisory=False):
    category = classify_error_item(value)
    state["errors"].add(category)
    if allow_advisory and value.get("message") == CODE_MODE_DISABLED_ADVISORY:
        result["observed_advisories"] = ["code_mode_disabled"]
    else:
        state["fatal"].add(category)
    result["observed_error_categories"] = sorted(state["errors"])


def _scan_codex_item(event, state, result):
    item = event.get("item", {})
    kind = item.get("type", "")
    if kind:
        # Only identifier-shaped bounded metadata is retained. Never
        # retain arbitrary item contents or attacker-controlled text.
        if type(kind) is str and re.fullmatch(r"[a-z][a-z0-9_]{0,63}", kind):
            if len(state["types"]) < 32:
                state["types"].add(kind)
        else:
            state["protocol_violation"] = True
        result["observed_item_types"] = sorted(state["types"])
    if kind in TOOL_ITEM_TYPES:
        result["observed_tool_calls"] += 1
    elif kind == "error":
        _record_codex_error(state, result, item, allow_advisory=True)
    elif kind and kind not in PASSIVE_ITEM_TYPES:
        state["protocol_violation"] = True
    if event.get("type") == "item.completed" and kind == "agent_message":
        state["final"] = item.get("text")


def _scan_codex_events(stdout, result):
    state = {"final": None, "completed": False, "failed": False, "protocol_violation": False,
             "errors": set(), "fatal": set(), "types": set()}
    for line in stdout.splitlines():
        event = json.loads(line)
        if event.get("type") == "error":
            _record_codex_error(state, result, event)
        _scan_codex_item(event, state, result)
        if event.get("type") == "turn.completed":
            state["completed"] = True
            result["usage"] = {k: v for k, v in event.get("usage", {}).items()
                               if "token" in k and type(v) is int and v >= 0}
        if event.get("type") == "turn.failed":
            state["failed"] = True
    return state


def _fatal_error_code(fatal, isolated):
    if isolated and "quota" in fatal:
        return "rate_limited"
    if isolated and "authentication" in fatal:
        return "chatgpt_login_required"
    return "cli_error_item"


def _parse_codex_final(final, schema, result, validator, isolated=False):
    try:
        response = json.loads(final, object_pairs_hook=strict_json_object,
            parse_constant=lambda value: (_ for _ in ()).throw(ValueError("nonfinite_response")))
    except json.JSONDecodeError:
        result.update(status="error", error_code="non_json_response")
        return
    if isolated:
        response = _openai_schema_helpers()[1](response, schema)
    validator(schema).validate(response)
    if type(response) is not dict:
        raise ValueError("response_not_object")
    result.update(status="ok", response=response)


def _finish_codex_result(state, run, schema, result, validator, isolated):
    if result["observed_tool_calls"]:
        result.update(status="tool_violation", error_code="tool_event")
    elif state["fatal"]:
        result.update(status="error", error_code=_fatal_error_code(state["fatal"], isolated))
    elif state["protocol_violation"]:
        result.update(status="error", error_code="protocol_violation")
    elif state["failed"]:
        raise ValueError("turn_failed")
    elif run["returncode"] or not state["completed"] or state["final"] is None:
        raise ValueError("incomplete_response")
    else:
        _parse_codex_final(state["final"], schema, result, validator, isolated)


def _write_images(directory, images):
    paths = []
    for index, raw in enumerate(images or (), start=1):
        path = Path(directory) / f"image-{index}.png"
        path.write_bytes(raw)
        paths.append(str(path))
    return paths


class CodexBackend:
    def __init__(self, max_calls=3, timeout_seconds=90, max_prompt_chars=30000,
                 *, transport=None, executable=None, skill_folders=None, model=None, effort=None,
                 max_tokens=32000, max_images=64, cancelled=None, allow_extended_effort=False,
                 isolate_home=False, tmp_root=None, source_home=None):
        extended = bool(isolate_home or allow_extended_effort)
        validate_backend_limits(max_calls, timeout_seconds, max_prompt_chars, extended)
        # Omitted model/effort keep the legacy argv exactly (no effort override).
        model = MODEL if model is None else model
        if type(model) is not str or not MODEL_PATTERN.fullmatch(model):
            raise ValueError("invalid_model")
        if effort is not None and effort not in (EXTENDED_EFFORTS if extended else EFFORTS):
            raise ValueError("invalid_effort")
        self.model, self.effort = model, effort
        self.max_calls, self.timeout_seconds = max_calls, timeout_seconds
        self.max_prompt_chars = max_prompt_chars
        self.max_tokens, self.max_images, self.cancelled = max_tokens, max_images, cancelled
        self.isolate_home, self.tmp_root, self.source_home = bool(isolate_home), tmp_root, source_home
        self.schema_limit = ISOLATED_SCHEMA_BYTES if isolate_home else 32768
        self.output_limit = ISOLATED_OUTPUT_BYTES if isolate_home else MAX_OUTPUT_BYTES
        self.max_visual_images = 8 if isolate_home else 6
        self.calls = 0
        self._lock = threading.Lock()
        self.transport = transport or bounded_transport
        self.executable = executable
        if skill_folders is None and isolate_home:
            skill_folders = []  # Isolated HOME has no host skills to scan or disable.
        self.skill_folders = host_skill_folders() if skill_folders is None else list(skill_folders)
        self.skills_override = disabled_skills_override(self.skill_folders)
        self.capability_config = {"provider": "codex", "model": self.model,
                                  "effort": self.effort or "cli_default", "sandbox": "read-only",
                                  "approval_policy": "never", "ignore_user_config": True,
                                  "host_skill_discovery_requested": "discovered_folders_disabled",
                                  "host_skill_folders_disabled": len(self.skill_folders),
                                  "skill_override_path_semantics": "SKILL.md file; verified CLI 0.160.0",
                                  "inherited_codex_session_environment": False,
                                  "host_context_exclusion_verified": False,
                                  "isolated_home": self.isolate_home,
                                  "disabled_features": list(DISABLED_FEATURES),
                                  "project_doc_max_bytes": 0, "retries": 0,
                                  "max_output_bytes": self.output_limit,
                                  "boundary": "prompt-only; not OS read isolation",
                                  "mcp_boundary": "user configuration ignored; observed tool events rejected"}

    def _cancelled(self):
        return callable(self.cancelled) and bool(self.cancelled())

    def exec_command(self, executable, schema_path, image_paths=()):
        command = executable + ["exec"]
        for path in image_paths:
            command += ["--image", path]
        command += ["--ignore-user-config", "--ephemeral", "--json",
                    "--skip-git-repo-check", "--sandbox", "read-only", "--model", self.model,
                    "--output-schema", str(schema_path), "-c", "project_doc_max_bytes=0",
                    "-c", "approval_policy=\"never\"",
                    "-c", self.skills_override,
                    "-c", "model_provider=\"openai\"", "-c", "web_search=\"disabled\""]
        if self.isolate_home:
            command += ["--ignore-rules"]
        if self.effort is not None:
            command += ["-c", f"model_reasoning_effort=\"{self.effort}\""]
        for feature in DISABLED_FEATURES:
            command += ["-c", f"features.{feature}=false"]
        return command + ["-"]

    def _transport(self, command, **options):
        if self.transport is bounded_transport:
            options["cancelled"] = self.cancelled
        return self.transport(command, **options)

    def _exec(self, executable, directory, env, encoded, stdin_text, images, start, cwd=None):
        schema_path = Path(directory) / "schema.json"
        schema_path.write_text(encoded, encoding="utf-8")
        command = self.exec_command(executable, schema_path, _write_images(directory, images))
        run = self._transport(command, cwd=str(cwd if cwd is not None else directory), env=env, stdin=stdin_text,
                              timeout_seconds=max(.001, self.timeout_seconds-(time.monotonic()-start)),
                              max_output_bytes=self.output_limit)
        if len(run.get("stdout", "").encode()) > self.output_limit:
            raise ValueError("output_limit")
        return run

    def _run_legacy(self, executable, encoded, stdin_text, images, start):
        env = clean_environment()
        with tempfile.TemporaryDirectory(prefix="falsify-codex-") as directory:
            login = self.transport(executable + ["login", "status"], cwd=directory,
                                   env=env, stdin="", timeout_seconds=min(10, self.timeout_seconds),
                                   max_output_bytes=8192)
            # Native login status writes to stderr; transport combines it only
            # for this command. The diagnostic is never returned or persisted.
            if login["returncode"] or "chatgpt" not in login.get("stdout", "").lower():
                raise ValueError("chatgpt_login_required")
            return self._exec(executable, directory, env, encoded, stdin_text, images, start)

    def _run_isolated(self, executable, encoded, stdin_text, images, start):
        hygiene = _cli_hygiene()
        try:
            with hygiene.isolated_cli_env("codex", tmp_root=self.tmp_root, source_home=self.source_home) as ctx:
                # Schema and images live in the private TMPDIR; the cwd stays empty.
                return self._exec(executable, ctx.tmp_dir, ctx.env, encoded, stdin_text, images, start, cwd=ctx.cwd)
        except hygiene.AuthRequiredError:
            raise ValueError("chatgpt_login_required") from None

    def _prepare(self, prompt, schema, result):
        if type(prompt) is not str or not 1 <= len(prompt) <= self.max_prompt_chars:
            raise ValueError("prompt_limit")
        if type(schema) is not dict:
            raise ValueError("schema_limit")
        # Validate schemas and output locally, not only through the CLI contract.
        from jsonschema import Draft202012Validator
        Draft202012Validator.check_schema(schema)
        wire = _openai_schema_helpers()[0](schema) if self.isolate_home else schema
        encoded = json.dumps(wire, allow_nan=False)
        if len(encoded.encode()) > self.schema_limit:
            raise ValueError("schema_limit")
        with self._lock:
            if self.calls >= self.max_calls:
                result.update(status="budget_exhausted", error_code="call_budget")
                return None
            self.calls += 1
        return encoded, Draft202012Validator

    def _empty_result(self):
        return {"status": "error", "response": None, "usage": {},
                "elapsed_seconds": 0., "model": self.model, "effort": self.effort or "cli_default",
                "error_code": None,
                "observed_tool_calls": 0, "observed_item_types": [],
                "observed_error_categories": [], "observed_advisories": []}

    def _call(self, prompt, schema, images):
        start = time.monotonic()
        result = self._empty_result()
        try:
            prepared = self._prepare(prompt, schema, result)
            if prepared is None:
                return result
            encoded, validator = prepared
            executable = self.executable or discover_codex()
            stdin_text = "Return only the requested JSON. Do not use tools.\n" + prompt
            runner = self._run_isolated if self.isolate_home else self._run_legacy
            run = runner(executable, encoded, stdin_text, images, start)
            state = _scan_codex_events(run.get("stdout", ""), result)
            _finish_codex_result(state, run, schema, result, validator, self.isolate_home)
        except (TimeoutError, subprocess.TimeoutExpired):
            result.update(status="timeout", error_code="timeout")
        except Exception as error:
            # Never copy exception text, CLI logs, credentials or prompt content.
            code = str(error) if isinstance(error, ValueError) and str(error) in _CODEX_FIXED_ERRORS \
                else type(error).__name__
            result.update(status="error", error_code=code)
        finally:
            result["elapsed_seconds"] = round(time.monotonic() - start, 4)
        if self._cancelled():
            result.update(status="cancelled", error_code="cancelled", response=None)
        return result

    def infer(self, prompt, schema):
        return self._call(prompt, schema, None)

    def infer_visual(self, prompt, schema, images):
        """Infer structured JSON with 1..8 (isolated) or 1..6 PNG images passed via --image."""
        try:
            validate_png_images(images, self.max_visual_images)
        except ValueError:
            result = self._empty_result()
            result.update(status="error", error_code="visual_images_invalid")
            return result
        return self._call(prompt, schema, images)
