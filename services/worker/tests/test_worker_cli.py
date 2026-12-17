import re

import pytest
from fakes import FakeFetcher, info, make_deps, talk
from tubelore_worker import cli
from typer.testing import CliRunner

runner = CliRunner()
UUID = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"


@pytest.fixture
def invoke(conn, db_url, monkeypatch):
    deps = make_deps(fetcher=FakeFetcher({"vid00000001": info()}, {"http://x/vid00000001": talk()}))
    monkeypatch.setattr(cli, "build_deps", lambda: deps)

    def _invoke(*args):
        return runner.invoke(cli.app, ["--database-url", db_url, *args])

    return _invoke


def test_workspace_create_and_list(invoke):
    created = invoke("workspace", "create", "Main")
    assert created.exit_code == 0
    wid = created.stdout.strip()
    assert re.fullmatch(UUID, wid)
    listed = invoke("workspace", "list")
    assert listed.exit_code == 0
    assert listed.stdout.splitlines() == [f"{wid}\tMain"]


def test_source_add_prints_id_and_kind_and_is_idempotent(invoke, conn):
    wid = invoke("workspace", "create", "Main").stdout.strip()
    first = invoke("source", "add", wid, "@Tom.Bidgood")
    assert first.exit_code == 0
    assert re.fullmatch(rf"{UUID}\tchannel", first.stdout.strip())
    assert (
        invoke("source", "add", wid, "https://www.youtube.com/@Tom.Bidgood").stdout == first.stdout
    )
    assert conn.execute("select count(*) from sources").fetchone()[0] == 1
    assert conn.execute("select count(*) from jobs").fetchone()[0] == 1


def test_source_add_rejects_bad_ref_and_unknown_workspace(invoke, conn):
    wid = invoke("workspace", "create", "Main").stdout.strip()
    bad = invoke("source", "add", wid, "nonsense ref")
    assert bad.exit_code == 2
    assert "unrecognized" in bad.stderr
    missing = invoke("source", "add", "00000000-0000-0000-0000-000000000000", "@x")
    assert missing.exit_code == 1
    assert "workspace not found" in missing.stderr
    assert conn.execute("select count(*) from sources").fetchone()[0] == 0


def test_run_once_then_status(invoke):
    wid = invoke("workspace", "create", "Main").stdout.strip()
    invoke("source", "add", wid, "vid00000001")
    ran = invoke("run", "--once")
    assert ran.exit_code == 0
    assert "processed 2 jobs" in ran.stdout
    status = invoke("status", wid)
    assert status.exit_code == 0
    lines = status.stdout.splitlines()
    assert "indexed\t1" in lines and "failed\t0" in lines
    assert re.fullmatch(r"chunks\t[1-9]\d*", lines[-1])


def test_run_respects_max_jobs_and_kinds(invoke):
    wid = invoke("workspace", "create", "Main").stdout.strip()
    invoke("source", "add", wid, "vid00000001")
    assert "processed 0 jobs" in invoke("run", "--once", "--kinds", "ingest_video").stdout
    assert "processed 1 jobs" in invoke("run", "--once", "--max-jobs", "1").stdout


def test_status_unknown_workspace(invoke):
    res = invoke("status", "00000000-0000-0000-0000-000000000000")
    assert res.exit_code == 1
    assert "workspace not found" in res.stderr


def test_help_lists_commands():
    res = runner.invoke(cli.app, ["--help"])
    assert res.exit_code == 0
    for word in ("workspace", "source", "run", "status"):
        assert word in res.stdout


def _seed_chunk(conn, text="hola mundo", vector_text="otra cosa"):
    from tubelore_core.embeddings import FakeEmbedder

    vid = conn.execute("insert into videos (youtube_id) values ('vx') returning id").fetchone()[0]
    conn.execute(
        "insert into chunks (video_id, ord, start_s, end_s, text, segments, language, embedding) "
        "values (%s, 0, 0, 1, %s, '[]', 'es', %s)",
        (vid, text, FakeEmbedder(768).embed_documents([vector_text])[0]),
    )


