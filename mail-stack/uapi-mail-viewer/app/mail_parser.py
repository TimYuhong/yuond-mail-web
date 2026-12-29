import email
import email.header
import email.policy
import html as html_lib
import os
import re
import stat
import threading
from collections import OrderedDict
from datetime import datetime, timedelta, timezone
from html.parser import HTMLParser
from string import ascii_letters, digits
from typing import Any

TZ_CN = timezone(timedelta(hours=8))


def decode_mime_header(val: str) -> str:
    if not val:
        return ""
    try:
        parts = email.header.decode_header(val)
        out: list[str] = []
        for part, enc in parts:
            if isinstance(part, bytes):
                try:
                    out.append(part.decode(enc or "utf-8", errors="replace"))
                except LookupError:
                    out.append(part.decode("utf-8", errors="replace"))
            else:
                out.append(str(part))
        return "".join(out)
    except Exception:
        return str(val)


def _decode_bytes(data: bytes | str, charset: str | None) -> str:
    if isinstance(data, str):
        return data
    enc = (charset or "utf-8").strip() or "utf-8"
    try:
        return data.decode(enc, errors="replace")
    except (LookupError, ValueError):
        return data.decode("utf-8", errors="replace")


def _part_text(part: Any) -> str:
    try:
        value = part.get_content()
        if isinstance(value, bytes):
            return _decode_bytes(value, part.get_content_charset())
        if isinstance(value, str):
            return value
    except Exception:
        pass
    try:
        raw = part.get_payload(decode=True)
    except Exception:
        raw = None
    if isinstance(raw, str):
        return raw
    if isinstance(raw, bytes):
        return _decode_bytes(raw, part.get_content_charset())
    return ""


def _estimate_attachment_size(part: Any) -> int:
    """Estimate decoded attachment size without decoding the whole payload."""
    try:
        payload = part.get_payload(decode=False)
    except Exception:
        return 0
    if isinstance(payload, list):
        return 0
    if isinstance(payload, bytes):
        return len(payload)
    if isinstance(payload, str):
        cte = str(part.get("Content-Transfer-Encoding") or "").strip().lower()
        if cte == "base64":
            return (len(payload) * 3) // 4
        return len(payload.encode("utf-8", errors="replace"))
    return 0


def _iter_message_parts(part: Any):
    """Yield leaf parts, never descending into message/rfc822 attachments."""
    if part.get_content_type() == "message/rfc822":
        yield part
        return
    if part.is_multipart():
        payload = part.get_payload()
        if isinstance(payload, list):
            for child in payload:
                yield from _iter_message_parts(child)
        return
    yield part


# Only uncomplicated, unfolded ASCII headers and an unencoded single text part.
# Anything ambiguous goes through the same MIME parser as multipart mail.
_SIMPLE_HEADERS = re.compile(br"(?:[!-9;-~]+:[\t -~]*\r?\n)+\r?\n")
_SIMPLE_TYPE = re.compile(
    br'text/(plain|html)(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(utf-8|us-ascii|"utf-8"|"us-ascii"))?'
)


def _simple_body(raw: bytes) -> tuple[str, str] | None:
    headers = _SIMPLE_HEADERS.match(raw, 0, 16384)
    if not headers:
        return None
    charset = "ascii"
    html = False
    seen = set()
    for line in headers[0].lower().splitlines():
        if not line.startswith(b"content-"):
            continue
        name, _, value = line.partition(b":")
        if name in seen:
            return None
        seen.add(name)
        if name == b"content-type":
            match = _SIMPLE_TYPE.fullmatch(value.strip())
            if not match:
                return None
            html = match[1] == b"html"
            if match[2] in (b"utf-8", b'"utf-8"'):
                charset = "utf-8"
        elif name != b"content-transfer-encoding" or value.strip() not in (b"7bit", b"8bit"):
            return None
    try:
        body = raw[headers.end():].decode(charset).strip()
        return (body, "") if html else ("", body)
    except UnicodeDecodeError:
        return None


