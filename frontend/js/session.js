/**
 * Session management module — handles CRUD operations for chat sessions.
 */

const SessionManager = {
    currentSessionId: null,
    _unviewedComplete: new Set(),  // session IDs with completed but unviewed responses

    async loadSessions() {
        try {
            const resp = await fetch('/api/sessions');
            const sessions = await resp.json();
            this.renderSessionList(sessions);
            if (this.currentSessionId) {
                const current = sessions.find(s => s.id === this.currentSessionId);
                if (current) {
                    document.getElementById('session-title').textContent = current.title;
                }
            } else if (sessions.length > 0) {
                await this.switchSession(sessions[0].id);
            }
        } catch (err) {
            console.error('Failed to load sessions:', err);
        }
    },

    async createSession(title = 'New Chat', agent = null) {
        try {
            // Detach streaming UI (stream continues in background)
            ChatModule.detachStreamingUI();

            // Only reuse empty "New Chat" sessions when not specifying an agent
            if (!agent) {
                const listResp = await fetch('/api/sessions');
                if (listResp.ok) {
                    const sessions = await listResp.json();
                    for (const s of sessions) {
                        if (s.title === 'New Chat' && !s.agent) {
                            const detailResp = await fetch(`/api/sessions/${s.id}`);
                            if (detailResp.ok) {
                                const data = await detailResp.json();
                                if (data.messages.length === 0) {
                                    this.currentSessionId = s.id;
                                    this.renderSessionList(sessions);
                                    this.highlightActiveSession();
                                    ChatModule.clearMessages();
                                    document.getElementById('session-title').textContent = s.title;
                                    return data.session;
                                }
                            }
                        }
                    }
                }
            }

            const body = { title };
            if (agent) body.agent = agent;

            const resp = await fetch('/api/sessions', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
            const session = await resp.json();
            this.currentSessionId = session.id;
            await this.loadSessions();
            ChatModule.clearMessages();
            document.getElementById('session-title').textContent = session.title;
            return session;
        } catch (err) {
            console.error('Failed to create session:', err);
        }
    },

    async switchSession(sessionId) {
        if (sessionId === this.currentSessionId) return;
        try {
            const prevSessionId = this.currentSessionId;

            // Detach current streaming UI (stream continues in background)
            ChatModule.detachStreamingUI();

            this.currentSessionId = sessionId;
            this._clearUnviewed(sessionId);
            this.highlightActiveSession();

            // Refresh dots: old session may now show working (backgrounded stream),
            // new session may need dot cleared
            if (prevSessionId) this._updateDot(prevSessionId);
            this._updateDot(sessionId);

            // If the target session has an active background stream, reattach to it
            if (ChatModule.hasActiveStream(sessionId)) {
                const resp = await fetch(`/api/sessions/${sessionId}`);
                const data = await resp.json();
                document.getElementById('session-title').textContent = data.session.title;
                ChatModule.clearMessages();
                // Show already-persisted messages (before the current streaming one)
                for (const msg of data.messages) {
                    ChatModule.appendMessage(msg.role, msg.content, msg.reasoning);
                }
                // Show the user message that triggered the stream (not yet persisted as assistant)
                // and reattach to the live stream
                ChatModule.reattachStream(sessionId);
            } else {
                const resp = await fetch(`/api/sessions/${sessionId}`);
                const data = await resp.json();
                document.getElementById('session-title').textContent = data.session.title;
                ChatModule.clearMessages();
                for (const msg of data.messages) {
                    ChatModule.appendMessage(msg.role, msg.content, msg.reasoning);
                }
            }
        } catch (err) {
            console.error('Failed to switch session:', err);
        }
    },

    async deleteSession(sessionId) {
        const sessionItem = document.querySelector(`.session-item[data-id="${sessionId}"] span`);
        const title = sessionItem ? sessionItem.textContent : 'this session';

        const confirmed = await this.showConfirmDialog(
            'Delete Session',
            `Delete "${title}"? All messages in this session will be permanently removed.`
        );
        if (!confirmed) return;

        try {
            await fetch(`/api/sessions/${sessionId}`, { method: 'DELETE' });
            if (this.currentSessionId === sessionId) {
                this.currentSessionId = null;
                ChatModule.clearMessages();
                document.getElementById('session-title').textContent = 'New Chat';
            }
            await this.loadSessions();
        } catch (err) {
            console.error('Failed to delete session:', err);
        }
    },

    showConfirmDialog(heading, message) {
        return new Promise((resolve) => {
            const overlay = document.createElement('div');
            overlay.className = 'confirm-overlay';
            overlay.innerHTML = `
                <div class="confirm-dialog">
                    <h4>${heading}</h4>
                    <p>${message}</p>
                    <div class="btn-row">
                        <button class="btn-cancel">Cancel</button>
                        <button class="btn-confirm">Delete</button>
                    </div>
                </div>
            `;

            const close = (result) => {
                overlay.remove();
                resolve(result);
            };

            overlay.querySelector('.btn-cancel').addEventListener('click', () => close(false));
            overlay.querySelector('.btn-confirm').addEventListener('click', () => close(true));
            overlay.addEventListener('click', (e) => {
                if (e.target === overlay) close(false);
            });

            document.body.appendChild(overlay);
            overlay.querySelector('.btn-cancel').focus();
        });
    },

    renderSessionList(sessions) {
        const container = document.getElementById('session-list');
        container.innerHTML = '';
        for (const s of sessions) {
            const el = document.createElement('div');
            el.className = 'session-item' + (s.id === this.currentSessionId ? ' active' : '');
            el.setAttribute('data-id', s.id);
            el.title = s.title;
            let dotHtml = '';
            if (ChatModule.hasActiveStream(s.id)) {
                dotHtml = '<span class="session-dot working" title="Working..."></span>';
            } else if (this._unviewedComplete.has(s.id)) {
                dotHtml = '<span class="session-dot complete" title="New response"></span>';
            }
            el.innerHTML = `<span>${dotHtml}${s.agent ? '<em class="agent-badge">' + s.agent + '</em> ' : ''}${s.title}</span><button class="delete-btn" title="Delete">&times;</button>`;
            el.addEventListener('click', () => this.switchSession(s.id));
            el.querySelector('.delete-btn').addEventListener('click', (e) => {
                e.stopPropagation();
                this.deleteSession(s.id);
            });
            container.appendChild(el);
        }
    },

    highlightActiveSession() {
        document.querySelectorAll('.session-item').forEach(el => {
            el.classList.toggle('active', el.getAttribute('data-id') === this.currentSessionId);
        });
    },

    onTitleChanged(sessionId, title) {
        if (sessionId === this.currentSessionId) {
            document.getElementById('session-title').textContent = title;
        }
        const item = document.querySelector(`.session-item[data-id="${sessionId}"] span`);
        if (item) {
            const badge = item.querySelector('.agent-badge');
            const dot = item.querySelector('.session-dot');
            item.textContent = title;
            item.title = title;
            if (dot) item.prepend(dot, ' ');
            if (badge) item.prepend(badge, ' ');
        }
    },

    /**
     * Mark a session as having a completed but unviewed response.
     * Called when a background stream finishes.
     */
    markComplete(sessionId) {
        if (sessionId === this.currentSessionId) return; // user is viewing it
        this._unviewedComplete.add(sessionId);
        this._updateDot(sessionId);
    },

    /**
     * Clear unviewed mark when user switches to a session.
     */
    _clearUnviewed(sessionId) {
        if (this._unviewedComplete.has(sessionId)) {
            this._unviewedComplete.delete(sessionId);
            this._updateDot(sessionId);
        }
    },

    /**
     * Update the session dot in the sidebar for a specific session.
     * Called whenever stream state changes (start, stop, complete, view).
     */
    _updateDot(sessionId) {
        const item = document.querySelector(`.session-item[data-id="${sessionId}"]`);
        if (!item) return;
        const span = item.querySelector('span');
        if (!span) return;

        // Remove existing dot
        const oldDot = span.querySelector('.session-dot');
        if (oldDot) oldDot.remove();

        // Determine new state
        if (ChatModule.hasActiveStream(sessionId)) {
            const dot = document.createElement('span');
            dot.className = 'session-dot working';
            dot.title = 'Working...';
            span.prepend(dot);
        } else if (this._unviewedComplete.has(sessionId)) {
            const dot = document.createElement('span');
            dot.className = 'session-dot complete';
            dot.title = 'New response';
            span.prepend(dot);
        }
    },

    /**
     * Refresh the dot for every visible session item.
     * Lightweight — only touches the dot element, not the full list.
     */
    refreshAllDots() {
        document.querySelectorAll('.session-item').forEach(el => {
            const sid = el.getAttribute('data-id');
            if (sid) this._updateDot(sid);
        });
    },
};
