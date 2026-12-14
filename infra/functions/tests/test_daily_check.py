"""The daily reachability check.

An Azure Monitor log alert parses the check's log lines, so their shape is a
contract: exactly one `Daily check: {json}` line per target and run, info when
the target answered 200, warning when it did not (never error — another alert
fires on error-level logs and must not report the same outage twice).
"""
import http.server
import json
import logging
import socket
import ssl
import threading
import urllib.error

import pytest

import function_app as fa

PREFIX = "Daily check: "
KEYS = {"target", "ok", "status", "ms", "attempts", "reason"}

SITE = {"name": "site", "url": "https://figureskatingtools.example/health"}
PLATFORM = {"name": "platform", "url": "https://func.example/api/health"}
HOVTP = {"name": "hovtp", "url": "https://api.example/api/health"}


# ── helpers ───────────────────────────────────────────────────────────────────

class ScriptedFetch:
    """fetch(url) answering from a per-URL script of (status, reason) tuples;
    the last answer repeats. Records every call."""

    def __init__(self, script):
        self.script = {url: list(answers) for url, answers in script.items()}
        self.calls = []

    def __call__(self, url):
        self.calls.append(url)
        answers = self.script[url]
        answer = answers.pop(0) if len(answers) > 1 else answers[0]
        if isinstance(answer, BaseException):
            raise answer
        return answer


class Sleeps(list):
    def __call__(self, seconds):
        self.append(seconds)


def check_lines(caplog):
    """The JSON lines the alert parses: (levelno, decoded payload)."""
    lines = []
    for record in caplog.records:
        message = record.getMessage()
        if message.startswith(PREFIX + "{"):
            lines.append((record.levelno, json.loads(message[len(PREFIX):])))
    return lines


def run(targets, script, caplog):
    fetch, sleep = ScriptedFetch(script), Sleeps()
    with caplog.at_level(logging.INFO):
        results = fa._run_daily_check(targets, fetch, sleep)
    return results, fetch, sleep


# ── the run and its log lines ─────────────────────────────────────────────────

def test_every_target_passing_first_try_logs_one_info_line_each(caplog):
    results, fetch, sleep = run(
        [SITE, PLATFORM, HOVTP],
        {SITE["url"]: [(200, None)], PLATFORM["url"]: [(200, None)], HOVTP["url"]: [(200, None)]},
        caplog)

    assert fetch.calls == [SITE["url"], PLATFORM["url"], HOVTP["url"]]
    assert sleep == []
    lines = check_lines(caplog)
    assert [level for level, _ in lines] == [logging.INFO] * 3
    assert [line["target"] for _, line in lines] == ["site", "platform", "hovtp"]
    for _, line in lines:
        assert set(line) == KEYS
        assert line["ok"] is True
        assert line["status"] == 200
        assert line["attempts"] == 1
        assert line["reason"] is None
        assert isinstance(line["ms"], int) and line["ms"] >= 0
    assert [line for _, line in lines] == results


def test_the_line_is_the_exact_prefix_then_sorted_compact_json(caplog):
    run([SITE], {SITE["url"]: [(200, None)]}, caplog)

    [record] = [r for r in caplog.records if r.getMessage().startswith(PREFIX)]
    message = record.getMessage()
    assert message[:13] == "Daily check: " and message[13] == "{"
    body = json.loads(message[13:])
    assert message[13:] == json.dumps(body, sort_keys=True, separators=(",", ":"))


def test_a_cold_start_passes_on_the_second_try(caplog):
    results, fetch, sleep = run([SITE], {SITE["url"]: [(None, "timeout"), (200, None)]}, caplog)

    assert len(fetch.calls) == 2
    assert sleep == [10]
    [(level, line)] = check_lines(caplog)
    assert level == logging.INFO
    assert line == results[0]
    assert line["ok"] is True and line["attempts"] == 2
    assert line["status"] == 200 and line["reason"] is None


