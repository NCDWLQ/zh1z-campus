"""Comprehensive unit and live WebSocket tests for authoritative campus seating."""
import asyncio
import json
import math
import os
from pathlib import Path
import socket
import struct
import subprocess
import sys
import tempfile
import time
import unittest

from websockets.asyncio.client import connect

ONLINE_DIR = Path(__file__).resolve().parent
if str(ONLINE_DIR) not in sys.path:
    sys.path.insert(0, str(ONLINE_DIR))

from seats import (
    DEFAULT_SEATS_PATH,
    SITTING,
    SeatManager,
    parse_seats,
    rotate_y,
    yaw_to_mrad,
)

ORIGIN = "http://127.0.0.1:18794"

SAMPLE_CATALOG = {
    "version": 1,
    "seats": [
        {
            "id": "bench_three",
            "type": "bench",
            "area": "plaza",
            "position": [10.0, 0.0, 20.0],
            "seatHeight": 0.46,
            "yaw": 0.0,
            "hasBackrest": True,
            "interactRadius": 1.8,
            "slots": [
                {"id": 0, "position": [9.2, 0.46, 20.0], "offset": [-0.8, 0.0, 0.0], "yaw": 0.0},
                {"id": 1, "position": [10.0, 0.46, 20.0], "offset": [0.0, 0.0, 0.0], "yaw": 0.0},
                {"id": 2, "position": [10.8, 0.46, 20.0], "offset": [0.8, 0.0, 0.0], "yaw": 0.0},
            ],
        },
        {
            "id": "bench_two",
            "type": "bench",
            "area": "garden",
            "position": [30.0, 0.0, 20.0],
            "seatHeight": 0.44,
            "yaw": math.pi / 2,
            "hasBackrest": True,
            "interactRadius": 1.8,
            "slots": [
                {"id": 0, "offset": [-0.5, 0.0, 0.0], "yawOffset": 0.0},
                {"id": 1, "offset": [0.5, 0.0, 0.0], "yawOffset": 0.0},
            ],
        },
        {
            "id": "chair_single",
            "type": "chair",
            "area": "pond",
            "position": [15.0, 0.0, 25.0],
            "seatHeight": 0.45,
            "yaw": -math.pi / 2,
            "hasBackrest": False,
            "interactRadius": 1.6,
            "slots": [
                {"id": 0, "position": [15.0, 0.45, 25.0], "yaw": -math.pi / 2},
            ],
        },
    ],
}


def qpose(x: float, y: float, z: float, yaw: float = 0.0, flags: int = 0) -> tuple[int, int, int, int, int]:
    return (round(x * 50), round(y * 50), round(z * 50), yaw_to_mrad(yaw), flags)


class SeatUnitTests(unittest.TestCase):
    def setUp(self):
        self.mgr = SeatManager.from_data(SAMPLE_CATALOG)

    def test_parse_offsets_and_explicit_positions(self):
        # bench_two uses offset fallback rotated by +pi/2 around +Y:
        # (-0.5, 0, 0) rotated by +pi/2 -> (0, 0, +0.5)
        s0 = self.mgr.get_slot("bench_two", 0)
        s1 = self.mgr.get_slot("bench_two", 1)
        self.assertIsNotNone(s0)
        self.assertAlmostEqual(s0.x, 30.0, places=5)
        self.assertAlmostEqual(s0.y, 0.44, places=5)
        self.assertAlmostEqual(s0.z, 20.5, places=5)
        self.assertAlmostEqual(s1.x, 30.0, places=5)
        self.assertAlmostEqual(s1.z, 19.5, places=5)
        self.assertAlmostEqual(s0.yaw, math.pi / 2, places=5)

        # Bare list format also works.
        bare = parse_seats(SAMPLE_CATALOG["seats"])
        self.assertEqual(set(bare.keys()), {"bench_three", "bench_two", "chair_single"})

        # Validation rejects malformed catalogs.
        with self.assertRaises(ValueError):
            parse_seats({"seats": [{"id": "dup", "position": [0, 0, 0], "slots": [{"id": 0}]},
                                   {"id": "dup", "position": [1, 0, 0], "slots": [{"id": 0}]}]})
        with self.assertRaises(ValueError):
            parse_seats({"seats": [{"id": "empty", "position": [0, 0, 0], "slots": []}]})
        with self.assertRaises(ValueError):
            parse_seats({"seats": [{"id": "badslot", "position": [0, 0, 0], "slots": [{"id": True}]}]})

    def test_sit_stand_multi_and_middle_release(self):
        # 3 players sit side-by-side in slots 0, 1, 2
        for pid, slot_id, x in [(1, 0, 9.2), (2, 1, 10.0), (3, 2, 10.8)]:
            ok, res = self.mgr.request_sit(pid, qpose(x, 0.0, 21.0), "bench_three", slot_id, now=10.0)
            self.assertTrue(ok, res)
            self.assertEqual(res, ("bench_three", slot_id))
            self.mgr.check_invariants()

        # Bench is now full
        ok, reason = self.mgr.request_sit(4, qpose(10.0, 0.0, 21.0), "bench_three", 1, now=10.0)
        self.assertFalse(ok)
        self.assertEqual(reason, "full")

        # Middle player stands while 1 and 3 stay in original slots 0 and 2
        self.assertEqual(self.mgr.stand(2), ("bench_three", 1))
        self.assertIsNone(self.mgr.stand(2))  # idempotent
        self.assertEqual(self.mgr.get_player_seat(1), ("bench_three", 0))
        self.assertIsNone(self.mgr.get_player_seat(2))
        self.assertEqual(self.mgr.get_player_seat(3), ("bench_three", 2))
        self.assertEqual(self.mgr.get_seat_occupants("bench_three"), {0: 1, 2: 3})
        self.mgr.check_invariants()

        # Slot 0 is occupied (while slot 1 is free) -> "occupied"
        ok, reason = self.mgr.request_sit(4, qpose(9.2, 0.0, 21.0), "bench_three", 0, now=11.0)
        self.assertFalse(ok)
        self.assertEqual(reason, "occupied")

        # Auto-slot picks freed slot 1
        ok, res = self.mgr.request_sit(4, qpose(10.0, 0.0, 21.0), "bench_three", None, now=11.0)
        self.assertTrue(ok)
        self.assertEqual(res, ("bench_three", 1))
        self.mgr.check_invariants()

    def test_validation_errors(self):
        # Empty pose / invalid states
        for bad_pose in [(), qpose(10, 0, 21, flags=1), qpose(10, 0, 21, flags=4), qpose(10, 0, 21, flags=9)]:
            ok, reason = self.mgr.request_sit(1, bad_pose, "bench_three", 1, now=1.0)
            self.assertFalse(ok)
            self.assertEqual(reason, "invalid_state")

        # Laughing while grounded IS allowed
        ok, res = self.mgr.request_sit(1, qpose(10, 0, 21, flags=2), "bench_three", 1, now=1.0)
        self.assertTrue(ok)
        self.assertEqual(self.mgr.slot_pose("bench_three", 1, 2)[4], SITTING | 2)

        # Already sitting
        ok, reason = self.mgr.request_sit(1, qpose(10, 0, 21), "bench_three", 0, now=1.0)
        self.assertFalse(ok)
        self.assertEqual(reason, "already_sitting")

        # Invalid seat / slot
        for bad_seat in ["unknown", "", 123, None]:
            ok, reason = self.mgr.request_sit(2, qpose(10, 0, 21), bad_seat, 0, now=1.0)
            self.assertFalse(ok)
            self.assertEqual(reason, "invalid_seat")
        for bad_slot in [-1, 3, "0", True, 1.5]:
            ok, reason = self.mgr.request_sit(2, qpose(10, 0, 21), "bench_three", bad_slot, now=1.0)
            self.assertFalse(ok)
            self.assertEqual(reason, "invalid_slot")

        # Too far horizontally & vertically
        ok, reason = self.mgr.request_sit(2, qpose(10, 0, 25.0), "bench_three", 1, now=1.0)
        self.assertFalse(ok)
        self.assertEqual(reason, "too_far")
        ok, reason = self.mgr.request_sit(2, qpose(10, 4.0, 20.5), "bench_three", 1, now=1.0)
        self.assertFalse(ok)
        self.assertEqual(reason, "too_far")
        self.mgr.check_invariants()

    def test_seated_move_entry_grace_and_auto_stand(self):
        # Player sits from 1.6m away
        ok, _ = self.mgr.request_sit(1, qpose(10.0, 0.0, 21.6), "bench_three", 1, now=10.0)
        self.assertTrue(ok)
        # During smooth entry transition (moving closer: 1.6 -> 0.8 -> 0.0), stays seated
        self.assertTrue(self.mgr.check_seated_move(1, qpose(10.0, 0.2, 20.8, flags=0), now=10.2))
        self.assertTrue(self.mgr.check_seated_move(1, qpose(10.0, 0.46, 20.0, flags=2), now=10.4))
        # Once arrived, moving 1.5m away immediately auto-stands even inside grace window
        self.assertFalse(self.mgr.check_seated_move(1, qpose(10.0, 0.0, 21.5, flags=0), now=10.5))
        # Riding / jumping / kicking immediately auto-stand
        self.assertFalse(self.mgr.check_seated_move(1, qpose(10.0, 0.46, 20.0, flags=9), now=12.0))
        self.assertFalse(self.mgr.check_seated_move(1, qpose(10.0, 0.46, 20.0, flags=1), now=12.0))
        self.assertFalse(self.mgr.check_seated_move(1, qpose(10.0, 0.46, 20.0, flags=4), now=12.0))
        # Quiet seated pose well after grace stays seated
        self.assertTrue(self.mgr.check_seated_move(1, qpose(10.0, 0.46, 20.0, flags=0), now=500.0))

    def test_rotate_y_helper(self):
        rx, ry, rz = rotate_y((1.0, 2.0, 0.0), math.pi / 2)
        self.assertAlmostEqual(rx, 0.0, places=6)
        self.assertAlmostEqual(ry, 2.0, places=6)
        self.assertAlmostEqual(rz, -1.0, places=6)


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class ClientHarness:
    """Async WS test client collecting binary poses, flags, and JSON seat events."""

    def __init__(self, ws):
        self.ws = ws
        self.uid = 0
        self.features: list = []
        self.poses: dict[int, tuple[int, int, int, int]] = {}
        self.flags: dict[int, int] = {}
        self.remote_seats: dict[int, tuple[str, int]] = {}
        self.my_seat: tuple[str, int] | None = None
        self.events: list[list] = []
        self.binary_count = 0
        self._changed = asyncio.Event()
        self._reader = asyncio.create_task(self._pump())

    async def _pump(self):
        try:
            async for data in self.ws:
                if isinstance(data, bytes):
                    assert len(data) % 11 == 0, len(data)
                    self.binary_count += len(data)
                    for uid, x, y, z, yaw, fl in struct.iter_unpack("<HhhhhB", data):
                        assert uid != self.uid
                        if x == -32768:
                            self.poses.pop(uid, None)
                            self.flags.pop(uid, None)
                        else:
                            self.poses[uid] = (x, y, z, yaw)
                            self.flags[uid] = fl
                    self._changed.set()
                else:
                    msg = json.loads(data)
                    op = msg[0]
                    if op == "self":
                        self.uid = msg[1]
                        self.features = msg[1:]
                    elif op == "sat":
                        pid, sid, slid = msg[1], msg[2], msg[3]
                        if pid == self.uid:
                            self.my_seat = (sid, slid)
                        else:
                            self.remote_seats[pid] = (sid, slid)
                        self.events.append(msg)
                    elif op == "stood":
                        pid = msg[1]
                        if pid == self.uid:
                            self.my_seat = None
                        else:
                            self.remote_seats.pop(pid, None)
                        self.events.append(msg)
                    elif op == "sit_failed":
                        self.events.append(msg)
                    self._changed.set()
        except Exception:
            pass

    async def send(self, *items):
        await self.ws.send(json.dumps(items, separators=(",", ":")))

    async def pose(self, x: float, y: float, z: float, yaw: float = 0.0, flags: int = 0, *, legacy: bool = False):
        op = "move" if legacy else "pose"
        await self.send(op, *qpose(x, y, z, yaw, flags))

    async def wait_until(self, predicate, timeout: float = 2.5, desc: str = "condition"):
        deadline = time.monotonic() + timeout
        while True:
            if predicate():
                return
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise AssertionError(f"Timed out waiting for {desc}; events={self.events[-6:]}")
            self._changed.clear()
            try:
                await asyncio.wait_for(self._changed.wait(), min(remaining, 0.2))
            except asyncio.TimeoutError:
                pass

    async def close(self):
        await self.ws.close()
        await asyncio.gather(self._reader, return_exceptions=True)


async def spawn_client(url: str, name: str, color: int = 0) -> ClientHarness:
    ws = await connect(url, origin=ORIGIN, proxy=None)
    c = ClientHarness(ws)
    await c.send("join", name, color)
    await c.wait_until(lambda: c.uid > 0, desc=f"join {name}")
    return c


async def start_server(seats_path: Path):
    port = free_port()
    proc = subprocess.Popen(
        [sys.executable, "-B", str(ONLINE_DIR / "server.py")],
        env=dict(
            os.environ,
            CAMPUS_PORT=str(port),
            CAMPUS_ORIGINS=ORIGIN,
            CAMPUS_SEATS=str(seats_path),
        ),
    )
    url = f"ws://127.0.0.1:{port}/campus/live"
    await asyncio.sleep(0.5)
    deadline = time.monotonic() + 8.0
    while True:
        if proc.poll() is not None:
            raise RuntimeError(f"Server exited prematurely with code {proc.returncode}")
        try:
            async with connect(url, origin=ORIGIN, proxy=None, open_timeout=1.0) as probe:
                await probe.close()
            break
        except (OSError, TimeoutError):
            if time.monotonic() > deadline:
                proc.terminate()
                proc.wait()
                raise RuntimeError("Server failed to start")
            await asyncio.sleep(0.15)
    return proc, url