def test_run_refuses_when_index_uses_another_embedding_model(invoke, conn):
    from tubelore_core.embeddings import record_embedding_model

    record_embedding_model(conn, "some/other-model")
    _seed_chunk(conn)
    result = invoke("run", "--once")
    assert result.exit_code == 1
    assert "reindex" in result.stderr
    assert conn.execute("select count(*) from jobs where state = 'running'").fetchone()[0] == 0


def test_reindex_reembeds_every_chunk_and_records_model(invoke, conn):
    from tubelore_core.config import get_settings
    from tubelore_core.embeddings import FakeEmbedder, record_embedding_model

    record_embedding_model(conn, "some/other-model")
    _seed_chunk(conn, text="hola mundo")
    result = invoke("reindex")
    assert result.exit_code == 0
    assert "reindexed 1 chunks" in result.stdout
    stored = conn.execute("select embedding::text from chunks").fetchone()[0]
    expected = FakeEmbedder(768).embed_documents(["hola mundo"])[0]
    got = [float(x) for x in stored.strip("[]").split(",")]
    assert max(abs(a - b) for a, b in zip(got, expected, strict=True)) < 1e-5
    meta = conn.execute("select value from app_meta where key = 'embedding_model'").fetchone()
    assert meta == (get_settings().embedding_model,)


def _user(conn, email, name="Ana"):
    return str(
        conn.execute(
            "insert into users (name, email) values (%s, %s) returning id", (name, email)
        ).fetchone()[0]
    )


def _owner(conn, wid):
    owner = conn.execute("select owner_id from workspaces where id = %s", (wid,)).fetchone()[0]
    return str(owner) if owner else None


def test_invite_add_normalizes_and_is_idempotent(invoke, conn):
    first = invoke("invite", "add", "  Ana@Example.COM ")
    assert first.exit_code == 0
    assert first.stdout == "invited ana@example.com\n"
    again = invoke("invite", "add", "ana@example.com")
    assert again.exit_code == 0
    assert again.stdout == "invited ana@example.com\n"
    assert conn.execute("select email from invites").fetchall() == [("ana@example.com",)]


@pytest.mark.parametrize("bad", ["", "   ", "no-at-sign"])
@pytest.mark.parametrize("command", ["add", "remove"])
def test_invite_rejects_invalid_email(invoke, conn, command, bad):
    invoke("invite", "add", "keep@example.com")
    res = invoke("invite", command, bad)
    assert res.exit_code == 2
    assert res.stdout == ""
    assert res.stderr == "error: invalid email: expected an address like name@example.com\n"
    assert conn.execute("select email from invites").fetchall() == [("keep@example.com",)]


def test_invite_list_sorted(invoke):
    assert invoke("invite", "list").stdout == ""
    invoke("invite", "add", "b@example.com")
    invoke("invite", "add", "a@example.com")
    listed = invoke("invite", "list")
    assert listed.exit_code == 0
    assert listed.stdout == "a@example.com\nb@example.com\n"


def test_invite_remove_keeps_existing_user(invoke, conn):
    invoke("invite", "add", "ana@example.com")
    uid = _user(conn, "ana@example.com")
    res = invoke("invite", "remove", " ANA@example.com")
    assert res.exit_code == 0
    assert res.stdout == "removed invite ana@example.com\n"
    assert conn.execute("select count(*) from invites").fetchone()[0] == 0
    assert str(conn.execute("select id from users").fetchone()[0]) == uid
    missing = invoke("invite", "remove", "ana@example.com")
    assert missing.exit_code == 0
    assert missing.stdout == "no invite for ana@example.com\n"


def test_invite_remove_help_says_users_stay():
    res = runner.invoke(cli.app, ["invite", "remove", "--help"])
    assert res.exit_code == 0
    assert "existing" in res.stdout and "not delete" in " ".join(res.stdout.split())


def test_workspace_assign_sets_owner(invoke, conn):
    wid = invoke("workspace", "create", "Main").stdout.strip()
    uid = _user(conn, "ana@example.com")
    res = invoke("workspace", "assign", wid, " Ana@Example.com")
    assert res.exit_code == 0
    assert res.stdout == f"assigned {wid} to ana@example.com\n"
    assert _owner(conn, wid) == uid


