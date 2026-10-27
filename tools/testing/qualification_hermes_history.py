"""Seed disposable Hermes history rows for the private qualification actor.

Owned: one two-message session in the fixture's own HERMES_HOME.
Stale: a second owned session, then deleted, so its id is a real tombstone.
Foreign: a session in a sibling Hermes home this backend does not own.
"""

import os
import sys
from pathlib import Path


def seed(db, session_id: str, title: str) -> None:
    db.create_session(session_id=session_id, source="cli")
    db.append_message(session_id=session_id, role="user", content="[smoke] Private history request")
    db.append_message(session_id=session_id, role="assistant", content="[smoke] Private history response")
    if not db.set_session_title(session_id, title):
        raise RuntimeError("qualification Hermes history title unavailable")


def main() -> None:
    if len(sys.argv) != 5:
        raise RuntimeError("qualification Hermes history arguments invalid")
    session_id, title, stale_id, foreign_id = sys.argv[1:]
    nonce = session_id.removeprefix("smoke-")
    if (not session_id.startswith("smoke-") or not title.startswith("[smoke] ")
            or stale_id != f"smoke-stale-{nonce}" or foreign_id != f"smoke-foreign-{nonce}"):
        raise RuntimeError("qualification Hermes history marker invalid")
    home = Path(os.environ["HOME"]).resolve(strict=True)
    hermes_home = Path(os.environ["HERMES_HOME"]).resolve(strict=True)
    if hermes_home.parent != home.parent or home.name != "home" or hermes_home.name != "hermes-home":
        raise RuntimeError("qualification Hermes history escaped its private fixture")
    foreign_home = hermes_home.parent / "hermes-foreign-home"
    foreign_home.mkdir(mode=0o700)

    from hermes_state import SessionDB
    from hermes_cli.web_server import app, _SESSION_HEADER_NAME, _SESSION_TOKEN
    from starlette.testclient import TestClient

    db = SessionDB()
    try:
        seed(db, session_id, title)
        seed(db, stale_id, "[smoke] Private Hermes stale " + nonce[:8])
        if not db.delete_session(stale_id):
            raise RuntimeError("qualification Hermes stale session was not deleted")
    finally:
        db.close()
    foreign = SessionDB(db_path=foreign_home / "state.db")
    try:
        seed(foreign, foreign_id, "[smoke] Private Hermes foreign " + nonce[:8])
    finally:
        foreign.close()

    client = TestClient(app)
    headers = {_SESSION_HEADER_NAME: _SESSION_TOKEN}
    response = client.get("/api/sessions?limit=20&min_messages=2&archived=exclude", headers=headers)
    if response.status_code != 200:
        raise RuntimeError("qualification Hermes history route unavailable")
    rows = response.json().get("sessions", [])
    if not any(row.get("id") == session_id and row.get("title") == title for row in rows):
        raise RuntimeError("qualification Hermes history row unavailable")
    listed = client.get("/api/sessions?limit=100&offset=0&archived=include", headers=headers)
    ids = {row.get("id") for row in listed.json().get("sessions", [])} if listed.status_code == 200 else None
    if ids is None or session_id not in ids or stale_id in ids or foreign_id in ids:
        raise RuntimeError("qualification Hermes owned/stale/foreign separation unavailable")


if __name__ == "__main__":
    main()
