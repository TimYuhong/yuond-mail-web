"""Domain validation, pure-Python DNS MX lookup and host-helper Unix socket client."""

import json
import os
import re
import socket
import struct

DOMAIN_RE = re.compile(r"^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$")
RELAY_LOCAL_PART_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{1,31}$")
RESERVED_RELAY_LOCAL_PARTS = frozenset({
    "inbox",
    "postmaster",
    "root",
    "abuse",
    "mailer-daemon",
})

DNS_SERVERS = ("1.1.1.1", "8.8.8.8")
DNS_PORT = 53
DNS_TYPE_MX = 15
DNS_CLASS_IN = 1
MAX_HELPER_RESPONSE_BYTES = 65536


def validate_domain(raw: str) -> str:
    """Normalize (whitespace/lowercase/leading @/edge dots) and strictly validate."""
    if not isinstance(raw, str):
        raise ValueError("domain must be a string")
    d = raw.strip().lower()
    if d.startswith("@"):
        d = d[1:]
    d = d.strip(".")
    if not d or len(d) > 253 or not DOMAIN_RE.match(d):
        raise ValueError("invalid domain")
    if any(len(label) > 63 for label in d.split(".")):
        raise ValueError("invalid domain: label exceeds 63 bytes")
    return d


def validate_relay_local_part(raw: str) -> str:
    """Normalize (strip/lowercase) and strictly validate a Maddy relay mailbox local-part."""
    if not isinstance(raw, str):
        raise ValueError("local_part must be a string")
    lp = raw.strip().lower()
    if not lp or not RELAY_LOCAL_PART_RE.fullmatch(lp):
        raise ValueError("invalid local_part")
    if ".." in lp or lp.endswith("."):
        raise ValueError("invalid local_part")
    if lp in RESERVED_RELAY_LOCAL_PARTS:
        raise ValueError(f"reserved local_part: {lp}")
    return lp


def build_mx_query(domain: str, txid: int) -> bytes:
    header = struct.pack("!HHHHHH", txid & 0xFFFF, 0x0100, 1, 0, 0, 0)
    qname = b"".join(
        bytes([len(label)]) + label.encode("ascii") for label in domain.split(".")
    ) + b"\x00"
    return header + qname + struct.pack("!HH", DNS_TYPE_MX, DNS_CLASS_IN)


def _read_name(data: bytes, offset: int) -> tuple[str, int]:
    """Read a (possibly compressed) DNS name; return (name, next_offset)."""
    labels: list[str] = []
    jumped = False
    end = offset
    jumps = 0
    while True:
        if offset >= len(data):
            raise ValueError("truncated DNS name")
        length = data[offset]
        if length == 0:
            if not jumped:
                end = offset + 1
            break
        if length & 0xC0 == 0xC0:
            if offset + 1 >= len(data):
                raise ValueError("truncated DNS pointer")
            pointer = ((length & 0x3F) << 8) | data[offset + 1]
            if not jumped:
                end = offset + 2
            offset = pointer
            jumped = True
            jumps += 1
            if jumps > 64:
                raise ValueError("DNS compression loop")
            continue
        offset += 1
        labels.append(data[offset:offset + length].decode("ascii", errors="replace"))
        offset += length
        if not jumped:
            end = offset
    return ".".join(labels), end


def parse_mx_response(data: bytes) -> list[dict]:
    """Parse an RFC1035 DNS response and return MX records sorted by priority."""
    if len(data) < 12:
        raise ValueError("short DNS response")
    _txid, flags, qdcount, ancount, _nscount, _arcount = struct.unpack("!HHHHHH", data[:12])
    if not flags & 0x8000:
        raise ValueError("not a DNS response")
    offset = 12
    for _ in range(qdcount):
        _, offset = _read_name(data, offset)
        offset += 4  # QTYPE + QCLASS
    records: list[dict] = []
    for _ in range(ancount):
        _, offset = _read_name(data, offset)
        if offset + 10 > len(data):
            raise ValueError("truncated DNS answer")
        rtype, rclass, _ttl, rdlength = struct.unpack("!HHIH", data[offset:offset + 10])
        offset += 10
        rdata_offset = offset
        offset += rdlength
        if rtype != DNS_TYPE_MX or rclass != DNS_CLASS_IN:
            continue
        if rdlength < 3:
            continue
        priority = struct.unpack("!H", data[rdata_offset:rdata_offset + 2])[0]
        exchange, _ = _read_name(data, rdata_offset + 2)
        records.append({"priority": int(priority), "exchange": exchange})
    records.sort(key=lambda r: (r["priority"], r["exchange"]))
    return records