async def run_integration_suite():
    with tempfile.TemporaryDirectory() as tmpdir:
        catalog_path = Path(tmpdir) / "seats.json"
        catalog_path.write_text(json.dumps(SAMPLE_CATALOG), encoding="utf-8")
        proc, url = await start_server(catalog_path)
        clients: list[ClientHarness] = []

        async def join(name: str, color: int = 0) -> ClientHarness:
            c = await spawn_client(url, name, color)
            clients.append(c)
            return c

        try:
            # 1. Handshake & capability flag + legacy compatibility + normal sit/stand + spoofed SITTING=16
            a = await join("alice", 0)
            b = await join("bob", 1)
            legacy = await join("legacy", 2)
            assert a.features[1] == "pose-v2" and a.features[2] == "uniform-v1" and a.features[3] == "outfit-v2"
            assert "seats-v1" in a.features[4:], a.features

            # No-pose sit rejected with invalid_state
            await a.send("sit", "bench_three", 0)
            await a.wait_until(lambda: ["sit_failed", "invalid_state"] in a.events, desc="no-pose sit_failed")

            await a.pose(9.2, 0.0, 21.0)
            await b.pose(10.0, 0.0, 21.0)
            await legacy.pose(10.8, 0.0, 21.0, legacy=True)
            await b.wait_until(lambda: a.uid in b.poses, desc="initial pose sync")

            # Spoofed client SITTING=16 (and 18=16|2) while standing MUST be stripped by server!
            await a.pose(9.2, 0.0, 21.0, flags=SITTING)
            await asyncio.sleep(0.25)
            assert b.flags.get(a.uid, 0) == 0, f"Spoofed SITTING leaked: {b.flags.get(a.uid)}"
            await a.pose(9.2, 0.0, 21.0, flags=SITTING | 2)
            await b.wait_until(lambda: b.flags.get(a.uid) == 2, desc="spoofed 18 stripped to 2")
            assert b.flags[a.uid] == 2 and not (b.flags[a.uid] & SITTING)
            await a.pose(9.2, 0.0, 21.0, flags=0)
            await b.wait_until(lambda: b.flags.get(a.uid) == 0, desc="reset laugh")

            # Normal sit -> back-to-back pose in same monotonic tick must keep SITTING=16
            await a.send("sit", "bench_three", 0)
            await a.pose(9.2, 0.46, 20.0, flags=0)
            await a.wait_until(lambda: a.my_seat == ("bench_three", 0), desc="alice sat self")
            await b.wait_until(
                lambda: b.remote_seats.get(a.uid) == ("bench_three", 0) and b.flags.get(a.uid) == SITTING,
                desc="bob sees alice sat + SITTING=16",
            )
            await legacy.wait_until(
                lambda: a.uid in legacy.flags and legacy.flags[a.uid] == 0,
                desc="legacy sees alice grounded (not jumping)",
            )

            # Already sitting rejected; duplicate stand is idempotent
            await a.send("sit", "bench_three", 1)
            await a.wait_until(lambda: ["sit_failed", "already_sitting"] in a.events, desc="already_sitting")

            # Laughing while seated -> flags == 18 (16 | 2)
            await a.pose(9.2, 0.46, 20.0, flags=2)
            await b.wait_until(lambda: b.flags.get(a.uid) == (SITTING | 2), desc="seated laugh=18")

            # Stand cleanly clears seat & SITTING flag while preserving laugh bit (18 -> 2)
            await a.send("stand")
            await a.wait_until(lambda: a.my_seat is None, desc="alice stood")
            await b.wait_until(
                lambda: a.uid not in b.remote_seats and b.flags.get(a.uid) == 2,
                desc="bob sees alice stood (SITTING cleared, laugh preserved)",
            )
            await a.pose(9.2, 0.0, 21.0, flags=0)
            await b.wait_until(lambda: b.flags.get(a.uid) == 0, desc="alice laugh cleared")
            # Duplicate/stale stand causes no crash or spurious events
            prev_events = len(b.events)
            await a.send("stand")
            await asyncio.sleep(0.15)
            assert len(b.events) == prev_events

            # 2. Multi-player 3-in-a-row, full rejection, middle stand keeps outer slots
            c = await join("carol", 3)
            d = await join("dave", 4)
            await c.pose(10.8, 0.0, 21.0)
            await d.pose(10.0, 0.0, 21.0)
            await a.send("sit", "bench_three", 0)
            await b.send("sit", "bench_three", 1)
            await c.send("sit", "bench_three", 2)
            await d.wait_until(
                lambda: (
                    d.remote_seats.get(a.uid) == ("bench_three", 0)
                    and d.remote_seats.get(b.uid) == ("bench_three", 1)
                    and d.remote_seats.get(c.uid) == ("bench_three", 2)
                ),
                desc="all 3 slots occupied",
            )

            # Full bench rejection
            await d.send("sit", "bench_three", 1)
            await d.wait_until(lambda: ["sit_failed", "full"] in d.events, desc="full bench")

            # Invalid seat, invalid slot, too far, riding state
            await d.send("sit", "nonexistent", 0)
            await d.wait_until(lambda: ["sit_failed", "invalid_seat"] in d.events, desc="invalid_seat")
            await d.send("sit", "bench_three", 99)
            await d.wait_until(lambda: ["sit_failed", "invalid_slot"] in d.events, desc="invalid_slot")
            await d.pose(10.0, 0.0, 21.0, flags=9)
            await d.send("sit", "chair_single", 0)
            await d.wait_until(lambda: ["sit_failed", "invalid_state"] in d.events, desc="riding invalid_state")
            await d.pose(10.0, 0.0, 21.0, flags=0)
            await d.send("sit", "chair_single", 0)  # chair_single is at (15, 0.45, 25) -> ~6.4m away
            await d.wait_until(lambda: ["sit_failed", "too_far"] in d.events, desc="too_far")

            # Middle player stands while outer players remain in original slots 0 and 2
            await b.send("stand")
            await d.wait_until(lambda: b.uid not in d.remote_seats, desc="middle stood")
            assert d.remote_seats[a.uid] == ("bench_three", 0)
            assert d.remote_seats[c.uid] == ("bench_three", 2)

            # Slot 0 occupied (while slot 1 is free) -> "occupied"
            await d.pose(9.2, 0.0, 21.0)
            await d.send("sit", "bench_three", 0)
            await d.wait_until(lambda: ["sit_failed", "occupied"] in d.events, desc="slot 0 occupied")

            # 3. Concurrent race on the same slot (4 clients race for chair_single slot 0)
            e = await join("erin", 5)
            f = await join("frank", 6)
            racers = [b, d, e, f]
            for r in racers:
                r.events.clear()
                await r.pose(15.0, 0.0, 25.8)
            await asyncio.sleep(0.15)
            await asyncio.gather(*(r.send("sit", "chair_single", 0) for r in racers))
            for r in racers:
                await r.wait_until(
                    lambda r=r: r.my_seat is not None or any(ev[0] == "sit_failed" for ev in r.events),
                    desc=f"race result {r.uid}",
                )
            winners = [r for r in racers if r.my_seat == ("chair_single", 0)]
            losers = [r for r in racers if r not in winners]
            assert len(winners) == 1, f"Expected exactly 1 winner, got {len(winners)}"
            assert len(losers) == 3
            for loser in losers:
                assert any(ev[0] == "sit_failed" and ev[1] in ("occupied", "full") for ev in loser.events), loser.events
            winner = winners[0]

            # 4. Move-away, teleport, and mount/ride clear seat
            # 4a. Mount/ride clears winner's seat
            await winner.pose(15.0, 0.9, 25.0, flags=9)
            await winner.wait_until(lambda: winner.my_seat is None, desc="ride auto-stand")
            await a.wait_until(
                lambda: winner.uid not in a.remote_seats and a.flags.get(winner.uid) == 9,
                desc="others see winner riding without SITTING",
            )

            # 4b. Move-away clears seat
            await winner.pose(15.0, 0.0, 25.3, flags=0)
            await winner.send("sit", "chair_single", 0)
            await winner.wait_until(lambda: winner.my_seat == ("chair_single", 0), desc="re-sit for move-away")
            await winner.pose(18.0, 0.0, 25.0, flags=0)  # 3m away
            await winner.wait_until(lambda: winner.my_seat is None, desc="move-away auto-stand")

            # 4c. Teleport clears seat
            await asyncio.sleep(0.2)  # refill walking credit after 3m step away
            await winner.pose(15.0, 0.0, 25.3, flags=0)
            await winner.send("sit", "chair_single", 0)
            await winner.wait_until(lambda: winner.my_seat == ("chair_single", 0), desc="re-sit for teleport")
            await asyncio.sleep(1.05)  # ensure outside 1s warp cooldown
            await winner.pose(80.0, 0.0, 80.0, flags=0)  # teleport ~85m away
            await winner.wait_until(lambda: winner.my_seat is None, desc="teleport auto-stand")

            # 5. Disconnect releases seat & allows immediate reuse + reconnect cleanly joins
            await e.pose(15.0, 0.0, 25.3, flags=0)
            await e.send("sit", "chair_single", 0)
            await e.wait_until(lambda: e.my_seat == ("chair_single", 0), desc="erin sits before disconnect")
            await f.wait_until(lambda: f.remote_seats.get(e.uid) == ("chair_single", 0), desc="frank sees erin sat")
            erin_uid = e.uid
            await e.close()
            clients.remove(e)
            await f.wait_until(lambda: erin_uid not in f.remote_seats, desc="disconnect releases erin seat")

            # Frank immediately reuses the freed slot
            await f.pose(15.0, 0.0, 25.3, flags=0)
            await f.send("sit", "chair_single", 0)
            await f.wait_until(lambda: f.my_seat == ("chair_single", 0), desc="frank reuses freed slot")

            # Erin reconnects cleanly (starts standing, sees frank seated)
            e2 = await join("erin", 5)
            await e2.pose(15.0, 0.0, 26.0)
            await e2.wait_until(
                lambda: e2.remote_seats.get(f.uid) == ("chair_single", 0) and e2.flags.get(f.uid) == SITTING,
                desc="reconnected erin sees frank seated",
            )
            assert e2.my_seat is None

            # 6. Late joiner sees all nearby already-seated players (alice, carol, frank)
            late = await join("latejoiner", 7)
            await late.pose(12.0, 0.0, 22.0)
            await late.wait_until(
                lambda: (
                    late.remote_seats.get(a.uid) == ("bench_three", 0)
                    and late.remote_seats.get(c.uid) == ("bench_three", 2)
                    and late.remote_seats.get(f.uid) == ("chair_single", 0)
                    and late.flags.get(a.uid) == SITTING
                    and late.flags.get(c.uid) == SITTING
                    and late.flags.get(f.uid) == SITTING
                ),
                desc="late joiner sees already-seated players + SITTING flags",
            )

            # 7. Long-idle sitting NOT cleared by 5s action timeout + 85m AOI leave & re-enter!
            # Alice laughs while seated, then goes completely idle for >5.5s (only pings).
            await a.pose(9.2, 0.46, 20.0, flags=2)
            await late.wait_until(lambda: late.flags.get(a.uid) == (SITTING | 2), desc="alice seated laugh")

            # Late joiner walks >85m away from bench_three (10, 0.46, 20) -> to (140, 0, 20) = 130m away
            await late.pose(140.0, 0.0, 20.0)
            await late.wait_until(
                lambda: a.uid not in late.remote_seats and a.uid not in late.poses,
                desc="AOI leave cleans up remote seat and retires pose",
            )

            # Keep connections alive via ping while alice stays idle past the 5s action-timeout!
            for _ in range(6):
                await asyncio.sleep(1.0)
                for cli in clients:
                    await cli.send("ping")

            # Carol (still within 85m) must see alice's laugh expired (2 cleared) while SITTING=16 stays!
            assert c.flags.get(a.uid) == SITTING, f"Long-idle SITTING cleared! flags={c.flags.get(a.uid)}"
            assert c.remote_seats.get(a.uid) == ("bench_three", 0)

            # Late joiner walks back inside 85m range of long-idle alice -> gets full sat + SITTING=16!
            await late.pose(12.0, 0.0, 22.0)
            await late.wait_until(
                lambda: late.remote_seats.get(a.uid) == ("bench_three", 0) and late.flags.get(a.uid) == SITTING,
                desc="AOI re-enter restores long-idle seated player + SITTING=16",
            )

            # Stationary room produces zero extra seat/binary traffic
            await asyncio.sleep(0.25)
            bin_mark = late.binary_count
            ev_mark = len(late.events)
            await asyncio.sleep(0.45)
            assert late.binary_count == bin_mark and len(late.events) == ev_mark, "Unexpected stationary traffic"

            # 8. >15 players in room: seat occupancy remains authoritative & synced beyond client 15-cap
            # Fill slot 1 of bench_three with d so bench_three has 3 seated players (a, d, c).
            await d.pose(10.0, 0.0, 21.0)
            await d.send("sit", "bench_three", 1)
            await d.wait_until(lambda: d.my_seat == ("bench_three", 1), desc="dave sits slot 1")

            crowd = []
            for i in range(18):
                cli = await join(f"crowd_{i:02d}", i % 8)
                crowd.append(cli)
                await cli.pose(10.0 + (i % 6) * 0.6, 0.0, 21.5 + (i // 6) * 0.6)
            assert len(clients) >= 24  # well above the 15-player render cap

            last_crowd = crowd[-1]
            await last_crowd.wait_until(
                lambda: (
                    last_crowd.remote_seats.get(a.uid) == ("bench_three", 0)
                    and last_crowd.remote_seats.get(d.uid) == ("bench_three", 1)
                    and last_crowd.remote_seats.get(c.uid) == ("bench_three", 2)
                    and last_crowd.flags.get(a.uid) == SITTING
                    and last_crowd.flags.get(d.uid) == SITTING
                    and last_crowd.flags.get(c.uid) == SITTING
                ),
                desc="24th player receives full bench occupancy and SITTING flags",
            )
            # 24th player trying to sit on full bench_three is rejected authoritatively
            await last_crowd.pose(10.0, 0.0, 20.8)
            await last_crowd.send("sit", "bench_three", 1)
            await last_crowd.wait_until(
                lambda: ["sit_failed", "full"] in last_crowd.events,
                desc="crowd player rejected on full bench",
            )
            # Seated players still hold their slots
            assert a.my_seat == ("bench_three", 0)
            assert d.my_seat == ("bench_three", 1)
            assert c.my_seat == ("bench_three", 2)

            print(
                f"PASS live WS seats: handshake, legacy masking, spoof strip, 3-slot multi, middle stand, "
                f"concurrent race, move/teleport/ride auto-stand, disconnect reuse, reconnect, late join, "
                f"long-idle timeout preservation, 85m AOI leave/re-enter, {len(clients)}-player (>15) authority"
            )
        finally:
            await asyncio.gather(*(cli.close() for cli in list(clients)), return_exceptions=True)
            proc.terminate()
            proc.wait()


async def run_real_catalog_check():
    """Verify real src/seats.json loads cleanly and supports live WS sit/stand."""
    assert DEFAULT_SEATS_PATH.is_file(), f"Missing {DEFAULT_SEATS_PATH}"

    mgr = SeatManager.from_file(DEFAULT_SEATS_PATH, missing_ok=False)
    total_slots = sum(len(s.slots) for s in mgr.seats.values())
    assert len(mgr.seats) > 0 and total_slots > 0, (len(mgr.seats), total_slots)

    # Every slot in the real catalog must fit inside server.py quantized wire bounds
    for seat in mgr.seats.values():
        for sid, slot in seat.slots.items():
            x, y, z, yaw, fl = mgr.slot_pose(seat.seat_id, sid)
            assert max(abs(x), abs(z)) <= 30000, (seat.seat_id, sid, x, z)
            assert -5000 <= y <= 10000, (seat.seat_id, sid, y)
            assert abs(yaw) <= 3142, (seat.seat_id, sid, yaw)
            assert fl == SITTING

    # Test representative seats from the real catalog (including a ring/multi-slot bench & high terrace)
    ring = next((s for s in mgr.seats.values() if len(s.slots) >= 8), None)
    multi = next((s for s in mgr.seats.values() if 2 <= len(s.slots) < 8), next(iter(mgr.seats.values())))
    proc, url = await start_server(DEFAULT_SEATS_PATH)
    clients = []
    try:
        p1 = await spawn_client(url, "campus_p1", 0)
        p2 = await spawn_client(url, "campus_p2", 1)
        clients.extend([p1, p2])
        for target in ([multi, ring] if ring else [multi]):
            slot_ids = sorted(target.slots.keys())
            s0 = target.slots[slot_ids[0]]
            # Stand ~0.6m from slot 0 (real approach distance, even for large rings)
            await p1.pose(s0.x + 0.5 * math.sin(s0.yaw), s0.y - 0.45, s0.z + 0.5 * math.cos(s0.yaw))
            await p2.pose(s0.x + 0.5 * math.sin(s0.yaw), s0.y - 0.45, s0.z + 0.5 * math.cos(s0.yaw))
            await p1.send("sit", target.seat_id, slot_ids[0])
            await p1.wait_until(lambda t=target, s=slot_ids[0]: p1.my_seat == (t.seat_id, s), desc=f"sit {target.seat_id}")
            await p2.wait_until(
                lambda t=target, s=slot_ids[0]: p2.remote_seats.get(p1.uid) == (t.seat_id, s)
                and p2.flags.get(p1.uid) == SITTING,
                desc=f"sync {target.seat_id}",
            )
            if len(slot_ids) >= 2:
                s1 = target.slots[slot_ids[1]]
                await p2.pose(s1.x + 0.5 * math.sin(s1.yaw), s1.y - 0.45, s1.z + 0.5 * math.cos(s1.yaw))
                await p2.send("sit", target.seat_id, slot_ids[1])
                await p2.wait_until(lambda t=target, s=slot_ids[1]: p2.my_seat == (t.seat_id, s), desc=f"sit2 {target.seat_id}")
                await p2.send("stand")
                await p2.wait_until(lambda: p2.my_seat is None, desc=f"stand2 {target.seat_id}")
            await p1.send("stand")
            await p1.wait_until(lambda: p1.my_seat is None, desc=f"stand1 {target.seat_id}")
            await asyncio.sleep(1.05)  # allow clean warp to next test seat
        print(
            f"PASS real src/seats.json: {len(mgr.seats)} seats, {total_slots} slots, "
            f"bounds + live WS sit/stand verified on {multi.seat_id}"
            + (f" & {ring.seat_id}" if ring else "")
        )
    finally:
        await asyncio.gather(*(c.close() for c in clients), return_exceptions=True)
        proc.terminate()
        proc.wait()


if __name__ == "__main__":
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(SeatUnitTests)
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    if not result.wasSuccessful():
        sys.exit(1)
    asyncio.run(run_integration_suite())
    asyncio.run(run_real_catalog_check())