def test_three_failures_log_one_warning_with_the_last_reason(caplog):
    results, fetch, sleep = run(
        [SITE, PLATFORM],
        {SITE["url"]: [(503, "http_503")], PLATFORM["url"]: [(200, None)]},
        caplog)

    assert fetch.calls == [SITE["url"]] * 3 + [PLATFORM["url"]]
    assert sleep == [10, 10]
    lines = check_lines(caplog)
    assert [(level, line["target"]) for level, line in lines] == [
        (logging.WARNING, "site"), (logging.INFO, "platform")]
    failed = lines[0][1]
    assert failed == {"target": "site", "ok": False, "status": 503, "ms": failed["ms"],
                      "attempts": 3, "reason": "http_503"}
    # Never error level: the error alert must not report it a second time.
    assert not [r for r in caplog.records if r.levelno >= logging.ERROR]


def test_the_reason_of_the_last_attempt_is_kept(caplog):
    run([SITE], {SITE["url"]: [(503, "http_503"), (None, "connect"), (None, "dns")]}, caplog)

    [(_level, line)] = check_lines(caplog)
    assert line["reason"] == "dns" and line["status"] is None and line["attempts"] == 3


def test_a_fetch_that_raises_is_an_error_reason_not_a_crash(caplog):
    results, fetch, _sleep = run(
        [SITE, PLATFORM],
        {SITE["url"]: [RuntimeError("boom")], PLATFORM["url"]: [(200, None)]},
        caplog)

    assert [r["ok"] for r in results] == [False, True]
    assert results[0]["reason"] == "error" and results[0]["status"] is None


def test_ms_is_the_duration_of_the_last_attempt(caplog):
    ticks = iter([0.0, 5.0, 100.0, 100.25])
    with caplog.at_level(logging.INFO):
        [result] = fa._run_daily_check(
            [SITE], ScriptedFetch({SITE["url"]: [(None, "timeout"), (200, None)]}),
            Sleeps(), clock=lambda: next(ticks))

    assert result["ms"] == 250


def test_the_url_never_reaches_the_log(caplog):
    secret = {"name": "site", "url": "https://figureskatingtools.example/health?code=s3cr3t"}
    run([secret], {secret["url"]: [(500, "http_500")]}, caplog)

    assert all("s3cr3t" not in r.getMessage() and "example" not in r.getMessage()
               for r in caplog.records)


# ── the timer's entry point ───────────────────────────────────────────────────

def test_no_targets_logs_the_single_plain_line(monkeypatch, caplog):
    monkeypatch.delenv("DAILY_CHECK_TARGETS", raising=False)
    monkeypatch.setattr(fa, "_daily_check_fetch", lambda url: pytest.fail("fetched"))

    with caplog.at_level(logging.INFO):
        assert fa._daily_check() == []

    assert [r.getMessage() for r in caplog.records] == ["Daily check: no targets configured"]
    assert caplog.records[0].levelno == logging.INFO


def test_the_entry_point_wires_the_settings_to_the_real_fetch(monkeypatch, caplog):
    monkeypatch.setenv("DAILY_CHECK_TARGETS", json.dumps([SITE]))
    monkeypatch.setattr(fa, "_daily_check_fetch", lambda url: (200, None))
    monkeypatch.setattr(fa.time, "sleep", lambda seconds: pytest.fail("slept"))

    with caplog.at_level(logging.INFO):
        [result] = fa._daily_check()

    assert result["target"] == "site" and result["ok"] is True


def test_the_timer_never_fails_the_invocation(monkeypatch, caplog):
    def crash():
        raise RuntimeError("boom")

    monkeypatch.setattr(fa, "_daily_check", crash)
    with caplog.at_level(logging.INFO):
        _call_timer()

    [record] = [r for r in caplog.records if r.levelno >= logging.ERROR]
    # A crashed check is an error on purpose (it should alert), and it is not
    # a "Daily check: {" line the reachability alert would parse.
    assert record.getMessage() == "Daily check: unexpected error"


def _call_timer():
    """The user function behind the decorated `daily_check` (the v2 model's
    decorators leave a FunctionBuilder at module level)."""
    fa.daily_check._function.get_user_function()(None)


# ── DAILY_CHECK_TARGETS ───────────────────────────────────────────────────────

