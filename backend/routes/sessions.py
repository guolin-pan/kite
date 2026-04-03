from fastapi import APIRouter, HTTPException, Request

from ..models import (
    CreateSessionRequest,
    MessageResponse,
    SessionDetailResponse,
    SessionResponse,
)

router = APIRouter(prefix="/api/sessions", tags=["sessions"])


def _mgr(request: Request):
    return request.app.state.client_manager


@router.get("", response_model=list[SessionResponse])
async def list_sessions(request: Request):
    return _mgr(request).list_sessions()


@router.post("", response_model=SessionResponse)
async def create_session(request: Request, body: CreateSessionRequest):
    info = await _mgr(request).create_session(title=body.title, agent=body.agent)
    return {"id": info.id, "title": info.title, "agent": info.agent}


@router.get("/{session_id}", response_model=SessionDetailResponse)
async def get_session(request: Request, session_id: str):
    mgr = _mgr(request)
    info = mgr.get_session(session_id)
    if info is None:
        raise HTTPException(status_code=404, detail="Session not found")
    messages = mgr.get_messages(session_id)
    return {
        "session": {"id": info.id, "title": info.title, "agent": info.agent},
        "messages": [MessageResponse(role=m["role"], content=m["content"], reasoning=m.get("reasoning", "")) for m in messages],
    }


@router.delete("/{session_id}", status_code=204)
async def delete_session(request: Request, session_id: str):
    mgr = _mgr(request)
    info = mgr.get_session(session_id)
    if info is None:
        raise HTTPException(status_code=404, detail="Session not found")
    await mgr.delete_session(session_id)
