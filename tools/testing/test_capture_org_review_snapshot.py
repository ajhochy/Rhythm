from contextlib import closing, redirect_stdout
from datetime import datetime, timedelta, timezone
import hashlib
from io import StringIO
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from capture_org_review_snapshot import capture_managed_skill_dependencies, captureOrgReviewSnapshot


class ManagedSkillSnapshotTest(unittest.TestCase):
    def test_exact_file_only_bytes_and_absence(self):
        with tempfile.TemporaryDirectory(prefix='rhythm-skill-capture-') as home:
            root = Path(home) / '.config/opencode/skills'
            (root / 'file-only').mkdir(parents=True)
            body = b'---\nname: file-only\n---\nExact source bytes.\n'
            (root / 'file-only/SKILL.md').write_bytes(body)
            with patch.object(Path, 'home', return_value=Path(home)):
                result = capture_managed_skill_dependencies([{
                    'allowed_skills_json': '["file-only","missing"]',
                }])
            self.assertEqual([entry['name'] for entry in result], ['file-only', 'missing'])
            self.assertEqual(result[0]['sha256'], hashlib.sha256(body).hexdigest())
            self.assertEqual(result[1], {'name': 'missing', 'state': 'absent'})

    def test_symlink_is_never_followed(self):
        with tempfile.TemporaryDirectory(prefix='rhythm-skill-capture-') as home:
            root = Path(home) / '.config/opencode/skills'
            root.mkdir(parents=True)
            (root / 'linked').symlink_to(Path(home))
            with patch.object(Path, 'home', return_value=Path(home)):
                with self.assertRaisesRegex(ValueError, 'symlink'):
                    capture_managed_skill_dependencies([{'allowed_skills_json': '["linked"]'}])


class OwnerHistorySnapshotTest(unittest.TestCase):
    def test_preserves_settled_history_and_omits_active_sessions(self):
        with tempfile.TemporaryDirectory(prefix='rhythm-snapshot-selection-', dir='/private/tmp') as directory:
            home = Path(directory)
            source = home / 'Library/Application Support/Rhythm Electron/rhythm.db'
            source.parent.mkdir(parents=True)
            (home / '.config/opencode/skills').mkdir(parents=True)
            output = home / 'capture'
            output.mkdir(mode=0o700)
            start = datetime.now(timezone.utc) - timedelta(hours=1)
            sessions = [('failed', 1, 'error'), ('settled', 1, 'idle'),
                        ('starting', 1, 'starting'), ('working', 1, 'working'),
                        ('foreign', 2, 'closed')]
            with closing(sqlite3.connect(source)) as db:
                db.executescript('''CREATE TABLE users (id INTEGER, email TEXT);
                    INSERT INTO users VALUES (1, 'owner@example.invalid'), (2, 'other@example.invalid');
                    CREATE TABLE agent_configs (id TEXT);
                    INSERT INTO agent_configs VALUES ('secretary');
                    CREATE TABLE agent_sessions (id TEXT, owner_user_id INTEGER, profile_id TEXT, created_at TEXT, status TEXT);
                    CREATE TABLE agent_session_messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT,
                        raw_text TEXT, stripped_text TEXT, created_at TEXT, sdk_message_id TEXT, parts_json TEXT);
                    CREATE TABLE agent_scheduled_tasks (id INTEGER, created_by_user_id INTEGER, agent_config_id TEXT);
                    CREATE TABLE agent_skills (id TEXT);
                    CREATE TABLE agent_cookbook (id INTEGER, owner_user_id INTEGER);''')
                for offset, (session_id, owner_id, status) in enumerate(sessions):
                    at = (start + timedelta(minutes=offset)).isoformat()
                    db.execute('INSERT INTO agent_sessions VALUES (?, ?, ?, ?, ?)',
                               (session_id, owner_id, 'secretary', at, status))
                    db.executemany('''INSERT INTO agent_session_messages
                        (session_id, role, raw_text, stripped_text, created_at) VALUES (?, ?, ?, ?, ?)''',
                        [(session_id, 'input', 'fixture input', 'fixture input', at),
                         (session_id, 'output', 'fixture output', 'fixture output', at)])
                db.commit()
            original = source.read_bytes()
            with patch.object(Path, 'home', return_value=home), \
                    patch('capture_org_review_snapshot.tempfile.mkdtemp', return_value=str(output)), \
                    redirect_stdout(StringIO()):
                captureOrgReviewSnapshot('owner@example.invalid')
            self.assertEqual(source.read_bytes(), original)
            snapshot = json.loads((output / 'snapshot.json').read_text())
            self.assertTrue(snapshot['sourceReadOnly'])
            self.assertEqual([(item['sessionId'], item['sourceStatus'], item['selectionRole'])
                              for item in snapshot['provenance']],
                             [('failed', 'error', 'failure'), ('settled', 'idle', 'counterexample')])
            self.assertEqual({item['session_id'] for item in snapshot['tables']['agent_session_messages']},
                             {'failed', 'settled'})


if __name__ == '__main__':
    unittest.main()