def warnings_of(caplog):
    return [r.getMessage() for r in caplog.records if r.levelno == logging.WARNING]


@pytest.mark.parametrize("value", [None, "", "   ", "[]"])
def test_unset_or_empty_settings_mean_no_targets(monkeypatch, caplog, value):
    if value is None:
        monkeypatch.delenv("DAILY_CHECK_TARGETS", raising=False)
    else:
        monkeypatch.setenv("DAILY_CHECK_TARGETS", value)

    assert fa._daily_check_targets() == []
    assert warnings_of(caplog) == []


@pytest.mark.parametrize("value", ["not json", "[{", '{"name": "site", "url": "https://x"}',
                                   '"https://x"', "42", "null"])
def test_invalid_json_or_a_non_list_ignores_the_whole_setting(monkeypatch, caplog, value):
    monkeypatch.setenv("DAILY_CHECK_TARGETS", value)

    assert fa._daily_check_targets() == []
    [warning] = warnings_of(caplog)
    assert warning.startswith("Daily check config: ")
    assert not warning.startswith(PREFIX + "{")


@pytest.mark.parametrize("entry", [
    "https://figureskatingtools.example/",
    ["site", "https://figureskatingtools.example/"],
    {"name": "site", "url": "http://figureskatingtools.example/"},
    {"name": "site", "url": "https:///no-host"},
    {"name": "site", "url": "//figureskatingtools.example/"},
    {"name": "site", "url": "figureskatingtools.example"},
    {"name": "site", "url": "https://figureskatingtools.example:99999/"},
    {"name": "site", "url": "https://figure skating.example/"},
    {"name": "site", "url": None},
    {"name": "site"},
    {"name": "Site", "url": "https://figureskatingtools.example/"},
    {"name": "site_1", "url": "https://figureskatingtools.example/"},
    {"name": "", "url": "https://figureskatingtools.example/"},
    {"name": "a" * 41, "url": "https://figureskatingtools.example/"},
    {"name": "site\n", "url": "https://figureskatingtools.example/"},
    {"name": 7, "url": "https://figureskatingtools.example/"},
    {"url": "https://figureskatingtools.example/"},
])
def test_a_bad_entry_is_skipped_and_a_good_one_kept(monkeypatch, caplog, entry):
    monkeypatch.setenv("DAILY_CHECK_TARGETS", json.dumps([entry, PLATFORM]))

    assert fa._daily_check_targets() == [PLATFORM]
    [warning] = warnings_of(caplog)
    assert warning.startswith("Daily check config: ignoring target ")
    assert not warning.startswith(PREFIX + "{")
    assert "figureskatingtools.example" not in warning


def test_a_duplicate_name_keeps_the_first(monkeypatch, caplog):
    second = {"name": "site", "url": "https://elsewhere.example/"}
    monkeypatch.setenv("DAILY_CHECK_TARGETS", json.dumps([SITE, PLATFORM, second, HOVTP]))

    assert fa._daily_check_targets() == [SITE, PLATFORM, HOVTP]
    assert warnings_of(caplog) == ["Daily check config: ignoring target 'site': duplicate name"]


def test_extra_keys_are_dropped(monkeypatch):
    monkeypatch.setenv("DAILY_CHECK_TARGETS", json.dumps([{**SITE, "note": "x"}]))

    assert fa._daily_check_targets() == [SITE]


def test_a_forty_character_name_with_digits_and_dashes_is_fine(monkeypatch):
    target = {"name": "a-1" + "b" * 37, "url": "https://figureskatingtools.example/"}
    monkeypatch.setenv("DAILY_CHECK_TARGETS", json.dumps([target]))

    assert fa._daily_check_targets() == [target]


# ── the real fetch: errors -> machine words ───────────────────────────────────

class RaisingOpener:
    def __init__(self, error):
        self.error = error
        self.requests = []

    def open(self, request, timeout=None):
        self.requests.append((request, timeout))
        raise self.error


def fetch_with(monkeypatch, error):
    opener = RaisingOpener(error)
    monkeypatch.setattr(fa, "_daily_check_opener", lambda: opener)
    return fa._daily_check_fetch(SITE["url"]), opener


