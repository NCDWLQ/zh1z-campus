"""Authoritative outdoor seat catalog and occupancy management."""
from dataclasses import dataclass
import json
import math
from pathlib import Path

SITTING = 16  # Bit 4 of the 11-byte binary position record flags byte.
INVALID_SIT_FLAGS = 1 | 4 | 8  # air/jump=1, kick wind-up=4, riding=8 (laugh=2 is allowed)

DEFAULT_INTERACT_RADIUS = 1.8
RANGE_MARGIN = 0.75
VERTICAL_SIT_TOLERANCE = 2.0
MOVE_AWAY_TOLERANCE = 1.2
VERTICAL_MOVE_TOLERANCE = 1.6
ENTRY_GRACE_SECONDS = 0.8

DEFAULT_SEATS_PATH = Path(__file__).resolve().parents[1] / "src" / "seats.json"


def yaw_to_mrad(yaw_rad: float) -> int:
    """Wrap radians into (-pi, pi] and quantize to signed milliradians [-3142, 3142]."""
    wrapped = (yaw_rad + math.pi) % (2.0 * math.pi) - math.pi
    return max(-3142, min(3142, round(wrapped * 1000)))


def rotate_y(offset, yaw: float):
    """Rotate a 3D offset around +Y matching Three.js Vector3.applyAxisAngle((0,1,0), yaw)."""
    ox, oy, oz = offset
    c, s = math.cos(yaw), math.sin(yaw)
    return (ox * c + oz * s, oy, -ox * s + oz * c)


@dataclass(frozen=True)
class SeatSlot:
    seat_id: str
    slot_id: int
    x: float
    y: float
    z: float
    yaw: float  # World facing yaw in radians.


@dataclass(frozen=True)
class Seat:
    seat_id: str
    x: float
    y: float
    z: float
    seat_height: float
    yaw: float
    interact_radius: float
    slots: dict[int, SeatSlot]


@dataclass
class Occupancy:
    seat_id: str
    slot_id: int
    seated_at: float
    initial_dist: float


def parse_seats(data) -> dict[str, Seat]:
    """Parse seat catalog from either {'seats': [...]} or a raw list of seat dicts."""
    if isinstance(data, dict):
        raw_seats = data.get("seats", [])
    elif isinstance(data, list):
        raw_seats = data
    else:
        raise ValueError("Seat catalog must be a dict with 'seats' or a list")

    if not isinstance(raw_seats, list):
        raise ValueError("'seats' must be a list")

    catalog: dict[str, Seat] = {}
    for entry in raw_seats:
        if not isinstance(entry, dict):
            raise ValueError("Seat entry must be an object")
        seat_id = entry.get("id")
        if not isinstance(seat_id, str) or not seat_id:
            raise ValueError(f"Invalid seat id: {seat_id!r}")
        if seat_id in catalog:
            raise ValueError(f"Duplicate seat id: {seat_id!r}")

        pos = entry.get("position")
        if not isinstance(pos, (list, tuple)) or len(pos) != 3:
            raise ValueError(f"Seat {seat_id!r} missing valid 3D position")
        x, y, z = float(pos[0]), float(pos[1]), float(pos[2])
        seat_height = float(entry.get("seatHeight", y))
        yaw = float(entry.get("yaw", 0.0))
        interact_radius = float(entry.get("interactRadius", DEFAULT_INTERACT_RADIUS))
        if interact_radius <= 0:
            raise ValueError(f"Seat {seat_id!r} interactRadius must be positive")

        raw_slots = entry.get("slots")
        if not isinstance(raw_slots, list) or not raw_slots:
            raise ValueError(f"Seat {seat_id!r} must define at least one slot")

        slots: dict[int, SeatSlot] = {}
        for raw_slot in raw_slots:
            if not isinstance(raw_slot, dict):
                raise ValueError(f"Seat {seat_id!r} slot must be an object")
            slot_id = raw_slot.get("id")
            if type(slot_id) is not int or slot_id < 0:
                raise ValueError(f"Seat {seat_id!r} has invalid slot id: {slot_id!r}")
            if slot_id in slots:
                raise ValueError(f"Seat {seat_id!r} has duplicate slot id: {slot_id}")

            slot_pos = raw_slot.get("position")
            if slot_pos is not None:
                if not isinstance(slot_pos, (list, tuple)) or len(slot_pos) != 3:
                    raise ValueError(f"Seat {seat_id!r} slot {slot_id} has invalid position")
                sx, sy, sz = float(slot_pos[0]), float(slot_pos[1]), float(slot_pos[2])
            elif raw_slot.get("offset") is not None:
                off = raw_slot["offset"]
                if not isinstance(off, (list, tuple)) or len(off) != 3:
                    raise ValueError(f"Seat {seat_id!r} slot {slot_id} has invalid offset")
                dx, dy, dz = rotate_y((float(off[0]), float(off[1]), float(off[2])), yaw)
                sx, sy, sz = x + dx, seat_height + dy, z + dz
            else:
                sx, sy, sz = x, seat_height, z

            if raw_slot.get("yaw") is not None:
                syaw = float(raw_slot["yaw"])
            else:
                syaw = yaw + float(raw_slot.get("yawOffset", 0.0))

            slots[slot_id] = SeatSlot(seat_id, slot_id, sx, sy, sz, syaw)

        catalog[seat_id] = Seat(seat_id, x, y, z, seat_height, yaw, interact_radius, slots)

    return catalog


