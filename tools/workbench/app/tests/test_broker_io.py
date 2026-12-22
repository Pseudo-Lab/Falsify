"""Regression tests for the shared Unix socket primitives in ``broker_io`` (framing, permissions, cancel)."""

import os
import select
import socket
import stat
import sys
import tempfile
import threading
import time
import unittest
from concurrent.futures import Future
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'local'))

import broker_io
from broker_io import BrokerConfigError, _HEADER

POSIX_SOCKETS = hasattr(socket, 'AF_UNIX') and hasattr(select, 'poll')


def deadline(seconds=2.0):
    return time.monotonic() + seconds


class FrameTests(unittest.TestCase):
    def setUp(self):
        self.left, self.right = socket.socketpair()
        self.addCleanup(self.left.close)
        self.addCleanup(self.right.close)

    def read(self, raw, max_bytes=64, cancelled=None):
        self.left.sendall(raw)
        return broker_io._read_frame(self.right, max_bytes, deadline=deadline(), cancelled=cancelled)

    def test_round_trip_and_rejected_frames(self):
        self.assertEqual(self.read(broker_io._encode_frame({'op': 'ping'}, 64)), {'op': 'ping'})
        with self.assertRaisesRegex(ValueError, '^output_limit$'):
            broker_io._encode_frame({'prompt': 'x' * 64}, 64)
        for raw, code in ((_HEADER.pack(65), 'frame_too_large'), (_HEADER.pack(0), 'invalid_request'),
                          (_HEADER.pack(2) + b'[]', 'invalid_request'),
                          (_HEADER.pack(9) + b'{"a":NaN}', 'invalid_request'),
                          (_HEADER.pack(15) + b'{"a":1,"a":2}  ', 'invalid_request')):
            with self.subTest(code=code), self.assertRaisesRegex(ValueError, '^%s$' % code):
                self.read(raw)

    def test_cancel_stops_a_pending_read(self):
        with self.assertRaisesRegex(ValueError, '^cancelled$'):
            self.read(_HEADER.pack(10) + b'{', cancelled=lambda: True)

    def test_socket_path_validation(self):
        good = str(Path(tempfile.gettempdir()) / 'cli.sock')
        self.assertEqual(broker_io.validate_socket_path(' %s ' % good), good)
        self.assertIsNone(broker_io.validate_socket_path(''))
        for bad in ('relative.sock', good.replace('cli', 'c\nli'), str(Path(tempfile.gettempdir()) / ('a' * 120)), 7):
            with self.subTest(bad=bad), self.assertRaisesRegex(ValueError, '^config_error$'):
                broker_io.validate_socket_path(bad)


@unittest.skipUnless(POSIX_SOCKETS, 'AF_UNIX and select.poll required')
class UnixSocketTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix='brk-io-')
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.path = str(self.dir / 'broker.sock')

    def bind(self, mode):
        server, _ = broker_io._bind_unix_socket(self.path, mode, None)
        self.addCleanup(server.close)
        return server

    def test_socket_permissions_stale_cleanup_and_in_use_protection(self):
        server = self.bind(0o660)
        st = os.lstat(self.path)
        self.assertTrue(stat.S_ISSOCK(st.st_mode))
        self.assertEqual(stat.S_IMODE(st.st_mode), 0o660)
        self.assertIsNone(broker_io._check_client_socket_permissions(self.path))
        with self.assertRaisesRegex(BrokerConfigError, '^socket_in_use$'):
            broker_io._prepare_socket_path(self.path)
        server.close()  # The path now holds a stale socket that nobody listens on.
        self.bind(0o600)
        self.assertEqual(stat.S_IMODE(os.lstat(self.path).st_mode), 0o600)

        regular = self.dir / 'regular.sock'
        regular.write_text('not a socket', encoding='utf-8')
        link = self.dir / 'link.sock'
        os.symlink(regular, link)
        for target in (regular, link):
            with self.subTest(target=target.name), \
                    self.assertRaisesRegex(BrokerConfigError, '^socket_path_not_socket$'):
                broker_io._prepare_socket_path(str(target))
        self.assertTrue(regular.is_file())

    def test_client_refuses_world_accessible_or_non_socket_path(self):
        self.bind(0o600)
        os.chmod(self.path, 0o666)
        self.assertEqual(broker_io._check_client_socket_permissions(self.path), 'config_error')
        regular = self.dir / 'file.sock'
        regular.write_text('hello', encoding='utf-8')
        self.assertEqual(broker_io._check_client_socket_permissions(str(regular)), 'config_error')
        self.assertEqual(broker_io._check_client_socket_permissions(str(self.dir / 'missing.sock')),
                         'transport_error')

    def test_client_disconnect_cancels_running_call(self):
        server = self.bind(0o600)
        client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        client.connect(self.path)
        conn, _ = server.accept()
        self.addCleanup(conn.close)
        future, cancel, shutdown = Future(), threading.Event(), threading.Event()
        threading.Timer(0.1, client.close).start()
        started = time.monotonic()
        self.assertTrue(broker_io._monitor_disconnect(conn, future, cancel, shutdown))
        self.assertTrue(cancel.is_set())
        self.assertLess(time.monotonic() - started, 2.0)


if __name__ == '__main__':
    unittest.main()
