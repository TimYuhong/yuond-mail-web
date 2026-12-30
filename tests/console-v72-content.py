"""Replay synthetic parser fixtures for TestLegacyViewerSamples. No app lifespan."""

import base64
import inspect
import json
from pathlib import Path
import sys
import tempfile
import unittest

viewer = Path(__file__).resolve().parents[1] / "tests/.v76-reference/mail-stack/uapi-mail-viewer"
sys.path[:0] = [str(viewer), str(viewer / "tests")]
from app import mail_parser

samples = {"otp": [], "docs": [], "mime": []}


def capture(name, group):
    original = getattr(mail_parser, name)
    signature = inspect.signature(original)

    def record(*args, **kwargs):
        call = signature.bind(*args, **kwargs)
        call.apply_defaults()
        result = original(*args, **kwargs)
        if group == "mime":
            path = Path(call.args[0])
            if path.is_file():
                sample = dict(
                    data=base64.b64encode(path.read_bytes()).decode("ascii"),
                    html=result[0],
                    text=result[1],
                    attachments=result[2],
                )
                if sample not in samples[group]:
                    samples[group].append(sample)
        else:
            samples[group].append([*call.args, result])
        return result

    setattr(mail_parser, name, record)


# Install the recording wrappers before tests import the functions by name.
capture("clean_otp", "otp")
capture("build_safe_html_document", "docs")
capture("_parse_eml_file_uncached", "mime")
import test_db_and_parser
import test_otp_pipeline

suite = unittest.TestSuite()
for case in (
    test_db_and_parser.HtmlSanitizerTests,
    test_db_and_parser.CleanOtpTests,
    test_db_and_parser.MimeParsingTests,
):
    suite.addTests(unittest.defaultTestLoader.loadTestsFromTestCase(case))
suite.addTests(unittest.defaultTestLoader.loadTestsFromModule(test_otp_pipeline))
if not unittest.TextTestRunner().run(suite).wasSuccessful():
    raise SystemExit(1)
with tempfile.TemporaryDirectory() as directory:
    path = Path(directory) / "no-headers.eml"
    for payload in ("未声明编码".encode(), b"Hello without headers", b"Code 012345\r\n<em>text</em>"):
        path.write_bytes(payload)
        mail_parser._parse_eml_file_uncached(str(path))
json.dump(samples, sys.stdout)