def load_seats(path: Path | str = DEFAULT_SEATS_PATH, *, missing_ok: bool = True) -> dict[str, Seat]:
    """Load and validate static seat definitions from a JSON file."""
    seat_path = Path(path)
    if not seat_path.is_file():
        if missing_ok:
            return {}
        raise FileNotFoundError(seat_path)
    data = json.loads(seat_path.read_text(encoding="utf-8"))
    return parse_seats(data)


class SeatManager:
    """Authoritative server-side seat occupancy tracker.

    Invariants:
    - Each player holds at most one (seat_id, slot_id).
    - Each (seat_id, slot_id) is held by at most one player.
    - slot_to_player and player_to_seat are exact inverses of each other.
    """

    def __init__(self, seats: dict[str, Seat] | None = None):
        self.seats: dict[str, Seat] = dict(seats or {})
        self.slot_to_player: dict[tuple[str, int], int] = {}
        self.player_to_seat: dict[int, tuple[str, int]] = {}
        self._occupancy: dict[int, Occupancy] = {}
        self.version: int = 0

    @classmethod
    def from_file(cls, path: Path | str = DEFAULT_SEATS_PATH, *, missing_ok: bool = True) -> "SeatManager":
        return cls(load_seats(path, missing_ok=missing_ok))

    @classmethod
    def from_data(cls, data) -> "SeatManager":
        return cls(parse_seats(data))

    def clear(self) -> None:
        if self.player_to_seat or self.slot_to_player or self._occupancy:
            self.slot_to_player.clear()
            self.player_to_seat.clear()
            self._occupancy.clear()
            self.version += 1

    def is_seated(self, player_id: int) -> bool:
        return player_id in self.player_to_seat

    def get_player_seat(self, player_id: int) -> tuple[str, int] | None:
        return self.player_to_seat.get(player_id)

    def get_slot_occupant(self, seat_id: str, slot_id: int) -> int | None:
        return self.slot_to_player.get((seat_id, slot_id))

    def get_seat_occupants(self, seat_id: str) -> dict[int, int]:
        seat = self.seats.get(seat_id)
        if not seat:
            return {}
        return {
            sid: pid
            for sid in seat.slots
            if (pid := self.slot_to_player.get((seat_id, sid))) is not None
        }

    def get_slot(self, seat_id: str, slot_id: int) -> SeatSlot | None:
        seat = self.seats.get(seat_id)
        return seat.slots.get(slot_id) if seat else None

    def slot_pose(self, seat_id: str, slot_id: int, current_flags: int = 0) -> tuple[int, int, int, int, int]:
        """Build quantized server pose tuple snapped to the seat slot with SITTING set."""
        slot = self.seats[seat_id].slots[slot_id]
        x = max(-30000, min(30000, round(slot.x * 50)))
        y = max(-5000, min(10000, round(slot.y * 50)))
        z = max(-30000, min(30000, round(slot.z * 50)))
        yaw = yaw_to_mrad(slot.yaw)
        flags = (current_flags & 2) | SITTING
        return (x, y, z, yaw, flags)

    def request_sit(
        self,
        player_id: int,
        pose: tuple,
        seat_id,
        slot_id=None,
        now: float = 0.0,
    ) -> tuple[bool, tuple[str, int] | str]:
        """Validate and atomically claim a seat slot for player_id.

        Returns (True, (seat_id, slot_id)) on success, or (False, reason) on failure.
        """
        if player_id in self.player_to_seat:
            return False, "already_sitting"

        if not pose or len(pose) != 5:
            return False, "invalid_state"
        if pose[4] & INVALID_SIT_FLAGS:
            return False, "invalid_state"

        if not isinstance(seat_id, str) or seat_id not in self.seats:
            return False, "invalid_seat"
        seat = self.seats[seat_id]

        px, py, pz = pose[0] / 50.0, pose[1] / 50.0, pose[2] / 50.0
        max_horiz = seat.interact_radius + RANGE_MARGIN

        if slot_id is None:
            in_range = []
            for sid, slot in seat.slots.items():
                dh = math.hypot(px - slot.x, pz - slot.z)
                dv = abs(py - slot.y)
                if dh <= max_horiz and dv <= VERTICAL_SIT_TOLERANCE:
                    in_range.append((dh, sid))
            if not in_range:
                return False, "too_far"
            free = [item for item in in_range if (seat_id, item[1]) not in self.slot_to_player]
            if not free:
                if all((seat_id, sid) in self.slot_to_player for sid in seat.slots):
                    return False, "full"
                return False, "occupied"
            free.sort()
            initial_dist, chosen_slot_id = free[0]
        else:
            if type(slot_id) is not int or slot_id not in seat.slots:
                return False, "invalid_slot"
            slot = seat.slots[slot_id]
            dh = math.hypot(px - slot.x, pz - slot.z)
            dv = abs(py - slot.y)
            if dh > max_horiz or dv > VERTICAL_SIT_TOLERANCE:
                return False, "too_far"
            if (seat_id, slot_id) in self.slot_to_player:
                if all((seat_id, sid) in self.slot_to_player for sid in seat.slots):
                    return False, "full"
                return False, "occupied"
            chosen_slot_id = slot_id
            initial_dist = dh

        key = (seat_id, chosen_slot_id)
        self.slot_to_player[key] = player_id
        self.player_to_seat[player_id] = key
        self._occupancy[player_id] = Occupancy(seat_id, chosen_slot_id, now, initial_dist)
        self.version += 1
        return True, key

    def stand(self, player_id: int) -> tuple[str, int] | None:
        """Release any seat occupied by player_id. Idempotent if not seated."""
        key = self.player_to_seat.pop(player_id, None)
        if key is None:
            return None
        if self.slot_to_player.get(key) == player_id:
            del self.slot_to_player[key]
        self._occupancy.pop(player_id, None)
        self.version += 1
        return key

    def check_seated_move(self, player_id: int, pose: tuple, now: float) -> bool:
        """Verify whether a pose update keeps a seated player within their slot.

        Expects pose[4] to already have any client-supplied SITTING bit stripped.
        Returns True if the player stays seated, or False if they must auto-stand.
        """
        occ = self._occupancy.get(player_id)
        if occ is None:
            return False
        if not pose or len(pose) != 5:
            return False
        x, y, z, _yaw, raw_flags = pose
        if raw_flags & INVALID_SIT_FLAGS:
            return False

        seat = self.seats[occ.seat_id]
        slot = seat.slots[occ.slot_id]
        dh = math.hypot(x / 50.0 - slot.x, z / 50.0 - slot.z)
        dv = abs(y / 50.0 - slot.y)

        if now - occ.seated_at < ENTRY_GRACE_SECONDS:
            max_dh = max(
                MOVE_AWAY_TOLERANCE,
                min(occ.initial_dist + 0.3, seat.interact_radius + RANGE_MARGIN),
            )
            max_dv = VERTICAL_SIT_TOLERANCE
            if dh <= max_dh and dv <= max_dv:
                if dh < occ.initial_dist:
                    occ.initial_dist = dh
                return True
            return False

        return dh <= MOVE_AWAY_TOLERANCE and dv <= VERTICAL_MOVE_TOLERANCE

    def check_invariants(self) -> None:
        """Assert strict 1-to-1 occupancy invariants (for tests and audits)."""
        assert len(self.slot_to_player) == len(self.player_to_seat) == len(self._occupancy), (
            len(self.slot_to_player),
            len(self.player_to_seat),
            len(self._occupancy),
        )
        for key, pid in self.slot_to_player.items():
            assert self.player_to_seat.get(pid) == key
            seat_id, slot_id = key
            assert seat_id in self.seats and slot_id in self.seats[seat_id].slots
            occ = self._occupancy[pid]
            assert occ.seat_id == seat_id and occ.slot_id == slot_id
        for pid, key in self.player_to_seat.items():
            assert self.slot_to_player.get(key) == pid