def _parse_eml_file_uncached(full: str) -> tuple[str, str, list[dict[str, Any]]]:
    try:
        with open(full, "rb") as f:
            raw = f.read()
    except OSError:
        return "", "", []

    simple = _simple_body(raw)
    if simple is not None:
        return simple[0], simple[1], []

    msg = email.message_from_bytes(raw, policy=email.policy.default)
    html_parts: list[str] = []
    text_parts: list[str] = []
    attachments: list[dict[str, Any]] = []

    if msg.is_multipart() or msg.get_content_type() == "message/rfc822":
        for part in _iter_message_parts(msg):
            ctype = part.get_content_type()
            disp = str(part.get_content_disposition() or "").lower()
            fname = part.get_filename()
            if ctype == "message/rfc822" or disp == "attachment" or fname:
                attachments.append({
                    "filename": decode_mime_header(fname or "attachment"),
                    "content_type": ctype,
                    "size": _estimate_attachment_size(part),
                })
                continue
            if ctype == "text/html":
                html_parts.append(_part_text(part))
            elif ctype == "text/plain":
                text_parts.append(_part_text(part))
    else:
        ctype = msg.get_content_type()
        disp = str(msg.get_content_disposition() or "").lower()
        fname = msg.get_filename()
        if disp == "attachment" or fname or not ctype.startswith("text/"):
            attachments.append({
                "filename": decode_mime_header(fname or "attachment"),
                "content_type": ctype,
                "size": _estimate_attachment_size(msg),
            })
        elif ctype == "text/html":
            html_parts.append(_part_text(msg))
        else:
            text_parts.append(_part_text(msg))

    return "\n".join(html_parts).strip(), "\n".join(text_parts).strip(), attachments


# Bounded LRU parse cache + per-key single-flight so concurrent detail/HTML requests parse once.
EmlVersion = tuple[str, int, int, int, int, int]
MAX_CACHE_BYTES = 32 * 1024 * 1024
MAX_SINGLE_CACHE_BYTES = 2 * 1024 * 1024
_cache_lock = threading.Lock()
_cache: "OrderedDict[EmlVersion, tuple[tuple[str, str, list[dict[str, Any]]], int]]" = OrderedDict()
_cache_bytes = 0
_inflight_lock = threading.Lock()
_inflight: dict[EmlVersion, dict[str, Any]] = {}


def _estimate_result_size(result: tuple[str, str, list[dict[str, Any]]]) -> int:
    html_body, text_body, attachments = result
    size = len(html_body.encode("utf-8", errors="replace"))
    size += len(text_body.encode("utf-8", errors="replace"))
    for item in attachments:
        size += len(str(item.get("filename") or "").encode("utf-8", errors="replace"))
        size += len(str(item.get("content_type") or "").encode("utf-8", errors="replace"))
        size += 128
    return size + 128


def _cache_get(key: EmlVersion):
    with _cache_lock:
        rec = _cache.get(key)
        if rec is not None:
            _cache.move_to_end(key)
            return rec[0]
    return None


def _cache_put(key: EmlVersion, result: tuple[str, str, list[dict[str, Any]]]) -> None:
    global _cache_bytes
    size = _estimate_result_size(result)
    if size > MAX_SINGLE_CACHE_BYTES:
        return
    with _cache_lock:
        old = _cache.pop(key, None)
        if old is not None:
            _cache_bytes -= old[1]
        _cache[key] = (result, size)
        _cache_bytes += size
        while _cache_bytes > MAX_CACHE_BYTES and _cache:
            _k, (_v, v_size) = _cache.popitem(last=False)
            _cache_bytes -= v_size


def clear_parse_cache() -> None:
    """Test helper: drop all cached parse results."""
    global _cache_bytes
    with _cache_lock:
        _cache.clear()
        _cache_bytes = 0


def eml_file_version(mail_archive_dir: str, content_path: str) -> EmlVersion | None:
    """Use the same archive boundary and file identity for both caches."""
    if not content_path:
        return None
    try:
        base = os.path.realpath(mail_archive_dir)
        full = os.path.realpath(os.path.join(base, content_path.lstrip("/")))
        if not full.startswith(base + os.sep):
            return None
        st = os.stat(full)
    except (OSError, ValueError):
        return None
    if not stat.S_ISREG(st.st_mode):
        return None
    return full, st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns


def parse_eml_file(mail_archive_dir: str, content_path: str) -> tuple[str, str, list[dict[str, Any]]]:
    key = eml_file_version(mail_archive_dir, content_path)
    if key is None:
        return "", "", []

    return parse_eml_version(key)


