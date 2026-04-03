import asyncio
import logging
from dataclasses import dataclass, field
from datetime import datetime, timezone

from copilot import CopilotClient, SubprocessConfig
from copilot.session import CopilotSession, PermissionRequest, PermissionRequestResult

from .config import settings
from . import persistence


def _approve_all(request: PermissionRequest, invocation: dict) -> PermissionRequestResult:
    return PermissionRequestResult(kind="approved")


logger = logging.getLogger(__name__)


@dataclass
class SessionInfo:
    id: str
    sdk_session_id: str
    title: str
    agent: str | None = None
    model: str | None = None
    messages: list[dict] = field(default_factory=list)
    created_at: str = ""
    sdk_session: CopilotSession | None = None
    _generating_title: bool = False
    _title_queues: list = field(default_factory=list)  # list[asyncio.Queue]


class ClientManager:
    def __init__(self) -> None:
        self._client: CopilotClient | None = None
        self._sessions: dict[str, SessionInfo] = {}
        self._models: list[dict] = []
        self._models_reasoning: set[str] = set()  # model IDs that support reasoning_effort

    def _build_client_config(self) -> SubprocessConfig:
        token = settings.get_github_token()
        return SubprocessConfig(
            cli_path=settings.cli_path,
            log_level=settings.log_level,
            github_token=token,
            use_logged_in_user=True if not token else None,
        )

    def _session_kwargs(self, agent: str | None = None, model: str | None = None) -> dict:
        kwargs: dict = {
            "on_permission_request": _approve_all,
            "streaming": True,
        }
        # Model: per-session override > config default
        m = model or settings.model
        if m:
            kwargs["model"] = m
        # Agent: per-session override
        if agent:
            kwargs["agent"] = agent
        # Only pass reasoning_effort if the model supports it
        if settings.reasoning_effort and m and m in self._models_reasoning:
            kwargs["reasoning_effort"] = settings.reasoning_effort
        # Working directory and skills from config
        if settings.skill_dirs:
            kwargs["skill_directories"] = settings.skill_dirs
        if settings.agents:
            kwargs["custom_agents"] = settings.agents
        # Override ~/.copilot — keep SDK state in workspace
        if settings.copilot_state_dir:
            kwargs["config_dir"] = settings.copilot_state_dir
        # Build system_message: merge config + instructions from files
        sys_msg = settings.system_message
        if settings.instructions:
            sys_msg = sys_msg or {}
            sys_msg.setdefault("mode", "customize")
            if sys_msg.get("mode") == "customize":
                sections = sys_msg.setdefault("sections", {})
                ci = sections.get("custom_instructions", {})
                existing = ci.get("content", "")
                combined = (existing + "\n\n" + settings.instructions).strip() if existing else settings.instructions
                sections["custom_instructions"] = {"action": ci.get("action", "replace"), "content": combined}
        if sys_msg:
            kwargs["system_message"] = sys_msg
        return kwargs

    async def start(self) -> None:
        persistence.ensure_dirs()
        config = self._build_client_config()
        self._client = CopilotClient(config)
        await self._client.start()
        logger.info("CopilotClient started")

        # Fetch available models from SDK
        try:
            result = await self._client._rpc.models.list()
            self._models = [
                {"id": m.id, "name": m.name}
                for m in result.models
            ]
            # Track which models support reasoning_effort
            for m in result.models:
                if getattr(m.capabilities, 'supports', None) and getattr(m.capabilities.supports, 'reasoning_effort', False):
                    self._models_reasoning.add(m.id)
            logger.info("Loaded %d models from SDK (%d support reasoning)", len(self._models), len(self._models_reasoning))
        except Exception as e:
            logger.warning("Failed to fetch models from SDK: %s. Using config fallback.", e)
            self._models = [{"id": m, "name": m} for m in settings.models]

        # Check authentication
        try:
            auth = await self._client.get_auth_status()
            if auth.isAuthenticated:
                logger.info("Authenticated as %s", auth.login)
            else:
                logger.warning(
                    "NOT AUTHENTICATED. Set GITHUB_TOKEN, GH_TOKEN, or "
                    "COPILOT_GITHUB_TOKEN environment variable."
                )
        except Exception as e:
            logger.warning("Could not check auth status: %s", e)

        # Restore sessions from persistent storage
        saved = persistence.load_sessions_metadata()
        for s in saved:
            info = SessionInfo(
                id=s["id"],
                sdk_session_id=s.get("sdk_session_id", s["id"]),
                title=s.get("title", "New Chat"),
                agent=s.get("agent"),
                model=s.get("model"),
                created_at=s.get("created_at", ""),
                messages=persistence.load_messages(s["id"]),
                sdk_session=None,
            )
            self._sessions[info.id] = info
        if saved:
            logger.info("Restored %d sessions from disk", len(saved))

    async def stop(self) -> None:
        # Disconnect all active SDK sessions
        for info in self._sessions.values():
            if info.sdk_session is not None:
                try:
                    await info.sdk_session.disconnect()
                except Exception:
                    pass
        if self._client:
            await self._client.stop()
            logger.info("CopilotClient stopped")

    @property
    def client(self) -> CopilotClient:
        assert self._client is not None, "ClientManager not started"
        return self._client

    def get_models(self) -> list[dict]:
        return self._models

    def _save_metadata(self) -> None:
        data = [
            {
                "id": info.id,
                "sdk_session_id": info.sdk_session_id,
                "title": info.title,
                "agent": info.agent,
                "model": info.model,
                "created_at": info.created_at,
            }
            for info in self._sessions.values()
        ]
        persistence.save_sessions_metadata(data)

    async def create_session(
        self, title: str = "New Chat", agent: str | None = None
    ) -> SessionInfo:
        sdk_session = await self.client.create_session(
            **self._session_kwargs(agent=agent)
        )
        info = SessionInfo(
            id=sdk_session.session_id,
            sdk_session_id=sdk_session.session_id,
            title=title,
            agent=agent,
            created_at=datetime.now(timezone.utc).isoformat(),
            sdk_session=sdk_session,
        )
        self._sessions[info.id] = info
        self._save_metadata()
        return info

    def get_session(self, session_id: str) -> SessionInfo | None:
        return self._sessions.get(session_id)

    async def ensure_session_active(self, session_id: str) -> CopilotSession:
        info = self._sessions.get(session_id)
        if info is None:
            raise ValueError(f"Session {session_id} not found")
        if info.sdk_session is None:
            logger.info("Resuming SDK session %s", info.sdk_session_id)
            sk = self._session_kwargs(agent=info.agent, model=info.model)
            try:
                info.sdk_session = await self.client.resume_session(
                    info.sdk_session_id,
                    **sk,
                )
            except Exception as e:
                # Resume failed (e.g. auth changed, CLI restarted) — create fresh session
                logger.warning(
                    "Failed to resume session %s: %s. Creating fresh SDK session.",
                    info.sdk_session_id, e,
                )
                sdk_session = await self.client.create_session(**sk)
                info.sdk_session = sdk_session
                info.sdk_session_id = sdk_session.session_id
                self._save_metadata()
        return info.sdk_session

    async def delete_session(self, session_id: str) -> None:
        info = self._sessions.pop(session_id, None)
        if info is None:
            return
        if info.sdk_session is not None:
            try:
                await info.sdk_session.disconnect()
            except Exception:
                pass
        try:
            await self.client.delete_session(info.sdk_session_id)
        except Exception:
            logger.warning("Failed to delete SDK session %s", info.sdk_session_id)
        persistence.delete_session_data(session_id)
        self._save_metadata()

    def list_sessions(self) -> list[dict]:
        return [
            {"id": info.id, "title": info.title, "agent": info.agent}
            for info in self._sessions.values()
        ]

    def update_model(self, session_id: str, model: str) -> None:
        info = self._sessions.get(session_id)
        if info is None:
            return
        info.model = model
        # Reset SDK session so next chat uses new model
        if info.sdk_session is not None:
            import asyncio
            try:
                asyncio.get_event_loop().create_task(info.sdk_session.disconnect())
            except Exception:
                pass
            info.sdk_session = None
        self._save_metadata()

    def add_message(self, session_id: str, role: str, content: str, reasoning: str = "") -> None:
        info = self._sessions.get(session_id)
        if info is None:
            return
        msg = {"role": role, "content": content}
        if reasoning:
            msg["reasoning"] = reasoning
        info.messages.append(msg)
        persistence.append_message(session_id, role, content, reasoning=reasoning)

    def get_messages(self, session_id: str) -> list[dict]:
        info = self._sessions.get(session_id)
        if info is None:
            return []
        return list(info.messages)

    async def generate_title(self, session_id: str, user_message: str) -> None:
        """Generate a session title using LLM via a temporary session."""
        try:
            temp_session = await self.client.create_session(
                on_permission_request=_approve_all,
                model=settings.model or "claude-sonnet-4",
            )
            prompt = (
                "Generate a concise title (max 20 characters) for a conversation "
                "that starts with this message. Return ONLY the title text, nothing else.\n\n"
                f"Message: {user_message[:200]}"
            )
            reply = await temp_session.send_and_wait(prompt, timeout=15.0)
            if reply and reply.data and reply.data.content:
                title = reply.data.content.strip().strip('"').strip("'")
                # Truncate if still too long
                if len(title) > 30:
                    title = title[:30] + "..."
                self.update_title(session_id, title)
                logger.info("Generated title for session %s: %s", session_id, title)
            await temp_session.disconnect()
            try:
                await self.client.delete_session(temp_session.session_id)
            except Exception:
                pass
        except Exception as e:
            logger.warning("Failed to generate title for session %s: %s", session_id, e)
            # Fallback: use first 30 chars of user message
            fallback = user_message[:30].strip()
            if len(user_message) > 30:
                fallback += "..."
            self.update_title(session_id, fallback)

    def update_title(self, session_id: str, title: str) -> None:
        info = self._sessions.get(session_id)
        if info is None:
            return
        info.title = title
        self._save_metadata()
        # Notify any listening SSE streams
        for q in info._title_queues:
            try:
                q.put_nowait(title)
            except Exception:
                pass
