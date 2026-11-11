import asyncio
import glob
import io
import re

from starlette.datastructures import Headers, UploadFile

from tests.conftest import login
from core import upload
from core.db import get_sqlite
from core.security import hash_password


def uid(username):
    conn = get_sqlite()
    row = conn.execute("SELECT id FROM users WHERE username=?", (username,)).fetchone()
    conn.close()
    return row["id"]


def make_manager(username):
    conn = get_sqlite()
    cur = conn.execute(
        "INSERT INTO users (username, password, name, phone, role) VALUES (?,?,'다른매니저','010-0000-0000','manager')",
        (username, hash_password("admin1234")),
    )
    conn.commit()
    conn.close()
    return cur.lastrowid


def assign(manager_id, seeker_id):
    conn = get_sqlite()
    conn.execute(
        "INSERT OR REPLACE INTO manager_assignments (manager_user_id, seeker_user_id, assigned_by) VALUES (?,?,?)",
        (manager_id, seeker_id, uid("op1")),
    )
    conn.commit()
    conn.close()


def make_placement(seeker_id):
    conn = get_sqlite()
    cur = conn.execute(
        "INSERT INTO candidacies (job_id, seeker_user_id, source, status) VALUES (2,?,'direct','hired')",
        (seeker_id,),
    )
    cur = conn.execute(
        "INSERT INTO placements (candidacy_id, job_id, seeker_user_id, company_id, start_date, status) "
        "VALUES (?,2,?,1,'2026-01-05','active')",
        (cur.lastrowid, seeker_id),
    )
    conn.commit()
    conn.close()
    return cur.lastrowid


def test_other_seeker_blocked(client):
    seeker = uid("seeker1")
    assign(make_manager("counsel_x"), seeker)
    place_id = make_placement(seeker)
    login(client, "counsel1")

    assert client.get(f"/mgr/seekers/{seeker}").status_code == 404
    assert client.get(f"/mgr/placements/{place_id}").status_code == 404
    assert client.get(f"/mgr/consultations/new?seeker_id={seeker}").status_code == 404

    posts = [
        (f"/mgr/seekers/{seeker}/disability", {"severity": "중증"}),
        (f"/mgr/placements/{place_id}/status", {"status": "departed"}),
        ("/mgr/matching/propose", {"job_id": 1, "seeker_user_id": seeker}),
        ("/mgr/consultations", {"seeker_id": seeker}),
    ]
    for url, data in posts:
        r = client.post(url, data=data, follow_redirects=False)
        assert r.status_code == 404, url

    conn = get_sqlite()
    st = conn.execute("SELECT status FROM placements WHERE id=?", (place_id,)).fetchone()["status"]
    cnt = conn.execute("SELECT COUNT(*) FROM consultation_sessions WHERE seeker_user_id=?", (seeker,)).fetchone()[0]
    conn.close()
    assert st == "active"
    assert cnt == 0


def test_unassigned_view(client):
    seeker = uid("seeker1")
    conn = get_sqlite()
    conn.execute("DELETE FROM manager_assignments WHERE seeker_user_id=?", (seeker,))
    conn.commit()
    conn.close()
    login(client, "counsel1")

    assert client.get(f"/mgr/seekers/{seeker}").status_code == 200
    r = client.post(f"/mgr/seekers/{seeker}/disability", data={"severity": "중증"}, follow_redirects=False)
    assert r.status_code == 404


def test_assigned_edit(client):
    seeker = uid("seeker1")
    assign(uid("counsel1"), seeker)
    place_id = make_placement(seeker)
    login(client, "counsel1")

    assert client.get(f"/mgr/seekers/{seeker}").status_code == 200
    r = client.post(f"/mgr/placements/{place_id}/status", data={"status": "departed"}, follow_redirects=False)
    assert r.status_code == 303


def test_op_seeker_detail(client):
    seeker = uid("seeker1")
    login(client, "op1")
    r = client.get(f"/op/seekers/{seeker}")
    assert r.status_code == 200
    assert f"/op/seekers/{seeker}/assign-manager" in r.text
    assert f"/op/users/{seeker}/reset-password" in r.text
    assert client.get("/op/seekers/999999").status_code == 404