def parse_eml_version(key: EmlVersion) -> tuple[str, str, list[dict[str, Any]]]:
    """Parse a version already resolved inside the archive boundary by eml_file_version."""
    cached = _cache_get(key)
    if cached is not None:
        return cached

    leader = False
    with _inflight_lock:
        slot = _inflight.get(key)
        if slot is None:
            slot = {"event": threading.Event(), "result": None}
            _inflight[key] = slot
            leader = True
    if not leader:
        slot["event"].wait(timeout=60.0)
        if slot["result"] is not None:
            return slot["result"]

    result: tuple[str, str, list[dict[str, Any]]] | None = None
    try:
        result = _parse_eml_file_uncached(key[0])
        return result
    finally:
        if leader:
            if result is not None:
                if any(result):
                    _cache_put(key, result)
                slot["result"] = result
            with _inflight_lock:
                if _inflight.get(key) is slot:
                    _inflight.pop(key, None)
            slot["event"].set()


# A subject hint only decides whether to read an archived message. "確認" alone
# is also common in receipts and is never enough to validate a number.
_TRADITIONAL_LABEL = (
    r"(?:(?:驗證|確認|認證|校驗|安全|動態|登入|登錄|臨時)(?:代)?碼|"
    r"(?:一次性|單次)(?:密碼|代碼)|動態密碼)"
)
_TRADITIONAL_SUBJECT_HINT_RE = re.compile(
    rf"{_TRADITIONAL_LABEL}|確認|驗證|認證|登入|登錄"
)
_TRADITIONAL_CODE_RE = re.compile(
    rf"{_TRADITIONAL_LABEL}(?:\s*(?:為|是|如下|以繼續))?[\s:：﹕「【]*"
    r"([0-9０-９]{4,8})(?![A-Za-z0-9０-９年]|[-./]\d)"
    r"|(?<![A-Za-z0-9０-９])([0-9０-９]{4,8})\s*(?:是|為)\s*(?:您|你)的"
    rf"(?:登入|登錄|電子郵件)?{_TRADITIONAL_LABEL}"
)
_ASCII_DIGITS = str.maketrans("０１２３４５６７８９", "0123456789")


def has_traditional_otp_hint(subject: str) -> bool:
    return bool(_TRADITIONAL_SUBJECT_HINT_RE.search(subject))


