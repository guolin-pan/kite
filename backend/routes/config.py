from fastapi import APIRouter, Request

from ..config import settings
from ..models import UpdateModelRequest
from pathlib import Path

router = APIRouter(prefix="/api/config", tags=["config"])


def _mgr(request: Request):
    return request.app.state.client_manager


@router.get("/models")
async def get_models(request: Request):
    """Return available models from SDK (dynamic) with config default."""
    mgr = _mgr(request)
    models = mgr.get_models()
    return {"models": models, "default": settings.model}


@router.get("/agents")
async def get_agents():
    """Return available agents for the frontend agent picker."""
    return {
        "agents": [
            {"name": a["name"], "description": a.get("description", "")}
            for a in settings.agents
        ]
    }


@router.get("/slash-commands")
async def get_slash_commands():
    """Return available /instruction, /prompt, /skill items for the slash menu."""
    def _list_md_files(dirs: list[str]) -> list[dict]:
        items: list[dict] = []
        seen: set[str] = set()
        for d in dirs:
            p = Path(d)
            if not p.is_dir():
                continue
            for f in sorted(p.iterdir()):
                if f.suffix == ".md" and f.is_file() and f.stem not in seen:
                    seen.add(f.stem)
                    # Read first non-empty line as description
                    desc = ""
                    try:
                        for line in f.read_text(encoding="utf-8").splitlines():
                            line = line.strip().lstrip("#").strip()
                            if line:
                                desc = line[:80]
                                break
                    except Exception:
                        pass
                    items.append({"name": f.stem, "description": desc, "path": str(f)})
        return items

    return {
        "instructions": _list_md_files(settings.instruction_dirs),
        "prompts": _list_md_files(settings.prompt_dirs),
        "skills": _list_md_files(settings.skill_dirs),
    }


@router.get("/slash-commands/{kind}/{name}")
async def get_slash_command_content(kind: str, name: str):
    """Return the content of a specific instruction/prompt/skill file."""
    dirs_map = {
        "instructions": settings.instruction_dirs,
        "prompts": settings.prompt_dirs,
        "skills": settings.skill_dirs,
    }
    dirs = dirs_map.get(kind, [])
    for d in dirs:
        p = Path(d)
        if not p.is_dir():
            continue
        for f in p.iterdir():
            if f.suffix == ".md" and f.is_file() and f.stem == name:
                return {"content": f.read_text(encoding="utf-8")}
    return {"content": ""}


@router.put("/sessions/{session_id}/model")
async def update_session_model(request: Request, session_id: str, body: UpdateModelRequest):
    """Change the model for an existing session."""
    mgr = _mgr(request)
    mgr.update_model(session_id, body.model)
    return {"ok": True}
