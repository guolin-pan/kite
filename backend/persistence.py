import json
import shutil
from datetime import datetime
from pathlib import Path

from .config import settings


def _sessions_file() -> Path:
    return settings.data_dir / "sessions.json"


def _messages_dir() -> Path:
    return settings.data_dir / "messages"


def _message_file(session_id: str) -> Path:
    return _messages_dir() / f"{session_id}.jsonl"


def ensure_dirs() -> None:
    settings.data_dir.mkdir(parents=True, exist_ok=True)
    _messages_dir().mkdir(parents=True, exist_ok=True)


def load_sessions_metadata() -> list[dict]:
    path = _sessions_file()
    if not path.exists():
        return []
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def save_sessions_metadata(sessions: list[dict]) -> None:
    ensure_dirs()
    path = _sessions_file()
    with open(path, "w", encoding="utf-8") as f:
        json.dump(sessions, f, ensure_ascii=False, indent=2, default=str)


def append_message(session_id: str, role: str, content: str, reasoning: str = "") -> None:
    ensure_dirs()
    path = _message_file(session_id)
    with open(path, "a", encoding="utf-8") as f:
        msg = {"role": role, "content": content}
        if reasoning:
            msg["reasoning"] = reasoning
        line = json.dumps(msg, ensure_ascii=False)
        f.write(line + "\n")


def load_messages(session_id: str) -> list[dict]:
    path = _message_file(session_id)
    if not path.exists():
        return []
    messages = []
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line:
                messages.append(json.loads(line))
    return messages


def delete_session_data(session_id: str) -> None:
    # Delete message file
    path = _message_file(session_id)
    if path.exists():
        path.unlink()
    # Delete SDK session-state directory
    state_dir = Path(settings.copilot_state_dir) / "session-state" / session_id
    if state_dir.is_dir():
        shutil.rmtree(state_dir, ignore_errors=True)