def test_workspace_assign_unknown_user_changes_nothing(invoke, conn):
    wid = invoke("workspace", "create", "Main").stdout.strip()
    res = invoke("workspace", "assign", wid, "ghost@example.com")
    assert res.exit_code == 1
    assert res.stdout == ""
    assert res.stderr == (
        "error: no user with email ghost@example.com: they must sign in once first\n"
    )
    assert _owner(conn, wid) is None


@pytest.mark.parametrize("wid", ["00000000-0000-0000-0000-000000000000", "not-a-uuid"])
def test_workspace_assign_unknown_workspace(invoke, conn, wid):
    _user(conn, "ana@example.com")
    res = invoke("workspace", "assign", wid, "ana@example.com")
    assert res.exit_code == 1
    assert res.stderr == f"error: workspace not found: {wid}\n"
    assert conn.execute("select count(*) from workspaces").fetchone()[0] == 0


def test_workspace_assign_invalid_email(invoke, conn):
    wid = invoke("workspace", "create", "Main").stdout.strip()
    res = invoke("workspace", "assign", wid, "nope")
    assert res.exit_code == 2
    assert res.stderr == "error: invalid email: expected an address like name@example.com\n"
    assert _owner(conn, wid) is None


def test_workspace_create_with_owner(invoke, conn):
    uid = _user(conn, "ana@example.com")
    res = invoke("workspace", "create", "Mine", "--owner", "ANA@example.com")
    assert res.exit_code == 0
    wid = res.stdout.strip()
    assert re.fullmatch(UUID, wid)
    assert _owner(conn, wid) == uid


def test_workspace_create_owner_unknown_creates_nothing(invoke, conn):
    res = invoke("workspace", "create", "Mine", "--owner", "ghost@example.com")
    assert res.exit_code == 1
    assert res.stdout == ""
    assert "must sign in once first" in res.stderr
    assert conn.execute("select count(*) from workspaces").fetchone()[0] == 0
    bad = invoke("workspace", "create", "Mine", "--owner", "nope")
    assert bad.exit_code == 2
    assert conn.execute("select count(*) from workspaces").fetchone()[0] == 0


def test_help_lists_invite_and_assign():
    top = runner.invoke(cli.app, ["--help"])
    assert "invite" in top.stdout
    ws = runner.invoke(cli.app, ["workspace", "--help"])
    assert "assign" in ws.stdout


# --- quota (S7, S8) ---


def _limits(conn):
    return conn.execute(
        "select user_id::text, daily_messages, max_videos from user_limits order by 1"
    ).fetchall()


def _usage(conn, uid, messages, day=None):
    conn.execute(
        "insert into daily_usage (user_id, day, messages) "
        "values (%s, coalesce(%s::date, (now() at time zone 'utc')::date), %s)",
        (uid, day, messages),
    )


def test_quota_show_defaults(invoke, conn, monkeypatch):
    monkeypatch.delenv("MAX_VIDEOS_PER_USER", raising=False)
    monkeypatch.delenv("DAILY_MESSAGE_LIMIT", raising=False)
    _user(conn, "ana@example.com")
    res = invoke("quota", "show", " Ana@Example.com ")
    assert res.exit_code == 0
    assert res.stdout == "questions today\t0 / 20\nvideos\t0 / 300\n"


def test_quota_show_uses_usage_limits_and_ignores_other_days(invoke, conn):
    uid = _user(conn, "ana@example.com")
    _usage(conn, uid, 7)
    _usage(conn, uid, 19, day="2020-01-01")
    conn.execute(
        "insert into user_limits (user_id, daily_messages, max_videos) values (%s, 50, 10)", (uid,)
    )
    for i in range(3):
        conn.execute(
            "insert into videos (youtube_id, requested_by) values (%s, %s)", (f"vid{i:08d}", uid)
        )
    conn.execute("insert into videos (youtube_id) values ('vidshared001')")
    res = invoke("quota", "show", "ana@example.com")
    assert res.exit_code == 0
    assert res.stdout == "questions today\t7 / 50\nvideos\t3 / 10\n"