_OTP_SUBJECT_RE = re.compile(
    r"(?:验证码|校验码|动态码|安全码|登录代码|登录码|临时代码|确认码|一次性(?:密码|代码)|"
    r"verification\s*code|verify\s+(?:your|this|email|account)|passcode|one[-\s]?time|"
    r"security\s*code|login\s*code|sign[-\s]?in\s*code|confirm(?:ation)?\s*code|"
    r"auth(?:entication)?\s*code|\botp\b|\bpin\b|\bcode\b|代码)",
    re.I,
)
_OTP_BODY_CUE_RE = re.compile(
    r"(?:验证码|校验码|动态码|安全码|登录代码|登录码|临时代码|确认码|临时验证码|一次性(?:密码|代码)|"
    r"输入此.*码|有效期|分钟内有效|请勿泄露|"
    r"verification\s*code|verify\s+(?:your|this|email|account)|passcode|one[-\s]?time|"
    r"security\s*code|login\s*code|sign[-\s]?in\s*code|confirm(?:ation)?\s*code|"
    r"auth(?:entication)?\s*code|\botp\b|\bpin\b|"
    r"(?:enter|use|type|input)\s+(?:(?:this|the|your)\s*)?(?:temporary\s+|login\s+|sign[-\s]?in\s+|verification\s+)?code|"
    r"code\s*(?:is|:|：))",
    re.I,
)
_NON_OTP_SUBJECT_RE = re.compile(
    r"(?:new\s+sign[-\s]?in|welcome\s+to|create\s+your\s+.*\s+profile|"
    r"settings?\s+have\s+been|已邀请你使用|invoice|receipt|billing|newsletter|"
    r"password\s+(?:changed|updated)|(?:secure|magic|sign[-\s]?in|login)\s+link\b|新登录|欢迎使用|账单|订阅)",
    re.I,
)
# A login link can expire and still contain no code. Strip only address-qualified
# numbers before matching labels or recovering a different code from the body.
_POSTAL_NUMBER_RE = re.compile(
    r"\b(?:PMB|P\.?\s*O\.?\s*Box|ZIP(?:\s+code)?|postal\s+code)(?:\s*[:#-])?\s*\d{4,8}(?:-\d{4})?\b"
    r"|,\s*(?-i:[A-Z]{2})\s+\d{5}(?:-\d{4})?\b",
    re.I,
)
_URL_RE = re.compile(r"(?:https?://|mailto:|www\.)[^\s<>\"'()]+", re.I)
# Consume a whole non-address run on failure instead of retrying every suffix.
# A new address can still begin immediately after the previous match.
_EMAIL_OR_WORD_RE = re.compile(r"[A-Za-z0-9._%+-]+(@[A-Za-z0-9.-]+\.[A-Za-z]{2,})?")
_HTML_COMMENT_RE = re.compile(r"<!--.*?-->", re.S)
_HTML_HIDDEN_RE = re.compile(r"<(style|script|head|title)[^>]*>.*?</\1>", re.I | re.S)
_HTML_TAG_RE = re.compile(r"<[^>]+>")
_ASCII_ALNUM = ascii_letters + digits
_MONTH_NAME_PAT = (
    r"(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|"
    r"Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)"
)
_DATE_OR_COPYRIGHT_RES = (
    re.compile(r"\b(?:19|20)\d{2}[-/.]\d{1,2}[-/.]\d{1,2}(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?\b"),
    re.compile(rf"\b{_MONTH_NAME_PAT}\.?\s+\d{{1,2}}(?:st|nd|rd|th)?,?\s+(?:19|20)\d{{2}}\b", re.I),
    re.compile(rf"\b\d{{1,2}}(?:st|nd|rd|th)?\s+{_MONTH_NAME_PAT}\.?,?\s+(?:19|20)\d{{2}}\b", re.I),
    re.compile(r"(?:19|20)\d{2}\s*年"),
    re.compile(r"(?:©|&copy;|copyright)\s*(?:\d{4}\s*[-–]\s*)?(?:19|20)\d{2}\b", re.I),
)


def _strip_html_to_visible_text(html_body: str) -> str:
    s = html_body or ""
    if "<!--" in s:
        s = _HTML_COMMENT_RE.sub(" ", s)
    if "</" in s:
        s = _HTML_HIDDEN_RE.sub(" ", s)
    if "<" in s:
        s = _HTML_TAG_RE.sub(" ", s)
    return html_lib.unescape(s) if "&" in s else s


def _extract_visible_corpus(subject: str, text_body: str, html_body: str) -> str:
    parts: list[str] = []
    if subject:
        parts.append(subject)
    if text_body:
        parts.append(text_body)
    if html_body:
        parts.append(_strip_html_to_visible_text(html_body))
    joined = "\n".join(parts)
    if ":" in joined or "." in joined:
        joined = _URL_RE.sub(" ", joined)
    if "@" in joined:
        joined = _EMAIL_OR_WORD_RE.sub(lambda m: " " if m[1] else m[0], joined)
    return joined


def _mask_dates_and_copyright(text: str) -> str:
    if "19" not in text and "20" not in text:
        return text
    out = text
    for pat in _DATE_OR_COPYRIGHT_RES:
        out = pat.sub(" ", out)
    return out


def _recover_otp_from_corpus(clean_corpus: str) -> str:
    m = re.search(
        r"(?:验证码|校验码|动态码|安全码|登录代码|登录码|verification\s*code|"
        r"one[-\s]?time\s*(?:code|password|passcode)|passcode|otp|pin|code)"
        r"[^\d]{0,30}(\d{4,8})\b",
        clean_corpus,
        re.I,
    )
    return m.group(1) if m else ""


def _has_otp_token(text: str, otp: str) -> bool:
    """Check the original ASCII token boundaries without compiling each new OTP."""
    start = text.find(otp)
    while start >= 0:
        end = start + len(otp)
        if (start == 0 or text[start - 1] not in _ASCII_ALNUM) and (
            end == len(text) or text[end] not in _ASCII_ALNUM
        ):
            return True
        start = text.find(otp, start + 1)
    return False