def http_error(code):
    return urllib.error.HTTPError(SITE["url"], code, "status", {}, None)


@pytest.mark.parametrize("error, expected", [
    (http_error(503), (503, "http_503")),
    (http_error(404), (404, "http_404")),
    (http_error(301), (301, "redirect")),
    (http_error(302), (302, "redirect")),
    (urllib.error.URLError(socket.timeout("timed out")), (None, "timeout")),
    (urllib.error.URLError(TimeoutError()), (None, "timeout")),
    (urllib.error.URLError(ssl.SSLCertVerificationError(1, "certificate verify failed")),
     (None, "tls")),
    (urllib.error.URLError(ssl.SSLError(1, "handshake failure")), (None, "tls")),
    (urllib.error.URLError(socket.gaierror(-2, "Name or service not known")), (None, "dns")),
    (urllib.error.URLError(ConnectionRefusedError(111, "refused")), (None, "connect")),
    (urllib.error.URLError("unknown url type"), (None, "error")),
    (TimeoutError(), (None, "timeout")),
    (socket.timeout(), (None, "timeout")),
    (ssl.SSLCertVerificationError(1, "certificate verify failed"), (None, "tls")),
    (ConnectionResetError(104, "reset"), (None, "connect")),
    (ValueError("weird"), (None, "error")),
])
def test_errors_map_to_their_machine_word(monkeypatch, error, expected):
    result, _opener = fetch_with(monkeypatch, error)

    assert result == expected


def test_the_request_carries_the_user_agent_and_the_timeout(monkeypatch):
    _result, opener = fetch_with(monkeypatch, TimeoutError())

    [(request, timeout)] = opener.requests
    assert request.get_header("User-agent") == "fs-platform-daily-check"
    assert request.get_method() == "GET"
    assert timeout == 20


# The opener itself against a local plain-HTTP server (TLS cannot be served
# here; the scheme is the config parser's business, not the fetch's).

class _Handler(http.server.BaseHTTPRequestHandler):
    seen_agents = []

    def do_GET(self):
        type(self).seen_agents.append(self.headers.get("User-Agent"))
        if self.path == "/redirect":
            self.send_response(302)
            self.send_header("Location", "/ok")
            self.end_headers()
            return
        status = {"/ok": 200, "/down": 503, "/empty": 204}.get(self.path, 404)
        self.send_response(status)
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"hi")

    def log_message(self, *args):
        pass


@pytest.fixture
def local_server(monkeypatch):
    for name in ("http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY",
                 "all_proxy", "ALL_PROXY"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("no_proxy", "*")
    monkeypatch.setenv("NO_PROXY", "*")
    _Handler.seen_agents = []
    server = http.server.HTTPServer(("127.0.0.1", 0), _Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}"
    finally:
        server.shutdown()
        server.server_close()


def test_the_real_opener_reports_a_200(local_server):
    assert fa._daily_check_fetch(f"{local_server}/ok") == (200, None)
    assert _Handler.seen_agents == ["fs-platform-daily-check"]


def test_the_real_opener_refuses_to_follow_a_redirect(local_server):
    assert fa._daily_check_fetch(f"{local_server}/redirect") == (302, "redirect")
    # Only the redirect itself was requested, never its Location.
    assert len(_Handler.seen_agents) == 1


@pytest.mark.parametrize("path, expected", [
    ("/down", (503, "http_503")),
    ("/empty", (204, "http_204")),
    ("/missing", (404, "http_404")),
])
def test_the_real_opener_reports_anything_else_as_a_failure(local_server, path, expected):
    assert fa._daily_check_fetch(f"{local_server}{path}") == expected


def test_a_refused_connection_is_connect(monkeypatch):
    monkeypatch.setenv("no_proxy", "*")
    monkeypatch.setenv("NO_PROXY", "*")
    probe = socket.socket()
    probe.bind(("127.0.0.1", 0))
    port = probe.getsockname()[1]
    probe.close()  # nothing listens there now

    assert fa._daily_check_fetch(f"http://127.0.0.1:{port}/") == (None, "connect")
