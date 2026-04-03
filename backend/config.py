from __future__ import annotations

import os
from pathlib import Path

import yaml


# Load .env file for token environment variables
_ENV_FILE = Path(".env")
if _ENV_FILE.exists():
    with open(_ENV_FILE, "r", encoding="utf-8") as _f:
        for _line in _f:
            _line = _line.strip()
            if _line and not _line.startswith("#") and "=" in _line:
                _key, _, _val = _line.partition("=")
                os.environ.setdefault(_key.strip(), _val.strip())


_CONFIG_FILE = Path("config.yaml")


def _load_yaml() -> dict:
    if _CONFIG_FILE.exists():
        with open(_CONFIG_FILE, "r", encoding="utf-8") as f:
            data = yaml.safe_load(f) or {}
        return data
    return {}


class Settings:
    def __init__(self) -> None:
        cfg = _load_yaml()

        self.cli_path: str | None = cfg.get("cli_path") or None
        self.log_level: str = cfg.get("log_level") or "info"

        self.model: str = cfg.get("model") or "claude-sonnet-4"
        self.reasoning_effort: str | None = cfg.get("reasoning_effort") or "high"

        # Multiple directories for agents, skills, instructions, prompts
        self.agent_dirs: list[str] = self._resolve_dirs(cfg.get("agents_dir"))
        self.skill_dirs: list[str] = self._resolve_dirs(cfg.get("skills_dir"))
        self.instruction_dirs: list[str] = self._resolve_dirs(cfg.get("instructions_dir"))
        self.prompt_dirs: list[str] = self._resolve_dirs(cfg.get("prompts_dir"))

        # Agents loaded from all agent_dirs
        self.agents: list[dict] = self._load_agents()

        # Models available for selection
        self.models: list[str] = cfg.get("models") or ["claude-sonnet-4"]

        # Instructions loaded from all instruction_dirs
        self.instructions: str = self._load_instructions()

        self.system_message: dict | None = cfg.get("system_message") or None

        self.data_dir: Path = Path(cfg.get("data_dir") or "./data")

        # SDK config directory — overrides ~/.copilot to keep state in workspace
        cd = cfg.get("copilot_state_dir") or None
        self.copilot_state_dir: str = str(Path(cd).resolve()) if cd else str(self.data_dir.resolve() / "copilot-state")

    @staticmethod
    def _resolve_dirs(raw: list | str | None) -> list[str]:
        """Resolve a list of directory paths, filtering out empty/None entries."""
        if not raw:
            return []
        if isinstance(raw, str):
            raw = [raw]
        return [str(Path(d).resolve()) for d in raw if d]

    def _load_instructions(self) -> str:
        """Load all .md files from all instruction_dirs and concatenate."""
        parts: list[str] = []
        for d in self.instruction_dirs:
            idir = Path(d)
            if idir.is_dir():
                for f in sorted(idir.iterdir()):
                    if f.suffix == ".md" and f.is_file():
                        try:
                            parts.append(f.read_text(encoding="utf-8").strip())
                        except Exception:
                            pass
        return "\n\n".join(parts)

    def _load_agents(self) -> list[dict]:
        """Load agent definitions from all agent_dirs."""
        agents: list[dict] = []
        seen_names: set[str] = set()
        for d in self.agent_dirs:
            agents_dir = Path(d)
            if not agents_dir.is_dir():
                continue
            for f in sorted(agents_dir.iterdir()):
                if f.suffix in (".yaml", ".yml"):
                    try:
                        with open(f, "r", encoding="utf-8") as fh:
                            data = yaml.safe_load(fh) or {}
                        name = data.get("name")
                        if name and name not in seen_names:
                            agents.append(data)
                            seen_names.add(name)
                    except Exception:
                        pass
                elif f.suffix == ".md":
                    name = f.stem
                    if name.endswith(".agent"):
                        name = name[: -len(".agent")]
                    if name not in seen_names:
                        agents.append({
                            "name": name,
                            "description": "",
                            "file": str(f),
                        })
                        seen_names.add(name)
        return agents

    def get_github_token(self) -> str | None:
        """Resolve GitHub token from environment variables (priority order)."""
        return (
            os.environ.get("COPILOT_GITHUB_TOKEN")
            or os.environ.get("GITHUB_TOKEN")
            or os.environ.get("GH_TOKEN")
        )


settings = Settings()
