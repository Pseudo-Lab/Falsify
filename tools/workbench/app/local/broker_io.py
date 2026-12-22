"""Unix domain socket primitives shared by the local CLI broker and its client.

Length-prefixed JSON framing (``>I`` header + UTF-8 JSON payload), socket path and
permission checks, safe bind with stale-socket replacement, and disconnect monitoring.
"""

from __future__ import annotations

import errno
import json
import math
import os
from pathlib import Path
import select
import socket
import stat
import struct
import threading
import time
import uuid

from agy_backend import _reject_nonfinite, strict_json_object

IO_TIMEOUT_SECONDS = 15.0
CONNECT_TIMEOUT_SECONDS = 5.0
POLL_INTERVAL_SECONDS = 0.05
MAX_UNIX_SOCKET_PATH_BYTES = 107

_HEADER = struct.Struct('>I')
_UMASK_LOCK = threading.Lock()


class BrokerConfigError(ValueError):
    """Fixed-code broker configuration error; never includes credentials or prompts."""


def validate_socket_path(value):
    """Validate an optional absolute Unix domain socket path; returns str or None."""
    if value is None or value == '' or value is False:
        return None
    if isinstance(value, Path):
        raw = str(value)
    elif type(value) is str:
        raw = value.strip()
    else:
        raise ValueError('config_error')
    if not raw:
        return None
    if any(ord(ch) < 32 for ch in raw) or not Path(raw).is_absolute():
        raise ValueError('config_error')
    encoded = raw.encode('utf-8')
    if len(encoded) > MAX_UNIX_SOCKET_PATH_BYTES:
        raise ValueError('config_error')
    return raw


def _parse_socket_mode(value, *, has_group=False):
    if value is None or value == '':
        return 0o660 if has_group else 0o600
    if type(value) is int:
        mode = value
    elif type(value) is str:
        raw = value.strip()
        if not raw or not all(ch in '01234567' for ch in raw.removeprefix('0o').removeprefix('0O')):
            raise BrokerConfigError('socket_mode_invalid')
        try:
            mode = int(raw, 8)
        except ValueError:
            raise BrokerConfigError('socket_mode_invalid') from None
    else:
        raise BrokerConfigError('socket_mode_invalid')
    # Owner must have rw; no world bits, no execute bits, no special bits.
    if (mode & 0o007) != 0 or (mode & 0o7111) != 0 or (mode & 0o600) != 0o600:
        raise BrokerConfigError('socket_mode_insecure')
    return mode


def _resolve_group_gid(group):
    if group is None or group == '':
        return None
    if os.name == 'nt':
        raise BrokerConfigError('unix_socket_unsupported')
    if type(group) is int:
        if group < 0:
            raise BrokerConfigError('socket_group_invalid')
        return group
    if type(group) is not str:
        raise BrokerConfigError('socket_group_invalid')
    raw = group.strip()
    if not raw:
        return None
    if raw.isdigit():
        return int(raw, 10)
    import grp
    try:
        return grp.getgrnam(raw).gr_gid
    except KeyError:
        raise BrokerConfigError('socket_group_unknown') from None


def _check_int_range(value, low, high, code):
    if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
        raise BrokerConfigError(code)
    return value


def _check_timeout_range(value, low, high, code):
    if (isinstance(value, bool) or not isinstance(value, (int, float))
            or not math.isfinite(value) or not low <= float(value) <= high):
        raise BrokerConfigError(code)
    return float(value)


def _env_int(env, name, default, low, high, code):
    raw = env.get(name)
    if raw is None or raw == '':
        return default
    try:
        val = int(raw, 10)
    except (TypeError, ValueError):
        raise BrokerConfigError(code) from None
    return _check_int_range(val, low, high, code)


def _env_float(env, name, default, low, high, code):
    raw = env.get(name)
    if raw is None or raw == '':
        return default
    try:
        val = float(raw)
    except (TypeError, ValueError):
        raise BrokerConfigError(code) from None
    return _check_timeout_range(val, low, high, code)


def _encode_frame(payload, max_bytes):
    encoded = json.dumps(payload, ensure_ascii=False, allow_nan=False,
                         separators=(',', ':')).encode('utf-8')
    if len(encoded) > max_bytes:
        raise ValueError('output_limit')
    return _HEADER.pack(len(encoded)) + encoded


def _recv_exact(sock, count, *, deadline, cancelled=None):
    buf = bytearray()
    while len(buf) < count:
        if cancelled and cancelled():
            raise ValueError('cancelled')
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError('timeout')
        sock.settimeout(min(POLL_INTERVAL_SECONDS, remaining))
        try:
            chunk = sock.recv(min(65536, count - len(buf)))
        except socket.timeout:
            continue
        if not chunk:
            raise EOFError('unexpected_eof')
        buf.extend(chunk)
    return bytes(buf)


def _send_all(sock, data, *, deadline, cancelled=None):
    view = memoryview(data)
    sent = 0
    while sent < len(view):
        if cancelled and cancelled():
            raise ValueError('cancelled')
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError('timeout')
        sock.settimeout(min(POLL_INTERVAL_SECONDS, remaining))
        try:
            written = sock.send(view[sent:])
        except socket.timeout:
            continue
        if written <= 0:
            raise EOFError('send_closed')
        sent += written