def test_manager_transfer(client):
    seeker = uid("seeker1")
    manager_id = uid("counsel1")
    assign(manager_id, seeker)
    login(client, "op1")

    for target in (seeker, manager_id):
        r = client.post(f"/op/managers/{manager_id}/toggle", data={"transfer_to": target}, follow_redirects=False)
        assert r.status_code == 400

    conn = get_sqlite()
    row = conn.execute("SELECT is_deleted FROM users WHERE id=?", (manager_id,)).fetchone()
    ma = conn.execute("SELECT manager_user_id FROM manager_assignments WHERE seeker_user_id=?", (seeker,)).fetchone()
    conn.close()
    assert row["is_deleted"] == 0
    assert ma["manager_user_id"] == manager_id


def test_temp_pw(client):
    login(client, "op1")
    r = client.post(f"/op/managers/{uid('counsel1')}/reset-password", follow_redirects=False)
    assert r.headers["location"] == "/op/managers"

    r = client.get("/op/managers")
    assert "resetPw" in r.text
    # 1회 표시 후 재노출 금지
    assert "resetPw" not in client.get("/op/managers").text


def test_form_csrf():
    miss = []
    for f in glob.glob("templates/**/*.html", recursive=True):
        s = open(f, encoding="utf-8").read()
        for body in re.findall(r'<form[^>]*method="post"[^>]*>(.*?)</form>', s, re.S | re.I):
            if "csrf_input" not in body:
                miss.append(f)
    assert not miss, miss


def test_withdraw_staff(client):
    login(client, "counsel1")
    assert client.get("/account/withdraw").status_code == 403
    r = client.post("/account/withdraw", data={"current_password": "admin1234"}, follow_redirects=False)
    assert r.status_code == 403
    assert "/account/withdraw" not in client.get("/account/mypage").text


def test_disability_no_consent(client):
    seeker = uid("seeker1")
    assign(uid("counsel1"), seeker)
    conn = get_sqlite()
    conn.execute("INSERT OR IGNORE INTO seeker_profiles (user_id) VALUES (?)", (seeker,))
    conn.execute(
        "UPDATE seeker_profiles SET consent_sensitive=0, disability_type_id=1, severity='중증', "
        "assistive_tech='[\"점자정보단말기\"]' WHERE user_id=?",
        (seeker,),
    )
    conn.commit()
    conn.close()
    login(client, "counsel1")

    r = client.get(f"/mgr/seekers/{seeker}")
    assert r.status_code == 200
    assert "disabilityForm" not in r.text
    assert "점자정보단말기" not in r.text

    r = client.post(f"/mgr/seekers/{seeker}/disability", data={"severity": "경증"}, follow_redirects=False)
    assert r.status_code == 403

    r = client.get("/mgr/seekers?severity=중증")
    assert f"location.href='/mgr/seekers/{seeker}'" not in r.text

    client.post(f"/mgr/seekers/{seeker}/match-info", data={"assistive_tech": "화면낭독기"}, follow_redirects=False)
    conn = get_sqlite()
    row = conn.execute("SELECT severity, assistive_tech FROM seeker_profiles WHERE user_id=?", (seeker,)).fetchone()
    conn.close()
    assert row["severity"] == "중증"
    assert row["assistive_tech"] == '["점자정보단말기"]'


def test_upload_name(tmp_path, monkeypatch):
    monkeypatch.setattr(upload, "UPLOAD_DIR", str(tmp_path))

    def make():
        return UploadFile(io.BytesIO(b"\x89PNG" + b"0" * 10), filename="a.png",
                          headers=Headers({"content-type": "image/png"}))

    a = asyncio.run(upload.save_upload(make(), "photos", 1, ["image/png"], 1024))
    b = asyncio.run(upload.save_upload(make(), "photos", 1, ["image/png"], 1024))
    assert a and b and a != b
