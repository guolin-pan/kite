from pydantic import BaseModel


class CreateSessionRequest(BaseModel):
    title: str = "New Chat"
    agent: str | None = None


class SessionResponse(BaseModel):
    id: str
    title: str
    agent: str | None = None


class MessageResponse(BaseModel):
    role: str
    content: str
    reasoning: str = ""


class SessionDetailResponse(BaseModel):
    session: SessionResponse
    messages: list[MessageResponse]


class SlashCommandRef(BaseModel):
    kind: str
    name: str


class ChatRequest(BaseModel):
    session_id: str
    message: str
    slash_command: SlashCommandRef | None = None


class UpdateModelRequest(BaseModel):
    model: str