def _read_frame(sock, max_bytes, *, deadline, cancelled=None):
    header = _recv_exact(sock, _HEADER.size, deadline=deadline, cancelled=cancelled)
    (length,) = _HEADER.unpack(header)
    if length == 0:
        raise ValueError('invalid_request')
    if length > max_bytes:
        raise ValueError('frame_too_large')
    raw = _recv_exact(sock, length, deadline=deadline, cancelled=cancelled)
    try:
        parsed = json.loads(raw.decode('utf-8', 'strict'),
                            object_pairs_hook=strict_json_object,
                            parse_constant=_reject_nonfinite)
    except (UnicodeDecodeError, ValueError, RecursionError):
        raise ValueError('invalid_request') from None
    if type(parsed) is not dict:
        raise ValueError('invalid_request')
    return parsed


def _check_client_socket_permissions(socket_path):
    """Ensure target path is an existing local Unix socket with no world permission bits."""
    try:
        st = os.stat(socket_path)
    except FileNotFoundError:
        return 'transport_error'
    except PermissionError:
        return 'permission_denied'
    except OSError:
        return 'transport_error'
    if not stat.S_ISSOCK(st.st_mode):
        return 'config_error'
    if (st.st_mode & 0o007) != 0:
        return 'config_error'
    return None


def _close_quietly(sock):
    try:
        sock.close()
    except OSError:
        pass


def _unlink_quietly(path):
    try:
        os.unlink(path)
    except OSError:
        pass


def _connect_client_socket(sock, normalized):
    try:
        sock.connect(normalized)
    except PermissionError:
        return 'permission_denied'
    except (TimeoutError, socket.timeout):
        return 'timeout'
    except OSError:
        return 'transport_error'
    return None


def _probe_socket_alive(socket_path):
    probe = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        probe.settimeout(0.2)
        probe.connect(socket_path)
        return True
    except OSError as error:
        if error.errno in (errno.ECONNREFUSED, errno.ENOENT):
            return False
        # EACCES or other error means we cannot safely assume the socket is stale.
        return True
    finally:
        try:
            probe.close()
        except OSError:
            pass


def _prepare_socket_path(socket_path):
    parent = Path(socket_path).parent
    if not parent.exists():
        parent.mkdir(parents=True, mode=0o750, exist_ok=True)
    if not parent.is_dir():
        raise BrokerConfigError('socket_parent_not_dir')

    try:
        existing = os.lstat(socket_path)
    except FileNotFoundError:
        return parent
    if not stat.S_ISSOCK(existing.st_mode):
        raise BrokerConfigError('socket_path_not_socket')
    if _probe_socket_alive(socket_path):
        raise BrokerConfigError('socket_in_use')
    try:
        os.unlink(socket_path)
    except OSError:
        raise BrokerConfigError('socket_unlink_failed') from None
    return parent


def _bind_unix_socket(socket_path, mode, gid):
    if not hasattr(socket, 'AF_UNIX'):
        raise BrokerConfigError('unix_socket_unsupported')
    parent = _prepare_socket_path(socket_path)

    tmp_path = str(parent / ('.broker-%d-%s.sock' % (os.getpid(), uuid.uuid4().hex[:8])))
    use_atomic = len(tmp_path.encode('utf-8')) <= MAX_UNIX_SOCKET_PATH_BYTES
    bind_target = tmp_path if use_atomic else socket_path

    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        with _UMASK_LOCK:
            old_umask = os.umask(0o177)
            try:
                srv.bind(bind_target)
            finally:
                os.umask(old_umask)
        os.chmod(bind_target, mode)
        if gid is not None:
            os.chown(bind_target, -1, gid)
        if use_atomic:
            os.replace(tmp_path, socket_path)
        srv.listen(32)
        st = os.lstat(socket_path)
        return srv, (st.st_dev, st.st_ino)
    except BaseException:
        _close_quietly(srv)
        _unlink_quietly(bind_target)
        raise


def _monitor_disconnect(conn, future, cancel_event, shutdown_event):
    """Watch client socket while inference runs; set cancel_event on disconnect or protocol violation."""
    poller = select.poll()
    read_mask = select.POLLIN | select.POLLHUP | select.POLLERR | select.POLLNVAL
    hup_only_mask = select.POLLHUP | select.POLLERR | select.POLLNVAL
    poller.register(conn.fileno(), read_mask)
    half_closed = False
    while not future.done():
        if shutdown_event.is_set():
            cancel_event.set()
            return True
        try:
            events = poller.poll(int(POLL_INTERVAL_SECONDS * 1000))
        except OSError:
            cancel_event.set()
            return True
        for _fd, mask in events:
            if mask & (select.POLLHUP | select.POLLERR | select.POLLNVAL):
                cancel_event.set()
                return True
            if not half_closed and (mask & select.POLLIN):
                try:
                    peeked = conn.recv(1, socket.MSG_PEEK | socket.MSG_DONTWAIT)
                except BlockingIOError:
                    continue
                except OSError:
                    cancel_event.set()
                    return True
                if peeked:
                    # Unexpected trailing client data on a single-request socket.
                    cancel_event.set()
                    return True
                # Client performed half-close (shutdown(SHUT_WR)); stay alive until POLLHUP.
                half_closed = True
                poller.modify(conn.fileno(), hup_only_mask)
    return cancel_event.is_set() or shutdown_event.is_set()