def test_quota_show_unlimited_videos(invoke, conn):
    uid = _user(conn, "ana@example.com")
    conn.execute("insert into user_limits (user_id, max_videos) values (%s, 2147483647)", (uid,))
    assert invoke("quota", "show", "ana@example.com").stdout == (
        "questions today\t0 / 20\nvideos\t0 / unlimited\n"
    )


@pytest.mark.parametrize("args", [("show",), ("set", "--messages", "5")])
def test_quota_unknown_user_exits_1_and_changes_nothing(invoke, conn, args):
    res = invoke("quota", args[0], "ghost@example.com", *args[1:])
    assert res.exit_code == 1
    assert res.stdout == ""
    assert (
        res.stderr == "error: no user with email ghost@example.com: they must sign in once first\n"
    )
    assert _limits(conn) == []


def test_quota_set_stores_values(invoke, conn):
    uid = _user(conn, "ana@example.com")
    res = invoke("quota", "set", "ana@example.com", "--messages", "50", "--videos", "10")
    assert res.exit_code == 0
    assert res.stdout == "ana@example.com\tquestions/day 50\tvideos 10\n"
    assert _limits(conn) == [(uid, 50, 10)]


def test_quota_set_unlimited_and_default(invoke, conn):
    uid = _user(conn, "ana@example.com")
    res = invoke("quota", "set", "ana@example.com", "--videos", "unlimited")
    assert res.stdout == "ana@example.com\tquestions/day default\tvideos unlimited\n"
    assert _limits(conn) == [(uid, None, 2147483647)]
    invoke("quota", "set", "ana@example.com", "--messages", "9")
    assert _limits(conn) == [(uid, 9, 2147483647)]  # omitted option keeps its value
    res = invoke("quota", "set", "ana@example.com", "--messages", "default", "--videos", "default")
    assert res.exit_code == 0
    assert _limits(conn) == [(uid, None, None)]


def test_quota_set_zero_is_allowed(invoke, conn):
    uid = _user(conn, "ana@example.com")
    assert invoke("quota", "set", "ana@example.com", "--messages", "0").exit_code == 0
    assert _limits(conn) == [(uid, 0, None)]


@pytest.mark.parametrize(
    "opt,bad",
    [
        ("--messages", "-1"),
        ("--messages", "abc"),
        ("--messages", "unlimited"),
        ("--messages", "2147483648"),
        ("--videos", "-3"),
        ("--videos", "1.5"),
        ("--videos", "many"),
        ("--videos", "2147483648"),
    ],
)
def test_quota_set_invalid_values_exit_2_and_change_nothing(invoke, conn, opt, bad):
    uid = _user(conn, "ana@example.com")
    conn.execute(
        "insert into user_limits (user_id, daily_messages, max_videos) values (%s, 5, 6)", (uid,)
    )
    res = invoke("quota", "set", "ana@example.com", opt, bad)
    assert res.exit_code == 2
    assert res.stdout == ""
    assert res.stderr.startswith(f"error: invalid {opt} value {bad!r}")
    assert _limits(conn) == [(uid, 5, 6)]


def test_quota_set_requires_an_option(invoke, conn):
    uid = _user(conn, "ana@example.com")
    res = invoke("quota", "set", "ana@example.com")
    assert res.exit_code == 2
    assert res.stderr == "error: nothing to set: pass --messages and/or --videos\n"
    assert _limits(conn) == []
    assert uid


def test_quota_set_invalid_email(invoke, conn):
    res = invoke("quota", "set", "nope", "--messages", "1")
    assert res.exit_code == 2
    assert res.stderr == "error: invalid email: expected an address like name@example.com\n"


def test_quota_help_explains_values():
    top = runner.invoke(cli.app, ["--help"])
    assert "quota" in top.stdout
    # CI (GITHUB_ACTIONS) makes rich style the help; compare the plain text.
    raw = runner.invoke(cli.app, ["quota", "set", "--help"]).stdout
    help_out = re.sub(r"\x1b\[[0-9;]*m", "", raw)
    text = " ".join(help_out.split())
    for word in ("default", "unlimited", "--messages", "--videos", "2147483647"):
        assert word in text