def clean_otp(raw_otp: str, subject: str = "", text_body: str = "", html_body: str = "") -> str:
    otp = (raw_otp or "").strip()
    subj = subject or ""
    if not otp and "碼" not in subj and "碼" not in (text_body or ""):
        if not html_body or ("碼" not in html_body and "&" not in html_body):
            return ""

    # The upstream parser can omit a Traditional Chinese code or pick a footer
    # number. Only recover an explicitly labelled value in visible text.
    corpus = _extract_visible_corpus(subj, text_body, html_body)
    if not otp and "碼" not in corpus:
        return ""
    clean_corpus = _POSTAL_NUMBER_RE.sub(" ", _mask_dates_and_copyright(corpus))
    if "碼" in clean_corpus:
        match = _TRADITIONAL_CODE_RE.search(clean_corpus)
        if match:
            return (match.group(1) or match.group(2)).translate(_ASCII_DIGITS)
    if not otp:
        return ""

    has_body = bool((text_body or "").strip() or (html_body or "").strip())
    is_year = bool(re.fullmatch(r"(?:19\d{2}|20[0-3]\d)", otp))

    # Fallback mode when .eml body is unavailable (e.g., pruned archive or unit test without body).
    if not has_body:
        if is_year:
            otp_context = re.compile(
                r"(?:验证码|校验码|动态码|登录代码|verification\s*code|one[-\s]*time\s*code|passcode|otp|pin|code)"
                r"[^\d]{0,20}" + re.escape(otp) + r"\b",
                re.I,
            )
            if otp_context.search(subj):
                return otp
            return ""
        if _NON_OTP_SUBJECT_RE.search(subj) and not _OTP_SUBJECT_RE.search(subj):
            return ""
        return otp

    # Only trust the subject after processing both bodies and any Traditional
    # Chinese override. A visible non-year token plus a positive cue is sufficient.
    if otp.isdecimal() and otp not in clean_corpus:
        return _recover_otp_from_corpus(clean_corpus)
    has_token = _has_otp_token(clean_corpus, otp)
    if has_token and not is_year and (_OTP_SUBJECT_RE.search(subj) or _OTP_BODY_CUE_RE.search(clean_corpus)):
        return otp

    # An explicit label can also validate a year or an unseparated code.
    adjacent_re = re.compile(
        r"(?:验证码|校验码|动态码|安全码|登录代码|登录码|verification\s*code|"
        r"one[-\s]*time\s*(?:code|password|passcode)|passcode|otp|pin|code)"
        r"[^\d]{0,24}" + re.escape(otp) + r"(?![A-Za-z0-9])",
        re.I,
    )
    if adjacent_re.search(clean_corpus):
        return otp

    if not has_token or is_year:
        return _recover_otp_from_corpus(clean_corpus)
    return ""


def format_ts(ts: Any) -> str:
    if not ts:
        return ""
    try:
        n = int(ts)
        if n > 10**15:
            n //= 1_000_000_000
        elif n > 10**12:
            n //= 1_000
        return datetime.fromtimestamp(n, tz=TZ_CN).strftime("%Y-%m-%d %H:%M:%S")
    except Exception:
        return str(ts)


_DANGEROUS_TAGS = {"script", "iframe", "object", "embed", "applet", "base", "meta", "form"}
_VOID_DANGEROUS_TAGS = {"embed", "base", "meta"}
_VOID_TAGS = {
    "area", "base", "br", "col", "embed", "hr", "img", "input",
    "link", "meta", "param", "source", "track", "wbr",
}
_URL_ATTRS = {
    "href", "src", "action", "formaction", "xlink:href",
    "poster", "background", "cite", "longdesc", "profile",
}


def _has_dangerous_url(value: str) -> bool:
    compact = re.sub(r"[\x00-\x20\x7f]+", "", value or "").lower()
    if compact.startswith(("javascript:", "vbscript:", "data:text/html", "data:application/xhtml")):
        return True
    if compact.startswith("data:") and not compact.startswith("data:image/"):
        return True
    return False