def build_mx_result(domain: str, expected_host: str, records: list[dict], error: str = "") -> dict:
    expected = expected_host.strip().lower().rstrip(".")
    matched = [
        r for r in records
        if str(r.get("exchange") or "").rstrip(".").lower() == expected
    ]
    if error:
        mx_status = "dns_error"
        mx_ok = False
    elif not records:
        mx_status = "no_mx"
        mx_ok = False
    elif not matched:
        mx_status = "no_mx"
        mx_ok = False
    else:
        min_priority = min(int(r.get("priority") or 0) for r in records)
        lowest = [r for r in records if int(r.get("priority") or 0) == min_priority]
        matched_lowest = any(
            str(r.get("exchange") or "").rstrip(".").lower() == expected
            for r in lowest
        )
        if not matched_lowest:
            mx_status = "backup_only"
            mx_ok = False
        elif len(lowest) > 1:
            mx_status = "shared_priority"
            mx_ok = True
        else:
            mx_status = "primary_ok"
            mx_ok = True
    return {
        "domain": domain,
        "expected": expected_host,
        "records": records,
        "mx_ok": mx_ok,
        "mx_status": mx_status,
        "error": error,
    }


def _query_mx_once(domain: str, server: str, timeout: float, txid: int) -> list[dict]:
    query = build_mx_query(domain, txid)
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.settimeout(timeout)
        sock.sendto(query, (server, DNS_PORT))
        while True:
            data, _addr = sock.recvfrom(4096)
            if len(data) >= 2 and struct.unpack("!H", data[:2])[0] != (txid & 0xFFFF):
                continue
            records = parse_mx_response(data)
            flags = struct.unpack("!H", data[2:4])[0]
            rcode = flags & 0x000F
            if rcode == 3:  # NXDOMAIN
                return []
            if rcode != 0:
                raise RuntimeError(f"DNS rcode {rcode}")
            return records
    finally:
        sock.close()


def check_mx_records(
    domain: str,
    expected_host: str = "mail.example.org",
    timeout: float = 4.0,
    servers: tuple[str, ...] = DNS_SERVERS,
) -> dict:
    domain = validate_domain(domain)
    last_error = ""
    for server in servers:
        try:
            txid = int.from_bytes(os.urandom(2), "big")
            records = _query_mx_once(domain, server, timeout, txid)
            return build_mx_result(domain, expected_host, records)
        except Exception as exc:
            last_error = str(exc)
    return build_mx_result(domain, expected_host, [], error=last_error or "MX query failed")


def call_maddy_helper(socket_path: str, payload: dict, timeout: float = 35.0) -> dict:
    """Send one JSON line to the host helper over a Unix socket and read one JSON line back."""
    conn = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        conn.settimeout(timeout)
        conn.connect(socket_path)
        conn.sendall((json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8"))
        buf = b""
        while b"\n" not in buf and len(buf) <= MAX_HELPER_RESPONSE_BYTES:
            chunk = conn.recv(4096)
            if not chunk:
                break
            buf += chunk
    finally:
        conn.close()
    if not buf:
        raise RuntimeError("empty response from maddy helper")
    return json.loads(buf.split(b"\n", 1)[0].decode("utf-8"))


def provision_relay_mailbox(
    socket_path: str,
    local_part: str,
    domain: str,
    timeout: float = 65.0,
) -> dict:
    """Provision an isolated Maddy relay mailbox via the restricted host helper."""
    norm_local = validate_relay_local_part(local_part)
    norm_domain = validate_domain(domain)
    return call_maddy_helper(
        socket_path,
        {
            "action": "provision_relay_mailbox",
            "local_part": norm_local,
            "domain": norm_domain,
        },
        timeout=timeout,
    )
