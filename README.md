# Kite

A self-hosted chat interface powered by the [GitHub Copilot Python SDK](https://pypi.org/project/github-copilot-sdk/). Kite provides a clean, modern web UI for interacting with Copilot-supported LLMs — with multi-session management, agent workflows, streaming responses, and an extensible slash-command system.

## Features

- **Multi-model support** — Switch between Claude, GPT-4, Gemini, and other Copilot-supported models on the fly.
- **Session management** — Create, switch, and delete independent chat sessions with automatic title generation.
- **Agent system** — Define custom agents with specialized behaviors, tools, and workflows.
- **Streaming responses** — Real-time token streaming via Server-Sent Events with thinking/reasoning panel.
- **Slash commands** — Type `/` to access instructions, prompts, and skills from the command menu.
- **Mermaid diagrams** — Auto-rendered diagrams with fullscreen, zoom, pan, and download support.
- **Code highlighting** — Syntax highlighting with one-click copy for code blocks.
- **Mobile responsive** — Collapsible sidebar with icon-only mode on small screens.

## Quick Start

### Prerequisites

- Python 3.11+
- [uv](https://docs.astral.sh/uv/) (recommended) or pip
- A GitHub account with Copilot access
- `GITHUB_TOKEN` environment variable set (or use `gh auth` login)

### Install & Run

```bash
# Clone the repository
git clone <repo-url> && cd copilot-based-chat

# Install dependencies
uv sync

# Set your GitHub token
export GITHUB_TOKEN="ghp_..."

# Start the server
uv run python run.py
```

Open [http://localhost:8000](http://localhost:8000) in your browser.

## Project Structure

```
copilot-based-chat/
├── config.yaml          # App configuration (models, directories, defaults)
├── run.py               # Entry point — starts the uvicorn server
├── pyproject.toml       # Python project metadata and dependencies
├── backend/             # FastAPI backend
│   ├── main.py          # App factory, middleware, route mounting
│   ├── config.py        # YAML config loader, settings singleton
│   ├── models.py        # Pydantic request/response schemas
│   ├── client_manager.py# Copilot SDK session lifecycle manager
│   ├── persistence.py   # Session & message storage (JSON-based)
│   └── routes/
│       ├── chat.py      # /api/chat — SSE streaming endpoint
│       ├── sessions.py  # /api/sessions — CRUD operations
│       └── config.py    # /api/config — models, agents, slash commands
├── frontend/            # Vanilla JS single-page application
│   ├── index.html       # Main HTML shell
│   ├── css/style.css    # All styles
│   └── js/
│       ├── app.js       # Initialization, event binding, slash menu
│       ├── chat.js      # Message rendering, streaming, thinking panel
│       └── session.js   # Session list, switching, dot indicators
├── agents/              # Agent definition files (.agent.md)
├── instructions/        # System instructions (.md), auto-loaded
├── prompts/             # Reusable prompt templates (.md)
└── skills/              # Skill definitions (.md)
```

## Configuration

Edit `config.yaml` to customize the application:

```yaml
# Model configuration
model: claude-sonnet-4              # Default model
reasoning_effort: high              # low | medium | high

# Available models in the selector
models:
  - claude-sonnet-4
  - gpt-4.1
  - o4-mini
  - gemini-2.0-flash

# Extension directories
agents_dir:
  - ./agents
instructions_dir:
  - ./instructions
prompts_dir:
  - ./prompts
skills_dir:
  - ./skills
```

### Environment Variables

| Variable       | Description                                     |
| -------------- | ----------------------------------------------- |
| `GITHUB_TOKEN` | GitHub Personal Access Token with Copilot scope |
| `GH_TOKEN`     | Alternative token variable (fallback)           |

You can also place these in a `.env` file in the project root.

## Extensibility

Kite is designed around four extension types, each loaded from configurable directories and accessible via the `/` slash-command menu in the chat input.

### Agents

Agents define specialized AI personas with custom instructions, tools, and workflows. Place `.agent.md` files in the `agents/` directory. When a session is created with an agent, the agent's full definition is injected as system context.

```
agents/
└── my-agent.agent.md
```

See `agents/demo.agent.md` for an example.

### Instructions

Instructions are system-level `.md` files that are automatically concatenated and injected into every conversation. Use them for global behavior rules, output format requirements, or safety constraints.

```
instructions/
└── my-rules.instructions.md
```

See `instructions/bootstrap.instructions.md` for the default.

### Prompts

Prompts are reusable templates selectable via `/prompt:name` in the chat input. They are prepended to the user's message before sending to the model. Ideal for recurring tasks like code review, summarization, or translation.

```
prompts/
└── my-template.prompt.md
```

See `prompts/code-review.prompt.md` for an example.

### Skills

Skills define domain-specific capabilities accessible via `/skill:name`. Unlike prompts (which are one-shot templates), skills provide structured procedural knowledge — step-by-step workflows, tool usage patterns, and decision trees.

```
skills/
└── my-skill.skill.md
```

See `skills/git-workflow.skill.md` for an example.

## API Reference

| Method   | Endpoint                     | Description               |
| -------- | ---------------------------- | ------------------------- |
| `GET`    | `/api/sessions`              | List all sessions         |
| `POST`   | `/api/sessions`              | Create a new session      |
| `GET`    | `/api/sessions/{id}`         | Get session with messages |
| `DELETE` | `/api/sessions/{id}`         | Delete a session          |
| `POST`   | `/api/chat`                  | Send message (SSE stream) |
| `POST`   | `/api/chat/stop`             | Stop active generation    |
| `GET`    | `/api/config/models`         | List available models     |
| `POST`   | `/api/config/model`          | Update default model      |
| `GET`    | `/api/config/agents`         | List available agents     |
| `GET`    | `/api/config/slash-commands` | List slash commands       |

## Tech Stack

- **Backend**: [FastAPI](https://fastapi.tiangolo.com/) + [Uvicorn](https://www.uvicorn.org/)
- **AI SDK**: [github-copilot-sdk](https://pypi.org/project/github-copilot-sdk/)
- **Frontend**: Vanilla JavaScript (no framework)
- **Markdown**: [marked.js](https://marked.js.org/)
- **Syntax Highlighting**: [highlight.js](https://highlightjs.org/)
- **Diagrams**: [Mermaid](https://mermaid.js.org/)

## License

MIT