class _EmailHtmlSanitizer(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=False)
        self._out: list[str] = []
        self._skip_stack: list[str] = []

    def _sanitize_attrs(
        self,
        tag: str,
        attrs: list[tuple[str, str | None]],
    ) -> list[tuple[str, str | None]]:
        clean: list[tuple[str, str | None]] = []
        for raw_name, value in attrs:
            name = str(raw_name or "").strip().lower()
            if not name:
                continue
            if name.startswith("on") or name == "srcdoc":
                continue
            if tag == "a" and name in ("target", "rel"):
                continue
            if name in _URL_ATTRS and value is not None and _has_dangerous_url(str(value)):
                continue
            clean.append((name, value))
        if tag == "a":
            clean.append(("target", "_blank"))
            clean.append(("rel", "noopener noreferrer"))
        return clean

    def _format_tag(self, tag: str, attrs: list[tuple[str, str | None]], self_closing: bool) -> str:
        parts = [f"<{tag}"]
        for name, value in attrs:
            if value is None:
                parts.append(f" {name}")
            else:
                parts.append(f' {name}="{html_lib.escape(str(value), quote=True)}"')
        if self_closing:
            parts.append(" />")
        else:
            parts.append(">")
        return "".join(parts)

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        if self._skip_stack:
            if t in _DANGEROUS_TAGS and t not in _VOID_DANGEROUS_TAGS and t == self._skip_stack[-1]:
                self._skip_stack.append(t)
            return
        if t in _DANGEROUS_TAGS:
            if t not in _VOID_DANGEROUS_TAGS:
                self._skip_stack.append(t)
            return
        self._out.append(self._format_tag(t, self._sanitize_attrs(t, attrs), False))

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        if self._skip_stack or t in _DANGEROUS_TAGS:
            return
        self._out.append(self._format_tag(t, self._sanitize_attrs(t, attrs), True))

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if self._skip_stack:
            if t in self._skip_stack:
                while self._skip_stack:
                    popped = self._skip_stack.pop()
                    if popped == t:
                        break
            return
        if t in _DANGEROUS_TAGS or t in _VOID_TAGS:
            return
        self._out.append(f"</{t}>")

    def handle_data(self, data: str) -> None:
        if self._skip_stack:
            return
        self._out.append(data)

    def handle_entityref(self, name: str) -> None:
        if self._skip_stack:
            return
        self._out.append(f"&{name};")

    def handle_charref(self, name: str) -> None:
        if self._skip_stack:
            return
        self._out.append(f"&#{name};")

    def handle_comment(self, data: str) -> None:
        return

    def handle_decl(self, decl: str) -> None:
        return

    def handle_pi(self, data: str) -> None:
        return

    def unknown_decl(self, data: str) -> None:
        return

    def result(self) -> str:
        return "".join(self._out)


def sanitize_email_html(html_body: str) -> str:
    parser = _EmailHtmlSanitizer()
    try:
        parser.feed(html_body or "")
        parser.close()
    except Exception:
        return html_lib.escape(html_body or "")
    return parser.result()


def build_safe_html_document(html_body: str, text_body: str) -> str:
    if html_body:
        safe_html = sanitize_email_html(html_body)
        head_prefix = '<meta charset="utf-8"><base target="_blank">'
        if re.search(r"<head[\s>]", safe_html, re.I):
            return re.sub(
                r"(<head[^>]*>)",
                lambda m: m.group(1) + head_prefix,
                safe_html,
                count=1,
                flags=re.I,
            )
        return (
            '<!doctype html><html><head>' + head_prefix +
            '<style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;padding:16px;color:#111827;line-height:1.6;margin:0;}img{max-width:100%;height:auto;}</style>'
            '</head><body>' + safe_html + '</body></html>'
        )
    esc = html_lib.escape(text_body or "(此邮件正文已淘汰或为空)")
    return (
        '<!doctype html><html><head><meta charset="utf-8">'
        '<style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;white-space:pre-wrap;padding:18px;font-size:14px;line-height:1.7;color:#111827;margin:0;}</style>'
        '</head><body>' + esc + '</body></html>'
    )


def format_address_list(items: list[Any]) -> str:
    parts: list[str] = []
    for x in items:
        if isinstance(x, dict):
            name = x.get("name")
            addr = x.get("email", "")
            parts.append(f"{name} <{addr}>" if name else addr)
        else:
            parts.append(str(x))
    return ", ".join(p for p in parts if p)
