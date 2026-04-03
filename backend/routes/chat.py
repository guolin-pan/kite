import asyncio
import json
import logging
from pathlib import Path

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse

from ..config import settings
from ..models import ChatRequest

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api", tags=["chat"])


def _sse_line(data: dict) -> str:
    return f"data: {json.dumps(data, ensure_ascii=False)}\n\n"


def _resolve_slash_content(kind: str, name: str) -> str:
    """Read the content of a slash-command file (instruction/prompt/skill)."""
    dirs_map = {
        "instruction": settings.instruction_dirs,
        "prompt": settings.prompt_dirs,
        "skill": settings.skill_dirs,
    }
    dirs = dirs_map.get(kind, [])
    for d in dirs:
        p = Path(d)
        if not p.is_dir():
            continue
        for f in p.iterdir():
            if f.suffix == ".md" and f.is_file() and f.stem == name:
                try:
                    return f.read_text(encoding="utf-8")
                except Exception:
                    return ""
    return ""


@router.post("/chat")
async def chat(request: Request, body: ChatRequest):
    mgr = request.app.state.client_manager

    info = mgr.get_session(body.session_id)
    if info is None:
        raise HTTPException(status_code=404, detail="Session not found")

    # Ensure SDK session is active (lazy resume on restart)
    sdk_session = await mgr.ensure_session_active(body.session_id)

    # Record user message
    is_first_message = len(info.messages) == 0
    mgr.add_message(body.session_id, "user", body.message)

    # Resolve slash command: read referenced file and build enriched message
    send_message = body.message
    if body.slash_command:
        content = _resolve_slash_content(body.slash_command.kind, body.slash_command.name)
        if content:
            send_message = (
                f"[Context from {body.slash_command.kind}: {body.slash_command.name}]\n\n"
                f"{content}\n\n---\n\n{body.message}"
            )

    # Generate title immediately in parallel (don't wait for stream to finish)
    if is_first_message:
        asyncio.create_task(
            mgr.generate_title(body.session_id, body.message)
        )

    async def event_stream():
        queue: asyncio.Queue[dict | None] = asyncio.Queue()
        full_content = ""
        full_reasoning = ""
        got_response = False

        def on_event(event):
            nonlocal full_content, full_reasoning, got_response
            event_type = event.type.value if hasattr(event.type, "value") else str(event.type)

            if event_type == "assistant.message_delta":
                delta = getattr(event.data, "delta_content", None) or ""
                if delta:
                    got_response = True
                    full_content += delta
                    queue.put_nowait({"content": delta})

            elif event_type == "assistant.reasoning_delta":
                delta = getattr(event.data, "delta_content", None) or ""
                if delta:
                    got_response = True
                    full_reasoning += delta
                    queue.put_nowait({"reasoning": delta})

            elif event_type == "assistant.intent":
                intent = getattr(event.data, "intent", None) or ""
                if intent:
                    queue.put_nowait({"action": {"type": "intent", "text": intent}})

            elif event_type == "tool.execution_start":
                d = event.data
                name = getattr(d, "tool_name", None) or ""
                title = getattr(d, "tool_title", None) or name
                call_id = getattr(d, "tool_call_id", None) or ""
                mcp = getattr(d, "mcp_server_name", None) or ""
                # Include arguments for full tool info display
                args = getattr(d, "arguments", None)
                args_str = ""
                if args:
                    if isinstance(args, str):
                        args_str = args[:500]
                    elif isinstance(args, dict):
                        import json as _json
                        args_str = _json.dumps(args, ensure_ascii=False)[:500]
                queue.put_nowait({"action": {
                    "type": "tool_start", "id": call_id,
                    "name": name, "title": title, "mcp": mcp,
                    "args": args_str,
                }})

            elif event_type == "tool.execution_progress":
                d = event.data
                call_id = getattr(d, "tool_call_id", None) or ""
                msg = getattr(d, "progress_message", None) or ""
                if msg:
                    queue.put_nowait({"action": {
                        "type": "tool_progress", "id": call_id, "text": msg,
                    }})

            elif event_type == "tool.execution_partial_result":
                d = event.data
                call_id = getattr(d, "tool_call_id", None) or ""
                output = getattr(d, "partial_output", None) or ""
                if output:
                    queue.put_nowait({"action": {
                        "type": "tool_output", "id": call_id, "text": output,
                    }})

            elif event_type == "tool.execution_complete":
                d = event.data
                call_id = getattr(d, "tool_call_id", None) or ""
                name = getattr(d, "tool_name", None) or ""
                # Extract result summary if available
                result_obj = getattr(d, "result", None)
                result_text = ""
                if result_obj:
                    result_text = getattr(result_obj, "text", None) or ""
                # Check for error
                is_error = getattr(d, "is_error", False) or False
                queue.put_nowait({"action": {
                    "type": "tool_done", "id": call_id, "name": name,
                    "result": result_text[:500] if result_text else "",
                    "is_error": is_error,
                }})

            elif event_type == "skill.invoked":
                d = event.data
                name = getattr(d, "name", None) or ""
                if name:
                    queue.put_nowait({"action": {
                        "type": "skill", "name": name,
                    }})

            elif event_type == "subagent.started":
                d = event.data
                name = getattr(d, "agent_display_name", None) or getattr(d, "agent_name", None) or ""
                if name:
                    queue.put_nowait({"action": {
                        "type": "subagent_start", "name": name,
                    }})

            elif event_type in ("subagent.completed", "subagent.failed"):
                d = event.data
                name = getattr(d, "agent_display_name", None) or getattr(d, "agent_name", None) or ""
                queue.put_nowait({"action": {
                    "type": "subagent_done", "name": name,
                }})

            elif event_type == "session.error":
                msg = getattr(event.data, "message", None) or "Unknown error"
                queue.put_nowait({"error": msg})
                queue.put_nowait(None)  # Signal end

            elif event_type == "session.idle":
                # Only treat as complete after we've received response data
                if got_response:
                    queue.put_nowait(None)  # Signal end

            elif event_type == "session.title_changed":
                title = getattr(event.data, "title", None) or ""
                if title:
                    queue.put_nowait({"title": title})

        unsub = sdk_session.on(on_event)

        # Register a title queue so generate_title can push updates
        title_queue: asyncio.Queue[str] = asyncio.Queue()
        info._title_queues.append(title_queue)

        async def _title_forwarder():
            """Forward titles from title_queue into the main event queue."""
            try:
                while True:
                    title = await title_queue.get()
                    queue.put_nowait({"title": title})
            except asyncio.CancelledError:
                pass

        title_task = asyncio.create_task(_title_forwarder())

        try:
            await sdk_session.send(send_message)

            while True:
                try:
                    item = await asyncio.wait_for(queue.get(), timeout=300)
                except asyncio.TimeoutError:
                    yield _sse_line({"error": "Response timeout"})
                    yield _sse_line({"status": "complete"})
                    break

                if item is None:
                    # Stream complete — record assistant response
                    if full_content or full_reasoning:
                        mgr.add_message(
                            body.session_id, "assistant",
                            full_content, reasoning=full_reasoning,
                        )

                    yield _sse_line({"status": "complete"})
                    break
                else:
                    yield _sse_line(item)

        except Exception as e:
            logger.exception("Chat stream error")
            yield _sse_line({"error": str(e)})
            yield _sse_line({"status": "complete"})
        finally:
            title_task.cancel()
            if title_queue in info._title_queues:
                info._title_queues.remove(title_queue)
            unsub()

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )
